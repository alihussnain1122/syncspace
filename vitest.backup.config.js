import { defineConfig } from 'vitest/config';

// M2-T14 backup/restore acceptance suite (`npm run test:backup`). Needs
// mongodump and mongorestore (MONGODUMP_PATH / MONGORESTORE_PATH, or a copy
// under node_modules/.cache/mongodb-tools/<version>/bin).
export default defineConfig({
  test: {
    include: ['tests/backup/**/*.test.js'],
    exclude: ['node_modules/**'],
    environment: 'node',
    testTimeout: 20_000,
    hookTimeout: 300_000,
    pool: 'forks',
  },
});
