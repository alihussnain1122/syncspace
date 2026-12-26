// Search index (M5-T4, architecture §4, D2-6).
//
// `search_index` holds one derived entry per file with history:
//   { _id: fileId, workspaceId, text, chars, textHash, logCursor, indexedAt }
// `logCursor` is the `_id` of the newest `doc_updates` row the text reflects. Every
// write is conditional on it (an entry only ever moves forward), so the live
// indexer, the rebuild script and the verifier can run at the same time without
// a newer entry being replaced by an older one, and without duplicates (_id is
// the file id).
//
// The live path never touches persistence: Room calls `persisted(room)` after a
// flush, and the indexer reads the room's text later (debounced), only when the
// room has nothing unsaved, so the text is exactly what the cursor reflects.
// Failures are logged (ids and error codes only, never text) and retried; they
// never affect saving.
//
// Entries are kept while a file is active, deleting or trashed, so a restore
// needs no re-index; queries return active files only (query.js). Purges delete
// the entries (lifecycle.js); folders have no entries (paths are resolved from
// `files` at query time, so renames and moves need no index change).
import { createHash } from 'node:crypto';
import { ObjectId } from 'mongodb';
import * as Y from 'yjs';
import { loadLog } from '../collab/persistence.js';
import { TEXT_FIELD } from '../services/workspaces.js';
import { defaultLogger } from '../lib/logger.js';

export const LIVE_INDEX_DELAY_MS = 1500;
const RETRY_MIN_MS = 5000;
const RETRY_MAX_MS = 60_000;
/** File states whose entries are kept (and built by rebuild/verifier). */
export const INDEXED_STATES = ['active', 'deleting', 'trashed'];

export function textHash(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

/** Error details safe to log: never the message (it could quote a value). */
export function errorCode(err) {
  return { errName: err?.name ?? 'Error', errCode: err?.code ?? err?.codeName ?? null };
}

/**
 * Writes an entry unless the stored one is newer. `force` also replaces an entry
 * at the same cursor (repairs); an entry with a newer cursor is never replaced.
 * @returns {Promise<'written'|'skipped'>}
 */
export async function writeEntry(db, { fileId, workspaceId, text, cursor, force = false }) {
  const cursorCheck = force ? { $lte: cursor } : { $lt: cursor };
  try {
    const res = await db.searchIndex.updateOne(
      { _id: fileId, $or: [{ logCursor: cursorCheck }, { logCursor: { $exists: false } }] },
      { $set: { workspaceId, text, chars: text.length, textHash: textHash(text), logCursor: cursor, indexedAt: new Date() } },
      { upsert: true },
    );
    return res.upsertedCount || res.matchedCount ? 'written' : 'skipped';
  } catch (err) {
    // The filter did not match an existing entry, so the upsert tried to insert a
    // second one with the same _id: the stored entry is newer (or equal).
    if (err?.code === 11000) return 'skipped';
    throw err;
  }
}

/** Newest history row of a file, or null. */
export async function newestCursor(db, fileId) {
  const row = await db.docUpdates.find({ fileId }, { projection: { _id: 1 } }).sort({ _id: -1 }).limit(1).next();
  return row?._id ?? null;
}

/**
 * The text and cursor of a file from its stored log, read from one snapshot so a
 * concurrent compaction (insert, then delete older rows) can never yield a
 * partial log. Read-only.
 */
export async function textFromLog(db, fileId) {
  const session = db.client.startSession({ snapshot: true });
  try {
    const { updates, cursor } = await loadLog(db, fileId, { session });
    if (!cursor) return { text: '', cursor: null };
    const doc = new Y.Doc({ gc: true });
    try {
      Y.transact(doc, () => {
        for (const u of updates) Y.applyUpdate(doc, u);
      });
      return { text: doc.getText(TEXT_FIELD).toString(), cursor };
    } finally {
      doc.destroy();
    }
  } finally {
    await session.endSession();
  }
}

/**
 * Indexes one file from its stored log (rebuild, verifier, repairs).
 * @returns {Promise<'written'|'skipped'|'no_history'|'gone'>}
 */
export async function indexFromLog(db, file, { force = false } = {}) {
  const { text, cursor } = await textFromLog(db, file._id);
  if (!cursor) return 'no_history';
  // The file (or its whole workspace) may have started purging meanwhile: its
  // entry would be an orphan. A write racing a purge past this check leaves an
  // orphan that queries never return (they join on active files) and that the
  // verifier removes.
  const [current, workspace] = await Promise.all([
    db.files.findOne({ _id: file._id }, { projection: { state: 1 } }),
    db.workspaces.findOne({ _id: file.workspaceId }, { projection: { state: 1 } }),
  ]);
  if (!current || !INDEXED_STATES.includes(current.state) || !workspace || workspace.state === 'purging') return 'gone';
  return writeEntry(db, { fileId: file._id, workspaceId: file.workspaceId, text, cursor, force });
}

/**
 * The live indexer, one per server process.
 * @param {object} opts
 * @param {boolean} [opts.enabled] false when SEARCH_INDEX=off
 */
export function createSearchIndexer({ db, logger = defaultLogger, metrics, enabled = true, delayMs = LIVE_INDEX_DELAY_MS, retryMinMs = RETRY_MIN_MS }) {
  const timers = new Map(); // room -> timeout
  const inflight = new Map(); // room -> promise
  const failures = new Map(); // room -> consecutive failures
  /** Test-only pause points; empty in production. */
  const testHooks = {};

  const api = {};
  function schedule(room, delay) {
    if (!enabled || room.destroyed || timers.has(room)) return;
    const t = setTimeout(() => {
      timers.delete(room);
      run(room).catch(() => {});
    }, delay ?? api.delayMs);
    t.unref?.();
    timers.set(room, t);
  }

  function cancel(room) {
    const t = timers.get(room);
    if (t) clearTimeout(t);
    timers.delete(room);
  }

  async function write(room) {
    const p = room.persistence;
    // Unsaved edits: the room text is ahead of the log. The next flush calls
    // persisted() again, so this is indexed then.
    if (!p || p.hasPending || !p.lastCursor || room.destroyed) return 'pending';
    const text = room.text.toString();
    const cursor = p.lastCursor;
    await testHooks.beforeWrite?.(room);
    const result = await writeEntry(db, { fileId: room.id, workspaceId: new ObjectId(room.workspaceId), text, cursor });
    metrics?.searchIndexWrites.inc({ result });
    return result;
  }

  async function run(room) {
    if (inflight.has(room)) await inflight.get(room).catch(() => {});
    const job = write(room);
    inflight.set(room, job);
    try {
      const result = await job;
      failures.delete(room);
      return result;
    } catch (err) {
      metrics?.searchIndexWrites.inc({ result: 'error' });
      const n = (failures.get(room) ?? 0) + 1;
      failures.set(room, n);
      const retryMs = Math.min(RETRY_MAX_MS, retryMinMs * 2 ** (n - 1));
      logger.warn?.('search.index_failed', 'Search index update failed; saving is unaffected, will retry', { fileId: room.id, attempt: n, retryInSeconds: retryMs / 1000, ...errorCode(err) });
      schedule(room, retryMs);
      throw err;
    } finally {
      if (inflight.get(room) === job) inflight.delete(room);
    }
  }

  return Object.assign(api, {
    enabled,
    testHooks,
    /** Delay before a live write (tests may lengthen it). */
    delayMs,
    /** Called by Room after each successful flush. Never awaited by persistence. */
    persisted(room) {
      schedule(room);
    },
    /** Room closing after its final flush: index now rather than after the delay. */
    async indexNow(room) {
      if (!enabled) return 'disabled';
      cancel(room);
      return run(room);
    },
    /** Room being destroyed: no further writes for it; waits for one in flight. */
    async release(room) {
      cancel(room);
      failures.delete(room);
      await inflight.get(room)?.catch(() => {});
    },
    /** Rooms with a scheduled or running index write (tests and diagnostics). */
    get busy() {
      return timers.size + inflight.size;
    },
  });
}
