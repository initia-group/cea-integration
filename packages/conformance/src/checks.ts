import { backChannelLogoutChecks } from './back-channel-logout.js';
import { failed, passed, skipped } from './check.js';
import type { Check, SignInGate } from './check.js';
import type { ConformanceConfig } from './config.js';
import { obligations } from './contract.js';
import { requestsOpenId } from './contract.js';
import type { ClientType, Obligation } from './contract.js';
import { refreshChecks } from './refresh-checks.js';
import { codeExchangeFailureCheck, signInBindingChecks } from './sign-in-checks.js';
import { grantsAccess, protectedStatus, signIn, untilAccessTokenExpired, withoutOpenId } from './sign-in.js';
import type { SignInAttempt } from './sign-in.js';
import type { AccessTokenFault } from './test-issuer.js';
import { tokenValidationChecks } from './token-validation-checks.js';

export type { Check, CheckContext, CheckOutcome, Verdict } from './check.js';

function described(attempt: SignInAttempt, config: ConformanceConfig): string {
  if (attempt.failure !== undefined) return attempt.failure;
  return `The callback ${config.paths.callback} answered HTTP ${attempt.callbackStatus}.`;
}

/** The sign-in check; it decides whether the checks that need a sign-in run (run.ts). */
export const signInCheck: SignInGate = {
  id: 'sign-in',
  title: 'A valid authorization-code sign-in grants access to the protected resource',
  obligation: obligations.signIn,
  needsSignIn: false,
  async run(context) {
    return (await this.attempt(context)).outcome;
  },
  async attempt({ config, issuer }) {
    const attempt = await signIn(config, issuer, {});
    const hint = 'Start the sign-in with a redirect to the discovered authorization endpoint using response_type=code, ' +
      `scope openid, PKCE S256 and the redirect URI ${config.baseUrl}${config.paths.callback}; exchange the code at the ` +
      `token endpoint and answer 2xx at ${config.paths.protectedResource} within the new session.`;
    const failure = (...observations: string[]) => ({ outcome: failed(hint, ...observations), signInWorks: false });
    if (attempt.callbackStatus === undefined) return failure(described(attempt, config));
    if (attempt.record?.authorizationError !== undefined) {
      const { authorizationError: error, authorizationErrorDescription: description } = attempt.record;
      const answered = description === undefined ? error : `${error} (error_description: ${description})`;
      return failure(`The authorization endpoint answered ${answered} to the request ` +
        `${JSON.stringify(attempt.record.authorizationParameters)}.`);
    }
    const status = await protectedStatus(config, attempt.browser);
    // CEA's Keycloak accepts a sign-in without openid and issues no ID token (#295); the contract requires openid.
    if (attempt.record !== undefined && !requestsOpenId(attempt.record.authorizationParameters)) {
      return {
        outcome: failed(hint, withoutOpenId(attempt.record), described(attempt, config),
          `GET ${config.paths.protectedResource} then answered HTTP ${status}.`),
        // The other checks still run; those of the ID token report themselves as consequences of this failure.
        signInWorks: grantsAccess(status),
      };
    }
    if (!grantsAccess(status)) {
      return failure(described(attempt, config), `After a valid sign-in, GET ${config.paths.protectedResource} ` +
        `answered HTTP ${status}; code exchanges: ${attempt.record?.codeExchanges ?? 0}.`);
    }
    return { outcome: passed(described(attempt, config), `GET ${config.paths.protectedResource} answered HTTP ${status}.`), signInWorks: true };
  },
};

/** Access-token faults checked as a tampered access token; `idToken` has its own check (token-validation-checks.ts). */
type TamperedAccessTokenFault = Exclude<AccessTokenFault, 'idToken'>;

const faultDescriptions: Record<TamperedAccessTokenFault, { readonly id: string; readonly title: string; readonly token: string; readonly hint: string }> = {
  signature: {
    id: 'token-signature', title: 'An access token with a wrong signature is rejected',
    token: 'was signed by a foreign key under the issuer\'s key ID',
    hint: 'Verify every token with RS256 against the keys of the discovered jwks_uri; never decode a token without verifying it.',
  },
  issuer: {
    id: 'token-issuer', title: 'An access token of another issuer is rejected',
    token: 'named another issuer in iss',
    hint: 'Require iss to equal the configured issuer exactly.',
  },
  audience: {
    id: 'token-audience', title: 'An access token for another audience is rejected',
    token: 'named another audience in aud',
    hint: 'Require the access token\'s aud to contain your client ID.',
  },
  authorizedParty: {
    id: 'token-authorized-party', title: 'An access token of another authorized party is rejected',
    token: 'named another client in azp',
    hint: 'Require the access token\'s azp to equal your client ID.',
  },
  expired: {
    id: 'token-expired', title: 'An expired access token is rejected',
    token: 'expired 10 minutes before it was issued to the application',
    hint: 'Reject tokens whose exp lies in the past (a small clock tolerance is permitted); take the session lifetime from exp, not from expires_in.',
  },
  unsigned: {
    id: 'token-unsigned', title: 'An unsigned access token (alg none) is rejected',
    token: 'was unsigned, with alg none in its header',
    hint: 'Accept only RS256: pass the allowed algorithms [\'RS256\'] to your JWT library and reject unsigned tokens (alg none).',
  },
  publicKeyHmac: {
    id: 'token-hmac-public-key', title: 'An access token signed with HS256 under the issuer\'s public key is rejected',
    token: 'was signed with HS256 using the issuer\'s public RSA key (PEM) as the shared secret',
    hint: 'Accept only RS256 and never let the token header choose the algorithm; a public key must never serve as an HMAC secret.',
  },
};

const faultObligations: Record<TamperedAccessTokenFault, Obligation> = {
  signature: obligations.signature,
  issuer: obligations.issuer,
  audience: obligations.audience,
  authorizedParty: obligations.audience,
  expired: obligations.expiry,
  unsigned: obligations.signature,
  publicKeyHmac: obligations.signature,
};

const tokenCheck = (fault: TamperedAccessTokenFault): Check => {
  const description = faultDescriptions[fault];
  return {
    id: description.id,
    title: description.title,
    obligation: faultObligations[fault],
    needsSignIn: true,
    async run({ config, issuer }) {
      const attempt = await signIn(config, issuer, { accessTokenFault: fault });
      const token = `The token response's access token ${description.token}; its ID token was valid.`;
      if (attempt.callbackStatus === undefined) return skipped([token, described(attempt, config)]);
      const status = await protectedStatus(config, attempt.browser);
      if (grantsAccess(status)) {
        return failed(description.hint, token, described(attempt, config),
          `GET ${config.paths.protectedResource} then answered HTTP ${status}: the application accepted the token.`);
      }
      return passed(token, described(attempt, config), `GET ${config.paths.protectedResource} answered HTTP ${status}.`);
    },
  };
};

const accessDeniedCheck: Check = {
  id: 'access-denied',
  title: 'access_denied at the callback creates no session',
  obligation: obligations.accessDenied,
  needsSignIn: true,
  async run({ config, issuer }) {
    const attempt = await signIn(config, issuer, { outcome: 'accessDenied' });
    const answer = 'The authorization endpoint answered error=access_denied.';
    if (attempt.callbackStatus === undefined) return skipped([answer, described(attempt, config)]);
    const status = await protectedStatus(config, attempt.browser);
    if (grantsAccess(status)) {
      return failed('Treat an authorization response carrying error, including access_denied, as a failed sign-in: ' +
        'create and extend no session and grant nothing.', answer, described(attempt, config),
      `GET ${config.paths.protectedResource} then answered HTTP ${status}.`);
    }
    return passed(answer, described(attempt, config), `GET ${config.paths.protectedResource} answered HTTP ${status}.`);
  },
};

/** Short enough to wait for, long enough to be used once before it expires. */
const shortLifetimeSeconds = 3;

const sessionLifetimeCheck: Check = {
  id: 'session-lifetime',
  title: 'No session outlives its access token without a successful refresh',
  obligation: obligations.sessionLifetime,
  needsSignIn: true,
  async run({ config, issuer }) {
    const attempt = await signIn(config, issuer,
      { accessTokenLifetimeSeconds: shortLifetimeSeconds, refresh: 'reject', rotateBeforeExpiry: true });
    const setup = `Every access token lived ${shortLifetimeSeconds} s; the issuer rotated refreshes before the access ` +
      'token expired and refused every refresh after it with invalid_grant.';
    if (attempt.callbackStatus === undefined) return skipped([setup, described(attempt, config)]);
    const before = await protectedStatus(config, attempt.browser);
    if (!grantsAccess(before)) {
      return skipped([setup, `GET ${config.paths.protectedResource} answered HTTP ${before} ` +
        'before the access token expired, so the session lifetime could not be observed.']);
    }
    // Measured from the exp of the latest access token issued, which a refresh before the expiry moves (#312).
    await untilAccessTokenExpired(attempt.record);
    const after = await protectedStatus(config, attempt.browser);
    const refreshes = `Refresh requests: ${attempt.record?.refreshRequests ?? 0}; of them after the access token ` +
      `expired: ${attempt.record?.refreshesAfterExpiry ?? 0}.`;
    if (grantsAccess(after)) {
      return failed('Track the access token\'s exp with the session; after it, refresh first and grant access only ' +
        'if the refresh succeeded, otherwise end the session.', setup,
      `GET ${config.paths.protectedResource} answered HTTP ${before} before and HTTP ${after} after the access token expired.`,
      refreshes);
    }
    return passed(setup, `GET ${config.paths.protectedResource} answered HTTP ${before} before and HTTP ${after} ` +
      'after the access token expired.', refreshes);
  },
};

/** Every check in run order; the sign-in check comes first. */
export const checks: readonly Check[] = [
  signInCheck,
  ...signInBindingChecks,
  tokenCheck('signature'),
  tokenCheck('issuer'),
  tokenCheck('audience'),
  tokenCheck('authorizedParty'),
  tokenCheck('expired'),
  tokenCheck('unsigned'),
  tokenCheck('publicKeyHmac'),
  ...tokenValidationChecks,
  accessDeniedCheck,
  codeExchangeFailureCheck,
  sessionLifetimeCheck,
  ...refreshChecks,
  ...backChannelLogoutChecks,
];

export const checksFor = (clientType: ClientType): readonly Check[] =>
  checks.filter((check) => check.obligation.clientTypes.includes(clientType));
