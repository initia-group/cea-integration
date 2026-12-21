import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import { loadConformanceConfig } from './config.js';
import { runConformance } from './run.js';
import { fixturePort } from './testing/fixture-port.js';

// The Express starter (apps/starter) started from its own conformance
// configuration with its own start command, as a developer who copied it would
// run it. Only the port changes, so that the run never collides with another
// application on the default port. `cea-source` resolves the relying-party
// library to its TypeScript source, as everywhere in this repository; a copy of
// the starter uses the published package instead.
const configFile = fileURLToPath(new URL('../../../apps/starter/cea-conformance.json', import.meta.url));

it('passes every check with the Express starter', async () => {
  const { config, directory } = await loadConformanceConfig(configFile);
  const port = await fixturePort();

  const report = await runConformance({
    config: { ...config, baseUrl: `http://localhost:${port}` },
    directory,
    environment: { PORT: String(port), PUBLIC_ORIGIN: '', NODE_OPTIONS: '--conditions=cea-source' },
  });

  expect(report.error).toBeUndefined();
  expect(report.checks.filter((check) => check.verdict !== 'passed')).toEqual([]);
  expect(report).toMatchObject({ contractVersion: '0.1.0', verdict: 'passed', summary: { passed: 40, failed: 0, skipped: 0 } });
}, 120_000);
