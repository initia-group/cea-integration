import { createHash } from 'node:crypto';
import type { Lock } from '../storage.js';
import type { PostgresPool } from './pool.js';

export interface PostgresLockSettings {
  /** The application's pool. A held lock occupies one of its connections while the task runs. */
  readonly pool: PostgresPool;
  /** How long to wait before trying a held lock again; default 50 ms, plus up to the same again at random. */
  readonly retryIntervalMs?: number;
}

/** First key of the two-key advisory locks: "CEAR", so that other advisory locks of the database stay apart. */
const lockNamespace = 0x43454152;
const defaultRetryIntervalMs = 50;

/** Second key: 32 bits of the SHA-256 of the key. Two keys that collide only wait for each other. */
const lockKey = (key: string) => createHash('sha256').update(key).digest().readInt32BE(0);
const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * A {@link Lock} across every process that shares the database: a PostgreSQL
 * session-level advisory lock, held on one connection only while the task
 * runs. A waiting caller holds no connection; it tries again after
 * `retryIntervalMs`, so waiters never exhaust the pool that the task itself
 * needs. If the process dies, PostgreSQL releases the lock with the connection.
 */
export function createPostgresLock(settings: PostgresLockSettings): Lock {
  const { pool } = settings;
  const retryIntervalMs = settings.retryIntervalMs ?? defaultRetryIntervalMs;
  return {
    async withLock(key, task) {
      const second = lockKey(key);
      for (;;) {
        const client = await pool.connect();
        let acquired = false;
        try {
          const result = await client.query<{ acquired: boolean }>(
            'SELECT pg_try_advisory_lock($1, $2) AS acquired', [lockNamespace, second]);
          acquired = result.rows[0]?.acquired === true;
        } catch (error) {
          client.release(error instanceof Error ? error : true);
          throw error;
        }
        if (!acquired) {
          client.release();
          await delay(retryIntervalMs + Math.random() * retryIntervalMs);
          continue;
        }
        try {
          return await task();
        } finally {
          try {
            await client.query('SELECT pg_advisory_unlock($1, $2)', [lockNamespace, second]);
            client.release();
          } catch (error) {
            // Discarding the connection ends its database session, which releases the lock.
            client.release(error instanceof Error ? error : true);
          }
        }
      }
    },
  };
}
