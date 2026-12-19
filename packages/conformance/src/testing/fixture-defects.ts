import { fileURLToPath } from 'node:url';
import type { ConformanceConfig } from '../config.js';
import type { ClientType } from '../contract.js';

/** Deliberate defects of the fixture relying party and the obligation each one violates. */
export const fixtureDefects = {
  'no-openid': 'CEA-SIGNIN-01',
  'no-openid-untyped-access-token': 'CEA-SIGNIN-01',
  'missing-state-accepted': 'CEA-SIGNIN-03',
  'unknown-state-accepted': 'CEA-SIGNIN-03',
  'reused-state-accepted': 'CEA-SIGNIN-03',
  'expired-state-accepted': 'CEA-SIGNIN-03',
  // Looks up the pending sign-in by the state of the authorization response, not by the binding cookie (#303).
  'sign-in-keyed-by-state': 'CEA-SIGNIN-03',
  'unchecked-nonce': 'CEA-SIGNIN-03',
  // Requests the response mode form_post and binds the sign-in in a SameSite=Lax cookie (#299).
  'form-post-lax-binding-cookie': 'CEA-SIGNIN-03',
  'unverified-signature': 'CEA-TOKEN-01',
  'unchecked-issuer': 'CEA-TOKEN-02',
  'unchecked-audience': 'CEA-TOKEN-03',
  'unchecked-authorized-party': 'CEA-TOKEN-03',
  'expiry-from-expires-in': 'CEA-TOKEN-04',
  'unsigned-token-accepted': 'CEA-TOKEN-01',
  'public-key-hmac-accepted': 'CEA-TOKEN-01',
  'untyped-access-token': 'CEA-TOKEN-05',
  'id-token-as-bearer': 'CEA-TOKEN-05',
  'unverified-id-token-signature': 'CEA-TOKEN-06',
  'unchecked-id-token-issuer': 'CEA-TOKEN-06',
  'unchecked-id-token-audience': 'CEA-TOKEN-06',
  'unsigned-id-token-accepted': 'CEA-TOKEN-06',
  'public-key-hmac-id-token-accepted': 'CEA-TOKEN-06',
  'session-on-access-denied': 'CEA-DENY-01',
  'session-on-failed-code-exchange': 'CEA-DENY-02',
  'retried-code-exchange': 'CEA-DENY-02',
  'session-beyond-expiry': 'CEA-SESSION-01',
  'unserialized-refresh': 'CEA-REFRESH-01',
  'reused-refresh-token': 'CEA-REFRESH-02',
  'session-kept-after-failed-refresh': 'CEA-REFRESH-03',
  // Without a PKCE challenge; run as a public client, which CEA provisions with the method S256 (#307).
  'public-client-without-pkce': 'CEA-SIGNIN-01',
  // Requires a CSRF token at the back-channel logout endpoint and rejects CEA's delivery with HTTP 400 (#307).
  'logout-endpoint-requires-csrf-token': 'CEA-LOGOUT-01',
  'unverified-logout-token': 'CEA-LOGOUT-02',
  // Each of the following skips exactly one validation of a logout token, still checking typ (#307).
  'unsigned-logout-token-accepted': 'CEA-LOGOUT-02',
  'public-key-hmac-logout-token-accepted': 'CEA-LOGOUT-02',
  'unchecked-logout-token-issuer': 'CEA-LOGOUT-02',
  'unchecked-logout-token-audience': 'CEA-LOGOUT-02',
  'expired-logout-token-accepted': 'CEA-LOGOUT-02',
  'logout-token-without-event-accepted': 'CEA-LOGOUT-02',
  'logout-token-with-nonce-accepted': 'CEA-LOGOUT-02',
  'logout-token-without-sid-and-sub-accepted': 'CEA-LOGOUT-02',
  'invalid-logout-boundary-accepted': 'CEA-LOGOUT-02',
  'logout-token-without-jti-accepted': 'CEA-LOGOUT-02',
  'unchecked-logout-token-type': 'CEA-LOGOUT-02',
  'logout-token-without-iat-accepted': 'CEA-LOGOUT-02',
  'logout-token-without-exp-accepted': 'CEA-LOGOUT-02',
  'future-logout-token-accepted': 'CEA-LOGOUT-02',
  'sid-only': 'CEA-LOGOUT-03',
  // Ignores the sid of a logout token and ends every session of its sub (#307).
  'sid-ignored': 'CEA-LOGOUT-03',
  'ignored-boundary': 'CEA-LOGOUT-04',
  'missing-version-kept': 'CEA-LOGOUT-04',
  // Acknowledges a logout token without boundary claims and ends no session (#307).
  'boundaryless-logout-ignored': 'CEA-LOGOUT-04',
  'no-replay-idempotence': 'CEA-LOGOUT-05',
  'acknowledged-before-applied': 'CEA-LOGOUT-06',
  'resurrection-race': 'CEA-LOGOUT-07',
} as const;
export type FixtureDefect = keyof typeof fixtureDefects;

/** How long a started sign-in of the fixture relying party can complete. */
export const fixtureSignInLifetimeSeconds = 3;

export const fixtureDirectory = fileURLToPath(new URL('.', import.meta.url));

/**
 * Conformance configuration of the fixture relying party listening on the
 * given port. As a public client it runs without a secret and back-channel logout.
 */
export const fixtureConfig = (port: number, clientType: ClientType = 'confidential'): ConformanceConfig => ({
  clientType,
  startCommand: `"${process.execPath}" --import tsx fixture-relying-party.ts`,
  baseUrl: `http://localhost:${port}`,
  paths: {
    readiness: '/ready',
    signIn: '/auth/login',
    callback: '/auth/callback',
    protectedResource: '/api/me',
    ...(clientType === 'confidential' ? { backChannelLogout: '/auth/backchannel-logout' } : {}),
  },
  environment: { issuer: 'CEA_ISSUER', clientId: 'CEA_CLIENT_ID', clientSecret: 'CEA_CLIENT_SECRET' },
  signInLifetimeSeconds: fixtureSignInLifetimeSeconds,
});
