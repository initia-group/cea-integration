import { createHash, randomUUID } from 'node:crypto';
import { defaultEndedSessionRetentionMs } from '../storage.js';
import type { LocalSession, PendingSignIn, SessionStore } from '../storage.js';
import { createEncryption } from './encryption.js';
import type { PostgresStorageEncryptionKeys } from './encryption.js';
import type { PostgresPool } from './pool.js';
import { postgresStorageTables } from './tables.js';

export interface PostgresSessionStoreSettings {
  /** The application's pool; its database must be migrated (`migratePostgresStorage`). */
  readonly pool: PostgresPool;
  /** Encrypt the sign-in transactions and the session tokens at rest. */
  readonly encryptionKeys: PostgresStorageEncryptionKeys;
  /** How long an ended session ID is reported as `ended`; default {@link defaultEndedSessionRetentionMs}. */
  readonly endedRetentionMs?: number;
}

const { pendingSignIns, sessions } = postgresStorageTables;
const stateHash = (state: string) => createHash('sha256').update(state).digest('hex');

/**
 * A {@link SessionStore} in PostgreSQL, shared by every instance that uses the
 * same database. Each operation is one atomic statement; `replaceSession` is a
 * compare-and-set on the revision. Sign-in transactions and sessions are
 * encrypted at rest; `sub` and `sid` stay readable to address logout.
 */
export function createPostgresSessionStore(settings: PostgresSessionStoreSettings): SessionStore {
  const { pool } = settings;
  const encryption = createEncryption(settings.encryptionKeys);
  const endedRetentionMs = settings.endedRetentionMs ?? defaultEndedSessionRetentionMs;
  const pendingContext = (id: string) => `${pendingSignIns}:${id}`;
  const sessionContext = (id: string) => `${sessions}:${id}`;
  const readStored = (id: string, ciphertext: Uint8Array) => encryption.decrypt(ciphertext, sessionContext(id)) as LocalSession;

  return {
    async savePendingSignIn(id, pending) {
      await pool.query(
        `INSERT INTO ${pendingSignIns} (id, state_hash, status, transaction, expires_at) VALUES ($1, $2, 'pending', $3, $4)
         ON CONFLICT (id) DO UPDATE SET state_hash = excluded.state_hash, status = 'pending',
           transaction = excluded.transaction, expires_at = excluded.expires_at`,
        [id, stateHash(pending.state), encryption.encrypt(pending, pendingContext(id)), pending.expiresAt],
      );
    },
    async claimPendingSignIn(id, state, now) {
      const result = await pool.query<{ transaction: Uint8Array }>(
        `UPDATE ${pendingSignIns} SET status = 'completing'
         WHERE id = $1 AND state_hash = $2 AND status = 'pending' AND expires_at > $3 RETURNING transaction`,
        [id, stateHash(state), now],
      );
      const row = result.rows[0];
      return row === undefined ? null : encryption.decrypt(row.transaction, pendingContext(id)) as PendingSignIn;
    },
    async completePendingSignIn(id, state) {
      const result = await pool.query<{ state_hash: string }>(
        `DELETE FROM ${pendingSignIns} WHERE id = $1 AND status = 'completing' RETURNING state_hash`, [id]);
      return result.rows[0]?.state_hash === stateHash(state);
    },
    async cancelPendingSignIn(id) {
      await pool.query(`DELETE FROM ${pendingSignIns} WHERE id = $1`, [id]);
    },
    async readSession(id) {
      const result = await pool.query<{ revision: string | null; session: Uint8Array | null }>(
        `SELECT revision, session FROM ${sessions} WHERE id = $1`, [id]);
      const row = result.rows[0];
      if (row === undefined) return null;
      if (row.session === null || row.revision === null) return 'ended';
      return { session: readStored(id, row.session), revision: row.revision };
    },
    async createSession(id, session) {
      await pool.query(
        `INSERT INTO ${sessions} (id, revision, subject, session_id, session, ended_until) VALUES ($1, $2, $3, $4, $5, NULL)
         ON CONFLICT (id) DO UPDATE SET revision = excluded.revision, subject = excluded.subject,
           session_id = excluded.session_id, session = excluded.session, ended_until = NULL`,
        [id, randomUUID(), session.identity.subject, session.identity.sessionId ?? null, encryption.encrypt(session, sessionContext(id))],
      );
    },
    async replaceSession(id, expectedRevision, session) {
      const result = await pool.query<{ revision: string }>(
        `UPDATE ${sessions} SET revision = $3, subject = $4, session_id = $5, session = $6
         WHERE id = $1 AND revision = $2 RETURNING revision`,
        [id, expectedRevision, randomUUID(), session.identity.subject, session.identity.sessionId ?? null,
          encryption.encrypt(session, sessionContext(id))],
      );
      return result.rows[0]?.revision ?? null;
    },
    async endSession(id, now) {
      await pool.query(
        `INSERT INTO ${sessions} (id, ended_until) VALUES ($1, $2)
         ON CONFLICT (id) DO UPDATE SET revision = NULL, subject = NULL, session_id = NULL, session = NULL,
           ended_until = excluded.ended_until`,
        [id, now + endedRetentionMs],
      );
    },
    async deleteSession(id) {
      await pool.query(`DELETE FROM ${sessions} WHERE id = $1`, [id]);
    },
    async findSessions(address) {
      const [column, value] = 'sessionId' in address ? ['session_id', address.sessionId] : ['subject', address.subject];
      const result = await pool.query<{ id: string; session: Uint8Array }>(
        `SELECT id, session FROM ${sessions} WHERE ${column} = $1 AND session IS NOT NULL ORDER BY id`, [value]);
      return result.rows.map((row) => ({ id: row.id, session: readStored(row.id, row.session) }));
    },
  };
}
