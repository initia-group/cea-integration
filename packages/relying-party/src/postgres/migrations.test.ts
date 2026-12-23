import { describe, expect, it } from 'vitest';
import { migratePostgresStorage } from './migrations.js';
import type { PostgresClient, PostgresPool, PostgresQueryResult } from './pool.js';

// The error handling of the migrate function without a database; its behavior
// on PostgreSQL is covered by postgres-storage.integration.test.ts.

const result = <Row>(rows: Row[]): PostgresQueryResult<Row> => ({ rows, rowCount: rows.length });

/** A connection that answers like an empty database and fails the statements `fails` names. */
function lostConnection(fails: (text: string) => Error | undefined) {
  const released: (Error | boolean | undefined)[] = [];
  const client: PostgresClient = {
    async query<Row>(text: string): Promise<PostgresQueryResult<Row>> {
      const failure = fails(text);
      if (failure) throw failure;
      if (text.startsWith('SELECT to_regclass')) return result([{ found: false }]) as PostgresQueryResult<Row>;
      return result([]);
    },
    release(error) { released.push(error); },
  };
  const pool: PostgresPool = { query: client.query.bind(client), connect: async () => client };
  return { pool, released };
}

describe('migratePostgresStorage when the connection fails', () => {
  it('reports the failed statement, not the failed ROLLBACK, and discards the connection', async () => {
    const original = new Error('connection terminated during CREATE TABLE');
    const { pool, released } = lostConnection((text) =>
      text.startsWith('CREATE TABLE') ? original : text === 'ROLLBACK' ? new Error('ROLLBACK failed') : undefined);
    await expect(migratePostgresStorage({ pool })).rejects.toBe(original);
    expect(released).toEqual([original]);
  });

  it('reports the failed migration, not the failed advisory unlock', async () => {
    const original = new Error('connection terminated during the migration');
    const { pool, released } = lostConnection((text) =>
      text.startsWith('CREATE TABLE') ? original
        : text === 'ROLLBACK' || text.startsWith('SELECT pg_advisory_unlock') ? new Error('not connected') : undefined);
    await expect(migratePostgresStorage({ pool })).rejects.toBe(original);
    expect(released).toEqual([original]);
  });

  it('reports a failed advisory unlock after a successful migration and discards the connection', async () => {
    const unlock = new Error('connection terminated during the unlock');
    const { pool, released } = lostConnection((text) => (text.startsWith('SELECT pg_advisory_unlock') ? unlock : undefined));
    await expect(migratePostgresStorage({ pool })).rejects.toBe(unlock);
    expect(released).toEqual([unlock]);
  });
});
