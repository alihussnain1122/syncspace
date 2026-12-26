import * as Y from 'yjs';
import { defaultLogger } from '../lib/logger.js';

// MongoDB-backed Yjs persistence.
//
// Storage model: an append-only log of Yjs updates per file in `doc_updates`.
// Yjs updates are commutative and idempotent, so the document is restored by
// applying every stored update (in any order). Periodically the log is
// compacted into a single merged update.
//
// Write path (per room, serialized):
//   enqueue(update) -> debounce -> flush(): take every pending update, capture
//   the doc snapshot at that instant, insert one merged update, and only after
//   MongoDB acknowledges the insert report that snapshot as "persisted".
// Because flushes never overlap and a failed batch is put back at the front of
// the queue, the captured snapshot is exactly what is durable on success.

const FLUSH_DELAY_MS = 250;
const MAX_PENDING_BYTES = 512 * 1024;
const COMPACT_AFTER_WRITES = 100;
const MAX_RETRY_DELAY_MS = 10_000;
// Compaction back-off after a failure (architecture §2.2): 1 min doubling to 1 h.
export const COMPACTION_BACKOFF_MIN_MS = 60_000;
export const COMPACTION_BACKOFF_MAX_MS = 60 * 60_000;
// Hard guard below MongoDB's 16 MiB document limit (architecture §2.1).
export const MAX_WRITE_BYTES = 15 * 1024 * 1024;

export function toUint8(binary) {
  // bson Binary: `buffer` may be over-allocated; `position` is the data length.
  if (binary && typeof binary.position === 'number' && binary.buffer) {
    const buf = binary.buffer;
    return new Uint8Array(buf.buffer, buf.byteOffset, binary.position);
  }
  const buf = binary.buffer ?? binary;
  return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
}

export async function loadUpdates(db, fileId) {
  return (await loadLog(db, fileId)).updates;
}

/**
 * The stored log of a file: its updates in order, and `cursor`, the `_id` of the
 * newest row (null without history). The search index records that cursor as the
 * point its text reflects (architecture §4).
 */
export async function loadLog(db, fileId, { session } = {}) {
  const rows = await db.docUpdates.find({ fileId }, { projection: { update: 1 }, session }).sort({ _id: 1 }).toArray();
  return { updates: rows.map((r) => toUint8(r.update)), cursor: rows.length ? rows[rows.length - 1]._id : null };
}

export class RoomPersistence {
  /**
   * @param {object} opts
   * @param {object} opts.db
   * @param {import('mongodb').ObjectId} opts.fileId
   * @param {Y.Doc} opts.doc
   * @param {(snapshot: Uint8Array) => void} opts.onPersisted
   * @param {(status: 'ok'|'error') => void} opts.onStatus
   * @param {object} [opts.logger]
   * @param {object} [opts.metrics] instruments from createAppMetrics (optional)
   * @param {(stateBytes: number) => void} [opts.onCompacted] called with the exact encoded state size after a compaction
   * @param {() => number} [opts.now] clock (tests)
   * @param {number} [opts.maxWriteBytes] BSON guard (tests)
   */
  constructor({ db, fileId, doc, onPersisted, onStatus, onCompacted = () => {}, logger = defaultLogger, metrics, flushDelayMs = FLUSH_DELAY_MS, now = Date.now, maxWriteBytes = MAX_WRITE_BYTES }) {
    this.db = db;
    this.fileId = fileId;
    this.doc = doc;
    this.onPersisted = onPersisted;
    this.onStatus = onStatus;
    this.logger = logger;
    this.metrics = metrics;
    this.flushDelayMs = flushDelayMs;
    this.onCompacted = onCompacted;
    this.now = now;
    this.maxWriteBytes = maxWriteBytes;
    // Compaction runs only when enough writes accumulated AND the back-off window has passed.
    this.nextCompactionAt = 0;
    this.compactionFailures = 0;
    // Set when a single update is too large to store: no automatic retries (see flush).
    this.blocked = false;
    this.pending = [];
    this.pendingBytes = 0;
    this.timer = null;
    this.flushing = null;
    this.failures = 0;
    this.status = 'ok';
    this.writesSinceCompaction = 0;
    this.disabled = false;
    // Snapshot of the durable state; initialised after the room loads.
    this.persistedSnapshot = Y.encodeSnapshot(Y.snapshot(doc));
    // `_id` of the newest durable history row (search index cursor, M5-T4).
    this.lastCursor = null;
  }

  /** Call once after the stored state has been applied to the doc. */
  markLoaded(storedUpdateCount, cursor = null) {
    this.persistedSnapshot = Y.encodeSnapshot(Y.snapshot(this.doc));
    this.writesSinceCompaction = storedUpdateCount;
    this.lastCursor = cursor;
  }

  get hasPending() {
    return this.pending.length > 0 || this.flushing !== null;
  }

  enqueue(update) {
    if (this.disabled) return;
    this.pending.push(update);
    this.pendingBytes += update.byteLength;
    if (this.pendingBytes >= MAX_PENDING_BYTES) this.schedule(0);
    else this.schedule(this.flushDelayMs);
  }

  schedule(delay) {
    if (this.timer || this.disabled || this.blocked) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      this.flush().catch(() => {});
    }, delay);
  }

  /** Flushes everything pending. Resolves once the data is durable (or rejects on failure). */
  async flush() {
    if (this.flushing) {
      await this.flushing.catch(() => {});
      if (this.pending.length) return this.flush();
      return;
    }
    if (!this.pending.length || this.disabled || this.blocked) return;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    const batch = this.pending;
    const batchBytes = this.pendingBytes;
    this.pending = [];
    this.pendingBytes = 0;
    // Everything applied to the doc so far is either already durable or in this batch.
    const snapshot = Y.encodeSnapshot(Y.snapshot(this.doc));
    const merged = batch.length === 1 ? batch[0] : Y.mergeUpdates(batch);

    // BSON guard: never send a document MongoDB would refuse. A merged batch above
    // the guard is written as its individual updates instead (each is bounded by the
    // WebSocket frame limit). A single update above it cannot be stored at all.
    let docs;
    if (merged.byteLength <= this.maxWriteBytes) {
      docs = [merged];
    } else if (batch.every((u) => u.byteLength <= this.maxWriteBytes)) {
      docs = batch;
    } else {
      this.pending = batch.concat(this.pending);
      this.pendingBytes += batchBytes;
      this.blocked = true;
      this.setStatus('error');
      this.metrics?.persistOversize.inc({ op: 'flush' });
      this.logger.error?.('persistence.write_too_large', 'A document update exceeds the write size guard; it is kept in memory and not retried', {
        fileId: this.fileId,
        bytes: Math.max(...batch.map((u) => u.byteLength)),
        limitBytes: this.maxWriteBytes,
      });
      return;
    }

    this.flushing = (async () => {
      const started = process.hrtime.bigint();
      try {
        const createdAt = new Date();
        const rows = docs.map((u) => ({ fileId: this.fileId, update: Buffer.from(u), size: u.byteLength, createdAt }));
        // The newest inserted id becomes the search cursor. If a driver ever returned
        // none, the cursor is unknown (null) and live indexing waits for the next write.
        if (rows.length === 1) this.writtenCursor = (await this.db.docUpdates.insertOne(rows[0]))?.insertedId ?? null;
        else {
          const res = await this.db.docUpdates.insertMany(rows, { ordered: true });
          this.writtenCursor = res?.insertedIds?.[rows.length - 1] ?? null;
        }
      } catch (err) {
        // Put the batch back in front so ordering of retries is preserved.
        this.pending = batch.concat(this.pending);
        this.pendingBytes += batchBytes;
        this.failures += 1;
        this.setStatus('error');
        this.metrics?.persistFlush.inc({ result: 'error' });
        this.logger.error?.('persistence.write_failed', 'Document update write failed', { fileId: this.fileId, attempt: this.failures, err });
        throw err;
      }
      this.metrics?.persistFlush.inc({ result: 'ok' });
      this.metrics?.persistFlushSeconds.observe({}, Number(process.hrtime.bigint() - started) / 1e9);
      this.failures = 0;
      this.persistedSnapshot = snapshot;
      this.lastCursor = this.writtenCursor;
      this.writesSinceCompaction += docs.length;
      this.setStatus('ok');
      this.onPersisted(snapshot);
      if (this.shouldCompact()) await this.compact().catch(() => {});
    })();

    try {
      await this.flushing;
    } catch (err) {
      if (!this.disabled) {
        const delay = Math.min(MAX_RETRY_DELAY_MS, 500 * 2 ** Math.min(this.failures, 5));
        this.flushing = null;
        setTimeout(() => this.schedule(0), delay).unref?.();
      }
      throw err;
    } finally {
      this.flushing = null;
    }
    if (this.pending.length) this.schedule(this.flushDelayMs);
  }

  /**
   * Replaces the log with one merged update. Insert-then-delete keeps the
   * data recoverable at every point: if we crash between the two steps the
   * log merely contains duplicates, which Yjs applies idempotently.
   */
  shouldCompact() {
    return this.writesSinceCompaction >= COMPACT_AFTER_WRITES && this.now() >= this.nextCompactionAt;
  }

  async compact() {
    try {
      const full = Y.encodeStateAsUpdate(this.doc);
      if (full.byteLength > this.maxWriteBytes) {
        this.metrics?.persistOversize.inc({ op: 'compaction' });
        const err = new Error(`Compacted state is ${full.byteLength} bytes, above the ${this.maxWriteBytes}-byte write guard`);
        err.code = 'WRITE_TOO_LARGE';
        throw err;
      }
      const { insertedId } = await this.db.docUpdates.insertOne({
        fileId: this.fileId,
        update: Buffer.from(full),
        size: full.byteLength,
        compacted: true,
        createdAt: new Date(),
      });
      await this.db.docUpdates.deleteMany({ fileId: this.fileId, _id: { $lt: insertedId } });
      // The compacted row holds everything persisted so far and is the newest row.
      this.lastCursor = insertedId;
      this.writesSinceCompaction = 1;
      this.compactionFailures = 0;
      this.nextCompactionAt = 0;
      this.onCompacted(full.byteLength);
    } catch (err) {
      // Back off (1 min doubling to 1 h) so a failing compaction is not retried, and
      // the full state not re-encoded, on every flush. One log line per window.
      this.compactionFailures += 1;
      const delay = Math.min(COMPACTION_BACKOFF_MAX_MS, COMPACTION_BACKOFF_MIN_MS * 2 ** (this.compactionFailures - 1));
      this.nextCompactionAt = this.now() + delay;
      this.metrics?.persistCompaction.inc({ result: 'error' });
      this.logger.error?.('persistence.compaction_failed', 'History compaction failed; flushes continue, next attempt after back-off', {
        fileId: this.fileId,
        attempt: this.compactionFailures,
        retryInSeconds: Math.round(delay / 1000),
        err,
      });
      throw err;
    }
    this.metrics?.persistCompaction.inc({ result: 'ok' });
  }

  setStatus(status) {
    if (this.status === status) return;
    this.status = status;
    this.onStatus(status);
  }

  /** Stops all writes (used when the file is deleted). Waits for an in-flight write. */
  async disable() {
    this.disabled = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.pending = [];
    this.pendingBytes = 0;
    if (this.flushing) await this.flushing.catch(() => {});
  }
}
