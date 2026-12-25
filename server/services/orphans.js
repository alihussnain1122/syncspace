import { randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { defaultLogger } from '../lib/logger.js';

// Orphaned history: quarantine by marking, never automatic deletion
// (architecture §9.6, decision Q12, roadmap M2-T15).
//
// A `doc_updates` row is orphaned when no `files` record has its `fileId`
// (Phase 1 V6/V7 left such rows). Each one gets `orphan: { detectedAt, runId }`
// and nothing else changes: `_id`, `fileId`, bytes and `createdAt` stay, so if
// the file record is ever restored from a backup its history loads again.
// NOTHING here deletes anything; permanent cleanup is the separate, manually
// run `scripts/purge-orphaned-history.js`.

const BATCH = 500;
// Reports above this size go to a JSON file next to the backups; the stored
// report keeps the summary and the file path.
const MAX_INLINE_REPORT_BYTES = 4 * 1024 * 1024;

async function findOrphanFileIds(db) {
  const fileIds = await db.docUpdates.distinct('fileId', { orphan: { $exists: false } });
  const orphans = [];
  for (let i = 0; i < fileIds.length; i += BATCH) {
    const chunk = fileIds.slice(i, i + BATCH);
    const existing = await db.files.find({ _id: { $in: chunk } }, { projection: { _id: 1 } }).toArray();
    const present = new Set(existing.map((f) => f._id.toHexString()));
    for (const id of chunk) if (!present.has(id.toHexString())) orphans.push(id);
  }
  return orphans;
}

/** Total rows currently carrying an orphan marker (for the metric). */
export async function countMarkedOrphanRows(db) {
  return db.docUpdates.countDocuments({ 'orphan.runId': { $exists: true } });
}

/**
 * Detects unmarked orphan rows, marks them with a new runId and writes a
 * `migration_reports` entry. A run that finds nothing new marks nothing and
 * writes no report, so running it again is a no-op.
 * @returns {Promise<{ runId: string|null, orphanFileIds: number, rows: number, bytes: number }>}
 */
export async function detectAndMarkOrphans(db, { migration = 'M-006', reportDir = 'backups', logger = defaultLogger, now = new Date() } = {}) {
  const orphanIds = await findOrphanFileIds(db);
  if (!orphanIds.length) return { runId: null, orphanFileIds: 0, rows: 0, bytes: 0 };
  const runId = `orphans-${now.toISOString().replace(/[:.]/g, '-')}-${randomUUID().slice(0, 8)}`;
  const details = [];
  let rows = 0;
  let bytes = 0;
  for (const fileId of orphanIds) {
    // Re-check right before marking: a file record that appeared meanwhile wins.
    if (await db.files.findOne({ _id: fileId }, { projection: { _id: 1 } })) continue;
    const res = await db.docUpdates.updateMany({ fileId, orphan: { $exists: false } }, { $set: { orphan: { detectedAt: now, runId } } });
    if (!res.modifiedCount) continue;
    const marked = await db.docUpdates
      .find({ fileId, 'orphan.runId': runId }, { projection: { _id: 1, size: 1, createdAt: 1 } })
      .sort({ _id: 1 })
      .toArray();
    const fileBytes = marked.reduce((n, r) => n + (r.size ?? 0), 0);
    rows += marked.length;
    bytes += fileBytes;
    details.push({
      fileId: fileId.toHexString(),
      rowIds: marked.map((r) => r._id.toHexString()),
      rows: marked.length,
      bytes: fileBytes,
      firstCreatedAt: marked[0]?.createdAt ?? null,
      lastCreatedAt: marked.at(-1)?.createdAt ?? null,
    });
  }
  if (!rows) return { runId: null, orphanFileIds: 0, rows: 0, bytes: 0 };
  const summary = { orphanFileIds: details.length, rows, bytes };
  const report = { _id: runId, migration, createdAt: now, summary, details };
  if (Buffer.byteLength(JSON.stringify(details)) > MAX_INLINE_REPORT_BYTES) {
    mkdirSync(reportDir, { recursive: true });
    const file = path.resolve(reportDir, `${runId}.json`);
    writeFileSync(file, JSON.stringify(report, null, 2));
    report.details = [];
    report.detailsPath = file;
  }
  await db.migrationReports.insertOne(report);
  logger.warn?.('orphans.marked', 'Orphaned history rows marked (nothing deleted)', { runId, migration, ...summary });
  return { runId, ...summary };
}
