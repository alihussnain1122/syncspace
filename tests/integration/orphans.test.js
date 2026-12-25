import { execFile } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { ObjectId } from 'mongodb';
import { startMongo, testDbName, withDatabase } from '../helpers/harness.js';
import { connectDatabase } from '../../server/db.js';
import { loadUpdates, toUint8 } from '../../server/collab/persistence.js';
import { recordBackup } from '../../server/lib/backups.js';
import { createAppMetrics } from '../../server/lib/metrics.js';
import { runMigrations } from '../../server/migrations/runner.js';
import { m006OrphanHistory } from '../../server/migrations/m006-orphan-history.js';
import { createLifecycle } from '../../server/services/lifecycle.js';
import { detectAndMarkOrphans } from '../../server/services/orphans.js';
import { purgeOrphanedHistory } from '../../server/services/orphan-purge.js';

// Orphaned history (roadmap M2-T15, M2-T16; architecture §9.6, decision Q12):
// detection marks rows and reports them, nothing is deleted automatically; the
// explicit purge script deletes only one run's rows whose file is still missing.
// Also the backup-marker gate data-changing migrations need (M2-T14).

const run = promisify(execFile);
const quiet = { warn() {}, error() {}, log() {}, info() {} };
const realtime = { fence() {}, unfence() {}, drainFiles: async () => {}, treeChanged() {} };
let mongod;
let n = 0;

beforeAll(async () => {
  mongod = await startMongo();
});
afterAll(async () => {
  await mongod?.stop();
});

async function freshDb() {
  const uri = withDatabase(mongod.getUri(), testDbName(`orphans-${++n}`));
  return { uri, db: await connectDatabase(uri, { logger: quiet }) };
}

function update(text) {
  const doc = new Y.Doc();
  doc.getText('content').insert(0, text);
  return Buffer.from(Y.encodeStateAsUpdate(doc));
}

/** Phase 1 fixture: two live files and two orphaned histories (3 rows and 1 row). */
async function seed(db) {
  const wsId = new ObjectId();
  const live = [new ObjectId(), new ObjectId()];
  const gone = [new ObjectId(), new ObjectId()];
  await db.users.insertOne({ email: 'x@example.com', name: 'X' });
  await db.files.insertMany(live.map((_id, i) => ({ _id, workspaceId: wsId, parentId: null, name: `f${i}.js`, type: 'file', state: 'active' })));
  const rows = [];
  for (const id of live) rows.push({ fileId: id, update: update(`live ${id}`), createdAt: new Date() });
  for (let i = 0; i < 3; i++) rows.push({ fileId: gone[0], update: update(`orphan A${i}`), createdAt: new Date(Date.now() + i) });
  rows.push({ fileId: gone[1], update: update('orphan B'), createdAt: new Date() });
  for (const r of rows) r.size = r.update.length;
  await db.docUpdates.insertMany(rows);
  return { live, gone };
}

const snapshot = async (db) =>
  (await db.docUpdates.find({}).sort({ _id: 1 }).toArray()).map((r) => ({
    _id: String(r._id),
    fileId: String(r.fileId),
    bytes: Buffer.from(toUint8(r.update)).toString('base64'),
    createdAt: r.createdAt.getTime(),
  }));

describe('orphan detection marks and reports, never deletes (M2-T15)', () => {
  it('marks every orphan row; report counts equal marked rows; rows and bytes unchanged; re-running is a no-op', async () => {
    const { db } = await freshDb();
    try {
      const { gone } = await seed(db);
      const before = await snapshot(db);
      await recordBackup(db, { path: 'test-dump.gz', sizeBytes: 1, tool: 'test' });
      const res = await runMigrations(db, { migrations: [m006OrphanHistory], logger: quiet });
      expect(res.applied).toEqual(['M-006-orphan-history']);

      const marked = await db.docUpdates.find({ orphan: { $exists: true } }).toArray();
      expect(marked).toHaveLength(4);
      expect(new Set(marked.map((r) => String(r.fileId)))).toEqual(new Set(gone.map(String)));
      const runId = marked[0].orphan.runId;
      expect(marked.every((r) => r.orphan.runId === runId && r.orphan.detectedAt instanceof Date)).toBe(true);
      expect(await db.docUpdates.countDocuments({ fileId: { $nin: gone }, orphan: { $exists: true } })).toBe(0);

      const report = await db.migrationReports.findOne({ _id: runId });
      expect(report.migration).toBe('M-006');
      expect(report.summary).toEqual({ orphanFileIds: 2, rows: 4, bytes: marked.reduce((s, r) => s + r.size, 0) });
      expect(report.details.reduce((s, d) => s + d.rows, 0)).toBe(4);
      expect(report.details.flatMap((d) => d.rowIds).sort()).toEqual(marked.map((r) => String(r._id)).sort());

      // Nothing deleted, nothing changed apart from the marker.
      expect(await snapshot(db)).toEqual(before);

      // Running detection again marks nothing new and writes no report.
      const again = await detectAndMarkOrphans(db, { logger: quiet });
      expect(again).toEqual({ runId: null, orphanFileIds: 0, rows: 0, bytes: 0 });
      expect(await db.migrationReports.countDocuments({})).toBe(1);
      expect(await db.docUpdates.countDocuments({ 'orphan.runId': runId })).toBe(4);
      expect(await snapshot(db)).toEqual(before);

      // The loader ignores the marker: if the file record is restored, its history loads again.
      await db.files.insertOne({ _id: gone[0], workspaceId: new ObjectId(), parentId: null, name: 'back.js', type: 'file', state: 'active' });
      const updates = await loadUpdates(db, gone[0]);
      expect(updates).toHaveLength(3);
      const doc = new Y.Doc();
      for (const u of updates) Y.applyUpdate(doc, u);
      expect(doc.getText('content').toString()).toContain('orphan A');
    } finally {
      await db.close();
    }
  });

  it('the sweeper keeps detecting and marking new orphans and updates the metric', async () => {
    const { db } = await freshDb();
    try {
      await seed(db);
      const metrics = createAppMetrics();
      const lifecycle = createLifecycle({ db, realtime, logger: quiet, metrics });
      const first = await lifecycle.sweep();
      expect(first.orphanRowsMarked).toBe(4);
      expect(metrics.registry.render()).toMatch(/^doc_updates_orphan_rows 4$/m);
      // A new orphan appears later (e.g. Phase 1 code ran against this database again).
      const late = new ObjectId();
      await db.docUpdates.insertOne({ fileId: late, update: update('late'), size: 10, createdAt: new Date() });
      const second = await lifecycle.sweep();
      expect(second.orphanRowsMarked).toBe(1);
      expect(metrics.registry.render()).toMatch(/^doc_updates_orphan_rows 5$/m);
      expect(await db.migrationReports.countDocuments({ migration: 'sweeper' })).toBe(2);
      expect(await db.docUpdates.countDocuments({})).toBe(7); // still nothing deleted
      expect((await lifecycle.sweep()).orphanRowsMarked).toBe(0);
    } finally {
      await db.close();
    }
  });
});

describe('backup marker gate (M2-T14)', () => {
  it('refuses a data-changing migration without a backup newer than 24 hours; fresh databases are exempt', async () => {
    const { db } = await freshDb();
    try {
      await seed(db);
      const attempt = () => runMigrations(db, { migrations: [m006OrphanHistory], logger: quiet });
      await expect(attempt()).rejects.toMatchObject({ migration: 'M-006-orphan-history', message: expect.stringMatching(/backup taken in the last 24 hours/) });
      await recordBackup(db, { path: 'old.gz', sizeBytes: 1, tool: 'test', createdAt: new Date(Date.now() - 25 * 60 * 60_000) });
      await expect(attempt()).rejects.toThrow(/backup/);
      expect(await db.docUpdates.countDocuments({ orphan: { $exists: true } })).toBe(0); // nothing ran
      await recordBackup(db, { path: 'new.gz', sizeBytes: 1, tool: 'test' });
      expect((await attempt()).applied).toEqual(['M-006-orphan-history']);
    } finally {
      await db.close();
    }
    const empty = await freshDb();
    try {
      expect((await runMigrations(empty.db, { migrations: [m006OrphanHistory], logger: quiet })).applied).toEqual(['M-006-orphan-history']);
    } finally {
      await empty.db.close();
    }
  });

  it('accepts a fresh dump passed with --backup and rejects a stale or empty one', async () => {
    const { db } = await freshDb();
    const dir = mkdtempSync(path.join(os.tmpdir(), 'syncspace-backup-test-'));
    try {
      await seed(db);
      const empty = path.join(dir, 'empty.gz');
      writeFileSync(empty, '');
      await expect(runMigrations(db, { migrations: [m006OrphanHistory], logger: quiet, backupPath: empty })).rejects.toThrow(/empty/);
      const stale = path.join(dir, 'stale.gz');
      writeFileSync(stale, 'dump');
      const old = new Date(Date.now() - 30 * 60 * 60_000);
      utimesSync(stale, old, old);
      await expect(runMigrations(db, { migrations: [m006OrphanHistory], logger: quiet, backupPath: stale })).rejects.toThrow(/older than 24 hours/);
      const fresh = path.join(dir, 'fresh.gz');
      writeFileSync(fresh, 'dump');
      expect((await runMigrations(db, { migrations: [m006OrphanHistory], logger: quiet, backupPath: fresh })).applied).toEqual(['M-006-orphan-history']);
      const marker = await db.backups.findOne({ tool: 'external' });
      expect(marker).toMatchObject({ path: path.resolve(fresh), sizeBytes: 4 });
    } finally {
      await db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('explicit orphan purge (M2-T16)', () => {
  async function marked() {
    const { uri, db } = await freshDb();
    const ids = await seed(db);
    const { runId } = await detectAndMarkOrphans(db, { logger: quiet });
    return { uri, db, runId, ...ids };
  }

  it('refuses without a matching --confirm, an existing report, or a recent backup', async () => {
    const { db, runId } = await marked();
    try {
      await expect(purgeOrphanedHistory(db, { runId })).rejects.toMatchObject({ code: 'PURGE_REFUSED' });
      await expect(purgeOrphanedHistory(db, { runId, confirm: `${runId}x` })).rejects.toThrow(/--confirm must repeat/);
      await expect(purgeOrphanedHistory(db, { runId: 'nope', confirm: 'nope' })).rejects.toThrow(/No orphan report/);
      await expect(purgeOrphanedHistory(db, { runId, confirm: runId })).rejects.toThrow(/no backup newer than 24 hours/);
      expect(await db.docUpdates.countDocuments({})).toBe(6);
    } finally {
      await db.close();
    }
  });

  it('deletes only rows of that run whose file is still missing, skips files that reappeared, and reports', async () => {
    const { db, runId, live, gone } = await marked();
    try {
      // A row from a different (later) run must survive this purge.
      const other = new ObjectId();
      await db.docUpdates.insertOne({ fileId: other, update: update('other run'), size: 9, createdAt: new Date() });
      const otherRun = await detectAndMarkOrphans(db, { logger: quiet });
      // gone[1]'s file record reappears before the purge (e.g. restored from a backup).
      await db.files.insertOne({ _id: gone[1], workspaceId: new ObjectId(), parentId: null, name: 'restored.js', type: 'file', state: 'active' });
      await recordBackup(db, { path: 'before-purge.gz', sizeBytes: 1, tool: 'test' });

      const dry = await purgeOrphanedHistory(db, { runId, confirm: runId, dryRun: true });
      expect(dry.summary).toMatchObject({ deletedRows: 3, skippedRows: 1 });
      expect(await db.docUpdates.countDocuments({})).toBe(7); // dry run deleted nothing

      const report = await purgeOrphanedHistory(db, { runId, confirm: runId });
      expect(report.summary).toMatchObject({ deletedRows: 3, deletedFileIds: 1, skippedFileIds: 1, skippedRows: 1 });
      expect(await db.docUpdates.countDocuments({ fileId: gone[0] })).toBe(0);
      expect(await db.docUpdates.countDocuments({ fileId: gone[1] })).toBe(1); // file reappeared: kept
      expect(await db.docUpdates.countDocuments({ 'orphan.runId': otherRun.runId })).toBe(1); // other run untouched
      for (const id of live) expect(await db.docUpdates.countDocuments({ fileId: id })).toBe(1);
      expect(await db.migrationReports.findOne({ _id: report._id })).toMatchObject({ migration: 'purge-orphaned-history', runId });
    } finally {
      await db.close();
    }
  });

  it('the CLI exits 2 without a matching confirmation and deletes nothing', async () => {
    const { uri, db, runId } = await marked();
    try {
      const env = { ...process.env, NODE_ENV: 'development', MONGODB_URI: uri, LOG_LEVEL: 'error' };
      const err = await run(process.execPath, ['scripts/purge-orphaned-history.js', '--run', runId, '--confirm', 'wrong'], { env }).catch((e) => e);
      expect(err.code).toBe(2);
      expect(await db.docUpdates.countDocuments({})).toBe(6);
    } finally {
      await db.close();
    }
  });

  it('nothing calls the purge automatically: only its own script imports it', () => {
    // The check itself must catch a real caller.
    const probe = "import { purgeOrphanedHistory } from './orphan-purge.js'; // ok";
    expect(/purgeOrphanedHistory|orphan-purge|purge-orphaned-history/.test(probe.replace(/(^|[^:'"`])\/\/.*$/gm, '$1'))).toBe(true);
    const root = path.resolve('.');
    const allowed = new Set([path.join('scripts', 'purge-orphaned-history.js'), path.join('server', 'services', 'orphan-purge.js')]);
    const hits = [];
    const walk = (dir) => {
      for (const name of readdirSync(dir)) {
        const full = path.join(dir, name);
        if (statSync(full).isDirectory()) walk(full);
        else if (/\.(m?js|jsx|json)$/.test(name)) {
          const rel = path.relative(root, full);
          // Code only: comments may point operators to the script without calling it.
          const text = readFileSync(full, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"`])\/\/.*$/gm, '$1');
          if (!allowed.has(rel) && /purgeOrphanedHistory|orphan-purge|purge-orphaned-history/.test(text)) hits.push(rel);
        }
      }
    };
    for (const dir of ['server', 'scripts', 'src']) walk(path.join(root, dir));
    const pkg = readFileSync(path.join(root, 'package.json'), 'utf8');
    if (/purge-orphaned-history|orphan-purge/.test(pkg)) hits.push('package.json');
    expect(hits).toEqual([]);
  });
});
