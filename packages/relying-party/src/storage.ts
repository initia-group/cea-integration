import type { AuthorizationTransaction, TokenSet } from './provider.js';
import type { LogoutTarget } from './version-boundary.js';

/** How long an ended session ID is reported as `ended`. */
export const defaultEndedSessionRetentionMs = 10 * 60 * 1_000;

/** A started sign-in, bound to the browser that started it. */
export interface PendingSignIn extends AuthorizationTransaction {
  /** Unix milliseconds after which the sign-in can no longer complete. */
  readonly expiresAt: number;
}

/** A local session: its validated tokens and when it was created. */
export interface LocalSession extends TokenSet {
  readonly createdAt: number;
}

/** A stored session and the revision that a compare-and-set must name to replace it. */
export interface StoredSession {
  readonly session: LocalSession;
  readonly revision: string;
}

/** How a logout token addresses sessions (`CEA-LOGOUT-03`). */
export type SessionAddress = { readonly sessionId: string } | { readonly subject: string };

/**
 * Persistence of pending sign-ins and local sessions. Replace the development
 * implementation with a shared, durable store in production. Every operation
 * on one key must be atomic; `replaceSession` is a compare-and-set.
 */
export interface SessionStore {
  savePendingSignIn(id: string, pending: PendingSignIn, now: number): Promise<void>;
  /**
   * Returns an unexpired pending sign-in whose `state` matches and marks it as
   * completing, so that each authorization response is accepted at most once
   * (`CEA-SIGNIN-03`). A mismatching state leaves the pending sign-in usable.
   */
  claimPendingSignIn(id: string, state: string, now: number): Promise<PendingSignIn | null>;
  /** Removes a claimed sign-in; `true` only if it was not cancelled in the meantime. */
  completePendingSignIn(id: string, state: string): Promise<boolean>;
  /** Cancels a pending or completing sign-in, for example on local sign-out. */
  cancelPendingSignIn(id: string): Promise<void>;
  /** `ended` stays reported for a while after {@link endSession}, so that late requests learn that the session expired. */
  readSession(id: string): Promise<StoredSession | 'ended' | null>;
  createSession(id: string, session: LocalSession): Promise<void>;
  /** Replaces the session only if it still has `expectedRevision`; returns the new revision or `null`. */
  replaceSession(id: string, expectedRevision: string, session: LocalSession): Promise<string | null>;
  /** Drops the session's tokens and reports the ID as `ended` for a while. */
  endSession(id: string, now: number): Promise<void>;
  /** Forgets a session without a trace, for example one replaced by a new sign-in. */
  deleteSession(id: string): Promise<void>;
  /** IDs of the stored sessions with the given `sid`, or the given `sub`. */
  findSessions(address: SessionAddress): Promise<readonly { readonly id: string; readonly session: LocalSession }[]>;
}

/**
 * Validated logout tokens, kept at least until their
 * {@link LogoutTarget.retainUntil}, which is `exp` plus the clock tolerance,
 * because a token is accepted up to then: repeated tokens are recognized by
 * `jti` (`CEA-LOGOUT-05`), and sign-ins or refreshes that finish later are
 * checked against them (`CEA-LOGOUT-07`). Replace the development
 * implementation with a shared, durable ledger in production.
 */
export interface ReplayLedger {
  /** Records the token; `false` when a token with the same `jti` was recorded before. Atomic per `jti`. */
  record(target: LogoutTarget, now: number): Promise<boolean>;
  /** The recorded tokens whose `retainUntil` lies ahead. */
  activeTargets(now: number): Promise<readonly LogoutTarget[]>;
}

/**
 * Mutual exclusion per key. Refreshes of one session run under its lock, so
 * that no refresh token is presented twice (`CEA-REFRESH-01`). In production
 * with several processes it must be a distributed lock.
 */
export interface Lock {
  withLock<T>(key: string, task: () => Promise<T>): Promise<T>;
}
