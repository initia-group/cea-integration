import type { ReplayLedger } from '../storage.js';
import type { LogoutTarget } from '../version-boundary.js';
import type { PostgresPool } from './pool.js';
import { postgresStorageTables } from './tables.js';

export interface PostgresReplayLedgerSettings {
  /** The application's pool; its database must be migrated (`migratePostgresStorage`). */
  readonly pool: PostgresPool;
}

const { logoutTokens } = postgresStorageTables;

/**
 * A {@link ReplayLedger} in PostgreSQL. `record` is one atomic statement per
 * `jti`; a `jti` whose retention has passed may be recorded again, like a new
 * token. Entries stay until {@link purgeExpiredPostgresStorage} removes them.
 */
export function createPostgresReplayLedger(settings: PostgresReplayLedgerSettings): ReplayLedger {
  const { pool } = settings;
  return {
    async record(target, now) {
      const result = await pool.query(
        `INSERT INTO ${logoutTokens} (token_id, target, retain_until) VALUES ($1, $2::jsonb, $3)
         ON CONFLICT (token_id) DO UPDATE SET target = excluded.target, retain_until = excluded.retain_until
         WHERE ${logoutTokens}.retain_until <= $4 RETURNING token_id`,
        [target.tokenId, JSON.stringify(target), target.retainUntil, now],
      );
      return result.rows.length === 1;
    },
    async activeTargets(now) {
      const result = await pool.query<{ target: string }>(
        `SELECT target::text AS target FROM ${logoutTokens} WHERE retain_until > $1 ORDER BY token_id`, [now]);
      return result.rows.map((row) => JSON.parse(row.target) as LogoutTarget);
    },
  };
}
