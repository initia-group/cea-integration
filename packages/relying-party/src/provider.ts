import { createRemoteJWKSet } from 'jose';
import * as oidc from 'openid-client';
import { isNonEmptyString } from './claims.js';
import type { SessionIdentity } from './claims.js';
import { isTransportFailure } from './failures.js';
import { createTokenValidator, defaultClockToleranceSeconds, signingAlgorithm } from './token-validation.js';
import type { AccessTokenValidation, LogoutTokenValidation, TokenValidator } from './token-validation.js';

const timeoutSeconds = 5;
/**
 * Minimum time between two key-set fetches. A token naming a key ID the
 * cached key set does not contain reloads the key set once this has passed
 * since the last fetch, so that tokens signed with a rotated key are accepted
 * (`CEA-DISC-02`).
 */
const keySetCooldownMs = 5_000;

export const isLoopback = (hostname: string): boolean =>
  hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '[::1]';

/** The per-sign-in secrets bound to the browser that started it (`CEA-SIGNIN-02`, `CEA-SIGNIN-03`). */
export interface AuthorizationTransaction {
  readonly state: string;
  readonly nonce: string;
  readonly codeVerifier: string;
}

/** The validated token set of a local session. Tokens stay on the backend. */
export interface TokenSet {
  readonly identity: SessionIdentity;
  readonly accessToken: string;
  /** `exp` of the validated access token, in Unix milliseconds (`CEA-SESSION-01`). */
  readonly accessTokenExpiresAt: number;
  readonly refreshToken?: string;
  readonly idToken: string;
}

export type TokenResult =
  | { readonly status: 'signedIn'; readonly tokens: TokenSet }
  /** Rejected by the provider or failed validation; never retried with the same credentials. */
  | { readonly status: 'rejected' | 'unavailable' };

/** The OIDC operations of a confidential CEA client. */
export interface CeaProvider {
  readonly issuer: string;
  readonly clientId: string;
  readonly tokens: TokenValidator;
  startAuthorization(redirectUri: string): Promise<AuthorizationTransaction & { readonly authorizationUrl: string }>;
  /** Exchanges the code and validates the ID token and the access token (`CEA-SIGNIN-*`, `CEA-TOKEN-*`). */
  completeAuthorization(callbackUrl: URL, transaction: AuthorizationTransaction): Promise<TokenResult>;
  /**
   * Exchanges the refresh token once. Success requires a rotated refresh token
   * and the session's `sub` and `sid` (`CEA-REFRESH-02`, `CEA-TOKEN-06`).
   */
  refresh(tokens: TokenSet): Promise<TokenResult>;
  checkAccessToken(accessToken: string): Promise<AccessTokenValidation>;
  validateLogoutToken(token: string): Promise<LogoutTokenValidation>;
  /** Client-directed RP-initiated logout URL; it carries no ID token. */
  buildLogoutUrl(postLogoutRedirectUri: string): string;
}

/** Discovery could not reach the issuer: a network failure, a timeout or a non-2xx answer. Retrying may succeed. */
export class ProviderUnavailableError extends Error {
  constructor(options?: ErrorOptions) {
    super('The identity provider is unavailable', options);
    this.name = 'ProviderUnavailableError';
  }
}

/**
 * The configured issuer cannot be used as given: it is neither `https` nor
 * `http` on a loopback host, or the discovery document names another issuer,
 * for example one with or without a trailing slash (`CEA-DISC-01`). Retrying
 * does not help; correct the configuration. The message names the issuer.
 */
export class ProviderConfigurationError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'ProviderConfigurationError';
  }
}

export interface ProviderSettings {
  /** The exact issuer CEA names (`CEA-DISC-01`); `https`, or `http` on a loopback host for local development. */
  readonly issuer: string;
  readonly clientId: string;
  /** Kept in backend secret storage (`CEA-SECRET-01`). */
  readonly clientSecret: string;
  /** Tolerated clock skew; defaults to {@link defaultClockToleranceSeconds} (`CEA-TOKEN-04`). */
  readonly clockToleranceSeconds?: number;
  /** Scopes of the sign-in; defaults to `openid email profile`. */
  readonly scope?: string;
}

function parseIssuer(issuer: string): URL {
  const url = URL.canParse(issuer) ? new URL(issuer) : undefined;
  if (url === undefined || !(url.protocol === 'https:' || (url.protocol === 'http:' && isLoopback(url.hostname)))) {
    throw new ProviderConfigurationError(`The issuer ${issuer} must be an https URL, or http on a loopback host`);
  }
  return url;
}

/**
 * Discovers the issuer (`CEA-DISC-01`, `CEA-DISC-02`) and returns a
 * confidential client using authorization code with PKCE `S256`,
 * `client_secret_basic` and RS256-signed tokens. Throws
 * {@link ProviderConfigurationError} for an unusable or mismatching issuer
 * and {@link ProviderUnavailableError} when discovery cannot reach it.
 */
export async function discoverCeaProvider(settings: ProviderSettings): Promise<CeaProvider> {
  const { issuer, clientId, clientSecret } = settings;
  const scope = settings.scope ?? 'openid email profile';
  const clockTolerance = settings.clockToleranceSeconds ?? defaultClockToleranceSeconds;
  const issuerUrl = parseIssuer(issuer);
  const insecureLoopback = issuerUrl.protocol === 'http:' && isLoopback(issuerUrl.hostname);

  function trustedEndpoint(value: string | undefined): URL {
    const url = value === undefined ? undefined : new URL(value);
    if (url === undefined || url.username || url.password || url.hash ||
        (url.protocol !== 'https:' && !(insecureLoopback && url.origin === issuerUrl.origin))) {
      throw new Error('Untrusted OIDC endpoint');
    }
    return url;
  }

  let config: oidc.Configuration;
  try {
    config = await oidc.discovery(
      issuerUrl, clientId, { id_token_signed_response_alg: signingAlgorithm, [oidc.clockTolerance]: clockTolerance },
      oidc.ClientSecretBasic(clientSecret),
      {
        timeout: timeoutSeconds,
        // No enableNonRepudiationChecks: the token validator below verifies the
        // ID token's signature after each exchange and reports unobtainable
        // signing keys as unavailable instead of as a rejected token.
        execute: insecureLoopback ? [oidc.allowInsecureRequests] : [],
      },
    );
  } catch (failure) {
    // openid-client compares the discovered issuer with the configured one exactly.
    if (failure instanceof oidc.ClientError && failure.code === 'OAUTH_JSON_ATTRIBUTE_COMPARISON_FAILED') {
      throw new ProviderConfigurationError(
        `The discovery document of ${issuer} names another issuer; configure the exact issuer CEA shows`, { cause: failure });
    }
    throw new ProviderUnavailableError({ cause: failure });
  }
  const metadata = config.serverMetadata();
  trustedEndpoint(metadata.authorization_endpoint);
  trustedEndpoint(metadata.token_endpoint);
  const tokens = createTokenValidator({
    issuer, clientId, clockToleranceSeconds: clockTolerance,
    keys: createRemoteJWKSet(trustedEndpoint(metadata.jwks_uri), {
      timeoutDuration: timeoutSeconds * 1_000, cooldownDuration: keySetCooldownMs,
    }),
  });

  type TokenResponse = Pick<oidc.TokenEndpointResponse, 'id_token' | 'access_token' | 'refresh_token' | 'token_type'>;

  async function acceptTokens(response: TokenResponse, expected: { nonce: string } | { previous: TokenSet }): Promise<TokenResult> {
    if (response.id_token === undefined || response.token_type.toLowerCase() !== 'bearer') return { status: 'rejected' };
    const previous = 'previous' in expected ? expected.previous.identity : undefined;
    const id = await tokens.validateIdToken(response.id_token,
      previous === undefined ? { nonce: (expected as { nonce: string }).nonce } : { subject: previous.subject });
    if (id.status === 'unavailable') return { status: 'unavailable' };
    if (id.status !== 'valid' || (previous !== undefined && id.identity.sessionId !== previous.sessionId)) return { status: 'rejected' };
    const access = await tokens.validateAccessToken(response.access_token);
    if (access.status === 'unavailable') return { status: 'unavailable' };
    if (access.status !== 'valid' || access.subject !== id.identity.subject) return { status: 'rejected' };
    return { status: 'signedIn', tokens: {
      identity: id.identity,
      accessToken: response.access_token,
      accessTokenExpiresAt: access.expiresAt,
      ...(response.refresh_token === undefined ? {} : { refreshToken: response.refresh_token }),
      idToken: response.id_token,
    } };
  }

  return {
    issuer,
    clientId,
    tokens,
    async startAuthorization(redirectUri) {
      const state = oidc.randomState();
      const nonce = oidc.randomNonce();
      const codeVerifier = oidc.randomPKCECodeVerifier();
      const authorizationUrl = oidc.buildAuthorizationUrl(config, {
        response_type: 'code',
        redirect_uri: redirectUri,
        scope,
        state,
        nonce,
        code_challenge: await oidc.calculatePKCECodeChallenge(codeVerifier),
        code_challenge_method: 'S256',
      });
      return { authorizationUrl: authorizationUrl.href, state, nonce, codeVerifier };
    },
    async completeAuthorization(callbackUrl, transaction) {
      let response: oidc.TokenEndpointResponse;
      try {
        response = await oidc.authorizationCodeGrant(config, callbackUrl, {
          pkceCodeVerifier: transaction.codeVerifier,
          expectedState: transaction.state,
          expectedNonce: transaction.nonce,
          idTokenExpected: true,
        });
      } catch (failure) {
        return { status: isTransportFailure(failure) ? 'unavailable' : 'rejected' };
      }
      return acceptTokens(response, { nonce: transaction.nonce });
    },
    async refresh(previous) {
      if (previous.refreshToken === undefined) return { status: 'rejected' };
      try {
        const response = await oidc.refreshTokenGrant(config, previous.refreshToken);
        // Require rotated credentials (CEA-REFRESH-02).
        if (!isNonEmptyString(response.refresh_token) || response.refresh_token === previous.refreshToken) return { status: 'rejected' };
        return await acceptTokens(response, { previous });
      } catch (failure) {
        return { status: isTransportFailure(failure) ? 'unavailable' : 'rejected' };
      }
    },
    checkAccessToken: (accessToken) => tokens.validateAccessToken(accessToken),
    validateLogoutToken: (token) => tokens.validateLogoutToken(token),
    buildLogoutUrl(postLogoutRedirectUri) {
      trustedEndpoint(metadata.end_session_endpoint);
      return oidc.buildEndSessionUrl(config, { client_id: clientId, post_logout_redirect_uri: postLogoutRedirectUri }).href;
    },
  };
}
