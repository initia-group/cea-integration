// PostgreSQL storage of @initia-group/cea-relying-party, exported as
// `@initia-group/cea-relying-party/postgres`. The application passes its own
// `pg` pool (an optional peer dependency); nothing here imports `pg`, and the
// main export does not import this module.
export { postgresStorageTables, postgresStorageTablesSql } from './tables.js';
export { migratePostgresStorage, postgresStorageMigrations } from './migrations.js';
export type {
  PostgresStorageMigration, PostgresStorageMigrationResult, PostgresStorageMigrationSettings,
} from './migrations.js';
export type { PostgresClient, PostgresPool, PostgresQueryResult } from './pool.js';
export type { PostgresStorageEncryptionKeys } from './encryption.js';
export { createPostgresSessionStore } from './session-store.js';
export type { PostgresSessionStoreSettings } from './session-store.js';
export { createPostgresReplayLedger } from './replay-ledger.js';
export type { PostgresReplayLedgerSettings } from './replay-ledger.js';
export { createPostgresLock } from './lock.js';
export type { PostgresLockSettings } from './lock.js';
export { purgeExpiredPostgresStorage } from './purge.js';
export type { PostgresStoragePurgeResult } from './purge.js';
