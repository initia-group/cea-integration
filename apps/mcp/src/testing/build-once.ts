import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

/** Vitest global setup: builds the package once so tests start dist/main.js. */
export default function buildOnce(): void {
  const result = spawnSync(process.execPath, ['build.mjs'], {
    cwd: fileURLToPath(new URL('../..', import.meta.url)),
    encoding: 'utf8',
  });
  if (result.status !== 0) throw new Error(`Building the CEA MCP server failed:\n${result.stdout}${result.stderr}`);
}
