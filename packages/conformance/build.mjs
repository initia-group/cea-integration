// Builds the publishable package: compiles src/ to dist/ (Node does not strip
// types inside node_modules) and ships the integration contract, whose single
// source is docs/integration-contract.md, as dist/integration-contract.md without
// links into the repository (scripts/shipped-contract.mjs).
// Tests and test helpers stay out of dist/.
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, renameSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { writeShippedContract } from '../../scripts/shipped-contract.mjs';

const root = dirname(fileURLToPath(import.meta.url));
const tsc = join(dirname(createRequire(import.meta.url).resolve('typescript/package.json')), 'bin', 'tsc');

// Compiles into a fresh directory and swaps it in, so that processes running
// the built package meanwhile (the CEA MCP server's tests) never see a
// half-written dist/.
const dist = join(root, 'dist');
const next = join(root, `.dist-${process.pid}`);
const previous = join(root, `.dist-old-${process.pid}`);
rmSync(next, { recursive: true, force: true });
const compiled = spawnSync(process.execPath, [tsc, '--project', join(root, 'tsconfig.build.json'), '--outDir', next], { stdio: 'inherit' });
if (compiled.status !== 0) {
  rmSync(next, { recursive: true, force: true });
  process.exit(compiled.status ?? 1);
}
chmodSync(join(next, 'cli.js'), 0o755);
try {
  writeShippedContract(join(next, 'integration-contract.md'));
} catch (error) {
  rmSync(next, { recursive: true, force: true });
  throw error;
}
if (existsSync(dist)) renameSync(dist, previous);
renameSync(next, dist);
rmSync(previous, { recursive: true, force: true });
