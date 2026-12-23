import { randomBytes } from 'node:crypto';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readExampleConfig } from '../server/config.js';
import { migrateDatabase } from '../server/database.js';
import {
  cookieSecretVariable, databaseUrlVariable, encryptionKeyVariable, readCookieSecret, readDatabaseUrl, readStorageConfig,
} from '../server/storage.js';
import { startComposeDatabase } from './compose-database.js';
import { ensureGeneratedSecret } from './environment-file.js';

/*
 * The development command (`npm run dev` here, `npm run dev:example` in the CEA
 * repository): generates the encryption key and the cookie-signing secret once
 * into the environment file, starts the Compose database (compose.yaml) and
 * waits until it is healthy,
 * runs the migrate step and starts the server in this process. Without
 * CEA_EXAMPLE_DATABASE_URL the server uses that Compose database; with it, no
 * Compose database is started. The start command (`npm start`) starts only the
 * server, as in production.
 */

const application = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
/**
 * The environment file of the reference application: the untracked `.env` at
 * the root of the repository (also of the release mirror), which the package
 * scripts load with --env-file-if-exists.
 */
const environmentFile = resolve(application, '..', '..', '.env');

async function develop(): Promise<void> {
  for (const [variable, purpose] of [
    [encryptionKeyVariable, 'stored sessions stay readable only with this key'],
    [cookieSecretVariable, 'session cookies stay valid across restarts only with this secret'],
  ] as const) {
    const { key, generated } = await ensureGeneratedSecret({ variable, env: process.env, file: environmentFile, random: randomBytes });
    process.env[variable] = key;
    if (generated) {
      console.log(`Generated ${variable} and wrote it to ${environmentFile}. Keep it: ${purpose}. ` +
        'In production, take it from secret storage (README).');
    }
  }
  // A missing or invalid configuration fails before Docker or the database is touched.
  readExampleConfig(process.env);
  readStorageConfig(process.env);
  readCookieSecret(process.env);
  if (!process.env[databaseUrlVariable]?.trim()) await startComposeDatabase({ env: process.env });
  await migrateDatabase(readDatabaseUrl(process.env));
  await import('../server/main.js');
}

develop().catch((failure: unknown) => {
  console.error(failure instanceof Error ? failure.message : failure);
  process.exitCode = 1;
});
