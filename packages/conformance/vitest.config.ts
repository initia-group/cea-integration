import { configDefaults, defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['src/**/*.test.ts'],
    // The test-issuer drift guard needs the local identity provider: `npm run test:keycloak`.
    exclude: [...configDefaults.exclude, '**/*.keycloak.test.ts'],
    // Each run starts a real application process and waits for token expiry.
    testTimeout: 60_000,
  },
});
