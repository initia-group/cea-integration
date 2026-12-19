import * as oidc from 'openid-client';
import type { CeaProvider } from './provider.js';
import type { LocalSession, Lock, ReplayLedger, SessionStore, StoredSession } from './storage.js';
import { logoutEndsSession } from './version-boundary.js';

/** How long a started sign-in can complete. */
export const defaultSignInLifetimeMs = 10 * 60 * 1_000;

export type StartSignInResult =
  | {
    readonly status: 'started';
    /** Bind it to the browser, for example in a signed, HttpOnly cookie. */
    readonly pendingSignInId: string;
    readonly authorizationUrl: string;
    readonly lifetimeMs: number;
  }
  | { readonly status: 'unavailable' };

export type CompleteSignInResult =
  /** The session ID to bind to the browser. */
  | { readonly status: 'signedIn'; readonly sessionId: string }
  /** No pending sign-in of this browser matches the response's `state`; a pending one stays usable. */
  | { readonly status: 'unknownSignIn' }
  /** `access_denied` (declined registration or CEA denial, `CEA-DENY-01`); no session. */
  | { readonly status: 'accessDenied' }
  /** Any other error or failed validation (`CEA-DENY-01`, `CEA-DENY-02`); no session. */
  | { readonly status: 'failed' | 'unavailable' };

export type AuthorizeResult =
  | { readonly status: 'authorized'; readonly session: LocalSession }
  /** No session with this ID. */
  | { readonly status: 'sessionRequired' }
  /** The session ended: expired without a successful refresh, logged out, or replaced. */
  | { readonly status: 'sessionExpired' }
  /** The signing keys could not be loaded; the session stays. */
  | { readonly status: 'providerUnavailable' };

/** Answer `applied` with HTTP 200, `invalid` with 400 and `unavailable` with 503 (`CEA-LOGOUT-02`, `CEA-LOGOUT-06`). */
export type LogoutDeliveryResult = 'applied' | 'invalid' | 'unavailable';

export interface SessionCoordinatorSettings {
  readonly provider: CeaProvider;
  /** The registered redirect URI; callback URLs are always built from it, never from request headers. */
  readonly redirectUri: string;
  readonly sessions: SessionStore;
  readonly replayLedger: ReplayLedger;
  readonly lock: Lock;
  readonly signInLifetimeMs?: number;
  /** Current time in Unix milliseconds; defaults to `Date.now`. */
  readonly now?: () => number;
}

/**
 * CEA session handling for a backend, independent of the HTTP framework: the
 * application maps requests and cookies to these calls and the results to
 * responses.
 */
export interface SessionCoordinator {
  /** Starts an authorization-code sign-in with PKCE `S256`, `state` and `nonce` (`CEA-SIGNIN-01` to `-03`). */
  startSignIn(): Promise<StartSignInResult>;
  /**
   * Completes the sign-in from the authorization response's query parameters.
   * Unknown, reused or expired `state` never reaches the token endpoint
   * (`CEA-SIGNIN-03`); errors create no session (`CEA-DENY-*`); a logout that
   * arrived meanwhile applies to the new session (`CEA-LOGOUT-07`).
   */
  completeSignIn(request: {
    readonly pendingSignInId: string | null;
    readonly callbackParameters: URLSearchParams;
    /** The browser's earlier session; it is replaced. */
    readonly previousSessionId?: string | null;
  }): Promise<CompleteSignInResult>;
  /**
   * Authorizes a request of a session: at access-token expiry one refresh per
   * session, serialized by the lock, with rotation; a failed refresh ends the
   * session (`CEA-SESSION-01`, `CEA-REFRESH-01` to `-03`, `CEA-LOGOUT-07`).
   * The access token is revalidated on every call.
   */
  authorize(sessionId: string): Promise<AuthorizeResult>;
  /** Local sign-out: cancels the browser's pending sign-in and ends its session. */
  signOut(request: { readonly pendingSignInId: string | null; readonly sessionId: string | null }): Promise<void>;
  /**
   * Handles a back-channel logout delivery: validates the token
   * (`CEA-LOGOUT-02`), acknowledges a repeated `jti` without applying it again
   * (`CEA-LOGOUT-05`) and ends the addressed sessions under the
   * version-boundary rule (`CEA-LOGOUT-03`, `CEA-LOGOUT-04`) before it reports
   * `applied` (`CEA-LOGOUT-06`).
   */
  receiveLogoutToken(token: string): Promise<LogoutDeliveryResult>;
}

export function createSessionCoordinator(settings: SessionCoordinatorSettings): SessionCoordinator {
  const { provider, sessions, replayLedger, lock } = settings;
  const now = settings.now ?? Date.now;
  const signInLifetimeMs = settings.signInLifetimeMs ?? defaultSignInLifetimeMs;
  const redirectUri = new URL(settings.redirectUri);
  // 32 random bytes, base64url.
  const newId = (): string => oidc.randomState();

  /** Ends a just-written session that a retained logout token addresses (`CEA-LOGOUT-07`). */
  async function endIfLoggedOut(id: string, session: LocalSession): Promise<boolean> {
    const targets = await replayLedger.activeTargets(now());
    if (!targets.some((target) => logoutEndsSession(target, session.identity))) return false;
    await sessions.endSession(id, now());
    return true;
  }

  const isSession = (value: StoredSession | 'ended' | null): value is StoredSession =>
    value !== null && value !== 'ended';

  type Refreshed = { readonly status: 'current'; readonly stored: StoredSession } | { readonly status: 'sessionRequired' | 'sessionExpired' };

  async function refreshUnderLock(sessionId: string): Promise<Refreshed> {
    return lock.withLock(sessionId, async () => {
      const read = await sessions.readSession(sessionId);
      if (!isSession(read)) return { status: 'sessionExpired' };
      // Another request may have refreshed while this one waited for the lock.
      if (read.session.accessTokenExpiresAt > now()) return { status: 'current', stored: read };
      const refreshed = await provider.refresh(read.session).catch(() => ({ status: 'unavailable' } as const));
      // A replacement sign-in or logout while the provider was in flight must
      // not resurrect this local session.
      const after = await sessions.readSession(sessionId);
      if (!isSession(after) || after.revision !== read.revision) return { status: 'sessionExpired' };
      const end = async (): Promise<Refreshed> => {
        await sessions.endSession(sessionId, now());
        return { status: 'sessionExpired' };
      };
      if (refreshed.status !== 'signedIn') return end();
      const session: LocalSession = { ...refreshed.tokens, createdAt: read.session.createdAt };
      if (session.accessTokenExpiresAt <= now()) return end();
      const revision = await sessions.replaceSession(sessionId, read.revision, session);
      if (revision === null) return { status: 'sessionExpired' };
      if (await endIfLoggedOut(sessionId, session)) return { status: 'sessionExpired' };
      return { status: 'current', stored: { session, revision } };
    });
  }

  return {
    async startSignIn() {
      let authorization: Awaited<ReturnType<CeaProvider['startAuthorization']>>;
      try {
        authorization = await provider.startAuthorization(redirectUri.href);
      } catch {
        return { status: 'unavailable' };
      }
      const pendingSignInId = newId();
      const { state, nonce, codeVerifier, authorizationUrl } = authorization;
      await sessions.savePendingSignIn(pendingSignInId, { state, nonce, codeVerifier, expiresAt: now() + signInLifetimeMs }, now());
      return { status: 'started', pendingSignInId, authorizationUrl, lifetimeMs: signInLifetimeMs };
    },

    async completeSignIn({ pendingSignInId, callbackParameters, previousSessionId }) {
      const state = callbackParameters.getAll('state');
      if (pendingSignInId === null || state.length !== 1) return { status: 'unknownSignIn' };
      const pending = await sessions.claimPendingSignIn(pendingSignInId, state[0]!, now());
      if (pending === null) return { status: 'unknownSignIn' };
      // Checked here as well, so that a store that does not filter by expiry
      // never lets an expired sign-in reach the token endpoint.
      if (pending.expiresAt <= now()) {
        await sessions.completePendingSignIn(pendingSignInId, pending.state);
        return { status: 'failed' };
      }
      const error = callbackParameters.get('error');
      if (error !== null) {
        await sessions.completePendingSignIn(pendingSignInId, pending.state);
        return { status: error === 'access_denied' ? 'accessDenied' : 'failed' };
      }
      const callbackUrl = new URL(redirectUri);
      callbackUrl.search = callbackParameters.toString();
      const result = await provider.completeAuthorization(callbackUrl, pending);
      const current = await sessions.completePendingSignIn(pendingSignInId, pending.state);
      if (!current || pending.expiresAt <= now()) return { status: 'failed' };
      if (result.status !== 'signedIn') return { status: result.status === 'unavailable' ? 'unavailable' : 'failed' };

      if (previousSessionId !== undefined && previousSessionId !== null) await sessions.deleteSession(previousSessionId);
      const sessionId = newId();
      const session: LocalSession = { ...result.tokens, createdAt: now() };
      await sessions.createSession(sessionId, session);
      await endIfLoggedOut(sessionId, session);
      return { status: 'signedIn', sessionId };
    },

    async authorize(sessionId) {
      const read = await sessions.readSession(sessionId);
      if (read === null) return { status: 'sessionRequired' };
      const end = async (): Promise<AuthorizeResult> => {
        await sessions.endSession(sessionId, now());
        return { status: 'sessionExpired' };
      };
      if (read === 'ended') return end();
      let current = read.session;
      if (current.accessTokenExpiresAt <= now()) {
        const refreshed = await refreshUnderLock(sessionId);
        if (refreshed.status !== 'current') return refreshed;
        current = refreshed.stored.session;
      }
      const check = await provider.checkAccessToken(current.accessToken);
      // A logout or replacement while the check was in flight wins.
      if (!isSession(await sessions.readSession(sessionId))) return { status: 'sessionExpired' };
      if (current.accessTokenExpiresAt <= now()) return end();
      if (check.status === 'unavailable') return { status: 'providerUnavailable' };
      if (check.status !== 'valid' || check.subject !== current.identity.subject) return end();
      return { status: 'authorized', session: current };
    },

    async signOut({ pendingSignInId, sessionId }) {
      if (pendingSignInId !== null) await sessions.cancelPendingSignIn(pendingSignInId);
      if (sessionId !== null) await sessions.endSession(sessionId, now());
    },

    async receiveLogoutToken(token) {
      const validation = await provider.validateLogoutToken(token);
      if (validation.status !== 'valid') return validation.status;
      const { target } = validation;
      // Recorded before sessions change, so that a sign-in or refresh storing
      // a session afterwards sees it (CEA-LOGOUT-07).
      if (!await replayLedger.record(target, now())) return 'applied';
      const address = target.sessionId !== undefined ? { sessionId: target.sessionId } : { subject: target.subject! };
      for (const { id, session } of await sessions.findSessions(address)) {
        if (logoutEndsSession(target, session.identity)) await sessions.endSession(id, now());
      }
      return 'applied';
    },
  };
}
