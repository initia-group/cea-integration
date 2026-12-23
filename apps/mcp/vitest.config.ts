import { configDefaults, defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    // The tests drive the built server (dist/), as npx runs it.
    globalSetup: ['./src/testing/build-once.ts'],
    // Keycloak tests need the local identity provider: `npm run test:keycloak`. The run against the
    // reference application starts its Compose database (Docker): `npm run test:postgres`.
    exclude: [...configDefaults.exclude, '**/*.keycloak.test.ts', '**/*.postgres.test.ts'],
    testTimeout: 30_000,
    hookTimeout: 30_000,
  },
});
