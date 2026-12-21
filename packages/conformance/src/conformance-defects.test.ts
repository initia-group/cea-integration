import { describe, expect, it } from 'vitest';
import type { ClientType } from './contract.js';
import { fixtureDefects } from './testing/fixture-defects.js';
import type { FixtureDefect } from './testing/fixture-defects.js';
import {
  backChannelLogoutChecks, bindingChecks, failedObligations, runFixture, skippedChecks, tokenValidationChecks,
} from './testing/conformance-fixture.js';

// The conformance test fails a relying party with each deliberate fixture defect, in exactly the checks of
// that defect.

/**
 * The exact checks each defect fails, so that a check that stops detecting its
 * defect is noticed even while a sibling check of the same obligation still
 * fails (#307), and the checks it leaves unobservable (skipped).
 */
const defectFailures: Record<FixtureDefect, {
  failed: string[]; skipped?: string[]; clientType?: ClientType;
  /** What the first failure observes; an HTTP status by default. */
  observation?: RegExp;
}> = {
  'no-openid': { failed: ['sign-in'] },
  'no-openid-untyped-access-token': { failed: ['sign-in'] },
  'missing-state-accepted': { failed: ['state-missing'] },
  'unknown-state-accepted': { failed: ['state-unknown'] },
  'reused-state-accepted': { failed: ['state-reused'] },
  'expired-state-accepted': { failed: ['state-expired'] },
  'sign-in-keyed-by-state': { failed: ['state-other-browser'] },
  'unchecked-nonce': { failed: ['nonce-mismatch'] },
  'form-post-lax-binding-cookie': { failed: ['cross-site-callback'] },
  'unverified-signature': { failed: ['token-signature', 'token-unsigned', 'token-hmac-public-key'] },
  'unchecked-issuer': { failed: ['token-issuer'] },
  'unchecked-audience': { failed: ['token-audience'] },
  'unchecked-authorized-party': { failed: ['token-authorized-party'] },
  'expiry-from-expires-in': { failed: ['token-expired'] },
  'unsigned-token-accepted': { failed: ['token-unsigned'] },
  'public-key-hmac-accepted': { failed: ['token-hmac-public-key'] },
  'untyped-access-token': { failed: ['token-type'] },
  'id-token-as-bearer': { failed: ['token-type'] },
  'unverified-id-token-signature': { failed: ['id-token-signature', 'id-token-unsigned', 'id-token-hmac-public-key'] },
  'unchecked-id-token-issuer': { failed: ['id-token-issuer'] },
  'unchecked-id-token-audience': { failed: ['id-token-audience'] },
  'unsigned-id-token-accepted': { failed: ['id-token-unsigned'] },
  'public-key-hmac-id-token-accepted': { failed: ['id-token-hmac-public-key'] },
  'session-on-access-denied': { failed: ['access-denied'] },
  'session-on-failed-code-exchange': { failed: ['code-exchange-failure'] },
  'retried-code-exchange': { failed: ['code-exchange-failure'] },
  // An application that never refreshes cannot be observed by the checks that need a refresh.
  'session-beyond-expiry': { failed: ['session-lifetime'],
    skipped: ['refresh-single-flight', 'refresh-rotation', 'refresh-failure', 'logout-during-refresh'] },
  'unserialized-refresh': { failed: ['refresh-single-flight'] },
  'reused-refresh-token': { failed: ['refresh-rotation'] },
  'session-kept-after-failed-refresh': { failed: ['refresh-failure'] },
  // Without a valid sign-in, every check that needs one is skipped; back-channel logout does not apply.
  'public-client-without-pkce': { clientType: 'public', failed: ['sign-in'], observation: /answered invalid_request \(error_description: Missing parameter: code_challenge_method\)/, skipped: [
    ...bindingChecks.map(([id]) => id!), 'token-signature', 'token-issuer', 'token-audience', 'token-authorized-party',
    'token-expired', ...tokenValidationChecks.map(([id]) => id!), 'access-denied', 'code-exchange-failure',
    'session-lifetime', 'refresh-single-flight', 'refresh-rotation', 'refresh-failure',
  ] },
  // No valid logout token is acknowledged, so no check can observe which sessions a logout ends.
  'logout-endpoint-requires-csrf-token': { failed: ['logout-endpoint'],
    skipped: backChannelLogoutChecks.map(([id]) => id!).filter((id) => id !== 'logout-endpoint' && id !== 'logout-invalid-token') },
  'unverified-logout-token': { failed: ['logout-invalid-token'] },
  'unsigned-logout-token-accepted': { failed: ['logout-invalid-token'] },
  'public-key-hmac-logout-token-accepted': { failed: ['logout-invalid-token'] },
  'unchecked-logout-token-issuer': { failed: ['logout-invalid-token'] },
  'unchecked-logout-token-audience': { failed: ['logout-invalid-token'] },
  'expired-logout-token-accepted': { failed: ['logout-invalid-token'] },
  'logout-token-without-event-accepted': { failed: ['logout-invalid-token'] },
  'logout-token-with-nonce-accepted': { failed: ['logout-invalid-token'] },
  'logout-token-without-sid-and-sub-accepted': { failed: ['logout-invalid-token'] },
  'invalid-logout-boundary-accepted': { failed: ['logout-invalid-token'] },
  'logout-token-without-jti-accepted': { failed: ['logout-invalid-token'] },
  'unchecked-logout-token-type': { failed: ['logout-invalid-token'] },
  'logout-token-without-iat-accepted': { failed: ['logout-invalid-token'] },
  'logout-token-without-exp-accepted': { failed: ['logout-invalid-token'] },
  'future-logout-token-accepted': { failed: ['logout-invalid-token'] },
  'sid-only': { failed: ['logout-by-sub'] },
  'sid-ignored': { failed: ['logout-by-sid'] },
  'ignored-boundary': { failed: ['logout-boundary-access', 'logout-boundary-availability', 'logout-boundary-account',
    'logout-missing-version'] },
  'missing-version-kept': { failed: ['logout-missing-version'] },
  // The checks of replay and acknowledgement deliver a token without boundaries, whose effect they then cannot observe.
  'boundaryless-logout-ignored': { failed: ['logout-without-boundaries'], skipped: ['logout-replay', 'logout-acknowledgement'] },
  'no-replay-idempotence': { failed: ['logout-replay'] },
  'acknowledged-before-applied': { failed: ['logout-acknowledgement'] },
  'resurrection-race': { failed: ['logout-during-sign-in', 'logout-during-refresh'] },
};

describe('the conformance test', () => {
  it.concurrent.each(Object.entries(fixtureDefects))(
    'fails a relying party with the defect %s under %s only, in exactly the checks of that defect',
    async (defect, obligation) => {
      const expected = defectFailures[defect as FixtureDefect];
      const report = await runFixture(defect as FixtureDefect, expected.clientType);

      expect(report.verdict).toBe('failed');
      expect(failedObligations(report)).toEqual([obligation]);
      expect(report.checks.filter((check) => check.verdict === 'failed').map((check) => check.id)).toEqual(expected.failed);
      expect(skippedChecks(report)).toEqual(expected.skipped ?? []);
      const failure = report.checks.find((check) => check.verdict === 'failed')!;
      expect(failure.hint).toBeTruthy();
      expect(failure.observations.join(' ')).toMatch(expected.observation ?? /HTTP \d{3}/);
    },
  );
});
