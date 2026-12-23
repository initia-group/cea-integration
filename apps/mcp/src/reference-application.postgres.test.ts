import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterEach, expect, it } from 'vitest';
import { removeDirectories, startMcpServer, type McpSession } from './testing/harness.js';

// The conformance test through the MCP server against the reference application
// (apps/example), started from its own conformance configuration: its development
// command starts and migrates its Compose database (Docker), so this test belongs
// to the PostgreSQL suite (`npm run test:postgres`). The encryption key and the
// cookie secret are set, so that the run writes nothing into the environment file.
// The database is a Compose project of this test on a port of its own, never the
// developer's `cea-example` on 54331 (nor `cea`), and is removed with its volume afterwards.
const exampleDirectory = fileURLToPath(new URL('../../example', import.meta.url));
const project = `cea-example-mcp-${randomBytes(4).toString('hex')}`;

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  if (address === null || typeof address === 'string') throw new Error('Expected a TCP address');
  return address.port;
}

let mcp: McpSession | undefined;
afterEach(async () => {
  await mcp?.close();
  removeDirectories();
  // As the development command runs Compose: explicit project and file, no inherited COMPOSE_* variables.
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('COMPOSE_')));
  await promisify(execFile)('docker', ['compose', '--project-name', project, '--file', join(exampleDirectory, 'compose.yaml'),
    'down', '--volumes', '--remove-orphans'], { env, timeout: 60_000 });
});

it('runs the reference application from the project configuration and returns the passing report', async () => {
  mcp = await startMcpServer();
  const port = 4300 + Math.floor(Math.random() * 500);
  const reference = JSON.parse(readFileSync(join(exampleDirectory, 'cea-conformance.json'), 'utf8')) as Record<string, unknown>;
  const secrets = `CEA_EXAMPLE_SESSION_ENCRYPTION_KEY=${randomBytes(32).toString('base64')} ` +
    `CEA_EXAMPLE_COOKIE_SECRET=${randomBytes(32).toString('base64')}`;
  // An empty database URL selects the Compose database, also when the environment file sets one.
  const database = `CEA_EXAMPLE_DATABASE_URL= CEA_EXAMPLE_COMPOSE_PROJECT=${project} CEA_EXAMPLE_POSTGRES_PORT=${await freePort()}`;
  writeFileSync(join(mcp.projectDirectory, 'cea-conformance.json'), JSON.stringify({
    ...reference,
    startCommand: `cd "${exampleDirectory}" && CEA_EXAMPLE_PORT=${port} CEA_EXAMPLE_PUBLIC_ORIGIN= ${secrets} ${database} ${String(reference['startCommand'])}`,
    baseUrl: `http://localhost:${port}`,
  }));

  const run = await mcp.call('run_conformance_test', {}, { timeoutMs: 280_000 });

  expect(run).toMatchObject({
    isError: false,
    structured: {
      configurationFile: { status: 'existing' },
      report: { contractVersion: '0.1.0', clientType: 'confidential', verdict: 'passed', summary: { failed: 0, skipped: 0 } },
    },
  });
  expect(run.structured['summary']).toMatch(/^PASSED/m);
  expect(run.structured['nextSteps']).toContainEqual(expect.stringMatching(/real sign-in/));
}, 300_000);
