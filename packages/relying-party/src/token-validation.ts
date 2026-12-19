import { errors as joseErrors, jwtVerify } from 'jose';
import type { JWTPayload, JWTVerifyGetKey } from 'jose';
import { isNonEmptyString, versionKinds, versionsOf } from './claims.js';
import type { CeaVersions, SessionIdentity } from './claims.js';
import type { LogoutTarget } from './version-boundary.js';

/** The only signing algorithm CEA tokens use (`CEA-TOKEN-01`). */
export const signingAlgorithm = 'RS256';
/** Default accepted difference between the identity provider's clock and the backend's clock (`CEA-TOKEN-04`). */
export const defaultClockToleranceSeconds = 30;
/**
 * JOSE `typ` header of logout tokens (OpenID Connect Back-Channel Logout 1.0,
 * section 2.4). Keycloak encodes every logout token, its own and the CEA
 * extension's invalidation delivery alike, with this type.
 */
export const logoutTokenType = 'logout+jwt';
const backChannelLogoutEvent = 'http://schemas.openid.net/event/backchannel-logout';

/** `unavailable`: the signing keys could not be loaded; answer so that the sender retries. */
type Failure = { readonly status: 'invalid' | 'unavailable' };

export type AccessTokenValidation =
  | { readonly status: 'valid'; readonly subject: string; readonly expiresAt: number; readonly versions: CeaVersions }
  | Failure;

export type IdTokenValidation =
  | { readonly status: 'valid'; readonly identity: SessionIdentity; readonly expiresAt: number }
  | Failure;

export type LogoutTokenValidation =
  | { readonly status: 'valid'; readonly target: LogoutTarget }
  | Failure;

export interface IdTokenExpectations {
  /** The `nonce` of the sign-in; required at sign-in (`CEA-SIGNIN-03`). */
  readonly nonce?: string;
  /** The session's subject; required after a refresh (`CEA-TOKEN-06`). */
  readonly subject?: string;
}

export interface TokenValidatorSettings {
  /** The exact configured issuer (`CEA-DISC-01`). */
  readonly issuer: string;
  readonly clientId: string;
  /** The issuer's signing keys, for example `createRemoteJWKSet(jwks_uri)` (`CEA-DISC-02`). */
  readonly keys: JWTVerifyGetKey;
  /** Tolerated clock skew for `exp`, `nbf` and `iat`; defaults to {@link defaultClockToleranceSeconds}. */
  readonly clockToleranceSeconds?: number;
  /** Current time in Unix milliseconds; defaults to `Date.now`. */
  readonly now?: () => number;
}

/** Validation of the three token kinds an integrated backend receives from CEA. */
export interface TokenValidator {
  /**
   * Access token as bearer credential: RS256 signature, issuer, `aud` contains
   * and `azp` equals the client ID, expiry and `typ` `Bearer`
   * (`CEA-TOKEN-01` to `CEA-TOKEN-05`).
   */
  validateAccessToken(token: string): Promise<AccessTokenValidation>;
  /**
   * ID token of a token response: RS256 signature, issuer, `aud` is the client
   * ID, expiry and the expected `nonce` or subject (`CEA-TOKEN-06`). Returns
   * the identity a local session keeps (`CEA-SESSION-02`).
   */
  validateIdToken(token: string, expected?: IdTokenExpectations): Promise<IdTokenValidation>;
  /**
   * Logout token: signature, issuer, audience, `iat`, `exp`, non-empty `jti`,
   * the back-channel logout event, `sid` or `sub`, no `nonce`, positive
   * integer boundaries and, when present, the `typ` header `logout+jwt`
   * (`CEA-LOGOUT-02`).
   */
  validateLogoutToken(token: string): Promise<LogoutTokenValidation>;
}

/** The signing keys could not be obtained: the token is neither accepted nor known to be invalid. */
class SigningKeysUnavailable extends Error {}

/**
 * Only a key set that was obtained and names no single key for the token
 * proves the token invalid. Any other failure to obtain the keys (timeout,
 * network error, non-200 status, redirect, malformed or non-JSON key set)
 * leaves the token's validity open.
 */
function guardKeys(keys: JWTVerifyGetKey): JWTVerifyGetKey {
  return async (protectedHeader, token) => {
    try {
      return await keys(protectedHeader, token);
    } catch (failure) {
      if (failure instanceof joseErrors.JWKSNoMatchingKey || failure instanceof joseErrors.JWKSMultipleMatchingKeys) throw failure;
      throw new SigningKeysUnavailable('The signing keys are unavailable', { cause: failure });
    }
  };
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

export function createTokenValidator(settings: TokenValidatorSettings): TokenValidator {
  const { issuer, clientId } = settings;
  const keys = guardKeys(settings.keys);
  const clockTolerance = settings.clockToleranceSeconds ?? defaultClockToleranceSeconds;
  const now = settings.now ?? Date.now;

  async function verify(token: string, requiredClaims: string[]): Promise<{ payload: JWTPayload; typ: string | undefined } | Failure> {
    try {
      const { payload, protectedHeader } = await jwtVerify(token, keys, {
        issuer, audience: clientId, algorithms: [signingAlgorithm], requiredClaims, clockTolerance, currentDate: new Date(now()),
      });
      return { payload, typ: protectedHeader.typ };
    } catch (failure) {
      return { status: failure instanceof SigningKeysUnavailable ? 'unavailable' : 'invalid' };
    }
  }

  return {
    async validateAccessToken(token) {
      const verified = await verify(token, ['exp', 'sub']);
      if ('status' in verified) return verified;
      const { payload } = verified;
      // Keycloak marks access tokens with typ Bearer; ID tokens of the same client carry typ ID.
      if (payload['typ'] !== 'Bearer' || payload['azp'] !== clientId || !isNonEmptyString(payload.sub) ||
          !Number.isSafeInteger(payload.exp)) return { status: 'invalid' };
      return { status: 'valid', subject: payload.sub, expiresAt: payload.exp! * 1_000, versions: versionsOf(payload) };
    },

    async validateIdToken(token, expected = {}) {
      const verified = await verify(token, ['exp', 'iat', 'sub']);
      if ('status' in verified) return verified;
      const { payload } = verified;
      const { aud, azp, sub, exp, sid, email, name, preferred_username: username } = payload;
      const audiences = typeof aud === 'string' ? [aud] : aud ?? [];
      if (audiences.length !== 1 || (azp !== undefined && azp !== clientId) ||
          (payload['typ'] !== undefined && payload['typ'] !== 'ID') ||
          !isNonEmptyString(sub) || !Number.isSafeInteger(exp) ||
          (expected.nonce !== undefined && payload['nonce'] !== expected.nonce) ||
          (expected.subject !== undefined && sub !== expected.subject)) return { status: 'invalid' };
      const identity: SessionIdentity = {
        subject: sub,
        ...(isNonEmptyString(sid) ? { sessionId: sid } : {}),
        ...(isNonEmptyString(email) ? { email } : {}),
        ...(isNonEmptyString(name) ? { name } : {}),
        ...(isNonEmptyString(username) ? { username } : {}),
        versions: versionsOf(payload),
      };
      return { status: 'valid', identity, expiresAt: exp! * 1_000 };
    },

    async validateLogoutToken(token) {
      const verified = await verify(token, ['iat', 'exp', 'jti']);
      if ('status' in verified) return verified;
      const { payload, typ } = verified;
      // A typed token must be a logout token; an untyped one is still accepted.
      if (typ !== undefined && typ !== logoutTokenType) return { status: 'invalid' };
      const { sid, sub, iat, exp, jti, events } = payload;
      if ((sid === undefined && sub === undefined) ||
          (sid !== undefined && !isNonEmptyString(sid)) || (sub !== undefined && !isNonEmptyString(sub)) ||
          !isNonEmptyString(jti) || !Number.isSafeInteger(iat) || !Number.isSafeInteger(exp) ||
          iat! >= exp! || iat! > Math.floor(now() / 1_000) + clockTolerance || Object.hasOwn(payload, 'nonce') ||
          !isRecord(events) || !Object.hasOwn(events, backChannelLogoutEvent) || !isRecord(events[backChannelLogoutEvent])) {
        return { status: 'invalid' };
      }
      const boundaries: CeaVersions = {};
      for (const kind of versionKinds) {
        const claim = `cea_${kind}_version_boundary`;
        if (!Object.hasOwn(payload, claim)) continue;
        const boundary = payload[claim];
        if (typeof boundary !== 'number' || !Number.isSafeInteger(boundary) || boundary < 1) return { status: 'invalid' };
        boundaries[kind] = boundary;
      }
      return { status: 'valid', target: {
        tokenId: jti, retainUntil: (exp! + clockTolerance) * 1_000, boundaries,
        ...(sid === undefined ? {} : { sessionId: sid as string }),
        ...(sub === undefined ? {} : { subject: sub }),
      } };
    },
  };
}
