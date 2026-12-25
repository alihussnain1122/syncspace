import { countMarkedOrphanRows, detectAndMarkOrphans } from '../services/orphans.js';

// M-006 (architecture §9.2/§9.6, decision Q12, roadmap M2-T15): detect and MARK
// orphaned history. No row is deleted or modified apart from the marker; the
// report lands in `migration_reports`. Requires a backup newer than 24 hours.
// Rollback: `$unset: { orphan }` for the runId; the report is kept.
let lastRun = null;

export const m006OrphanHistory = {
  id: 'M-006-orphan-history',
  description: 'Mark doc_updates rows whose file record is missing (quarantine; nothing deleted) and report them',
  requiresBackup: true,
  async up(db, { logger, config }) {
    lastRun = await detectAndMarkOrphans(db, { migration: 'M-006', reportDir: config?.backupDir, logger });
    logger?.info?.('migration.orphan_history', 'Orphaned history check complete', lastRun);
  },
  // Every orphan row carries a marker, and this run's report matches what it marked.
  async verify(db) {
    const fileIds = await db.docUpdates.distinct('fileId', { orphan: { $exists: false } });
    const unmarked = fileIds.length ? await db.files.countDocuments({ _id: { $in: fileIds } }) : 0;
    if (unmarked !== fileIds.length) return false;
    if (lastRun?.runId) {
      const report = await db.migrationReports.findOne({ _id: lastRun.runId });
      const marked = await db.docUpdates.countDocuments({ 'orphan.runId': lastRun.runId });
      if (!report || report.summary.rows !== marked) return false;
    }
    return (await countMarkedOrphanRows(db)) >= (lastRun?.rows ?? 0);
  },
};
