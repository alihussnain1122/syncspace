// Takes a backup with mongodump and records the backup marker that
// data-changing migrations require (architecture §2.5/§9.6, roadmap M2-T14).
//   node scripts/backup.js [--dir <directory>]      (default: BACKUP_DIR or ./backups)
// Needs the MongoDB Database Tools (mongodump; or set MONGODUMP_PATH).
// Restore (stop the app first; this replaces the database):
//   mongorestore --uri "$MONGODB_URI" --drop --archive=<file> --gzip
import { loadConfig } from '../server/config.js';
import { connectDatabase } from '../server/db.js';
import { recordBackup } from '../server/lib/backups.js';
import { assertReachable, createDump } from '../server/lib/backup-runner.js';
import { createLogger } from '../server/lib/logger.js';

const dirIndex = process.argv.indexOf('--dir');
let logger = createLogger();
let db;
try {
  const config = loadConfig();
  logger = createLogger({ level: config.logLevel });
  const dir = dirIndex > 0 ? process.argv[dirIndex + 1] : config.backupDir;
  if (!dir) throw new Error('--dir needs a directory');
  await assertReachable(config.mongoUri);
  const dump = await createDump({ uri: config.mongoUri, dir });
  db = await connectDatabase(config.mongoUri, { logger });
  const marker = await recordBackup(db, { path: dump.path, sizeBytes: dump.sizeBytes, tool: 'mongodump' });
  logger.info('backup.created', 'Backup written and recorded', { path: marker.path, sizeBytes: marker.sizeBytes });
  process.exitCode = 0;
} catch (err) {
  logger.error('backup.failed', 'Backup failed', { err, stderr: err?.stderr });
  process.exitCode = 1;
} finally {
  await db?.close().catch(() => {});
}
