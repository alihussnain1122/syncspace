import { hasRecentBackup } from '../lib/backups.js';

// Permanent deletion of orphaned history (architecture §9.6, decision Q12,
// roadmap M2-T16). Used ONLY by `scripts/purge-orphaned-history.js`, which an
// operator runs by hand after a separate, explicit approval for that run. No
// migration, sweeper or downgrade script calls this (a test enforces it).

export class PurgeRefusedError extends Error {
  constructor(message) {
    super(message);
    this.name = 'PurgeRefusedError';
    this.code = 'PURGE_REFUSED';
  }
}

/**
 * Deletes rows marked with `orphan.runId === runId` whose file is STILL missing
 * (re-checked per file right before deleting), and writes its own report.
 */
export async function purgeOrphanedHistory(db, { runId, confirm, dryRun = false, now = new Date() }) {
  if (!runId) throw new PurgeRefusedError('--run <runId> is required.');
  if (confirm !== runId) throw new PurgeRefusedError(`Refusing: --confirm must repeat the run id exactly ("${runId}").`);
  const report = await db.migrationReports.findOne({ _id: runId });
  if (!report) throw new PurgeRefusedError(`No orphan report with id ${runId}.`);
  if (!dryRun && !(await hasRecentBackup(db, { now }))) {
    throw new PurgeRefusedError('Refusing: no backup newer than 24 hours. Run `npm run db:backup` first.');
  }
  const fileIds = await db.docUpdates.distinct('fileId', { 'orphan.runId': runId });
  const summary = { deletedRows: 0, deletedBytes: 0, deletedFileIds: 0, skippedFileIds: 0, skippedRows: 0 };
  const details = [];
  for (const fileId of fileIds) {
    const rows = await db.docUpdates.find({ fileId, 'orphan.runId': runId }, { projection: { _id: 1, size: 1 } }).toArray();
    const bytes = rows.reduce((n, r) => n + (r.size ?? 0), 0);
    if (await db.files.findOne({ _id: fileId }, { projection: { _id: 1 } })) {
      // The file record came back (e.g. restored from a backup): its history is live again.
      summary.skippedFileIds += 1;
      summary.skippedRows += rows.length;
      details.push({ fileId: fileId.toHexString(), action: 'skipped', rows: rows.length });
      continue;
    }
    if (!dryRun) {
      const res = await db.docUpdates.deleteMany({ fileId, 'orphan.runId': runId, _id: { $in: rows.map((r) => r._id) } });
      summary.deletedRows += res.deletedCount;
    } else {
      summary.deletedRows += rows.length;
    }
    summary.deletedBytes += bytes;
    summary.deletedFileIds += 1;
    details.push({ fileId: fileId.toHexString(), action: dryRun ? 'would-delete' : 'deleted', rows: rows.length, bytes });
  }
  const purgeReport = {
    _id: `purge-${runId}-${now.toISOString().replace(/[:.]/g, '-')}${dryRun ? '-dry-run' : ''}`,
    migration: 'purge-orphaned-history',
    runId,
    dryRun,
    createdAt: now,
    summary,
    details,
  };
  await db.migrationReports.insertOne(purgeReport);
  return purgeReport;
}
