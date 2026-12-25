// Permanently deletes orphaned history marked by ONE detection run
// (architecture §9.6, decision Q12, roadmap M2-T16). Never run automatically:
// each run needs a separate, explicit approval, recorded in the Phase 2 report.
//   node scripts/purge-orphaned-history.js --run <runId> --confirm <runId> [--dry-run]
// Deletes only rows marked with that runId whose file record is still missing,
// requires a backup newer than 24 hours, and writes its own migration report.
import { loadConfig } from '../server/config.js';
import { connectDatabase } from '../server/db.js';
import { createLogger } from '../server/lib/logger.js';
import { purgeOrphanedHistory } from '../server/services/orphan-purge.js';

const arg = (name) => {
  const i = process.argv.indexOf(name);
  return i > 0 ? process.argv[i + 1] : undefined;
};
let logger = createLogger();
let db;
try {
  const config = loadConfig();
  logger = createLogger({ level: config.logLevel });
  db = await connectDatabase(config.mongoUri, { logger, requireReplicaSet: true });
  const report = await purgeOrphanedHistory(db, { runId: arg('--run'), confirm: arg('--confirm'), dryRun: process.argv.includes('--dry-run') });
  logger.warn('orphans.purged', report.dryRun ? 'Dry run: nothing deleted' : 'Orphaned history deleted', { runId: report.runId, report: report._id, ...report.summary });
  process.exitCode = 0;
} catch (err) {
  logger.error('orphans.purge_refused', 'Orphaned history purge did not run', { err });
  process.exitCode = err?.code === 'PURGE_REFUSED' ? 2 : 1;
} finally {
  await db?.close().catch(() => {});
}
