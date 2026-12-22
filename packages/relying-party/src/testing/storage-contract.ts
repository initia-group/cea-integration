import { describe, expect, it } from 'vitest';
import type { LocalSession, Lock, PendingSignIn, ReplayLedger, SessionStore } from '../storage.js';
import type { LogoutTarget } from '../version-boundary.js';

/** One storage backend under test: its three implementations and a second lock that shares the backend. */
export interface StorageUnderTest {
  readonly sessions: SessionStore;
  readonly replayLedger: ReplayLedger;
  readonly lock: Lock;
  /** A lock of another instance over the same backend, for example over a second pool. */
  readonly otherInstanceLock: Lock;
  /** How long an ended session is reported as `ended`. */
  readonly endedRetentionMs: number;
}

export const contractNow = Date.UTC(2026, 11, 22, 12);

export const pendingSignIn = (state: string, expiresAt = contractNow + 60_000): PendingSignIn =>
  ({ state, nonce: `nonce-${state}`, codeVerifier: `verifier-${state}`, expiresAt });

export const localSession = (options: { subject?: string; sessionId?: string; generation?: number } = {}): LocalSession => ({
  identity: {
    subject: options.subject ?? 'subject-1',
    ...(options.sessionId === undefined ? {} : { sessionId: options.sessionId }),
    email: 'person@example.com',
    versions: { access: 1, account: 2 },
  },
  accessToken: `access-token-${options.generation ?? 0}`,
  accessTokenExpiresAt: contractNow + 300_000,
  refreshToken: `refresh-token-${options.generation ?? 0}`,
  idToken: `id-token-${options.generation ?? 0}`,
  createdAt: contractNow,
});

export const logoutTarget = (tokenId: string, retainUntil = contractNow + 60_000): LogoutTarget =>
  ({ tokenId, sessionId: 'sid-1', retainUntil, boundaries: { access: 3 } });

const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * The behavior every `SessionStore`, `ReplayLedger` and `Lock` must show, run
 * against each implementation of the library. `setup` returns a fresh, empty
 * backend for every test.
 */
export function describeStorageContract(name: string, setup: () => Promise<StorageUnderTest>): void {
  describe(`${name}: SessionStore`, () => {
    it('claims a pending sign-in once, only with its state and only before it expires', async () => {
      const { sessions } = await setup();
      await sessions.savePendingSignIn('pending-1', pendingSignIn('state-1'), contractNow);

      expect(await sessions.claimPendingSignIn('pending-1', 'forged', contractNow)).toBeNull();
      expect(await sessions.claimPendingSignIn('pending-1', 'state-1', contractNow)).toEqual(pendingSignIn('state-1'));
      expect(await sessions.claimPendingSignIn('pending-1', 'state-1', contractNow)).toBeNull();

      await sessions.savePendingSignIn('pending-2', pendingSignIn('state-2'), contractNow);
      expect(await sessions.claimPendingSignIn('pending-2', 'state-2', contractNow + 60_000)).toBeNull();
    });

    it('completes a claimed sign-in only if it was not cancelled meanwhile', async () => {
      const { sessions } = await setup();
      await sessions.savePendingSignIn('pending-1', pendingSignIn('state-1'), contractNow);
      await sessions.claimPendingSignIn('pending-1', 'state-1', contractNow);
      expect(await sessions.completePendingSignIn('pending-1', 'state-1')).toBe(true);
      expect(await sessions.completePendingSignIn('pending-1', 'state-1')).toBe(false);

      await sessions.savePendingSignIn('pending-2', pendingSignIn('state-2'), contractNow);
      await sessions.claimPendingSignIn('pending-2', 'state-2', contractNow);
      await sessions.cancelPendingSignIn('pending-2');
      expect(await sessions.completePendingSignIn('pending-2', 'state-2')).toBe(false);

      await sessions.savePendingSignIn('pending-3', pendingSignIn('state-3'), contractNow);
      await sessions.cancelPendingSignIn('pending-3');
      expect(await sessions.claimPendingSignIn('pending-3', 'state-3', contractNow)).toBeNull();
    });

    it('lets exactly one of concurrent claims of the same sign-in win', async () => {
      const { sessions } = await setup();
      await sessions.savePendingSignIn('pending-1', pendingSignIn('state-1'), contractNow);
      const claims = await Promise.all(Array.from({ length: 8 }, () => sessions.claimPendingSignIn('pending-1', 'state-1', contractNow)));
      expect(claims.filter((claim) => claim !== null)).toHaveLength(1);
    });

    it('stores, reads and replaces a session by compare-and-set on its revision', async () => {
      const { sessions } = await setup();
      expect(await sessions.readSession('session-1')).toBeNull();
      await sessions.createSession('session-1', localSession({ sessionId: 'sid-1' }));
      const stored = await sessions.readSession('session-1');
      if (stored === null || stored === 'ended') throw new Error('session missing');
      expect(stored.session).toEqual(localSession({ sessionId: 'sid-1' }));

      const next = await sessions.replaceSession('session-1', stored.revision, localSession({ sessionId: 'sid-1', generation: 1 }));
      expect(next).not.toBeNull();
      expect(next).not.toBe(stored.revision);
      expect(await sessions.replaceSession('session-1', stored.revision, localSession({ generation: 2 }))).toBeNull();
      expect(await sessions.readSession('session-1')).toEqual({ session: localSession({ sessionId: 'sid-1', generation: 1 }), revision: next });
      expect(await sessions.replaceSession('unknown', stored.revision, localSession())).toBeNull();
    });

    it('lets exactly one of concurrent compare-and-sets on the same revision win', async () => {
      const { sessions } = await setup();
      await sessions.createSession('session-1', localSession());
      const stored = await sessions.readSession('session-1');
      if (stored === null || stored === 'ended') throw new Error('session missing');

      const results = await Promise.all(Array.from({ length: 8 }, (_, index) =>
        sessions.replaceSession('session-1', stored.revision, localSession({ generation: index + 1 }))));
      const winners = results.flatMap((revision, index) => (revision === null ? [] : [{ revision, generation: index + 1 }]));
      expect(winners).toHaveLength(1);
      expect(await sessions.readSession('session-1'))
        .toEqual({ session: localSession({ generation: winners[0]!.generation }), revision: winners[0]!.revision });
    });

    it('reports an ended session as ended and forgets a deleted one', async () => {
      const { sessions } = await setup();
      await sessions.createSession('session-1', localSession({ sessionId: 'sid-1' }));
      await sessions.endSession('session-1', contractNow);
      expect(await sessions.readSession('session-1')).toBe('ended');
      expect(await sessions.findSessions({ sessionId: 'sid-1' })).toEqual([]);

      await sessions.createSession('session-2', localSession());
      await sessions.deleteSession('session-2');
      expect(await sessions.readSession('session-2')).toBeNull();
    });

    it('finds stored sessions by sid and by sub', async () => {
      const { sessions } = await setup();
      await sessions.createSession('session-1', localSession({ subject: 'subject-1', sessionId: 'sid-1' }));
      await sessions.createSession('session-2', localSession({ subject: 'subject-1', sessionId: 'sid-2' }));
      await sessions.createSession('session-3', localSession({ subject: 'subject-2' }));

      expect(await sessions.findSessions({ sessionId: 'sid-1' }))
        .toEqual([{ id: 'session-1', session: localSession({ subject: 'subject-1', sessionId: 'sid-1' }) }]);
      const bySubject = await sessions.findSessions({ subject: 'subject-1' });
      expect(bySubject.map(({ id }) => id).sort()).toEqual(['session-1', 'session-2']);
      expect(await sessions.findSessions({ subject: 'subject-3' })).toEqual([]);
    });
  });

  describe(`${name}: ReplayLedger`, () => {
    it('records a jti once and reports it while its retention lasts', async () => {
      const { replayLedger } = await setup();
      expect(await replayLedger.record(logoutTarget('jti-1'), contractNow)).toBe(true);
      expect(await replayLedger.record(logoutTarget('jti-1'), contractNow + 1_000)).toBe(false);
      expect(await replayLedger.activeTargets(contractNow)).toEqual([logoutTarget('jti-1')]);
      expect(await replayLedger.activeTargets(contractNow + 60_000)).toEqual([]);
    });

    it('accepts exactly one of concurrent records of the same jti', async () => {
      const { replayLedger } = await setup();
      const results = await Promise.all(Array.from({ length: 8 }, () => replayLedger.record(logoutTarget('jti-1'), contractNow)));
      expect(results.filter(Boolean)).toHaveLength(1);
    });
  });

  describe(`${name}: Lock`, () => {
    it('runs tasks of one key one after another, across instances, and releases the lock after a failure', async () => {
      const { lock, otherInstanceLock } = await setup();
      const events: string[] = [];
      const task = (label: string, fail = false) => async () => {
        events.push(`${label} start`);
        await delay(30);
        events.push(`${label} end`);
        if (fail) throw new Error(label);
        return label;
      };

      const results = await Promise.allSettled([
        lock.withLock('session-1', task('a', true)),
        otherInstanceLock.withLock('session-1', task('b')),
        lock.withLock('session-1', task('c')),
      ]);
      expect(results.map((result) => result.status)).toEqual(['rejected', 'fulfilled', 'fulfilled']);
      for (let index = 0; index < events.length; index += 2) {
        expect(events[index + 1]).toBe(events[index]!.replace('start', 'end'));
      }
    });

    it('does not block tasks of other keys', async () => {
      const { lock, otherInstanceLock } = await setup();
      let release!: () => void;
      const held = lock.withLock('session-1', () => new Promise<void>((resolve) => { release = resolve; }));
      await delay(20);
      expect(await otherInstanceLock.withLock('session-2', async () => 'other key')).toBe('other key');
      release();
      await held;
    });
  });
}
