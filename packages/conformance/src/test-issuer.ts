import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { requestsOpenId } from './contract.js';
import type { ClientType } from './contract.js';
import { accessTokenHash, forgeJwt, generateEncryptionJwk, generateSigningKey, signJwt, signSecretJwt } from './signing.js';
import type { JwtClaims, SecretKey, SigningKey } from './signing.js';

export const versionKinds = ['access', 'availability', 'account'] as const;
export type VersionKind = (typeof versionKinds)[number];

/**
 * A deliberate defect of an issued access token; the ID token stays valid.
 * `unsigned`: `alg: none`; `publicKeyHmac`: HS256 with the issuer's public key
 * as secret; `idToken`: an ID token of the client (`typ` `ID`) in place of the access token.
 */
export type AccessTokenFault = 'signature' | 'issuer' | 'audience' | 'authorizedParty' | 'expired' | 'unsigned' |
  'publicKeyHmac' | 'idToken';

/**
 * A deliberate defect of an issued ID token; the access token stays valid.
 * `nonce`: another sign-in's nonce; `signature`: a foreign key under the
 * issuer's key ID; `issuer`, `audience`: another issuer or audience;
 * `unsigned`, `publicKeyHmac`: forged as the access-token faults of the same name.
 */
export type IdTokenFault = 'nonce' | 'signature' | 'issuer' | 'audience' | 'unsigned' | 'publicKeyHmac';

/** How the test issuer answers one sign-in and the refreshes of its token sets. */
export interface AuthorizationPlan {
  /** `consent` issues a code; `accessDenied` answers `error=access_denied` as CEA does on a denial. */
  readonly outcome?: 'consent' | 'accessDenied';
  readonly accessTokenFault?: AccessTokenFault;
  readonly idTokenFault?: IdTokenFault;
  /**
   * `issue` answers the code exchange with a token set; `reject` answers
   * `invalid_grant` as CEA does when it denies access or the user's CEA
   * versions changed between the browser step and the code exchange.
   */
  readonly codeExchange?: 'issue' | 'reject';
  /** Lifetime of every access token of this sign-in; defaults to 300 seconds as on the production pilot. */
  readonly accessTokenLifetimeSeconds?: number;
  /**
   * `rotate` issues a new token set and refresh token; `reject` answers
   * `invalid_grant` as CEA does when it denies the refresh; `unavailableOnce`
   * answers the first refresh with HTTP 503 before the refresh token is
   * checked (as the proxy does while Keycloak is unreachable) and rotates after.
   */
  readonly refresh?: 'rotate' | 'reject' | 'unavailableOnce';
  /**
   * Rotates every refresh presented before the sign-in's latest access token
   * expired, so that `refresh` decides only the refreshes after the expiry and
   * `unavailableOnce` answers the first of those: the contract does not
   * restrict when an application refreshes (product decision of 2026-12-18, #312).
   */
  readonly rotateBeforeExpiry?: boolean;
  /** Delay before each refresh response, so that concurrent refreshes overlap; the grant is decided on arrival. */
  readonly refreshLatencyMs?: number;
  /** CEA version claims of the sign-in's tokens; a kind left out is missing from them. */
  readonly versions?: Readonly<Partial<Record<VersionKind, number>>>;
  readonly subject?: string;
  /** Central session (`sid`) to sign in to, for example to restore access within it; a new one by default. */
  readonly sessionId?: string;
  /**
   * Runs before the token endpoint answers a code exchange or refresh of this
   * sign-in; the answer waits for the returned promise, so that a check can
   * act while the application's grant is in flight.
   */
  readonly beforeTokenResponse?: (grant: 'authorization_code' | 'refresh_token', signIn: SignInRecord) => Promise<void>;
}

/** A deliberate defect of a logout token that the contract (CEA-LOGOUT-02) makes invalid. */
export const logoutTokenFaults = [
  'signature', 'issuer', 'audience', 'expired', 'missingEvent', 'nonce', 'missingSessionAndSubject', 'invalidBoundary',
  'missingTokenId', 'type', 'missingIssuedAt', 'missingExpiry', 'futureIssuedAt', 'unsigned', 'publicKeyHmac',
] as const;
export type LogoutTokenFault = (typeof logoutTokenFaults)[number];

/**
 * A back-channel logout token as CEA sends it. Invalidation logout tokens of
 * the CEA extension carry exactly one boundary; Keycloak's regular logout
 * tokens carry none.
 */
export interface LogoutTokenRequest {
  readonly subject: string;
  /** Central session; left out, the token addresses by `sub` only. */
  readonly sessionId?: string;
  readonly boundary?: { readonly kind: VersionKind; readonly version: number };
  readonly fault?: LogoutTokenFault;
}

/** The outcome of one back-channel logout delivery. */
export interface LogoutDelivery {
  /** HTTP 200 or 204 within the deadline, as CEA counts an acknowledgement. */
  readonly acknowledged: boolean;
  readonly status: number | undefined;
  /** Why no answer arrived within the deadline. */
  readonly failure?: string;
}

/** What the issuer observed for one authorization request and the grants that followed it. */
export interface SignInRecord {
  readonly plan: AuthorizationPlan;
  readonly subject: string;
  /** Central session ID (`sid`) of the sign-in. */
  readonly sessionId: string;
  readonly authorizationParameters: Readonly<Record<string, string>>;
  /** Error answered at the authorization endpoint instead of a code, if any. */
  authorizationError?: string;
  /** The `error_description` answered with `authorizationError`, if any. */
  authorizationErrorDescription?: string;
  /** Code exchanges presenting this sign-in's code, including rejected and repeated ones. */
  codeExchanges: number;
  /** Refresh grants presented with a refresh token of this sign-in, including rejected ones. */
  refreshRequests: number;
  /** Refresh grants that presented an already used refresh token. */
  reusedRefreshTokens: number;
  /** Refresh grants presented when the sign-in's latest access token had expired, including rejected ones (#312). */
  refreshesAfterExpiry: number;
  /** Refresh grants presented while another refresh grant of the sign-in was still unanswered (#312). */
  overlappingRefreshes: number;
  /** `exp` (seconds since the epoch) of every access token issued to the sign-in, in order; the last one is current (#312). */
  readonly accessTokenExpiries: number[];
  /** ID tokens issued, in order. */
  readonly idTokens: string[];
  /** Refresh tokens issued, in order; the last one is current. */
  readonly refreshTokens: string[];
  /** Keycloak's `reuse_id` of the sign-in's refresh tokens. */
  readonly refreshFamily: string;
  /**
   * Whether the refresh session (Keycloak's client session) ended because a
   * used refresh token was presented again; every later refresh of the sign-in fails.
   */
  refreshSessionEnded: boolean;
}

export interface TestIssuerOptions {
  readonly clientId: string;
  readonly clientType: ClientType;
  /** Required for confidential clients. */
  readonly clientSecret?: string;
  /** The single registered redirect URI. */
  readonly redirectUri: string;
}

/**
 * An in-process OpenID Connect provider reproducing the public behavior of
 * CEA's Keycloak: discovery, key set, authorization code with PKCE, token and
 * refresh with rotation, and the CEA version claims. Its key is generated per
 * run. Paths follow Keycloak (`/realms/<realm>/protocol/openid-connect/...`).
 */
export interface TestIssuer {
  readonly issuer: string;
  readonly clientId: string;
  readonly signingKey: SigningKey;
  /** Plans the next accepted authorization request, replacing an unused plan; unplanned requests consent with valid tokens. */
  planAuthorization(plan: AuthorizationPlan): void;
  /** Every authorization request, oldest first. */
  readonly signIns: readonly SignInRecord[];
  /** Signs claims with the issuer's key, as Keycloak signs its tokens. */
  sign(claims: JwtClaims, options?: { readonly type?: string }): string;
  /** A signed logout token with a fresh `jti`, shaped like CEA's. */
  logoutToken(request: LogoutTokenRequest): string;
  /**
   * Delivers a logout token as CEA does: form-encoded `POST` without cookies,
   * no redirects followed, 2 seconds for the answer.
   */
  deliverLogoutToken(url: string, logoutToken: string): Promise<LogoutDelivery>;
  close(): Promise<void>;
}

const realm = 'cea-conformance';
const codeLifetimeSeconds = 60;
const defaultAccessTokenLifetimeSeconds = 300;
const refreshLifetimeSeconds = 1_800;
/** CEA extension, LogoutTokenSender: logout tokens live 120 seconds. */
const logoutTokenLifetimeSeconds = 120;
const logoutDeadlineMs = 2_000;
const backChannelLogoutEvent = 'http://schemas.openid.net/event/backchannel-logout';
/** Expired and future-dated faults lie far outside any small clock tolerance (contract CEA-TOKEN-04, CEA-LOGOUT-02). */
const expiredBySeconds = 600;
const foreignAudience = 'cea-conformance-foreign-client';
/**
 * Claims Keycloak adds for CEA's realm defaults (scopes acr, roles,
 * web-origins), as the drift guard (drift-guard.keycloak.test.ts) observes
 * them: the account client in the access token's audience, the default roles
 * and the authentication context class.
 */
const accountAudience = 'account';
const authenticationContext = '1';
const defaultRoles = {
  realm_access: { roles: ['offline_access', 'default-roles-cea', 'uma_authorization'] },
  resource_access: { account: { roles: ['manage-account', 'manage-account-links', 'view-profile'] } },
};
const refreshScope = 'email web-origins roles profile basic acr';
/**
 * Client scopes Keycloak assigns to clients CEA provisions, observed on
 * 2026-12-17 (#295, #298): the default ones, of which only `email` and
 * `profile` appear in a token's scope, and the optional ones, which appear
 * when requested, except `organization`: CEA's realm has organizations
 * disabled, so Keycloak accepts the scope but grants nothing for it. The
 * realm's `offline_access` is not assigned and therefore refused.
 */
const defaultClientScopes = new Set(['basic', 'acr', 'web-origins', 'roles', 'profile', 'email']);
const optionalClientScopes = new Set(['address', 'phone', 'organization', 'microprofile-jwt']);
/** Optional scopes Keycloak accepts in CEA's realm but grants nothing for. */
const acceptedNotGrantedScopes: ReadonlySet<string> = new Set(['organization']);
const grantedOptionalScopes: ReadonlySet<string> =
  new Set([...optionalClientScopes].filter((scope) => !acceptedNotGrantedScopes.has(scope)));
const defaultVersions: Readonly<Partial<Record<VersionKind, number>>> = { access: 1, availability: 1, account: 1 };

/**
 * Checks the scope of an authorization request as Keycloak does, with or
 * without `openid` (#295, #298): every space-separated value, including an
 * empty one, must be `openid` or name a scope of the client, compared
 * case-sensitively; a missing scope parameter grants the default scopes.
 * Returns the error description, if any.
 */
function checkScope(scope: string | undefined): string | undefined {
  if (scope === undefined) return undefined;
  const known = (value: string): boolean =>
    value === 'openid' || defaultClientScopes.has(value) || optionalClientScopes.has(value);
  return scope.split(' ').every(known) ? undefined : `Invalid scopes: ${scope}`;
}

const requestedScopes = (parameters: Readonly<Record<string, string>>): ReadonlySet<string> =>
  new Set((parameters['scope'] ?? '').split(' '));

/** The scopes a token response grants: `openid` if requested, `email` and `profile`, and the requested optional scopes. */
function grantedScope(parameters: Readonly<Record<string, string>>): string {
  return [...(requestsOpenId(parameters) ? ['openid'] : []), 'email', 'profile',
    ...[...requestedScopes(parameters)].filter((value) => grantedOptionalScopes.has(value))].join(' ');
}

const seconds = (): number => Math.floor(Date.now() / 1_000);
const opaque = (): string => randomBytes(32).toString('base64url');

/** A PKCE challenge of an authorization request. */
interface Challenge {
  readonly value: string;
  readonly method: 'plain' | 'S256';
}

/** Keycloak's format of code challenges and verifiers (RFC 7636): 43 to 128 unreserved characters. */
const pkceFormat = /^[A-Za-z0-9\-._~]{43,128}$/;

/**
 * Checks the PKCE parameters of an authorization request as CEA's Keycloak
 * does (AuthorizationEndpointChecker.checkPKCEParams), observed on 2026-12-17
 * (#288). CEA provisions public clients with the PKCE method S256, which they
 * must then use; confidential clients have no method configured, so PKCE is
 * optional for them and a challenge without method counts as `plain`. Returns
 * the error description, or the challenge (absent without PKCE).
 */
function checkPkce(
  clientType: ClientType, challenge: string | undefined, method: string | undefined,
): { readonly error: string } | { readonly challenge: Challenge | undefined } {
  if (clientType === 'public') {
    if (method === undefined) return { error: 'Missing parameter: code_challenge_method' };
    if (method !== 'S256') return { error: 'Invalid parameter: code challenge method is not matching the configured one' };
    if (challenge === undefined) return { error: 'Missing parameter: code_challenge' };
  } else {
    if (method !== undefined && challenge === undefined) return { error: 'Missing parameter: code_challenge' };
    if (challenge === undefined) return { challenge: undefined };
    if (method !== undefined && method !== 'plain' && method !== 'S256') return { error: 'Invalid parameter: code_challenge_method' };
  }
  if (!pkceFormat.test(challenge)) return { error: 'Invalid parameter: code_challenge' };
  return { challenge: { value: challenge, method: method === 'S256' ? 'S256' : 'plain' } };
}

/** Checks a code verifier as Keycloak's token endpoint does; returns the error description, if any. */
function verifyPkce(challenge: Challenge | undefined, verifier: string | null): string | undefined {
  if (challenge === undefined) {
    return verifier === null ? undefined : 'PKCE code verifier specified but challenge not present in authorization';
  }
  if (verifier === null) return 'PKCE code verifier not specified';
  if (!pkceFormat.test(verifier)) return 'PKCE verification failed: Invalid code verifier';
  const derived = challenge.method === 'S256' ? createHash('sha256').update(verifier).digest('base64url') : verifier;
  return derived === challenge.value ? undefined : 'PKCE verification failed: Code mismatch';
}

interface Code {
  readonly signIn: SignInRecord;
  readonly nonce: string | undefined;
  readonly challenge: Challenge | undefined;
  readonly redirectUri: string;
  readonly expiresAt: number;
}

async function readForm(request: IncomingMessage): Promise<URLSearchParams> {
  let body = '';
  for await (const chunk of request) {
    body += String(chunk);
    if (body.length > 65_536) throw new Error('Request body too large');
  }
  return new URLSearchParams(body);
}

function json(response: ServerResponse, status: number, body: unknown): void {
  response.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' }).end(JSON.stringify(body));
}

function equalSecret(provided: string, expected: string): boolean {
  const a = createHash('sha256').update(provided).digest();
  const b = createHash('sha256').update(expected).digest();
  return timingSafeEqual(a, b);
}

const escapeHtml = (value: string): string =>
  value.replace(/[&<>"']/g, (character) => `&#${character.charCodeAt(0)};`);

/** The page of the response mode `form_post`: a form that posts the authorization response to the redirect URI on load, as Keycloak's does. */
function formPostPage(redirectUri: string, values: URLSearchParams): string {
  const inputs = [...values].map(([name, value]) => `<input type="hidden" name="${escapeHtml(name)}" value="${escapeHtml(value)}">`).join('');
  return `<!DOCTYPE html><html><head><title>OIDC Form_Post Response</title></head><body onload="document.forms[0].submit()">` +
    `<form method="post" action="${escapeHtml(redirectUri)}">${inputs}<noscript><input type="submit" value="Continue"></noscript></form></body></html>`;
}

export async function createTestIssuer(options: TestIssuerOptions): Promise<TestIssuer> {
  if (options.clientType === 'confidential' && !options.clientSecret) {
    throw new Error('A confidential test client needs a client secret.');
  }
  const signingKey = generateSigningKey();
  const foreignKey = generateSigningKey(signingKey.kid);
  /**
   * The key set has the shape of Keycloak's with the realm's default key
   * providers (drift guard, #316): an RSA-OAEP encryption key listed before the
   * RS256 signing key, so that an application that takes the first key instead
   * of the one its token names fails here as it would in production.
   */
  const keySet = { keys: [generateEncryptionJwk(), signingKey.publicJwk] };
  const refreshKey: SecretKey = { kid: randomUUID(), secret: randomBytes(64) };
  let nextPlan: AuthorizationPlan | undefined;
  const signIns: SignInRecord[] = [];
  const codes = new Map<string, Code>();
  /** Exchanged codes → their sign-in, so that a repeated exchange is recorded. */
  const usedCodes = new Map<string, SignInRecord>();
  /** Every issued refresh token → its sign-in and whether it was presented already. */
  const refreshTokens = new Map<string, { readonly signIn: SignInRecord; used: boolean }>();
  /** Per sign-in, the refresh token presented last (Keycloak: the client session's current refresh token). */
  const lastPresented = new Map<SignInRecord, string>();
  /** Per sign-in, the refresh grants not yet answered. */
  const refreshesInFlight = new Map<SignInRecord, number>();
  let issuer = '';
  const endpoint = (path: string): string => `${issuer}/protocol/openid-connect/${path}`;

  function tokenSet(signIn: SignInRecord, nonce?: string): Record<string, unknown> {
    const { plan } = signIn;
    const fault = plan.accessTokenFault;
    const now = seconds();
    const lifetime = plan.accessTokenLifetimeSeconds ?? defaultAccessTokenLifetimeSeconds;
    const versions = plan.versions ?? defaultVersions;
    const versionClaims = Object.fromEntries(versionKinds.filter((kind) => versions[kind] !== undefined)
      .map((kind) => [`cea_${kind}_version`, versions[kind]]));
    const profile = {
      email_verified: true, name: 'Conformance User', preferred_username: 'conformance@example.test',
      given_name: 'Conformance', family_name: 'User', email: 'conformance@example.test',
    };
    // The optional client scope microprofile-jwt maps the username to `upn` and the realm roles to `groups` (#298).
    const microprofileJwt = requestedScopes(signIn.authorizationParameters).has('microprofile-jwt')
      ? { upn: profile.preferred_username, groups: defaultRoles.realm_access.roles } : {};
    const { clientId } = options;
    const issuedAt = fault === 'expired' ? now - expiredBySeconds - lifetime : now;
    // Keycloak sends web origins of public clients; CEA registers the redirect URI's origin.
    const allowedOrigins = options.clientType === 'public' ? { 'allowed-origins': [new URL(options.redirectUri).origin] } : {};
    const foreignIssuer = `${new URL(issuer).origin}/realms/${realm}-foreign`;
    const idFault = plan.idTokenFault;
    const idClaims = {
      exp: now + lifetime, iat: now, auth_time: now, jti: randomUUID(),
      iss: idFault === 'issuer' ? foreignIssuer : issuer, aud: idFault === 'audience' ? foreignAudience : clientId,
      sub: signIn.subject, typ: 'ID', azp: clientId,
      ...(idFault === 'nonce' ? { nonce: opaque() } : nonce === undefined ? {} : { nonce }),
      sid: signIn.sessionId, acr: authenticationContext, ...profile, ...microprofileJwt, ...versionClaims,
    };
    signIn.accessTokenExpiries.push(issuedAt + lifetime);
    const accessClaims = {
      exp: issuedAt + lifetime, iat: issuedAt, auth_time: issuedAt, jti: randomUUID(),
      iss: fault === 'issuer' ? foreignIssuer : issuer,
      aud: [fault === 'audience' ? foreignAudience : clientId, accountAudience],
      sub: signIn.subject, typ: 'Bearer',
      azp: fault === 'authorizedParty' ? foreignAudience : clientId,
      sid: signIn.sessionId, acr: authenticationContext, ...allowedOrigins, ...defaultRoles,
      scope: grantedScope(signIn.authorizationParameters), ...profile, ...microprofileJwt, ...versionClaims,
    };
    const accessToken = fault === 'unsigned' || fault === 'publicKeyHmac' ? forgeJwt(accessClaims, signingKey, fault)
      // An ID token of the same client, valid in every other respect, in place of the access token (CEA-TOKEN-05).
      : fault === 'idToken' ? signJwt({ ...idClaims, jti: randomUUID() }, signingKey)
        : signJwt(accessClaims, signingKey, fault === 'signature' ? { signWith: foreignKey.privateKey } : {});
    const openId = requestsOpenId(signIn.authorizationParameters);
    const idTokenClaims = { ...idClaims, at_hash: accessTokenHash(accessToken) };
    const idToken = !openId ? undefined
      : idFault === 'unsigned' || idFault === 'publicKeyHmac' ? forgeJwt(idTokenClaims, signingKey, idFault)
        : signJwt(idTokenClaims, signingKey, idFault === 'signature' ? { signWith: foreignKey.privateKey } : {});
    if (idToken !== undefined) signIn.idTokens.push(idToken);
    // Keycloak's refresh tokens are HS512 JWTs under a key only it knows; relying parties treat them as opaque.
    const refreshToken = signSecretJwt({
      exp: now + refreshLifetimeSeconds, iat: now, jti: randomUUID(), iss: issuer, aud: issuer, sub: signIn.subject,
      typ: 'Refresh', azp: clientId, sid: signIn.sessionId, scope: `${openId ? 'openid ' : ''}${refreshScope}`, aud_x: [clientId, accountAudience],
      prov: 'default', reuse_id: signIn.refreshFamily, ...versionClaims,
    }, refreshKey);
    refreshTokens.set(refreshToken, { signIn, used: false });
    signIn.refreshTokens.push(refreshToken);
    return {
      access_token: accessToken, expires_in: lifetime, refresh_expires_in: refreshLifetimeSeconds,
      refresh_token: refreshToken, token_type: 'Bearer', ...(idToken === undefined ? {} : { id_token: idToken }),
      'not-before-policy': 0, session_state: signIn.sessionId, scope: grantedScope(signIn.authorizationParameters),
    };
  }

  function authorize(url: URL, response: ServerResponse): void {
    const parameters = Object.fromEntries(url.searchParams);
    if (parameters['client_id'] !== options.clientId) {
      response.writeHead(400, { 'content-type': 'text/plain' }).end('Client not found.');
      return;
    }
    if (parameters['redirect_uri'] !== options.redirectUri) {
      response.writeHead(400, { 'content-type': 'text/plain' }).end('Invalid parameter: redirect_uri');
      return;
    }
    const plan = nextPlan ?? {};
    nextPlan = undefined;
    const signIn: SignInRecord = {
      plan, subject: plan.subject ?? 'conformance-subject', sessionId: plan.sessionId ?? randomUUID(),
      authorizationParameters: parameters, codeExchanges: 0, refreshRequests: 0, reusedRefreshTokens: 0,
      refreshesAfterExpiry: 0, overlappingRefreshes: 0, accessTokenExpiries: [], idTokens: [], refreshTokens: [], refreshFamily: randomUUID(), refreshSessionEnded: false,
    };
    signIns.push(signIn);
    // Response modes `query` and `form_post` (product decision of 2026-12-17,
    // #294); any other mode, including `fragment` and the JWT-secured modes
    // Keycloak also offers, is refused as Keycloak refuses an unknown one:
    // `invalid_request` in the query of the redirect.
    const mode = parameters['response_mode'] ?? 'query';
    const formPost = mode === 'form_post';
    const answer = (result: Record<string, string>): void => {
      const values = new URLSearchParams(result);
      if (parameters['state'] !== undefined) values.set('state', parameters['state']);
      values.set('iss', issuer);
      if (formPost) {
        response.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' }).end(formPostPage(options.redirectUri, values));
        return;
      }
      const redirect = new URL(options.redirectUri);
      for (const [name, value] of values) redirect.searchParams.set(name, value);
      response.writeHead(302, { location: redirect.href }).end();
    };
    const fail = (error: string, description?: string): void => {
      signIn.authorizationError = error;
      if (description !== undefined) signIn.authorizationErrorDescription = description;
      answer({ error, ...(description === undefined ? {} : { error_description: description }) });
    };
    if (mode !== 'query' && !formPost) return fail('invalid_request', 'Invalid parameter: response_mode');
    if (parameters['response_type'] !== 'code') return fail('unauthorized_client');
    // Keycloak refuses unknown scope values with or without `openid` (#298); it
    // accepts a sign-in without `openid` and then issues no ID token (#295).
    const scopeError = checkScope(parameters['scope']);
    if (scopeError !== undefined) return fail('invalid_scope', scopeError);
    const pkce = checkPkce(options.clientType, parameters['code_challenge'], parameters['code_challenge_method']);
    if ('error' in pkce) return fail('invalid_request', pkce.error);
    if (plan.outcome === 'accessDenied') return fail('access_denied');
    const code = opaque();
    codes.set(code, {
      signIn, nonce: parameters['nonce'], challenge: pkce.challenge, redirectUri: options.redirectUri,
      expiresAt: seconds() + codeLifetimeSeconds,
    });
    answer({ code, session_state: signIn.sessionId });
  }

  function authenticatedClient(request: IncomingMessage, form: URLSearchParams): boolean {
    const basic = /^Basic (.+)$/i.exec(request.headers.authorization ?? '');
    let id = form.get('client_id');
    let secret = form.get('client_secret');
    if (basic !== null) {
      const decoded = Buffer.from(basic[1]!, 'base64').toString('utf8');
      const separator = decoded.indexOf(':');
      if (separator < 0) return false;
      id = decodeURIComponent(decoded.slice(0, separator).replaceAll('+', ' '));
      secret = decodeURIComponent(decoded.slice(separator + 1).replaceAll('+', ' '));
    }
    if (id !== options.clientId) return false;
    if (options.clientType === 'public') return secret === null;
    return secret !== null && equalSecret(secret, options.clientSecret!);
  }

  /**
   * Answers a refresh grant of a sign-in as CEA's Keycloak does, unless the
   * sign-in's plan says otherwise, and records what the grant presented.
   */
  async function refreshGrant(
    signIn: SignInRecord, presented: string, issued: { used: boolean }, response: ServerResponse,
  ): Promise<void> {
    const invalidGrant = (description: string): void => json(response, 400, { error: 'invalid_grant', error_description: description });
    const { plan } = signIn;
    signIn.refreshRequests += 1;
    if (issued.used) signIn.reusedRefreshTokens += 1;
    const expiry = signIn.accessTokenExpiries.at(-1);
    const afterExpiry = expiry === undefined || Date.now() >= expiry * 1_000;
    if (afterExpiry) signIn.refreshesAfterExpiry += 1;
    const decidedByPlan = afterExpiry || plan.rotateBeforeExpiry !== true;
    const refreshNumber = plan.rotateBeforeExpiry === true ? signIn.refreshesAfterExpiry : signIn.refreshRequests;
    // A refused refresh never reached the token check, so the token stays usable.
    if (decidedByPlan && plan.refresh === 'unavailableOnce' && refreshNumber === 1) {
      json(response, 503, { error: 'temporarily_unavailable', error_description: 'Service unavailable' });
      return;
    }
    // CEA denies a refresh in a client policy that runs before the token check.
    if (decidedByPlan && plan.refresh === 'reject') return invalidGrant('Invalid refresh token');
    // Keycloak checks the client session before the token reuse.
    if (signIn.refreshSessionEnded) return invalidGrant('Session doesn\'t have required client');
    // Rotation as in Keycloak 26 with revokeRefreshToken and refreshTokenMaxReuse 0: a refresh token
    // is accepted once; presenting a used one fails and detaches the client session, so that the
    // rotated refresh token fails too (AbstractRefreshTokenProvider.validateTokenReuseForRefresh).
    const previous = lastPresented.get(signIn);
    lastPresented.set(signIn, presented);
    if (issued.used) {
      signIn.refreshSessionEnded = true;
      return invalidGrant(previous === presented ? 'Maximum allowed refresh token reuse exceeded' : 'Stale token');
    }
    issued.used = true;
    if (plan.refreshLatencyMs !== undefined) await delay(plan.refreshLatencyMs);
    await plan.beforeTokenResponse?.('refresh_token', signIn);
    json(response, 200, tokenSet(signIn));
  }

  async function token(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const form = await readForm(request);
    if (!authenticatedClient(request, form)) {
      json(response, 401, { error: 'unauthorized_client', error_description: 'Invalid client or Invalid client credentials' });
      return;
    }
    const invalidGrant = (description: string): void => json(response, 400, { error: 'invalid_grant', error_description: description });
    switch (form.get('grant_type')) {
      case 'authorization_code': {
        const presented = form.get('code') ?? '';
        const code = codes.get(presented);
        codes.delete(presented);
        if (code === undefined) {
          const used = usedCodes.get(presented);
          if (used !== undefined) used.codeExchanges += 1;
          return invalidGrant('Code not valid');
        }
        usedCodes.set(presented, code.signIn);
        code.signIn.codeExchanges += 1;
        if (code.expiresAt < seconds()) return invalidGrant('Code not valid');
        if (form.get('redirect_uri') !== code.redirectUri) return invalidGrant('Incorrect redirect_uri');
        const pkceError = verifyPkce(code.challenge, form.get('code_verifier'));
        if (pkceError !== undefined) return invalidGrant(pkceError);
        // CEA's client-policy executor (CeaVersionExecutor) denies after Keycloak's own code checks.
        if (code.signIn.plan.codeExchange === 'reject') return invalidGrant('CEA access denied or versions changed');
        await code.signIn.plan.beforeTokenResponse?.('authorization_code', code.signIn);
        json(response, 200, tokenSet(code.signIn, code.nonce));
        return;
      }
      case 'refresh_token': {
        const presented = form.get('refresh_token') ?? '';
        const issued = refreshTokens.get(presented);
        if (issued === undefined) return invalidGrant('Invalid refresh token');
        const { signIn } = issued;
        const inFlight = refreshesInFlight.get(signIn) ?? 0;
        if (inFlight > 0) signIn.overlappingRefreshes += 1;
        refreshesInFlight.set(signIn, inFlight + 1);
        try {
          await refreshGrant(signIn, presented, issued, response);
        } finally {
          refreshesInFlight.set(signIn, (refreshesInFlight.get(signIn) ?? 1) - 1);
        }
        return;
      }
      default:
        json(response, 400, { error: 'unsupported_grant_type', error_description: 'Unsupported grant_type' });
    }
  }

  // The realm-wide values Keycloak 26.8 advertises for realm cea (#294); a
  // client CEA provisions is limited further, as the test issuer's client is:
  // other response types are refused with unauthorized_client, the method
  // `plain` is accepted where Keycloak accepts it (#288), tokens are signed
  // with RS256 and clients authenticate with a secret or, when public, not at
  // all. The drift guard (drift-guard.keycloak.test.ts) compares the document
  // with Keycloak's and lists the deliberate differences.
  function discovery(): Record<string, unknown> {
    return {
      issuer,
      authorization_endpoint: endpoint('auth'),
      token_endpoint: endpoint('token'),
      jwks_uri: endpoint('certs'),
      end_session_endpoint: endpoint('logout'),
      grant_types_supported: ['authorization_code', 'refresh_token'],
      response_types_supported: ['code', 'none', 'id_token', 'token', 'id_token token', 'code id_token', 'code token',
        'code id_token token'],
      response_modes_supported: ['query', 'form_post'],
      subject_types_supported: ['public'],
      id_token_signing_alg_values_supported: ['PS384', 'RS384', 'EdDSA', 'ES384', 'HS256', 'HS512', 'ES256', 'RS256', 'HS384',
        'ES512', 'PS256', 'PS512', 'RS512'],
      token_endpoint_auth_methods_supported: ['private_key_jwt', 'client_secret_basic', 'client_secret_post', 'tls_client_auth',
        'client_secret_jwt'],
      code_challenge_methods_supported: ['plain', 'S256'],
      scopes_supported: ['openid', 'email', 'profile'],
      claims_supported: ['iss', 'sub', 'aud', 'exp', 'iat', 'auth_time', 'name', 'given_name', 'family_name',
        'preferred_username', 'email', 'acr', 'azp', 'nonce'],
      claim_types_supported: ['normal'],
      authorization_response_iss_parameter_supported: true,
      backchannel_logout_supported: true,
      backchannel_logout_session_supported: true,
      frontchannel_logout_supported: false,
    };
  }

  function logoutToken({ subject, sessionId, boundary, fault }: LogoutTokenRequest): string {
    const issuedAt = fault === 'expired' ? seconds() - expiredBySeconds - logoutTokenLifetimeSeconds
      : fault === 'futureIssuedAt' ? seconds() + expiredBySeconds : seconds();
    // Keycloak's LogoutToken carries the payload type `Logout` besides the `logout+jwt` header.
    const claims: Record<string, unknown> = {
      ...(fault === 'missingIssuedAt' ? {} : { iat: issuedAt }),
      ...(fault === 'missingExpiry' ? {} : { exp: issuedAt + logoutTokenLifetimeSeconds }),
      typ: 'Logout',
      ...(fault === 'missingTokenId' ? {} : { jti: randomUUID() }),
      iss: fault === 'issuer' ? `${new URL(issuer).origin}/realms/${realm}-foreign` : issuer,
      aud: fault === 'audience' ? foreignAudience : options.clientId,
      ...(fault === 'missingEvent' ? {} : { events: { [backChannelLogoutEvent]: {} } }),
      ...(fault === 'nonce' ? { nonce: opaque() } : {}),
      ...(fault === 'missingSessionAndSubject' ? {} : { sub: subject, ...(sessionId === undefined ? {} : { sid: sessionId }) }),
    };
    if (boundary !== undefined) claims[`cea_${boundary.kind}_version_boundary`] = fault === 'invalidBoundary' ? 0 : boundary.version;
    // Forged as the access-token faults of the same name, keeping the header type `logout+jwt` (#307).
    if (fault === 'unsigned' || fault === 'publicKeyHmac') return forgeJwt(claims, signingKey, fault, 'logout+jwt');
    // The `type` fault carries the header type `JWT` of Keycloak's other tokens instead of `logout+jwt`.
    return signJwt(claims, signingKey, {
      type: fault === 'type' ? 'JWT' : 'logout+jwt',
      ...(fault === 'signature' ? { signWith: foreignKey.privateKey } : {}),
    });
  }

  async function deliverLogoutToken(url: string, token: string): Promise<LogoutDelivery> {
    try {
      const response = await fetch(url, {
        method: 'POST', redirect: 'manual', body: new URLSearchParams({ logout_token: token }),
        signal: AbortSignal.timeout(logoutDeadlineMs),
      });
      await response.arrayBuffer().catch(() => undefined);
      return { acknowledged: response.status === 200 || response.status === 204, status: response.status };
    } catch (failure) {
      const timedOut = failure instanceof Error && failure.name === 'TimeoutError';
      return { acknowledged: false, status: undefined,
        failure: timedOut ? `no answer within ${logoutDeadlineMs / 1_000} s` : `connection failed (${String(failure)})` };
    }
  }

  const server = createServer((request, response) => {
    const url = new URL(request.url ?? '/', issuer);
    const route = `${request.method} ${url.pathname}`;
    const handle = async (): Promise<void> => {
      switch (route) {
        case `GET ${new URL(issuer).pathname}/.well-known/openid-configuration`:
          return json(response, 200, discovery());
        case `GET ${new URL(endpoint('certs')).pathname}`:
          return json(response, 200, keySet);
        case `GET ${new URL(endpoint('auth')).pathname}`:
          return authorize(url, response);
        case `POST ${new URL(endpoint('token')).pathname}`:
          return token(request, response);
        case `GET ${new URL(endpoint('logout')).pathname}`: {
          const target = url.searchParams.get('post_logout_redirect_uri');
          if (target !== null && new URL(target).origin === new URL(options.redirectUri).origin) {
            response.writeHead(302, { location: target }).end();
          } else response.writeHead(200, { 'content-type': 'text/plain' }).end('Signed out.');
          return;
        }
        default:
          response.writeHead(404).end();
      }
    };
    handle().catch(() => { if (!response.headersSent) response.writeHead(400).end(); });
  });
  await new Promise<void>((accept, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', accept);
  });
  issuer = `http://127.0.0.1:${(server.address() as AddressInfo).port}/realms/${realm}`;

  return {
    issuer,
    clientId: options.clientId,
    signingKey,
    signIns,
    planAuthorization: (plan) => { nextPlan = plan; },
    sign: (claims, signOptions = {}) => signJwt(claims, signingKey, signOptions),
    logoutToken,
    deliverLogoutToken,
    close: () => new Promise<void>((accept) => {
      server.closeAllConnections();
      server.close(() => accept());
    }),
  };
}
