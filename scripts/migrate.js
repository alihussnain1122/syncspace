// Runs pending schema migrations (Phase 2 M1-T4). The server also runs them at
// startup before listening; this CLI is for operators.
//   node scripts/migrate.js [--dry-run]
// Exit code 0 when the database is up to date (or the dry run succeeded), 1 on failure.
import { loadConfig } from '../server/config.js';
import { connectDatabase } from '../server/db.js';
import { createLogger } from '../server/lib/logger.js';
import { runMigrations } from '../server/migrations/runner.js';

const dryRun = process.argv.includes('--dry-run');
let logger = createLogger();
let db;
try {
  const config = loadConfig();
  logger = createLogger({ level: config.logLevel });
  db = await connectDatabase(config.mongoUri, { logger, requireReplicaSet: true });
  await runMigrations(db, { logger, dryRun, config });
  process.exitCode = 0;
} catch (err) {
  // runMigrations has already logged migration failures with their id.
  if (!err?.logged) logger.error('migration.cli_failed', 'Migration run failed', { err });
  process.exitCode = 1;
} finally {
  await db?.close().catch(() => {});
}
