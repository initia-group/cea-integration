import type { CeaVersions, SessionIdentity } from './claims.js';

/** A validated logout token, reduced to what selects and guards sessions. */
export interface LogoutTarget {
  /** `sid` of the token; when present it alone addresses sessions (`CEA-LOGOUT-03`). */
  readonly sessionId?: string;
  /** `sub` of the token; addresses sessions when the token has no `sid`. */
  readonly subject?: string;
  /** `jti`, the key of the replay ledger (`CEA-LOGOUT-05`). */
  readonly tokenId: string;
  /**
   * `exp` plus the clock tolerance, in Unix milliseconds: the token is accepted
   * until then, so the replay ledger keeps it at least until then
   * (`CEA-LOGOUT-05`, `CEA-LOGOUT-07`).
   */
  readonly retainUntil: number;
  /** The `cea_<kind>_version_boundary` claims the token carries; empty for a regular logout. */
  readonly boundaries: CeaVersions;
}

/**
 * The version-boundary rule as a pure function: whether a validated logout
 * token ends a local session. The coordinator applies it to the addressed
 * sessions on delivery and, while the replay ledger retains the token (until
 * {@link LogoutTarget.retainUntil}), to every session a sign-in or refresh
 * stores afterwards (`CEA-LOGOUT-07`).
 *
 * - `CEA-LOGOUT-03`: the token addresses sessions by its `sid`; without `sid`,
 *   by its `sub`.
 * - `CEA-LOGOUT-04`: for every boundary the token carries, the session's
 *   version of that kind must be below the boundary or missing. A token
 *   without boundaries ends every addressed session.
 */
export function logoutEndsSession(target: LogoutTarget, session: SessionIdentity): boolean {
  const addressed = target.sessionId !== undefined
    ? session.sessionId === target.sessionId
    : target.subject !== undefined && session.subject === target.subject;
  if (!addressed) return false;
  return Object.entries(target.boundaries).every(([kind, boundary]) => {
    const version = session.versions[kind as keyof CeaVersions];
    return version === undefined || version < boundary;
  });
}
