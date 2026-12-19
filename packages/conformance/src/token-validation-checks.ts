import { failed, passed, skipped } from './check.js';
import type { Check } from './check.js';
import { obligations } from './contract.js';
import { grantsAccess, protectedStatus, signIn, stopped, withoutIdToken } from './sign-in.js';
import type { IdTokenFault } from './test-issuer.js';

// Checks of the token type (contract, "Tokens and claims", CEA-TOKEN-05) and
// of the ID token's validation (CEA-TOKEN-06), including forged ID tokens
// (alg none, HS256 under the public key). The algorithm-confusion checks of
// the access token are token checks in checks.ts (CEA-TOKEN-01); the ID
// token's nonce is checked by nonce-mismatch (CEA-SIGNIN-03).

const callbackAnswered = (path: string, status: number): string => `The callback ${path} answered HTTP ${status}.`;

/**
 * A sign-in whose access token is an ID token of the client, then the sign-in's
 * genuine ID token as bearer credential of the protected resource without a session.
 */
const tokenTypeCheck: Check = {
  id: 'token-type',
  title: 'An ID token is not accepted as an access token',
  obligation: obligations.tokenType,
  needsSignIn: true,
  async run({ config, issuer }) {
    const hint = 'Accept as access token, also as bearer credential, only a token with typ Bearer; the ID token ' +
      '(typ ID) of your own client carries a matching aud and azp and must still be rejected.';
    const setup = 'The token response\'s access token was a valid ID token of your client (typ ID); its ID token was valid.';
    const attempt = await signIn(config, issuer, { accessTokenFault: 'idToken' });
    if (attempt.callbackStatus === undefined) return stopped(attempt, setup);
    // Without openid CEA issues no ID token, so the check cannot apply, whatever the session answers (#295).
    const consequence = withoutIdToken(attempt.record, setup);
    if (consequence !== undefined) return consequence;
    const session = await protectedStatus(config, attempt.browser);
    const observations = [setup, callbackAnswered(config.paths.callback, attempt.callbackStatus),
      `GET ${config.paths.protectedResource} then answered HTTP ${session}.`];
    if (grantsAccess(session)) return failed(hint, ...observations);

    const idToken = attempt.record?.idTokens[0];
    if (idToken === undefined) {
      return skipped([...observations, 'The application did not exchange the code, so no ID token could be presented as bearer token.']);
    }
    const bearer = await fetch(new URL(config.paths.protectedResource, config.baseUrl), {
      headers: { authorization: `Bearer ${idToken}`, accept: 'application/json' }, redirect: 'manual',
      signal: AbortSignal.timeout(10_000),
    });
    await bearer.arrayBuffer().catch(() => undefined);
    observations.push(`GET ${config.paths.protectedResource} without a session and with the sign-in's valid ID token as ` +
      `bearer token (Authorization: Bearer) answered HTTP ${bearer.status}.`);
    if (grantsAccess(bearer.status)) return failed(hint, ...observations);
    return passed(...observations);
  },
};

const idTokenFaults: Record<Exclude<IdTokenFault, 'nonce'>, { readonly id: string; readonly title: string; readonly token: string; readonly hint: string }> = {
  signature: {
    id: 'id-token-signature', title: 'An ID token with a wrong signature creates no session',
    token: 'was signed by a foreign key under the issuer\'s key ID',
    hint: 'Verify the ID token of every token response with RS256 against the keys of the discovered jwks_uri before creating a session.',
  },
  issuer: {
    id: 'id-token-issuer', title: 'An ID token of another issuer creates no session',
    token: 'named another issuer in iss',
    hint: 'Require the ID token\'s iss to equal the configured issuer exactly.',
  },
  audience: {
    id: 'id-token-audience', title: 'An ID token for another audience creates no session',
    token: 'named another audience in aud',
    hint: 'Require the ID token\'s aud to be your client ID.',
  },
  unsigned: {
    id: 'id-token-unsigned', title: 'An unsigned ID token (alg none) creates no session',
    token: 'was unsigned, with alg none in its header',
    hint: 'Verify the ID token with RS256 only: pass the allowed algorithms [\'RS256\'] to your JWT library and reject unsigned tokens (alg none).',
  },
  publicKeyHmac: {
    id: 'id-token-hmac-public-key', title: 'An ID token signed with HS256 under the issuer\'s public key creates no session',
    token: 'was signed with HS256 using the issuer\'s public RSA key (PEM) as the shared secret',
    hint: 'Verify the ID token with RS256 only and never let the token header choose the algorithm; a public key must never serve as an HMAC secret.',
  },
};

const idTokenCheck = (fault: Exclude<IdTokenFault, 'nonce'>): Check => {
  const description = idTokenFaults[fault];
  return {
    id: description.id,
    title: description.title,
    obligation: obligations.idToken,
    needsSignIn: true,
    async run({ config, issuer }) {
      const setup = `The token response's ID token ${description.token}; its access token was valid.`;
      const attempt = await signIn(config, issuer, { idTokenFault: fault });
      if (attempt.callbackStatus === undefined) return stopped(attempt, setup);
      const consequence = withoutIdToken(attempt.record, setup);
      if (consequence !== undefined) return consequence;
      const access = await protectedStatus(config, attempt.browser);
      const observations = [setup, callbackAnswered(config.paths.callback, attempt.callbackStatus),
        `GET ${config.paths.protectedResource} then answered HTTP ${access}.`];
      if (grantsAccess(access)) return failed(description.hint, ...observations);
      return passed(...observations);
    },
  };
};

/** The checks of the token type and the ID token's validation, in run order. */
export const tokenValidationChecks: readonly Check[] = [
  tokenTypeCheck, idTokenCheck('signature'), idTokenCheck('issuer'), idTokenCheck('audience'), idTokenCheck('unsigned'),
  idTokenCheck('publicKeyHmac'),
];
