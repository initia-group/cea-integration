import { describe, expect, it } from 'vitest';
import type { ConformanceReport } from './run.js';
import { runFixture } from './testing/conformance-fixture.js';

// The conformance test passes correct relying parties whose timing differs, in the checks that wait for
// the access token to expire.

describe('the conformance test', () => {
  // The checks that wait for the access token to expire measure from the token the issuer issued, and an
  // application may refresh at any time before the expiry (#312).
  const expiryChecks = ['session-lifetime', 'refresh-single-flight', 'refresh-rotation', 'refresh-failure', 'logout-during-refresh'];
  const verdictsOf = (report: ConformanceReport, ids: readonly string[]): string[][] =>
    report.checks.filter((check) => ids.includes(check.id)).map((check) => [check.id, check.verdict]);

  it.concurrent('passes a correct relying party whose sign-in start takes 3 seconds, including every check that waits for the access token to expire', async () => {
    const report = await runFixture(undefined, 'confidential', 'query', { CEA_FIXTURE_SIGN_IN_DELAY_MS: '3000' });

    expect(report.error).toBeUndefined();
    expect(verdictsOf(report, expiryChecks)).toEqual(expiryChecks.map((id) => [id, 'passed']));
    expect(report.summary).toMatchObject({ passed: 40, failed: 0, skipped: 0 });
  }, 300_000);

  it.concurrent('passes a correct relying party that refreshes 60 seconds ahead of the expiry, including the refresh and session-lifetime checks', async () => {
    const report = await runFixture(undefined, 'confidential', 'query', { CEA_FIXTURE_REFRESH_AHEAD_SECONDS: '60' });

    expect(report.error).toBeUndefined();
    expect(verdictsOf(report, expiryChecks)).toEqual(expiryChecks.map((id) => [id, 'passed']));
    expect(report.summary).toMatchObject({ passed: 40, failed: 0, skipped: 0 });
  }, 300_000);
});
