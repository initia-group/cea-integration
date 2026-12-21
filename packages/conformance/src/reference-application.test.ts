import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import { loadConformanceConfig } from './config.js';
import { runConformance } from './run.js';
import { fixturePort } from './testing/fixture-port.js';

// The reference application (apps/example) started from its own conformance
// configuration, as a developer's project would be. Only the port changes, so
// that the run never collides with a local CEA environment on port 4100.
const configFile = fileURLToPath(new URL('../../../apps/example/cea-conformance.json', import.meta.url));

it('passes every check with the reference application', async () => {
  const { config, directory } = await loadConformanceConfig(configFile);
  const port = await fixturePort();

  const report = await runConformance({
    config: { ...config, baseUrl: `http://localhost:${port}` },
    directory,
    environment: { CEA_EXAMPLE_PORT: String(port), CEA_EXAMPLE_PUBLIC_ORIGIN: '', CEA_EXAMPLE_CLOCK_TOLERANCE_SECONDS: '' },
  });

  expect(report.error).toBeUndefined();
  expect(report.checks.filter((check) => check.verdict !== 'passed')).toEqual([]);
  expect(report).toMatchObject({ contractVersion: '0.1.0', verdict: 'passed', summary: { passed: 40, failed: 0, skipped: 0 } });
}, 120_000);
