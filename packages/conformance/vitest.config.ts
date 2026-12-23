import { configDefaults, defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['src/**/*.test.ts'],
    // The test-issuer drift guard needs the local identity provider: `npm run test:keycloak`. The
    // applications' conformance tests start their Compose databases (Docker): `npm run test:postgres`
    // (vitest.postgres.config.ts), so that this default run needs no Docker.
    exclude: [...configDefaults.exclude, '**/*.keycloak.test.ts', '**/*.postgres.test.ts'],
    // Each run starts a real application process and waits for token expiry.
    testTimeout: 60_000,
    // The conformance tests mostly wait for tokens to expire. Each starts its own fixture process on its own
    // fixture port (src/testing/fixture-port.ts), so the concurrent ones of a file wait ten at a time instead
    // of five (#331). More fixture processes at once gain nothing measurable and, on a loaded machine, push
    // the slowest defect test (about 40 of its 60 seconds) past its timeout.
    maxConcurrency: 10,
  },
});
