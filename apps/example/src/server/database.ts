import pg from 'pg';
import { migratePostgresStorage, purgeExpiredPostgresStorage } from '@initia-group/cea-relying-party/postgres';

/** How often the running application removes expired entries, as in the library README. */
const purgeIntervalMs = 10 * 60 * 1_000;

/** The application's own pool; the library never creates or ends it. */
export const createPool = (databaseUrl: string): pg.Pool => new pg.Pool({ connectionString: databaseUrl });

/** The migrate command: applies the library's missing migrations and reports their IDs. */
export async function migrateDatabase(databaseUrl: string): Promise<void> {
  const pool = createPool(databaseUrl);
  try {
    const { applied } = await migratePostgresStorage({ pool });
    console.log(applied.length === 0
      ? 'Reference application database is up to date.'
      : `Reference application database migrated: ${applied.join(', ')}.`);
  } finally {
    await pool.end();
  }
}

/** Removes expired entries every 10 minutes; a failed purge is reported and retried at the next interval. */
export function schedulePurge(pool: pg.Pool): () => void {
  const timer = setInterval(() => {
    purgeExpiredPostgresStorage({ pool, now: Date.now() }).catch((failure: unknown) => {
      console.error(`Purge of expired sign-ins, sessions and logout tokens failed: ${failure instanceof Error ? failure.message : String(failure)}`);
    });
  }, purgeIntervalMs);
  timer.unref();
  return () => { clearInterval(timer); };
}
