import { defineConfig } from 'vitest/config';

export default defineConfig({
  esbuild: { jsx: 'automatic' },
  oxc: { jsx: { runtime: 'automatic' } },
  test: {
    include: ['tests/**/*.test.{js,jsx}'],
    // tests/backup needs the MongoDB Database Tools: run with `npm run test:backup`.
    exclude: ['tests/e2e/**', 'tests/backup/**', 'node_modules/**'],
    environment: 'node',
    testTimeout: 20_000,
    // First run downloads a MongoDB binary for mongodb-memory-server.
    hookTimeout: 300_000,
    pool: 'forks',
  },
});
