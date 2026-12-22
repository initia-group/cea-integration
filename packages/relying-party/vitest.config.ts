import { configDefaults, defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['src/**/*.test.ts'],
    // PostgreSQL storage tests need a database: npm run test:postgres in the repository.
    exclude: [...configDefaults.exclude, '**/*.integration.test.ts'],
  },
});
