// Search index rebuild and consistency check (M5-T5, M5-T8; architecture §4).
//
// Both read `doc_updates` and `files` only (never written) and touch nothing but
// the derived `search_index`. Writes are the conditional ones from indexer.js, so
// they are safe while the server runs: a live entry with a newer cursor is never
// replaced, and every entry write is a single atomic document update, so an
// interrupted run leaves only complete entries and a rerun finishes the job
// (entries that are already current are skipped). Reports and logs carry ids and
// counts only, never text.
import { ObjectId } from 'mongodb';
import { defaultLogger } from '../lib/logger.js';
import { errorCode, INDEXED_STATES, indexFromLog, newestCursor, textFromLog, textHash } from './indexer.js';

const ISSUE_LIST_CAP = 1000;
export const ISSUE_KINDS = ['missing', 'stale', 'ahead', 'corrupt', 'workspace_mismatch', 'content_mismatch', 'orphan'];

function scopeFilter(workspaceId) {
  return workspaceId ? { workspaceId } : {};
}

export function parseWorkspaceId(raw) {
  if (raw === undefined) return undefined;
  if (typeof raw !== 'string' || !ObjectId.isValid(raw) || raw.length !== 24) throw new Error('--workspace must be a 24-character workspace id.');
  return new ObjectId(raw);
}

async function* filesInScope(db, workspaceId, batchSize) {
  const cursor = db.files
    .find({ ...scopeFilter(workspaceId), type: 'file', state: { $in: INDEXED_STATES } }, { projection: { _id: 1, workspaceId: 1 } })
    .sort({ _id: 1 })
    .batchSize(batchSize);
  for await (const f of cursor) yield f;
}

/**
 * Deletes entries that no longer belong to an indexable file (file gone, purging,
 * a folder, or without history). Conditional on the entry being unchanged since it
 * was read, and the file is re-checked just before, so a concurrent index write is
 * never lost. A purge is final, so a removed entry is never needed again.
 */
async function orphanEntries(db, workspaceId, batchSize, onOrphan) {
  const entries = db.searchIndex.find(scopeFilter(workspaceId), { projection: { _id: 1, workspaceId: 1, logCursor: 1, indexedAt: 1 } }).sort({ _id: 1 }).batchSize(batchSize);
  let checked = 0;
  for await (const e of entries) {
    checked += 1;
    const file = await db.files.findOne({ _id: e._id }, { projection: { state: 1, type: 1 } });
    const indexable = file && file.type === 'file' && INDEXED_STATES.includes(file.state);
    if (indexable && (await newestCursor(db, e._id))) continue;
    await onOrphan(e);
  }
  return checked;
}

/** Matches the entry only while it is unchanged (no write since it was read). */
function sameEntry(e) {
  return {
    _id: e._id,
    logCursor: e.logCursor === undefined ? { $exists: false } : e.logCursor,
    indexedAt: e.indexedAt === undefined ? { $exists: false } : e.indexedAt,
  };
}

async function removeOrphan(db, e) {
  const res = await db.searchIndex.deleteOne(sameEntry(e));
  return res.deletedCount === 1;
}

/**
 * Rebuilds (or catches up) the index.
 * @param {object} db
 * @param {object} [opts]
 * @param {ObjectId} [opts.workspaceId] limit to one workspace
 * @param {boolean} [opts.force] recompute entries that look current too
 * @param {(progress: object) => void} [opts.onProgress] called every `progressEvery` files
 * @param {object} [opts.testHooks] { afterFile(n) } (tests: interruption)
 */
export async function rebuildSearchIndex(db, { workspaceId, force = false, batchSize = 100, progressEvery = 100, logger = defaultLogger, onProgress, testHooks = {} } = {}) {
  const stats = { files: 0, written: 0, current: 0, skipped: 0, noHistory: 0, gone: 0, orphansRemoved: 0, errors: 0 };
  const errors = [];
  for await (const file of filesInScope(db, workspaceId, batchSize)) {
    stats.files += 1;
    try {
      if (!force) {
        const [entry, newest] = await Promise.all([
          db.searchIndex.findOne({ _id: file._id }, { projection: { logCursor: 1, workspaceId: 1, textHash: 1 } }),
          newestCursor(db, file._id),
        ]);
        if (!newest) {
          stats.noHistory += 1;
          continue;
        }
        if (entry?.logCursor?.equals(newest) && entry.workspaceId?.equals(file.workspaceId) && entry.textHash) {
          stats.current += 1;
          continue;
        }
      }
      const r = await indexFromLog(db, file, { force });
      if (r === 'written') stats.written += 1;
      else if (r === 'skipped') stats.skipped += 1;
      else if (r === 'no_history') stats.noHistory += 1;
      else stats.gone += 1;
    } catch (err) {
      stats.errors += 1;
      if (errors.length < ISSUE_LIST_CAP) errors.push({ fileId: file._id.toHexString(), op: 'index', ...errorCode(err) });
      logger.error?.('search.rebuild_file_failed', 'Could not index a file; continuing', { fileId: file._id, ...errorCode(err) });
    }
    await testHooks.afterFile?.(stats.files);
    if (onProgress && stats.files % progressEvery === 0) onProgress({ ...stats });
  }
  await orphanEntries(db, workspaceId, batchSize, async (e) => {
    try {
      if (await removeOrphan(db, e)) stats.orphansRemoved += 1;
    } catch (err) {
      stats.errors += 1;
      if (errors.length < ISSUE_LIST_CAP) errors.push({ fileId: e._id.toHexString(), op: 'remove_orphan', ...errorCode(err) });
    }
  });
  onProgress?.({ ...stats, done: true });
  return { ...stats, errorList: errors };
}

/**
 * Checks the index against its sources (T8). Read-only unless `repair`.
 *  missing            file has history, no entry
 *  stale              entry cursor older than the newest history row
 *  ahead              entry cursor newer than the newest history row (history
 *                     restored from an older backup, or rows removed)
 *  corrupt            entry text does not match its stored hash or length
 *  workspace_mismatch entry workspace differs from the file's
 *  content_mismatch   (deep only) entry text differs from the text rebuilt from history
 *  orphan             entry without an indexable file (gone, purging, folder, no history)
 * `isLive(fileId)` marks files with an open room: their stale entries are being
 * caught up by the live indexer, so they are counted as `live` and not repaired.
 */
export async function checkSearchIndex(db, { workspaceId, deep = false, repair = false, isLive = () => false, batchSize = 100, logger = defaultLogger } = {}) {
  const report = {
    startedAt: new Date().toISOString(),
    scope: workspaceId ? { workspaceId: workspaceId.toHexString() } : 'all',
    deep,
    repair,
    filesChecked: 0,
    entriesChecked: 0,
    counts: Object.fromEntries(ISSUE_KINDS.map((k) => [k, 0])),
    live: 0,
    repaired: 0,
    repairSkipped: 0,
    errors: 0,
    issues: [],
    issuesTruncated: false,
  };
  const note = (kind, fileId, wsId) => {
    report.counts[kind] += 1;
    if (report.issues.length < ISSUE_LIST_CAP) report.issues.push({ kind, fileId: fileId.toHexString(), workspaceId: wsId?.toHexString?.() ?? null });
    else report.issuesTruncated = true;
  };
  const fail = (fileId, op, err) => {
    report.errors += 1;
    logger.error?.('search.check_failed', 'Search index check step failed; continuing', { fileId, op, ...errorCode(err) });
  };

  for await (const file of filesInScope(db, workspaceId, batchSize)) {
    report.filesChecked += 1;
    try {
      const [entry, newest] = await Promise.all([db.searchIndex.findOne({ _id: file._id }), newestCursor(db, file._id)]);
      if (!newest) continue; // no history: nothing to index (an entry is reported as orphan below)
      let kind = null;
      if (!entry) kind = 'missing';
      else if (!entry.workspaceId?.equals(file.workspaceId)) kind = 'workspace_mismatch';
      else if (typeof entry.text !== 'string' || entry.textHash !== textHash(entry.text) || entry.chars !== entry.text.length) kind = 'corrupt';
      else if (!(entry.logCursor instanceof ObjectId)) kind = 'corrupt';
      else if (entry.logCursor.toHexString() < newest.toHexString()) kind = 'stale';
      else if (entry.logCursor.toHexString() > newest.toHexString()) kind = 'ahead';
      else if (deep) {
        const { text } = await textFromLog(db, file._id);
        if (textHash(text) !== entry.textHash) kind = 'content_mismatch';
      }
      if (!kind) continue;
      if (kind === 'stale' && isLive(file._id.toHexString())) {
        report.live += 1;
        continue;
      }
      note(kind, file._id, file.workspaceId);
      if (repair) {
        // Anything but a missing or stale entry is replaced: delete it (only if it is
        // still the entry we examined, so a concurrent live write is kept), then
        // write it again from history. A conditional write cannot do this in one
        // step when the bad entry's cursor is ahead of the history.
        if (kind !== 'missing' && kind !== 'stale') await db.searchIndex.deleteOne(sameEntry(entry));
        const r = await indexFromLog(db, file);
        if (r === 'written') report.repaired += 1;
        else report.repairSkipped += 1;
      }
    } catch (err) {
      fail(file._id, 'check_file', err);
    }
  }

  report.entriesChecked = await orphanEntries(db, workspaceId, batchSize, async (e) => {
    note('orphan', e._id, e.workspaceId);
    if (!repair) return;
    try {
      if (await removeOrphan(db, e)) report.repaired += 1;
      else report.repairSkipped += 1;
    } catch (err) {
      fail(e._id, 'remove_orphan', err);
    }
  });
  report.finishedAt = new Date().toISOString();
  report.issueCount = Object.values(report.counts).reduce((a, b) => a + b, 0);
  return report;
}

/**
 * Background verifier (architecture §4): a repairing check every interval,
 * skipping files with a live room. Started by the server unless disabled.
 */
export function startSearchVerifier(db, { isLive, intervalMs = 30 * 60 * 1000, logger = defaultLogger, metrics }) {
  let running = null;
  const tick = async () => {
    if (running) return running;
    running = (async () => {
      try {
        const report = await checkSearchIndex(db, { repair: true, isLive, logger });
        metrics?.searchVerifier.inc({ result: 'ok' });
        if (report.issueCount || report.errors) {
          logger.warn?.('search.verifier_repaired', 'Search index verifier found and repaired entries', {
            counts: report.counts,
            repaired: report.repaired,
            errors: report.errors,
          });
        }
        return report;
      } catch (err) {
        metrics?.searchVerifier.inc({ result: 'error' });
        logger.error?.('search.verifier_failed', 'Search index verifier pass failed', errorCode(err));
        return null;
      } finally {
        running = null;
      }
    })();
    return running;
  };
  const timer = setInterval(tick, intervalMs);
  timer.unref?.();
  return {
    runNow: tick,
    async stop() {
      clearInterval(timer);
      await running;
    },
  };
}
