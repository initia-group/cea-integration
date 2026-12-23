import { defineConfig } from 'vitest/config';

// The conformance tests of the applications that run on the library's PostgreSQL
// storage (docs/specs/relying-party-postgres-apps.md): each starts its application
// with its development command, which starts and migrates the application's own
// Compose database, so they need Docker. `npm run test:postgres`
// runs them here (also from the root suite vitest.postgres.config.ts) and in the
// public release mirror; the default `npm test` excludes them.
export default defineConfig({
  test: {
    name: '@initia-group/cea-conformance:postgres',
    include: ['src/**/*.postgres.test.ts'],
    // Each run starts the application and waits for token expiry.
    testTimeout: 300_000,
  },
});
