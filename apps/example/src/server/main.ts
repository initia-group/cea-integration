import { createServer } from 'node:http';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer as createViteServer } from 'vite';
import { createSessionCoordinator, discoverCeaProvider } from '@initia-group/cea-relying-party';
import {
  createPostgresLock, createPostgresReplayLedger, createPostgresSessionStore,
} from '@initia-group/cea-relying-party/postgres';
import { callbackUri, createExampleApp } from './app.js';
import { readExampleConfig } from './config.js';
import { createPool, schedulePurge } from './database.js';
import { readCookieSecret, readStorageConfig } from './storage.js';
import { explainDiscoveryFailure } from './discovery.js';
import { stopServer } from './shutdown.js';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

async function start(): Promise<void> {
  const config = readExampleConfig(process.env);
  const storage = readStorageConfig(process.env);
  const cookieSecret = readCookieSecret(process.env);
  let provider: Awaited<ReturnType<typeof discoverCeaProvider>>;
  try {
    provider = await discoverCeaProvider(config);
  } catch (failure) {
    throw explainDiscoveryFailure(failure, config.issuer);
  }

  // The library's PostgreSQL storage: sessions, replay ledger and refresh lock
  // are durable and shared by every instance on the same database. The start
  // command never migrates; the migrate command runs before (README, Commands).
  const pool = createPool(storage.databaseUrl);
  const sessions = createSessionCoordinator({
    provider, redirectUri: callbackUri(config.publicOrigin),
    sessions: createPostgresSessionStore({ pool, encryptionKeys: storage.encryptionKeys }),
    replayLedger: createPostgresReplayLedger({ pool }), lock: createPostgresLock({ pool }),
    signInLifetimeMs: config.signInLifetimeSeconds * 1_000,
  });
  const stopPurge = schedulePurge(pool);
  const server = createServer();
  // The frontend is served by Vite on the same origin, after the backend routes.
  const vite = await createViteServer({
    root,
    configFile: resolve(root, 'vite.config.ts'),
    appType: 'spa',
    server: { middlewareMode: true, hmr: { server } },
  });
  server.on('request', createExampleApp({ publicOrigin: config.publicOrigin, provider, sessions, cookieSecret, frontend: vite.middlewares }));

  await new Promise<void>((accept, reject) => {
    server.once('error', reject);
    server.listen(config.port, '127.0.0.1', accept);
  });
  console.log(`CEA reference application ready — ${config.publicOrigin} (client ${config.clientId}, issuer ${config.issuer}).`);

  let stopping = false;
  const stop = (): void => {
    if (stopping) return;
    stopping = true;
    // Accepted requests finish; the process ends once the listener and Vite have closed.
    // A failed or overdue shutdown is reported and ends the process, so dev:down never waits indefinitely.
    stopPurge();
    // The pool ends after the accepted requests have finished.
    stopServer(server, vite).then(() => pool.end()).catch((failure: unknown) => {
      console.error(`Reference application shutdown failed: ${failure instanceof Error ? failure.message : String(failure)}`);
      process.exit(1);
    });
  };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
}

start().catch((failure: unknown) => {
  console.error(failure instanceof Error ? failure.message : failure);
  process.exitCode = 1;
});
