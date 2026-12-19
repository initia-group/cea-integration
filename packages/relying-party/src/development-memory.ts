import type { LogoutTarget } from './version-boundary.js';
import type { LocalSession, Lock, PendingSignIn, ReplayLedger, SessionStore } from './storage.js';

// Development-only implementations: everything lives in this process's memory.
// A restart ends every session and forgets every logout token, and several
// processes do not share sessions, ledger or locks. Do not use them in production.

/** How long an ended session ID is reported as `ended`. */
export const defaultEndedSessionRetentionMs = 10 * 60 * 1_000;

function forgetExpired<T>(entries: Map<string, T>, expiresAt: (entry: T) => number, now: number): void {
  for (const [key, entry] of entries) {
    if (expiresAt(entry) <= now) entries.delete(key);
  }
}

/** Development only: an in-memory {@link SessionStore}. */
export function createDevelopmentMemorySessionStore(options: { readonly endedRetentionMs?: number } = {}): SessionStore {
  const endedRetentionMs = options.endedRetentionMs ?? defaultEndedSessionRetentionMs;
  const pending = new Map<string, PendingSignIn>();
  const completing = new Map<string, PendingSignIn>();
  const sessions = new Map<string, { session: LocalSession; revision: string }>();
  /** Ended session ID → time until which it is reported as ended. */
  const ended = new Map<string, number>();
  let revisions = 0;
  const store = (id: string, session: LocalSession): string => {
    const revision = String(++revisions);
    sessions.set(id, { session, revision });
    ended.delete(id);
    return revision;
  };

  return {
    async savePendingSignIn(id, signIn, now) {
      forgetExpired(pending, (entry) => entry.expiresAt, now);
      forgetExpired(completing, (entry) => entry.expiresAt, now);
      pending.set(id, signIn);
    },
    async claimPendingSignIn(id, state, now) {
      forgetExpired(pending, (entry) => entry.expiresAt, now);
      forgetExpired(completing, (entry) => entry.expiresAt, now);
      const signIn = pending.get(id);
      if (signIn === undefined || signIn.state !== state) return null;
      pending.delete(id);
      completing.set(id, signIn);
      return signIn;
    },
    async completePendingSignIn(id, state) {
      const current = completing.get(id);
      completing.delete(id);
      return current?.state === state;
    },
    async cancelPendingSignIn(id) {
      pending.delete(id);
      completing.delete(id);
    },
    async readSession(id) {
      const stored = sessions.get(id);
      if (stored !== undefined) return stored;
      return ended.has(id) ? 'ended' : null;
    },
    async createSession(id, session) {
      store(id, session);
    },
    async replaceSession(id, expectedRevision, session) {
      return sessions.get(id)?.revision === expectedRevision ? store(id, session) : null;
    },
    async endSession(id, now) {
      forgetExpired(ended, (until) => until, now);
      sessions.delete(id);
      ended.set(id, now + endedRetentionMs);
    },
    async deleteSession(id) {
      sessions.delete(id);
      ended.delete(id);
    },
    async findSessions(address) {
      return [...sessions].filter(([, { session }]) => 'sessionId' in address
        ? session.identity.sessionId === address.sessionId : session.identity.subject === address.subject)
        .map(([id, { session }]) => ({ id, session }));
    },
  };
}

/** Development only: an in-memory {@link ReplayLedger}. */
export function createDevelopmentMemoryReplayLedger(): ReplayLedger {
  const targets = new Map<string, LogoutTarget>();
  return {
    async record(target, now) {
      forgetExpired(targets, (entry) => entry.retainUntil, now);
      if (targets.has(target.tokenId)) return false;
      targets.set(target.tokenId, target);
      return true;
    },
    async activeTargets(now) {
      forgetExpired(targets, (entry) => entry.retainUntil, now);
      return [...targets.values()];
    },
  };
}

/** Development only: a {@link Lock} for a single process. */
export function createDevelopmentMemoryLock(): Lock {
  const tails = new Map<string, Promise<unknown>>();
  return {
    async withLock(key, task) {
      const previous = tails.get(key) ?? Promise.resolve();
      const run = previous.then(task, task);
      const tail = run.catch(() => {});
      tails.set(key, tail);
      try {
        return await run;
      } finally {
        if (tails.get(key) === tail) tails.delete(key);
      }
    },
  };
}
