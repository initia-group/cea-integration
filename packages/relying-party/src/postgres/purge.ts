import type { PostgresPool } from './pool.js';
import { postgresStorageTables } from './tables.js';

/** How many entries {@link purgeExpiredPostgresStorage} removed, per kind. */
export interface PostgresStoragePurgeResult {
  readonly pendingSignIns: number;
  readonly endedSessions: number;
  readonly logoutTokens: number;
}

const { pendingSignIns, sessions, logoutTokens } = postgresStorageTables;

/**
 * Removes pending sign-ins that expired, ended sessions whose `ended`
 * reporting is over and logout tokens past their retention (`retainUntil`).
 * Active sessions stay. The application decides when to call it, for example
 * every few minutes from one instance; calls from several instances are safe.
 */
export async function purgeExpiredPostgresStorage(
  settings: { readonly pool: PostgresPool; readonly now: number },
): Promise<PostgresStoragePurgeResult> {
  const { pool, now } = settings;
  const removed = async (sql: string) => (await pool.query(sql, [now])).rowCount ?? 0;
  return {
    pendingSignIns: await removed(`DELETE FROM ${pendingSignIns} WHERE expires_at <= $1`),
    endedSessions: await removed(`DELETE FROM ${sessions} WHERE session IS NULL AND ended_until <= $1`),
    logoutTokens: await removed(`DELETE FROM ${logoutTokens} WHERE retain_until <= $1`),
  };
}
