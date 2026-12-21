import { describe, expect, it } from 'vitest';
import { failedObligations, runFixture, skippedChecks } from './testing/conformance-fixture.js';

// The conformance test fails relying parties that bind the sign-in to the wrong browser or accept a
// cross-site or stateless authorization response.

describe('the conformance test', () => {
  it.each(['confidential', 'public'] as const)(
    'fails a %s form-post relying party with a SameSite=Lax binding cookie under CEA-SIGNIN-03 only, naming the cookie',
    async (clientType) => {
      const report = await runFixture('form-post-lax-binding-cookie', clientType);

      expect(failedObligations(report)).toEqual(['CEA-SIGNIN-03']);
      expect(skippedChecks(report)).toEqual([]);
      const failures = report.checks.filter((check) => check.verdict === 'failed');
      expect(failures.map((check) => check.id)).toEqual(['cross-site-callback']);
      expect(failures[0]!.observations.join(' ')).toMatch(/withheld the cookie login: login is SameSite=Lax, which browsers send with a cross-site POST only when it is SameSite=None; Secure/);
      expect(report.checks.find((check) => check.id === 'sign-in')?.verdict).toBe('passed');
    },
  );

  it('fails a relying party that finds the pending sign-in by its state instead of the binding cookie in state-other-browser only', async () => {
    const report = await runFixture('sign-in-keyed-by-state');

    const failures = report.checks.filter((check) => check.verdict === 'failed');
    expect(failures.map((check) => [check.id, check.obligation])).toEqual([['state-other-browser', 'CEA-SIGNIN-03']]);
    expect(failures[0]!.observations.join(' ')).toMatch(/without the cookies of the browser that started the sign-in/);
    expect(skippedChecks(report)).toEqual([]);
  });

  it('fails the binding checks of a form-post relying party that accepts a missing state', async () => {
    // The checks alter the form post's parameters as they alter a query's.
    const report = await runFixture('missing-state-accepted', 'confidential', 'form_post');

    expect(failedObligations(report)).toEqual(['CEA-SIGNIN-03']);
    expect(report.checks.find((check) => check.id === 'state-missing')?.verdict).toBe('failed');
  });
});
