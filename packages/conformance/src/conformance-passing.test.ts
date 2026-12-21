import { describe, expect, it } from 'vitest';
import { backChannelLogoutChecks, bindingChecks, runFixture, tokenValidationChecks } from './testing/conformance-fixture.js';

// The conformance test passes correct relying parties of both client types and response modes.

describe('the conformance test', () => {
  it('passes a correct confidential relying party and reports every check against contract 0.1.0', async () => {
    const report = await runFixture();

    expect(report.error).toBeUndefined();
    expect(report).toMatchObject({
      tool: { name: '@initia-group/cea-conformance', version: '0.2.0' },
      contractVersion: '0.1.0',
      clientType: 'confidential',
      verdict: 'passed',
      summary: { passed: 40, failed: 0, skipped: 0, notApplicable: 0 },
    });
    expect(report.checks.map((check) => [check.id, check.obligation])).toEqual([
      ['sign-in', 'CEA-SIGNIN-01'],
      ...bindingChecks,
      ['token-signature', 'CEA-TOKEN-01'],
      ['token-issuer', 'CEA-TOKEN-02'],
      ['token-audience', 'CEA-TOKEN-03'],
      ['token-authorized-party', 'CEA-TOKEN-03'],
      ['token-expired', 'CEA-TOKEN-04'],
      ...tokenValidationChecks,
      ['access-denied', 'CEA-DENY-01'],
      ['code-exchange-failure', 'CEA-DENY-02'],
      ['session-lifetime', 'CEA-SESSION-01'],
      ['refresh-single-flight', 'CEA-REFRESH-01'],
      ['refresh-rotation', 'CEA-REFRESH-02'],
      ['refresh-failure', 'CEA-REFRESH-03'],
      ...backChannelLogoutChecks,
    ]);
    for (const check of report.checks) {
      expect(check.observations.length, check.id).toBeGreaterThan(0);
      expect(check.contractSection, check.id).toMatch(
        /^https:\/\/github\.com\/initia-group\/cea-integration\/blob\/main\/docs\/integration-contract\.md#[a-z-]+$/);
      expect(check.contractSectionHeading, check.id).toMatch(/^[A-Z]/);
    }
  });

  it.each(['confidential', 'public'] as const)(
    'passes a %s relying party that receives the authorization response as a form post on a POST-only callback',
    async (clientType) => {
      const report = await runFixture(undefined, clientType, 'form_post');

      expect(report.error).toBeUndefined();
      expect(report.verdict).toBe('passed');
      expect(report.summary).toMatchObject(clientType === 'confidential'
        ? { passed: 40, failed: 0, skipped: 0 } : { passed: 27, failed: 0, skipped: 0 });
    },
  );

  it('runs only the checks of the public-client profile and reports back-channel logout as not applicable', async () => {
    const report = await runFixture(undefined, 'public');

    expect(report.error).toBeUndefined();
    expect(report).toMatchObject({ clientType: 'public', verdict: 'passed',
      summary: { passed: 27, failed: 0, skipped: 0, notApplicable: backChannelLogoutChecks.length } });
    const notApplicable = report.checks.filter((check) => check.verdict === 'notApplicable');
    expect(notApplicable.map((check) => [check.id, check.obligation])).toEqual(backChannelLogoutChecks);
    expect(report.checks.filter((check) => check.verdict !== 'notApplicable').every((check) => check.verdict === 'passed')).toBe(true);
    for (const check of notApplicable) expect(check.observations.join(' ')).toMatch(/public client/i);
  });
});
