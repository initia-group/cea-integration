import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterEach, expect, it } from 'vitest';
import { loadConformanceConfig } from './config.js';
import { runConformance } from './run.js';
import { fixturePort } from './testing/fixture-port.js';

// The reference application (apps/example) started from its own conformance
// configuration, as a developer's project would be: its development command
// starts and migrates its Compose database (Docker), so this test belongs to the
// PostgreSQL suite (`npm run test:postgres`). Only the ports change, so that the
// run never collides with a local CEA environment on port 4100, and the
// encryption key and cookie secret are set, so that the run writes nothing into
// the environment file. The database is a Compose project of this test on a
// port of its own, never the developer's `cea-example` on 54331 (nor `cea`),
// and is removed with its volume afterwards.
const configFile = fileURLToPath(new URL('../../../apps/example/cea-conformance.json', import.meta.url));
const composeFile = fileURLToPath(new URL('../../../apps/example/compose.yaml', import.meta.url));
const project = `cea-example-conformance-${randomBytes(4).toString('hex')}`;

afterEach(async () => {
  // As the development command runs Compose: explicit project and file, no inherited COMPOSE_* variables.
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('COMPOSE_')));
  await promisify(execFile)('docker', ['compose', '--project-name', project, '--file', composeFile,
    'down', '--volumes', '--remove-orphans'], { env, timeout: 60_000 });
}, 90_000);

it('passes every check with the reference application on its Compose database', async () => {
  const { config, directory } = await loadConformanceConfig(configFile);
  const port = await fixturePort();
  const databasePort = await fixturePort();

  const report = await runConformance({
    config: { ...config, baseUrl: `http://localhost:${port}` },
    directory,
    environment: {
      CEA_EXAMPLE_PORT: String(port), CEA_EXAMPLE_PUBLIC_ORIGIN: '', CEA_EXAMPLE_CLOCK_TOLERANCE_SECONDS: '',
      CEA_EXAMPLE_SESSION_ENCRYPTION_KEY: randomBytes(32).toString('base64'),
      CEA_EXAMPLE_COOKIE_SECRET: randomBytes(32).toString('base64'),
      // An empty database URL selects the Compose database, also when the environment file sets one.
      CEA_EXAMPLE_DATABASE_URL: '', CEA_EXAMPLE_COMPOSE_PROJECT: project, CEA_EXAMPLE_POSTGRES_PORT: String(databasePort),
    },
    // The first start may pull the PostgreSQL image.
    readinessTimeoutMs: 180_000,
  });

  expect(report.error).toBeUndefined();
  expect(report.checks.filter((check) => check.verdict !== 'passed')).toEqual([]);
  expect(report).toMatchObject({ contractVersion: '0.1.0', verdict: 'passed', summary: { passed: 40, failed: 0, skipped: 0 } });
}, 300_000);
