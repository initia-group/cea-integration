import { describe, expect, it } from 'vitest';
import { backChannelLogoutChecks, runFixture } from './testing/conformance-fixture.js';

// The conformance test fails a sign-in without the scope openid and reports its consequences.

describe('the conformance test', () => {
  it.each([
    ['no-openid', 'confidential', 'query'],
    ['no-openid', 'confidential', 'form_post'],
    ['no-openid', 'public', 'query'],
    ['no-openid', 'public', 'form_post'],
    // Without an ID token to tell apart, a plain OAuth 2.0 sign-in may not check the access token's typ either.
    ['no-openid-untyped-access-token', 'confidential', 'query'],
  ] as const)(
    'fails a sign-in without the scope openid (%s) of a %s client under CEA-SIGNIN-01 and reports the ID-token checks as ' +
      'its consequence (response mode %s)',
    async (defect, clientType, responseMode) => {
      const report = await runFixture(defect, clientType, responseMode);

      const verdicts = (verdict: string): string[] => report.checks.filter((check) => check.verdict === verdict).map((check) => check.id);
      expect(verdicts('failed')).toEqual(['sign-in']);
      expect(report.checks[0]!.observations.join(' ')).toMatch(/without the scope openid/);
      const consequences = ['nonce-mismatch', 'token-type', 'id-token-signature', 'id-token-issuer', 'id-token-audience',
        'id-token-unsigned', 'id-token-hmac-public-key'];
      expect(verdicts('notApplicable')).toEqual(clientType === 'confidential'
        ? consequences : [...consequences, ...backChannelLogoutChecks.map(([id]) => id)]);
      for (const id of consequences) {
        expect(report.checks.find((check) => check.id === id)!.observations.join(' '), id).toMatch(/consequence of CEA-SIGNIN-01/);
      }
      expect(verdicts('skipped')).toEqual([]);
    },
  );
});
