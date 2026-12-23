import { createHash } from 'node:crypto';
import type { PostgresClient, PostgresPool } from './pool.js';
import { postgresStorageTables, postgresStorageTablesSql } from './tables.js';

/** One forward-only migration of the PostgreSQL storage tables. */
export interface PostgresStorageMigration {
  /** Stable ID; never changes once released. */
  readonly id: string;
  /** The statements of the migration, run in one transaction. */
  readonly sql: string;
}

/**
 * The ordered, forward-only migrations of the PostgreSQL storage tables, for
 * {@link migratePostgresStorage} or the application's own migration tool.
 * The first one creates the tables of 0.3.0.
 */
export const postgresStorageMigrations: readonly PostgresStorageMigration[] = Object.freeze([
  Object.freeze({ id: '0001-create-storage-tables', sql: postgresStorageTablesSql }),
]);

export interface PostgresStorageMigrationSettings {
  /** The application's pool. The tables follow its `search_path`. */
  readonly pool: PostgresPool;
}

export interface PostgresStorageMigrationResult {
  /** IDs of the migrations this call applied, in order; empty when the tables were up to date. */
  readonly applied: readonly string[];
}

/** Records the applied migrations; like the storage tables, it follows the `search_path`. */
const trackingTable = 'cea_relying_party_migrations';
/** Advisory lock keys: "CEAM", apart from the "CEAR" keys of the storage lock, and the migrations. */
const lockNamespace = 0x4345414d;
const lockKey = 1;

const checksum = (sql: string) => createHash('sha256').update(sql).digest('hex');

const exists = async (client: PostgresClient, table: string) =>
  (await client.query<{ found: boolean }>('SELECT to_regclass($1) IS NOT NULL AS found', [table])).rows[0]?.found === true;

/**
 * Applies the missing {@link postgresStorageMigrations} to the application's
 * database. The library changes the database only in this call. A
 * session-level advisory lock serializes concurrent calls, so that every
 * migration is applied once even when several instances migrate at the same
 * time. Each migration runs in its own transaction and is recorded with the
 * SHA-256 of its SQL; an applied migration whose SQL differs stops the call
 * with an error before anything changes. Tables created with 0.3.0 without the
 * tracking table count as the first migration.
 */
export async function migratePostgresStorage(
  settings: PostgresStorageMigrationSettings,
): Promise<PostgresStorageMigrationResult> {
  const client = await settings.pool.connect();
  let failure: Error | undefined;
  try {
    await client.query('SELECT pg_advisory_lock($1, $2)', [lockNamespace, lockKey]);
    // After a failed migration the connection is discarded, which ends its session and releases the lock;
    // a failing unlock (for example on a lost connection) must not replace the original error.
    const result = await migrateLocked(client);
    await client.query('SELECT pg_advisory_unlock($1, $2)', [lockNamespace, lockKey]);
    return result;
  } catch (error) {
    failure = error instanceof Error ? error : new Error(String(error));
    throw error;
  } finally {
    // Discarding the connection after a failure ends its session, which also releases the lock.
    client.release(failure);
  }
}

/**
 * Rolls back after a failed statement. The original error is what the caller
 * needs; a failing ROLLBACK (for example on a lost connection) is ignored,
 * since the connection is discarded and its session ends.
 */
async function rollback(client: PostgresClient): Promise<void> {
  await client.query('ROLLBACK').catch(() => undefined);
}

async function migrateLocked(client: PostgresClient): Promise<PostgresStorageMigrationResult> {
  if (!(await exists(client, trackingTable))) {
    const storageTables = Object.values(postgresStorageTables);
    const present = [];
    for (const table of storageTables) if (await exists(client, table)) present.push(table);
    if (present.length > 0 && present.length < storageTables.length) {
      throw new Error(
        `Cannot migrate the relying-party storage: found only some of its tables (${present.join(', ')}). ` +
        'Create the missing ones or remove these before migrating.');
    }
    await client.query('BEGIN');
    try {
      await client.query(`CREATE TABLE ${trackingTable} (
        id text PRIMARY KEY,
        checksum text NOT NULL,
        applied_at timestamptz NOT NULL DEFAULT now()
      )`);
      if (present.length === storageTables.length) {
        // The tables of 0.3.0, created from postgresStorageTablesSql: the first migration.
        const first = postgresStorageMigrations[0]!;
        await client.query(`INSERT INTO ${trackingTable} (id, checksum) VALUES ($1, $2)`, [first.id, checksum(first.sql)]);
      }
      await client.query('COMMIT');
    } catch (error) {
      await rollback(client);
      throw error;
    }
  }

  const recorded = await client.query<{ id: string; checksum: string }>(`SELECT id, checksum FROM ${trackingTable}`);
  const applied = new Map(recorded.rows.map((row) => [row.id, row.checksum]));
  for (const migration of postgresStorageMigrations) {
    const stored = applied.get(migration.id);
    if (stored !== undefined && stored !== checksum(migration.sql)) {
      throw new Error(
        `The applied relying-party storage migration ${migration.id} differs from the migration of this package version ` +
        '(checksum mismatch). Restore the released package; applied migrations must never change.');
    }
  }

  const appliedNow: string[] = [];
  for (const migration of postgresStorageMigrations) {
    if (applied.has(migration.id)) continue;
    await client.query('BEGIN');
    try {
      await client.query(migration.sql);
      await client.query(`INSERT INTO ${trackingTable} (id, checksum) VALUES ($1, $2)`, [migration.id, checksum(migration.sql)]);
      await client.query('COMMIT');
    } catch (error) {
      await rollback(client);
      throw error;
    }
    appliedNow.push(migration.id);
  }
  return { applied: appliedNow };
}
