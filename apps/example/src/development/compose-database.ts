import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { dirname, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { composePostgresPort, databaseUrlVariable } from '../server/storage.js';

const application = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

/** The reference application's own Compose database (compose.yaml). */
interface ComposeDatabase {
  /** Whether the database container of this project is running. */
  readonly isRunning: () => Promise<boolean>;
  /** `up --detach --wait`; the failure, or undefined once the database is healthy. */
  readonly up: () => Promise<string | undefined>;
}

/**
 * Docker Compose with only this application's project: the project name and
 * file are explicit, and inherited COMPOSE_* variables (for example of an
 * isolated CEA environment) never select another project.
 */
function dockerCompose(env: NodeJS.ProcessEnv): ComposeDatabase {
  const project = env.CEA_EXAMPLE_COMPOSE_PROJECT?.trim() || 'cea-example';
  const composeEnv = Object.fromEntries(Object.entries(env).filter(([name]) => !name.startsWith('COMPOSE_')));
  const base = ['compose', '--project-name', project, '--file', resolve(application, 'compose.yaml')];
  const run = (args: readonly string[], stdout: 'inherit' | 'pipe'): Promise<{ failure?: string; output: string }> =>
    new Promise((accept) => {
      const child = spawn('docker', [...base, ...args], { cwd: application, env: composeEnv, stdio: ['ignore', stdout, 'inherit'] });
      let output = '';
      child.stdout?.on('data', (chunk: Buffer) => { output += chunk.toString(); });
      child.once('error', (failure) => { accept({ failure: failure.message, output }); });
      child.once('exit', (code, signal) => {
        accept(code === 0 ? { output } : { failure: signal ?? `exit code ${code}`, output });
      });
    });
  return {
    async isRunning() {
      const { failure, output } = await run(['ps', '--status', 'running', '--quiet', 'postgres'], 'pipe');
      return failure === undefined && output.trim() !== '';
    },
    async up() {
      return (await run(['up', '--detach', '--wait'], 'inherit')).failure;
    },
  };
}

async function isPortInUse(port: number): Promise<boolean> {
  const server = createServer();
  try {
    await new Promise<void>((accept, reject) => {
      server.once('error', reject);
      server.listen(port, '127.0.0.1', accept);
    });
    return false;
  } catch (failure) {
    const code = (failure as NodeJS.ErrnoException).code;
    if (code === 'EADDRINUSE' || code === 'EACCES') return true;
    throw failure;
  } finally {
    if (server.listening) await new Promise((accept) => server.close(accept));
  }
}

/**
 * Starts the Compose database and waits until it is healthy. Like `npm run
 * db:up` in CEA (docs/development-rules.md), it never stops another process:
 * a port held by anything other than this project's container fails with
 * guidance instead.
 */
export async function startComposeDatabase(options: {
  readonly env: NodeJS.ProcessEnv;
  readonly compose?: ComposeDatabase;
  readonly portInUse?: (port: number) => Promise<boolean>;
  readonly retryDelayMs?: number;
}): Promise<void> {
  const { env, compose = dockerCompose(env), portInUse = isPortInUse, retryDelayMs = 2_000 } = options;
  const port = composePostgresPort(env);
  if (!(await compose.isRunning()) && (await portInUse(port))) {
    throw new Error(`Port ${port} on 127.0.0.1 is already in use by another process. ` +
      'The development command does not stop other processes. Free the port or choose another one with ' +
      `CEA_EXAMPLE_POSTGRES_PORT, or set ${databaseUrlVariable} to an existing PostgreSQL database.`);
  }
  // Two commands creating the project at the same time (two terminals, parallel tests) make one of them
  // fail with a name conflict; once the other has created it, `up --wait` converges.
  let outcome = await compose.up();
  for (let attempt = 1; outcome !== undefined && attempt < 3; attempt++) {
    await delay(retryDelayMs);
    outcome = await compose.up();
  }
  if (outcome !== undefined) {
    throw new Error(`The reference application database did not start (docker compose up: ${outcome}). ` +
      `Start Docker, or set ${databaseUrlVariable} to an existing PostgreSQL database.`);
  }
}
