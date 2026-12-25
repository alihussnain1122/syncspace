// Runs pending schema migrations (Phase 2 M1-T4). The server also runs them at
// startup before listening; this CLI is for operators.
//   node scripts/migrate.js [--dry-run] [--backup <path-to-dump>]
// --backup records a dump you just took as the backup marker that data-changing
// migrations require (architecture §9.6).
// Exit code 0 when the database is up to date (or the dry run succeeded), 1 on failure.
import { loadConfig } from '../server/config.js';
import { connectDatabase } from '../server/db.js';
import { createLogger } from '../server/lib/logger.js';
import { runMigrations } from '../server/migrations/runner.js';

const dryRun = process.argv.includes('--dry-run');
const backupIndex = process.argv.indexOf('--backup');
const backupPath = backupIndex > 0 ? process.argv[backupIndex + 1] : undefined;
let logger = createLogger();
let db;
try {
  const config = loadConfig();
  logger = createLogger({ level: config.logLevel });
  db = await connectDatabase(config.mongoUri, { logger, requireReplicaSet: true });
  if (backupIndex > 0 && !backupPath) throw new Error('--backup needs the path of the dump');
  await runMigrations(db, { logger, dryRun, config, backupPath });
  process.exitCode = 0;
} catch (err) {
  // runMigrations has already logged migration failures with their id.
  if (!err?.logged) logger.error('migration.cli_failed', 'Migration run failed', { err });
  process.exitCode = 1;
} finally {
  await db?.close().catch(() => {});
}
