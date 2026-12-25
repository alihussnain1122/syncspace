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
  const rows = await db.docUpdates.find({ fileId }, { projection: { update: 1 } }).sort({ _id: 1 }).toArray();
  return rows.map((r) => toUint8(r.update));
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
   */
  constructor({ db, fileId, doc, onPersisted, onStatus, logger = defaultLogger, metrics, flushDelayMs = FLUSH_DELAY_MS }) {
    this.db = db;
    this.fileId = fileId;
    this.doc = doc;
    this.onPersisted = onPersisted;
    this.onStatus = onStatus;
    this.logger = logger;
    this.metrics = metrics;
    this.flushDelayMs = flushDelayMs;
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
  }

  /** Call once after the stored state has been applied to the doc. */
  markLoaded(storedUpdateCount) {
    this.persistedSnapshot = Y.encodeSnapshot(Y.snapshot(this.doc));
    this.writesSinceCompaction = storedUpdateCount;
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
    if (this.timer || this.disabled) return;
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
    if (!this.pending.length || this.disabled) return;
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

    this.flushing = (async () => {
      const started = process.hrtime.bigint();
      try {
        await this.db.docUpdates.insertOne({
          fileId: this.fileId,
          update: Buffer.from(merged),
          size: merged.byteLength,
          createdAt: new Date(),
        });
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
      this.writesSinceCompaction += 1;
      this.setStatus('ok');
      this.onPersisted(snapshot);
      if (this.writesSinceCompaction >= COMPACT_AFTER_WRITES) await this.compact().catch(() => {});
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
  async compact() {
    try {
      const full = Y.encodeStateAsUpdate(this.doc);
      const { insertedId } = await this.db.docUpdates.insertOne({
        fileId: this.fileId,
        update: Buffer.from(full),
        size: full.byteLength,
        compacted: true,
        createdAt: new Date(),
      });
      await this.db.docUpdates.deleteMany({ fileId: this.fileId, _id: { $lt: insertedId } });
      this.writesSinceCompaction = 1;
    } catch (err) {
      this.metrics?.persistCompaction.inc({ result: 'error' });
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
