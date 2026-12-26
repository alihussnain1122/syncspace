import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { COMPACTION_BACKOFF_MAX_MS, COMPACTION_BACKOFF_MIN_MS, RoomPersistence } from '../../server/collab/persistence.js';

// M2-T4: compaction back-off and the BSON write guard, with an injected
// MongoDB collection and clock.

function fakeDb({ failCompaction = false } = {}) {
  const rows = [];
  const calls = { insertOne: 0, insertMany: 0, compactAttempts: 0, deleteMany: 0 };
  let nextId = 1;
  const docUpdates = {
    async insertOne(doc) {
      calls.insertOne += 1;
      if (doc.compacted) {
        calls.compactAttempts += 1;
        if (state.failCompaction) throw new Error('injected compaction failure');
      }
      const _id = nextId++;
      rows.push({ _id, ...doc });
      return { insertedId: _id };
    },
    async insertMany(docs) {
      calls.insertMany += 1;
      // Same shape as the driver's InsertManyResult: ids keyed by position.
      const insertedIds = {};
      docs.forEach((d, i) => {
        insertedIds[i] = nextId;
        rows.push({ _id: nextId++, ...d });
      });
      return { insertedCount: docs.length, insertedIds };
    },
    async deleteMany(filter) {
      calls.deleteMany += 1;
      const before = filter._id.$lt;
      for (let i = rows.length - 1; i >= 0; i--) if (rows[i]._id < before) rows.splice(i, 1);
    },
  };
  const state = { failCompaction };
  return { db: { docUpdates }, rows, calls, state };
}

function recordingLogger() {
  const lines = [];
  const log = (level) => (event, msg, fields) => lines.push({ level, event, fields });
  return { lines, error: log('error'), warn: log('warn'), info: log('info') };
}

function recordingMetrics() {
  const counts = {};
  const counter = (name) => ({ inc: (labels) => (counts[`${name}${JSON.stringify(labels)}`] = (counts[`${name}${JSON.stringify(labels)}`] ?? 0) + 1) });
  return {
    counts,
    persistFlush: counter('flush'),
    persistFlushSeconds: { observe() {} },
    persistCompaction: counter('compaction'),
    persistOversize: counter('oversize'),
  };
}

function setup({ failCompaction = false, maxWriteBytes } = {}) {
  const doc = new Y.Doc();
  const text = doc.getText('content');
  const fake = fakeDb({ failCompaction });
  const logger = recordingLogger();
  const metrics = recordingMetrics();
  const clock = { t: 1_000_000 };
  const statuses = [];
  const compacted = [];
  const p = new RoomPersistence({
    db: fake.db,
    fileId: 'f1',
    doc,
    logger,
    metrics,
    flushDelayMs: 1_000_000, // flushes are driven by the test
    now: () => clock.t,
    onPersisted: () => {},
    onStatus: (s) => statuses.push(s),
    onCompacted: (bytes) => compacted.push(bytes),
    ...(maxWriteBytes ? { maxWriteBytes } : {}),
  });
  doc.on('update', (u) => p.enqueue(u));
  p.markLoaded(0);
  const edit = async (s = 'x') => {
    text.insert(text.length, s);
    await p.flush();
  };
  return { doc, text, p, fake, logger, metrics, clock, statuses, compacted, edit };
}

const compactionLogs = (logger) => logger.lines.filter((l) => l.event === 'persistence.compaction_failed');

describe('compaction back-off (M2-T4)', () => {
  it('a failing compaction is attempted and logged once per window; flushes keep succeeding', async () => {
    const t = setup({ failCompaction: true });
    for (let i = 0; i < 100; i++) await t.edit();
    expect(t.fake.calls.compactAttempts).toBe(1);
    expect(compactionLogs(t.logger)).toHaveLength(1);
    expect(compactionLogs(t.logger)[0].fields.retryInSeconds).toBe(COMPACTION_BACKOFF_MIN_MS / 1000);

    // 50 more flushes inside the window: all written, no compaction attempt, no log.
    const before = t.fake.rows.length;
    for (let i = 0; i < 50; i++) await t.edit();
    expect(t.fake.rows.length).toBe(before + 50);
    expect(t.fake.calls.compactAttempts).toBe(1);
    expect(compactionLogs(t.logger)).toHaveLength(1);
    expect(t.p.status).toBe('ok');
    expect(t.statuses).not.toContain('error');
    expect(t.metrics.counts['compaction{"result":"error"}']).toBe(1);
  });

  it('retries after the window with doubling back-off capped at 1 h, and resets on success', async () => {
    const t = setup({ failCompaction: true });
    for (let i = 0; i < 100; i++) await t.edit();
    const delays = [COMPACTION_BACKOFF_MIN_MS / 1000];
    for (let n = 0; n < 8; n++) {
      t.clock.t = t.p.nextCompactionAt;
      await t.edit();
      delays.push(compactionLogs(t.logger).at(-1).fields.retryInSeconds);
    }
    expect(t.fake.calls.compactAttempts).toBe(9);
    expect(delays).toEqual([60, 120, 240, 480, 960, 1920, 3600, 3600, 3600]);
    expect(Math.max(...delays) * 1000).toBe(COMPACTION_BACKOFF_MAX_MS);

    t.fake.state.failCompaction = false;
    t.clock.t = t.p.nextCompactionAt;
    await t.edit();
    expect(t.fake.calls.compactAttempts).toBe(10);
    expect(t.fake.rows).toHaveLength(1); // insert-then-delete left one compacted row
    expect(t.fake.rows[0].compacted).toBe(true);
    expect(t.p.compactionFailures).toBe(0);
    expect(t.p.nextCompactionAt).toBe(0);
    expect(t.compacted).toEqual([Y.encodeStateAsUpdate(t.doc).byteLength]);
    const restored = new Y.Doc();
    Y.applyUpdate(restored, new Uint8Array(t.fake.rows[0].update));
    expect(restored.getText('content').toString()).toBe(t.text.toString());
  });
});

describe('BSON write guard (M2-T4)', () => {
  it('refuses a compaction above the guard, counts it, and backs off instead of retrying every flush', async () => {
    const t = setup({ maxWriteBytes: 1500 });
    // 100 flushes of 20 characters: each flush is small, the full state is not.
    for (let i = 0; i < 100; i++) await t.edit('y'.repeat(20));
    expect(t.fake.calls.compactAttempts).toBe(0); // refused before reaching MongoDB
    expect(t.metrics.counts['oversize{"op":"compaction"}']).toBe(1);
    expect(compactionLogs(t.logger)).toHaveLength(1);
    expect(compactionLogs(t.logger)[0].fields.err.code).toBe('WRITE_TOO_LARGE');
    for (let i = 0; i < 20; i++) await t.edit('y');
    expect(t.metrics.counts['oversize{"op":"compaction"}']).toBe(1);
    expect(t.fake.rows).toHaveLength(120); // every flush stored
  });

  it('writes an oversized merged batch as its individual updates', async () => {
    const t = setup({ maxWriteBytes: 300 });
    for (let i = 0; i < 5; i++) t.text.insert(t.text.length, 'z'.repeat(100)); // 5 updates, merged > 300 bytes
    await t.p.flush();
    expect(t.fake.calls.insertMany).toBe(1);
    expect(t.fake.rows).toHaveLength(5);
    expect(t.fake.rows.every((r) => r.size <= 300)).toBe(true);
    const restored = new Y.Doc();
    for (const r of t.fake.rows) Y.applyUpdate(restored, new Uint8Array(r.update));
    expect(restored.getText('content').toString()).toBe(t.text.toString());
    expect(t.p.status).toBe('ok');
    // The search cursor (M5-T4) is the newest row of the batch.
    expect(t.p.lastCursor).toBe(t.fake.rows.at(-1)._id);
  });

  it('tracks the newest history row as the search cursor across flushes and compaction (M5-T4)', async () => {
    const t = setup();
    expect(t.p.lastCursor).toBeNull();
    t.text.insert(0, 'a');
    await t.p.flush();
    expect(t.p.lastCursor).toBe(t.fake.rows.at(-1)._id);
    await t.p.compact();
    const compactedRow = t.fake.rows.find((r) => r.compacted);
    expect(t.p.lastCursor).toBe(compactedRow._id);
    expect(t.fake.rows.at(-1)).toBe(compactedRow);
    t.text.insert(1, 'b');
    await t.p.flush();
    expect(t.p.lastCursor).toBe(t.fake.rows.at(-1)._id);
    expect(t.p.lastCursor).toBeGreaterThan(compactedRow._id);
  });

  it('keeps a single update above the guard in memory, reports an error once, and never retries it', async () => {
    const t = setup({ maxWriteBytes: 300 });
    t.text.insert(0, 'w'.repeat(1000));
    await t.p.flush();
    expect(t.fake.rows).toHaveLength(0);
    expect(t.p.blocked).toBe(true);
    expect(t.p.hasPending).toBe(true); // never dropped
    expect(t.statuses).toEqual(['error']);
    expect(t.metrics.counts['oversize{"op":"flush"}']).toBe(1);
    expect(t.logger.lines.filter((l) => l.event === 'persistence.write_too_large')).toHaveLength(1);
    // Further edits and flushes do not retry the write.
    t.text.insert(0, 'a');
    await t.p.flush();
    expect(t.fake.calls.insertOne + t.fake.calls.insertMany).toBe(0);
    expect(t.metrics.counts['oversize{"op":"flush"}']).toBe(1);
    expect(t.p.timer).toBeNull();
  });
});
