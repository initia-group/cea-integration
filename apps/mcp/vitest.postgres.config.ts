import { defineConfig } from 'vitest/config';

// The conformance test through the MCP server against the reference application,
// which starts and migrates its own Compose database (Docker): `npm run test:postgres`,
// here (also from the root suite vitest.postgres.config.ts) and in the public release
// mirror. The default `npm test` excludes it (vitest.config.ts).
export default defineConfig({
  test: {
    name: '@initia-group/cea-mcp:postgres',
    include: ['src/**/*.postgres.test.ts'],
    // The tests drive the built server (dist/), as npx runs it.
    globalSetup: ['./src/testing/build-once.ts'],
    testTimeout: 300_000,
    hookTimeout: 60_000,
  },
});
