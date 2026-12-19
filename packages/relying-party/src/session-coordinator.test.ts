import { SignJWT, createLocalJWKSet, exportJWK, generateKeyPair } from 'jose';
import { describe, expect, it } from 'vitest';
import {
  createDevelopmentMemoryLock, createDevelopmentMemoryReplayLedger, createDevelopmentMemorySessionStore,
  createSessionCoordinator, createTokenValidator,
} from './index.js';
import type {
  CeaProvider, CeaVersions, LogoutTarget, LogoutTokenValidation, ReplayLedger, SessionStore, TokenResult, TokenSet,
} from './index.js';

// The coordinator against a scripted provider: what the HTTP layer of an
// application observes. Token validation itself is covered in
// token-validation.test.ts and, end to end, by the reference application.

const start = Date.UTC(2026, 11, 16, 12);

function scriptedProvider(options: {
  versions?: CeaVersions; sessionId?: string; sessions?: SessionStore; replayLedger?: ReplayLedger;
  /** Replaces the scripted logout targets, for example with a real token validator. */
  validateLogoutToken?: (token: string) => Promise<LogoutTokenValidation>;
} = {}) {
  const refreshes: string[] = [];
  let exchanges = 0;
  let versions = options.versions ?? { access: 1 };
  let generation = 0;
  let refreshOutcome: () => Promise<TokenResult> | undefined = () => undefined;
  const tokens = (expiresAt: number): TokenSet => ({
    identity: { subject: 'subject-1', sessionId: options.sessionId ?? 'sid-1', versions },
    accessToken: `access-${generation}`, accessTokenExpiresAt: expiresAt, refreshToken: `refresh-${generation}`, idToken: 'id',
  });
  let clock = start;
  let logoutTargets = new Map<string, LogoutTarget>();
  let completion: Promise<void> = Promise.resolve();
  const provider: CeaProvider = {
    issuer: 'https://login.example/realms/cea',
    clientId: 'app-demo',
    tokens: undefined as never,
    async startAuthorization() {
      return { authorizationUrl: 'https://login.example/auth', state: 'state-1', nonce: 'nonce-1', codeVerifier: 'verifier' };
    },
    async completeAuthorization() {
      exchanges += 1;
      await completion;
      return { status: 'signedIn', tokens: tokens(clock + 300_000) };
    },
    async refresh(previous) {
      refreshes.push(previous.refreshToken!);
      await new Promise((resolve) => setTimeout(resolve, 10));
      const scripted = refreshOutcome();
      if (scripted !== undefined) return scripted;
      generation += 1;
      return { status: 'signedIn', tokens: tokens(clock + 300_000) };
    },
    async checkAccessToken() {
      return { status: 'valid', subject: 'subject-1', expiresAt: clock + 300_000, versions: {} };
    },
    async validateLogoutToken(token) {
      if (options.validateLogoutToken !== undefined) return options.validateLogoutToken(token);
      const target = logoutTargets.get(token);
      return target === undefined ? { status: 'invalid' } : { status: 'valid', target };
    },
    buildLogoutUrl: () => 'https://login.example/logout',
  };
  const coordinator = createSessionCoordinator({
    provider, redirectUri: 'https://app.example/auth/callback', now: () => clock,
    sessions: options.sessions ?? createDevelopmentMemorySessionStore(), replayLedger: options.replayLedger ?? createDevelopmentMemoryReplayLedger(),
    lock: createDevelopmentMemoryLock(),
  });
  return {
    coordinator, refreshes,
    now: () => clock,
    exchanges: () => exchanges,
    advance: (ms: number) => { clock += ms; },
    setVersions: (next: CeaVersions) => { versions = next; },
    failRefresh: (status: 'rejected' | 'unavailable') => { refreshOutcome = async () => ({ status }); },
    holdCompletion: () => {
      let release!: () => void;
      completion = new Promise((resolve) => { release = resolve; });
      return release;
    },
    logoutToken: (token: string, target: Partial<LogoutTarget>) => {
      logoutTargets = new Map(logoutTargets).set(token, {
        tokenId: token, retainUntil: clock + 150_000, sessionId: 'sid-1', subject: 'subject-1', boundaries: {}, ...target,
      });
      return token;
    },
  };
}

async function signIn(coordinator: ReturnType<typeof scriptedProvider>['coordinator']): Promise<string> {
  const started = await coordinator.startSignIn();
  if (started.status !== 'started') throw new Error('not started');
  const result = await coordinator.completeSignIn({
    pendingSignInId: started.pendingSignInId, callbackParameters: new URLSearchParams({ code: 'code', state: 'state-1' }),
  });
  if (result.status !== 'signedIn') throw new Error(result.status);
  return result.sessionId;
}

describe('sign-in (CEA-SIGNIN-03, CEA-DENY-01)', () => {
  it('accepts an authorization response once and creates no session on access_denied', async () => {
    const { coordinator } = scriptedProvider();
    const started = await coordinator.startSignIn();
    if (started.status !== 'started') throw new Error('not started');
    const { pendingSignInId } = started;
    expect(await coordinator.completeSignIn({ pendingSignInId, callbackParameters: new URLSearchParams({ state: 'forged' }) }))
      .toEqual({ status: 'unknownSignIn' });
    expect(await coordinator.completeSignIn({
      pendingSignInId, callbackParameters: new URLSearchParams({ error: 'access_denied', state: 'state-1' }),
    })).toEqual({ status: 'accessDenied' });
    expect(await coordinator.completeSignIn({
      pendingSignInId, callbackParameters: new URLSearchParams({ code: 'code', state: 'state-1' }),
    })).toEqual({ status: 'unknownSignIn' });
  });
});

describe('expired sign-in (CEA-SIGNIN-03)', () => {
  it('rejects an expired pending sign-in before the token endpoint, also with a store that does not filter by expiry', async () => {
    // A store that keeps and returns expired pending sign-ins.
    const store = createDevelopmentMemorySessionStore();
    const unfiltered: SessionStore = {
      ...store,
      savePendingSignIn: (id, pending) => store.savePendingSignIn(id, pending, 0),
      claimPendingSignIn: (id, state) => store.claimPendingSignIn(id, state, 0),
    };
    const { coordinator, advance, exchanges } = scriptedProvider({ sessions: unfiltered });
    const started = await coordinator.startSignIn();
    if (started.status !== 'started') throw new Error('not started');
    advance(started.lifetimeMs);

    expect(await coordinator.completeSignIn({
      pendingSignInId: started.pendingSignInId, callbackParameters: new URLSearchParams({ code: 'code', state: 'state-1' }),
    })).toEqual({ status: 'failed' });
    expect(exchanges()).toBe(0);
  });
});

describe('refresh (CEA-SESSION-01, CEA-REFRESH-01 to -03)', () => {
  it('refreshes once for concurrent requests of an expired session and presents the rotated token next time', async () => {
    const { coordinator, refreshes, advance } = scriptedProvider();
    const sessionId = await signIn(coordinator);
    advance(301_000);
    const results = await Promise.all(Array.from({ length: 5 }, () => coordinator.authorize(sessionId)));
    expect(results.map((result) => result.status)).toEqual(Array(5).fill('authorized'));
    expect(refreshes).toEqual(['refresh-0']);
    advance(301_000);
    expect((await coordinator.authorize(sessionId)).status).toBe('authorized');
    expect(refreshes).toEqual(['refresh-0', 'refresh-1']);
  });

  it.each(['rejected', 'unavailable'] as const)('ends the session when the refresh is %s and never retries it', async (status) => {
    const { coordinator, refreshes, advance, failRefresh } = scriptedProvider();
    const sessionId = await signIn(coordinator);
    advance(301_000);
    failRefresh(status);
    expect(await Promise.all([coordinator.authorize(sessionId), coordinator.authorize(sessionId)]))
      .toEqual([{ status: 'sessionExpired' }, { status: 'sessionExpired' }]);
    expect(await coordinator.authorize(sessionId)).toEqual({ status: 'sessionExpired' });
    expect(refreshes).toEqual(['refresh-0']);
  });

  it('keeps independent sessions independent', async () => {
    const { coordinator, advance } = scriptedProvider();
    const first = await signIn(coordinator);
    advance(301_000);
    const second = await signIn(coordinator);
    expect((await coordinator.authorize(second)).status).toBe('authorized');
    expect((await coordinator.authorize(first)).status).toBe('authorized');
  });
});

describe('back-channel logout (CEA-LOGOUT-03 to -07)', () => {
  it('applies a token once and acknowledges its repetition', async () => {
    const { coordinator, logoutToken } = scriptedProvider();
    const sessionId = await signIn(coordinator);
    const token = logoutToken('jti-1', {});
    expect(await coordinator.receiveLogoutToken(token)).toBe('applied');
    expect(await coordinator.receiveLogoutToken(token)).toBe('applied');
    expect(await coordinator.authorize(sessionId)).toEqual({ status: 'sessionExpired' });
  });

  it('keeps a session restored within the same central session (same sid, newer version)', async () => {
    const { coordinator, logoutToken, setVersions } = scriptedProvider({ versions: { access: 1 } });
    const old = await signIn(coordinator);
    setVersions({ access: 3 });
    const restored = await signIn(coordinator);
    expect(await coordinator.receiveLogoutToken(logoutToken('jti-1', { boundaries: { access: 2 } }))).toBe('applied');
    expect(await coordinator.authorize(old)).toEqual({ status: 'sessionExpired' });
    expect((await coordinator.authorize(restored)).status).toBe('authorized');
  });

  it('rejects an invalid token without changing a session', async () => {
    const { coordinator } = scriptedProvider();
    const sessionId = await signIn(coordinator);
    expect(await coordinator.receiveLogoutToken('forged')).toBe('invalid');
    expect((await coordinator.authorize(sessionId)).status).toBe('authorized');
  });

  it('does not let a sign-in that was running when the logout arrived create the addressed session', async () => {
    const { coordinator, logoutToken, holdCompletion } = scriptedProvider({ versions: { access: 1 } });
    const release = holdCompletion();
    const signingIn = signIn(coordinator);
    expect(await coordinator.receiveLogoutToken(logoutToken('jti-2', { boundaries: { access: 2 } }))).toBe('applied');
    release();
    expect(await coordinator.authorize(await signingIn)).toEqual({ status: 'sessionExpired' });
  });

  it('keeps a running sign-in whose versions are at or above the boundary', async () => {
    const { coordinator, logoutToken, holdCompletion } = scriptedProvider({ versions: { access: 3 } });
    const release = holdCompletion();
    const signingIn = signIn(coordinator);
    expect(await coordinator.receiveLogoutToken(logoutToken('jti-3', { boundaries: { access: 2 } }))).toBe('applied');
    release();
    expect((await coordinator.authorize(await signingIn)).status).toBe('authorized');
  });
});

describe('logout tokens accepted within the clock tolerance after exp (CEA-LOGOUT-05, CEA-LOGOUT-07)', () => {
  it('retains them until exp plus the tolerance: a replay is not applied again and a later sign-in ends', async () => {
    const { privateKey, publicKey } = await generateKeyPair('RS256');
    const keys = createLocalJWKSet({ keys: [{ ...(await exportJWK(publicKey)), kid: 'key-1', alg: 'RS256' }] });
    const ledger = createDevelopmentMemoryReplayLedger();
    const recorded: boolean[] = [];
    const replayLedger: ReplayLedger = {
      ...ledger,
      record: async (target, now) => {
        const first = await ledger.record(target, now);
        recorded.push(first);
        return first;
      },
    };
    let validator: ReturnType<typeof createTokenValidator> | undefined;
    const { coordinator, advance, now } = scriptedProvider({
      replayLedger, validateLogoutToken: (token) => validator!.validateLogoutToken(token),
    });
    // The default clock tolerance of 30 seconds.
    validator = createTokenValidator({ issuer: 'https://login.example/realms/cea', clientId: 'app-demo', keys, now });
    const issuedAt = Math.floor(now() / 1_000);
    const token = await new SignJWT({
      iss: 'https://login.example/realms/cea', aud: 'app-demo', iat: issuedAt, exp: issuedAt + 120, jti: 'jti-late',
      sid: 'sid-1', events: { 'http://schemas.openid.net/event/backchannel-logout': {} },
    }).setProtectedHeader({ alg: 'RS256', kid: 'key-1', typ: 'logout+jwt' }).sign(privateKey);

    advance(130_000);
    expect(await coordinator.receiveLogoutToken(token)).toBe('applied');
    advance(10_000);
    expect(await coordinator.receiveLogoutToken(token)).toBe('applied');
    expect(recorded).toEqual([true, false]);
    expect(await coordinator.authorize(await signIn(coordinator))).toEqual({ status: 'sessionExpired' });
  });
});

describe('local sign-out', () => {
  it('cancels a running sign-in and ends the session', async () => {
    const { coordinator, holdCompletion } = scriptedProvider();
    const sessionId = await signIn(coordinator);
    const started = await coordinator.startSignIn();
    if (started.status !== 'started') throw new Error('not started');
    const release = holdCompletion();
    const completing = coordinator.completeSignIn({
      pendingSignInId: started.pendingSignInId, callbackParameters: new URLSearchParams({ code: 'c', state: 'state-1' }),
    });
    await coordinator.signOut({ pendingSignInId: started.pendingSignInId, sessionId });
    release();
    expect(await completing).toEqual({ status: 'failed' });
    expect(await coordinator.authorize(sessionId)).toEqual({ status: 'sessionExpired' });
  });
});

describe('development lock', () => {
  it('runs tasks of one key one after another and keeps going after a failure', async () => {
    const lock = createDevelopmentMemoryLock();
    const events: string[] = [];
    const task = (name: string, fail = false) => lock.withLock('key', async () => {
      events.push(`start ${name}`);
      await new Promise((resolve) => setTimeout(resolve, 5));
      events.push(`end ${name}`);
      if (fail) throw new Error(name);
      return name;
    });
    const results = await Promise.allSettled([task('a', true), task('b')]);
    expect(results.map((result) => result.status)).toEqual(['rejected', 'fulfilled']);
    expect(events).toEqual(['start a', 'end a', 'start b', 'end b']);
  });
});
