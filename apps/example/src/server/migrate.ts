import { migrateDatabase } from './database.js';
import { readDatabaseUrl } from './storage.js';

// The migrate command (`npm run migrate`): a separate step before a new version
// starts. The start command never migrates.
Promise.resolve().then(() => migrateDatabase(readDatabaseUrl(process.env))).catch((failure: unknown) => {
  console.error(`Migration of the reference application database failed: ${failure instanceof Error ? failure.message : String(failure)}`);
  process.exitCode = 1;
});
