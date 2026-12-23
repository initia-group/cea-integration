/** Names of the tables of {@link postgresStorageTablesSql}. */
export const postgresStorageTables = Object.freeze({
  pendingSignIns: 'cea_relying_party_pending_sign_ins',
  sessions: 'cea_relying_party_sessions',
  logoutTokens: 'cea_relying_party_logout_tokens',
});

/**
 * The tables of the PostgreSQL storage as of 0.3.0, as one SQL text. Times
 * are Unix milliseconds; `transaction` and `session` hold AES-256-GCM
 * ciphertext.
 *
 * @deprecated Use `migratePostgresStorage`, or add `postgresStorageMigrations`
 * to your own migration tool; later schema changes reach only the migrations.
 * This export is removed in the next major version.
 */
export const postgresStorageTablesSql = `
CREATE TABLE ${postgresStorageTables.pendingSignIns} (
  id text PRIMARY KEY,
  state_hash text NOT NULL,
  status text NOT NULL CHECK (status IN ('pending', 'completing')),
  transaction bytea NOT NULL,
  expires_at bigint NOT NULL
);
CREATE INDEX ${postgresStorageTables.pendingSignIns}_expires_at ON ${postgresStorageTables.pendingSignIns} (expires_at);

CREATE TABLE ${postgresStorageTables.sessions} (
  id text PRIMARY KEY,
  revision text,
  subject text,
  session_id text,
  session bytea,
  ended_until bigint,
  CHECK (
    (session IS NOT NULL AND revision IS NOT NULL AND subject IS NOT NULL AND ended_until IS NULL)
    OR (session IS NULL AND revision IS NULL AND subject IS NULL AND session_id IS NULL AND ended_until IS NOT NULL)
  )
);
CREATE INDEX ${postgresStorageTables.sessions}_subject ON ${postgresStorageTables.sessions} (subject) WHERE subject IS NOT NULL;
CREATE INDEX ${postgresStorageTables.sessions}_session_id ON ${postgresStorageTables.sessions} (session_id) WHERE session_id IS NOT NULL;
CREATE INDEX ${postgresStorageTables.sessions}_ended_until ON ${postgresStorageTables.sessions} (ended_until) WHERE ended_until IS NOT NULL;

CREATE TABLE ${postgresStorageTables.logoutTokens} (
  token_id text PRIMARY KEY,
  target jsonb NOT NULL,
  retain_until bigint NOT NULL
);
CREATE INDEX ${postgresStorageTables.logoutTokens}_retain_until ON ${postgresStorageTables.logoutTokens} (retain_until);
`;
