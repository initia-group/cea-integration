// Builds the publishable package: compiles src/ to dist/ (Node does not strip
// types inside node_modules) and ships the integration contract, whose single
// source is docs/integration-contract.md, next to the compiled server without
// links into the repository (scripts/shipped-contract.mjs). The
// server loads the built conformance package (@initia-group/cea-conformance),
// a separate npm dependency, so the repository build compiles it first.
import { spawnSync } from 'node:child_process';
import { chmodSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { writeShippedContract } from '../../scripts/shipped-contract.mjs';

const root = dirname(fileURLToPath(import.meta.url));
const tsc = join(dirname(createRequire(import.meta.url).resolve('typescript/package.json')), 'bin', 'tsc');

const conformance = spawnSync(process.execPath, [join(root, '..', '..', 'packages', 'conformance', 'build.mjs')], { stdio: 'inherit' });
if (conformance.status !== 0) process.exit(conformance.status ?? 1);
rmSync(join(root, 'dist'), { recursive: true, force: true });
const compiled = spawnSync(process.execPath, [tsc, '--project', join(root, 'tsconfig.build.json')], { stdio: 'inherit' });
if (compiled.status !== 0) process.exit(compiled.status ?? 1);
writeShippedContract(join(root, 'dist', 'integration-contract.md'));
chmodSync(join(root, 'dist', 'main.js'), 0o755);
