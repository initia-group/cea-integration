// Builds the publishable package: compiles src/ to dist/ (Node does not strip
// types inside node_modules) and ships the integration contract, whose single
// source is docs/integration-contract.md, as dist/integration-contract.md without
// links into the repository (scripts/shipped-contract.mjs).
// Tests and test helpers stay out of dist/.
import { spawnSync } from 'node:child_process';
import { rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { writeShippedContract } from '../../scripts/shipped-contract.mjs';

const root = dirname(fileURLToPath(import.meta.url));
const tsc = join(dirname(createRequire(import.meta.url).resolve('typescript/package.json')), 'bin', 'tsc');

rmSync(join(root, 'dist'), { recursive: true, force: true });
const compiled = spawnSync(process.execPath, [tsc, '--project', join(root, 'tsconfig.build.json')], { stdio: 'inherit' });
if (compiled.status !== 0) process.exit(compiled.status ?? 1);
writeShippedContract(join(root, 'dist', 'integration-contract.md'));
