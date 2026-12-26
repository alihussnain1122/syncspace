import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { BSON, MongoClient, ObjectId } from 'mongodb';
import { addMember, createFile, createWorkspace, openFile, registerUser, request, startMongo, startServer, testDbName, waitFor, withDatabase, verifyEmail } from '../helpers/harness.js';
import { connectDatabase } from '../../server/db.js';
import { loadUpdates } from '../../server/collab/persistence.js';
import { MIGRATIONS } from '../../server/migrations/index.js';
import { runMigrations } from '../../server/migrations/runner.js';
import { restoreDump } from '../../server/lib/backup-runner.js';

// M2-T14 acceptance (architecture §2.5): back up a populated database with the
// project's backup command (`npm run db:backup` → scripts/backup.js), restore
// the dump into a separate, fresh database, and prove the restore is complete:
// every collection, document and index, every file's text, and that the
// source database was not changed except for the one backup marker the backup
// command records. Needs the MongoDB Database Tools (run with
// `npm run test:backup`; CI downloads a pinned, checksum-verified copy).
//
// Nothing here touches a developer database: everything runs against a
// throwaway in-memory replica set, and the backup script runs from an empty
// temporary directory, so no .env file is read.

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const BACKUP_SCRIPT = path.join(ROOT, 'scripts', 'backup.js');
const SOURCE_DB = testDbName('backup-source');
const { EJSON } = BSON;
const exe = process.platform === 'win32' ? '.exe' : '';

/** MONGODUMP_PATH / MONGORESTORE_PATH, else the copy in node_modules/.cache/mongodb-tools. */
function resolveTool(name, envVar) {
  if (process.env[envVar]) return process.env[envVar];
  const base = path.join(ROOT, 'node_modules', '.cache', 'mongodb-tools');
  if (existsSync(base)) {
    for (const dir of readdirSync(base)) {
      const candidate = path.join(base, dir, 'bin', name + exe);
      if (existsSync(candidate)) return candidate;
    }
  }
  return null;
}

const mongodumpPath = resolveTool('mongodump', 'MONGODUMP_PATH');
const mongorestorePath = resolveTool('mongorestore', 'MONGORESTORE_PATH');

let mongod;
let baseUri;
let client;
let workDir;
let sourceTexts;
let sourceFiles;
let beforeBackup;
let afterBackup;
let archive;
let backupOutput;
let alice;
let bob;
// M4 Batch 4: a workspace whose ownership was transferred to Bob, and one Alice deleted.
let transferredWs;
let deletedWs;
let deletedFile;
let sourceMigrations;
const restoredDbs = [];

/** Runs scripts/backup.js the way an operator would; never rejects. */
function runBackupScript({ uri, dir, env = {} }) {
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      [BACKUP_SCRIPT, '--dir', dir],
      { cwd: workDir, env: { ...process.env, NODE_ENV: 'test', MONGODB_URI: uri, MONGODUMP_PATH: mongodumpPath, ...env }, timeout: 120_000 },
      (err, stdout, stderr) => resolve({ code: err ? (err.code ?? 1) : 0, output: `${stdout}\n${stderr}` }),
    );
  });
}

/** Every collection: document count, a hash of all documents (canonical EJSON, by _id) and its indexes. */
async function snapshot(dbName) {
  const db = client.db(dbName);
  const out = {};
  for (const { name } of await db.listCollections({}, { nameOnly: true }).toArray()) {
    const docs = await db.collection(name).find({}).sort({ _id: 1 }).toArray();
    const hash = createHash('sha256');
    for (const d of docs) hash.update(EJSON.stringify(d, { relaxed: false })).update('\n');
    const indexes = (await db.collection(name).indexes())
      .map(({ name: n, key, unique, sparse, partialFilterExpression, expireAfterSeconds }) => ({ n, key, unique, sparse, partialFilterExpression, expireAfterSeconds }))
      .sort((a, b) => a.n.localeCompare(b.n));
    out[name] = { count: docs.length, hash: hash.digest('hex'), indexes };
  }
  return out;
}

/** fileId → text, rebuilt from the stored Yjs history exactly as the server loads a room. */
async function fileTexts(dbName) {
  const db = client.db(dbName);
  const handles = { docUpdates: db.collection('doc_updates') };
  const texts = {};
  for (const f of await db.collection('files').find({ type: 'file' }).toArray()) {
    const doc = new Y.Doc();
    for (const u of await loadUpdates(handles, f._id)) Y.applyUpdate(doc, u);
    texts[String(f._id)] = doc.getText('content').toString();
  }
  return texts;
}

async function databaseExists(name) {
  const { databases } = await client.db('admin').admin().listDatabases({ nameOnly: true });
  return databases.some((d) => d.name === name);
}

function freshTarget() {
  const name = testDbName(`backup-restored-${restoredDbs.length + 1}`);
  restoredDbs.push(name);
  return name;
}

async function seedThroughTheApp() {
  // As server.js does on a fresh install: apply every migration first.
  const quiet = { warn() {}, error() {}, log() {}, info() {} };
  const db = await connectDatabase(withDatabase(baseUri, SOURCE_DB), { logger: quiet });
  try {
    await runMigrations(db, { logger: quiet });
  } finally {
    await db.close();
  }
  const server = await startServer(baseUri, { dbName: SOURCE_DB });
  const sessions = [];
  try {
    alice = await registerUser(server.baseUrl, 'Alice');
    bob = await registerUser(server.baseUrl, 'Bob');
    await verifyEmail(server, bob); // M4-T16: only verified accounts can be added (Q13)
    const ws = await createWorkspace(server.baseUrl, alice, 'Backup source');
    await addMember(server.baseUrl, alice, ws.id, bob.email);
    const folder = await createFile(server.baseUrl, alice, ws.id, 'src', null, 'folder');
    const contents = {
      'index.js': 'export const answer = 42;\n',
      'unicode.md': '# Ünïcödé — 日本語 — emoji 🎉👩‍💻\n\ttabs and\r\nCRLF\n',
      'large.txt': Array.from({ length: 4000 }, (_, i) => `line ${i} ${'x'.repeat(40)}`).join('\n'),
      'empty.js': '',
    };
    const files = {};
    for (const [name] of Object.entries(contents)) files[name] = await createFile(server.baseUrl, alice, ws.id, name, name === 'index.js' ? folder.id : null);
    for (const [name, text] of Object.entries(contents)) {
      if (!text) continue;
      const s = openFile(server, alice, files[name].id);
      sessions.push(s);
      await waitFor(() => s.state.synced, { message: 'sync' });
      s.ytext.insert(0, text);
    }
    // Two people editing the same file: a history of many interleaved updates.
    const shared = await createFile(server.baseUrl, alice, ws.id, 'shared.js');
    const a = openFile(server, alice, shared.id);
    const b = openFile(server, bob, shared.id);
    sessions.push(a, b);
    await waitFor(() => a.state.synced && b.state.synced, { message: 'sync' });
    for (let i = 0; i < 20; i++) {
      a.ytext.insert(a.ytext.length, `// alice ${i}\n`);
      b.ytext.insert(0, `// bob ${i}\n`);
    }
    await waitFor(() => a.ytext.toString() === b.ytext.toString() && a.ytext.length > 0, { message: 'convergence' });
    // A trashed file keeps its history and must survive the round trip too.
    const doomed = await createFile(server.baseUrl, alice, ws.id, 'doomed.js');
    const d = openFile(server, alice, doomed.id);
    sessions.push(d);
    await waitFor(() => d.state.synced, { message: 'sync' });
    d.ytext.insert(0, 'about to be trashed\n');
    for (const s of sessions) await waitFor(() => s.getStatus().kind === 'saved', { message: 'saved', timeout: 15_000 });
    const del = await request(server.baseUrl, `/api/files/${doomed.id}`, { method: 'DELETE', cookie: alice.cookie });
    expect(del.status).toBe(200);
    // M4-T7: a transferred workspace (Bob owner, Alice editor) must survive the round trip.
    transferredWs = await createWorkspace(server.baseUrl, alice, 'Handed over');
    await addMember(server.baseUrl, alice, transferredWs.id, bob.email);
    const t = await request(server.baseUrl, `/api/workspaces/${transferredWs.id}/transfer`, { method: 'POST', cookie: alice.cookie, body: { memberId: bob.id } });
    expect(t.status).toBe(200);
    // M4-T8: a deleted workspace with history stays restorable after a restore of the backup.
    deletedWs = await createWorkspace(server.baseUrl, alice, 'Deleted but restorable');
    deletedFile = await createFile(server.baseUrl, alice, deletedWs.id, 'kept.js');
    const k = openFile(server, alice, deletedFile.id);
    sessions.push(k);
    await waitFor(() => k.state.synced, { message: 'sync' });
    k.ytext.insert(0, 'kept in a deleted workspace\n');
    await waitFor(() => k.getStatus().kind === 'saved', { message: 'saved', timeout: 15_000 });
    const wsDel = await request(server.baseUrl, `/api/workspaces/${deletedWs.id}`, { method: 'DELETE', cookie: alice.cookie });
    expect(wsDel.status).toBe(200);
  } finally {
    for (const s of sessions) s.destroy();
    await server.stop(); // graceful: flushes every room
  }
}

beforeAll(async () => {
  if (!mongodumpPath || !mongorestorePath) {
    throw new Error('MongoDB Database Tools not found. Set MONGODUMP_PATH and MONGORESTORE_PATH, or extract them under node_modules/.cache/mongodb-tools/<version>/bin.');
  }
  workDir = mkdtempSync(path.join(os.tmpdir(), 'syncspace-backup-test-'));
  mongod = await startMongo();
  baseUri = mongod.getUri();
  client = await MongoClient.connect(baseUri);
  await seedThroughTheApp();

  sourceFiles = await client.db(SOURCE_DB).collection('files').find({}).sort({ _id: 1 }).toArray();
  sourceTexts = await fileTexts(SOURCE_DB);
  sourceMigrations = (await client.db(SOURCE_DB).collection('schema_migrations').find({}).toArray()).map((m) => m._id ?? m.id);
  beforeBackup = await snapshot(SOURCE_DB);

  const result = await runBackupScript({ uri: withDatabase(baseUri, SOURCE_DB), dir: path.join(workDir, 'dumps') });
  backupOutput = result.output;
  expect(result.code, result.output).toBe(0);
  const dumps = readdirSync(path.join(workDir, 'dumps'));
  expect(dumps).toHaveLength(1);
  archive = path.join(workDir, 'dumps', dumps[0]);
  afterBackup = await snapshot(SOURCE_DB);
}, 300_000);

afterAll(async () => {
  for (const name of restoredDbs) await client?.db(name).dropDatabase().catch(() => {});
  await client?.close();
  await mongod?.stop();
  if (workDir) rmSync(workDir, { recursive: true, force: true });
});

describe('backup and restore (M2-T14)', () => {
  it('the fixture is representative: several files, a folder, a trashed file and multi-update histories', () => {
    const texts = Object.values(sourceTexts);
    expect(sourceFiles.filter((f) => f.type === 'file').length).toBeGreaterThanOrEqual(7); // incl. the seeded README
    expect(sourceFiles.some((f) => f.type === 'folder')).toBe(true);
    expect(sourceFiles.some((f) => f.state === 'trashed')).toBe(true);
    expect(sourceTexts[deletedFile.id]).toBe('kept in a deleted workspace\n');
    expect(texts.some((t) => t.includes('🎉'))).toBe(true);
    expect(texts.some((t) => t.length > 150_000)).toBe(true);
    expect(texts).toContain('');
    // Every file with text has stored history (the persistence layer batches updates, so rows ≤ edits).
    expect(beforeBackup.doc_updates.count).toBeGreaterThanOrEqual(texts.filter(Boolean).length);
    for (const name of ['users', 'sessions', 'workspaces', 'memberships', 'files', 'doc_updates', 'schema_migrations']) {
      expect(beforeBackup[name]?.count ?? 0, name).toBeGreaterThan(0);
    }
    // Every migration was applied to the source (fresh-install path).
    for (const id of MIGRATIONS.map((m) => m.id)) {
      expect(sourceMigrations, id).toContain(id);
    }
  });

  it('the backup command writes a non-empty archive and records exactly one marker pointing at it', async () => {
    const markers = await client.db(SOURCE_DB).collection('backups').find({}).toArray();
    expect(markers).toHaveLength(1);
    expect(markers[0].path).toBe(path.resolve(archive));
    expect(markers[0].tool).toBe('mongodump');
    expect(markers[0].sizeBytes).toBe(readFileSync(archive).length);
    expect(markers[0].sizeBytes).toBeGreaterThan(0);
    // Gzip magic bytes: the archive really is the compressed dump.
    expect([...readFileSync(archive).subarray(0, 2)]).toEqual([0x1f, 0x8b]);
  });

  it('taking the backup changed nothing in the source except adding that marker', () => {
    const { backups: added, ...rest } = afterBackup;
    const { backups: none, ...restBefore } = beforeBackup;
    expect(none.count).toBe(0); // the collection exists (its index is created at startup) but is empty
    expect(added.count).toBe(1);
    expect(added.indexes).toEqual(none.indexes);
    expect(rest).toEqual(restBefore);
  });

  it('the backup command never prints the connection string', () => {
    expect(backupOutput).not.toContain(baseUri.replace(/\/\?.*$/, ''));
    expect(backupOutput).not.toMatch(/mongodb:\/\//);
  });

  it('restores into a fresh database identical to the source: every collection, document, index and file text', async () => {
    const target = freshTarget();
    expect(await databaseExists(target)).toBe(false);
    await restoreDump({ uri: baseUri, archive, fromDb: SOURCE_DB, toDb: target, mongorestorePath });

    // The dump was taken before the marker was inserted, so the restore must equal the pre-backup state exactly.
    expect(await snapshot(target)).toEqual(beforeBackup);

    const restoredFiles = await client.db(target).collection('files').find({}).sort({ _id: 1 }).toArray();
    expect(EJSON.stringify(restoredFiles, { relaxed: false })).toBe(EJSON.stringify(sourceFiles, { relaxed: false }));
    const restoredTexts = await fileTexts(target);
    expect(Object.keys(restoredTexts).sort()).toEqual(Object.keys(sourceTexts).sort());
    for (const [id, text] of Object.entries(sourceTexts)) expect(restoredTexts[id], `file ${id}`).toBe(text);

    // The source is untouched by the restore.
    expect(await snapshot(SOURCE_DB)).toEqual(afterBackup);
  }, 120_000);

  it('the application serves the restored database: sign-in, the restored session and every file in the editor', async () => {
    const target = restoredDbs[0];
    const server = await startServer(baseUri, { dbName: target });
    const sessions = [];
    try {
      // Password hashes were restored: the original password signs in.
      const login = await request(server.baseUrl, '/api/auth/login', { method: 'POST', body: { email: alice.email, password: 'correct horse battery' } });
      expect(login.status).toBe(200);
      // Sessions were restored: the cookie issued by the source still works.
      const me = await request(server.baseUrl, '/api/auth/me', { cookie: alice.cookie });
      expect(me.status).toBe(200);
      // M4-T7: exactly one owner, and it is still Bob.
      const owners = await client.db(target).collection('memberships').find({ workspaceId: new ObjectId(transferredWs.id), role: 'owner' }).toArray();
      expect(owners.map((m) => String(m.userId))).toEqual([bob.id]);
      expect(String((await client.db(target).collection('workspaces').findOne({ _id: new ObjectId(transferredWs.id) })).ownerId)).toBe(bob.id);
      expect((await request(server.baseUrl, `/api/workspaces/${transferredWs.id}`, { cookie: alice.cookie })).json.workspace.role).toBe('editor');
      expect((await request(server.baseUrl, `/api/workspaces/${transferredWs.id}`, { cookie: bob.cookie })).json.workspace.role).toBe('owner');
      // M4-T8: the deleted workspace is still deleted, listed for Alice and restorable.
      expect((await request(server.baseUrl, `/api/workspaces/${deletedWs.id}`, { cookie: alice.cookie })).status).toBe(404);
      const deleted = (await request(server.baseUrl, '/api/workspaces/deleted', { cookie: alice.cookie })).json.workspaces;
      expect(deleted.map((w) => w.id)).toEqual([deletedWs.id]);
      expect((await request(server.baseUrl, `/api/workspaces/${deletedWs.id}/restore`, { method: 'POST', cookie: alice.cookie, body: {} })).status).toBe(200);
      const files = await client.db(target).collection('files').find({ type: 'file', state: 'active' }).toArray();
      expect(files.length).toBeGreaterThan(0);
      expect(files.map((f) => String(f._id))).toContain(deletedFile.id);
      for (const f of files) {
        const s = openFile(server, alice, String(f._id));
        sessions.push(s);
        await waitFor(() => s.state.synced, { message: `sync ${f.name}` });
        expect(s.ytext.toString(), f.name).toBe(sourceTexts[String(f._id)]);
      }
    } finally {
      for (const s of sessions) s.destroy();
      await server.stop();
    }
    expect(await snapshot(SOURCE_DB)).toEqual(afterBackup);
  }, 120_000);
});

describe('backup and restore failure handling (M2-T14)', () => {
  it('refuses to restore a database onto itself or with a one-sided rename, before running mongorestore', async () => {
    await expect(restoreDump({ uri: baseUri, archive, fromDb: SOURCE_DB, toDb: SOURCE_DB, mongorestorePath })).rejects.toThrow(/onto itself/);
    await expect(restoreDump({ uri: baseUri, archive, fromDb: SOURCE_DB, mongorestorePath })).rejects.toThrow(/both fromDb and toDb/);
    await expect(restoreDump({ uri: baseUri, archive, toDb: 'x', mongorestorePath })).rejects.toThrow(/both fromDb and toDb/);
    expect(await snapshot(SOURCE_DB)).toEqual(afterBackup);
  });

  it('a truncated archive fails the restore and leaves the source unchanged', async () => {
    const bytes = readFileSync(archive);
    const truncated = path.join(workDir, 'truncated.gz');
    writeFileSync(truncated, bytes.subarray(0, Math.floor(bytes.length / 2)));
    const target = freshTarget();
    await expect(restoreDump({ uri: baseUri, archive: truncated, fromDb: SOURCE_DB, toDb: target, mongorestorePath })).rejects.toThrow(/mongorestore(\.exe)? exited with code/);
    expect(await snapshot(SOURCE_DB)).toEqual(afterBackup);
  }, 60_000);

  it('a corrupted archive fails the restore and leaves the source unchanged', async () => {
    const bytes = Buffer.from(readFileSync(archive));
    for (let i = 64; i < bytes.length; i += 97) bytes[i] ^= 0xff;
    const corrupt = path.join(workDir, 'corrupt.gz');
    writeFileSync(corrupt, bytes);
    const target = freshTarget();
    await expect(restoreDump({ uri: baseUri, archive: corrupt, fromDb: SOURCE_DB, toDb: target, mongorestorePath })).rejects.toThrow(/mongorestore(\.exe)? exited with code/);
    expect(await snapshot(SOURCE_DB)).toEqual(afterBackup);
  }, 60_000);

  it('a missing archive fails the restore', async () => {
    const target = freshTarget();
    await expect(restoreDump({ uri: baseUri, archive: path.join(workDir, 'nope.gz'), fromDb: SOURCE_DB, toDb: target, mongorestorePath })).rejects.toThrow(/mongorestore(\.exe)? exited with code/);
    expect(await databaseExists(target)).toBe(false);
  }, 60_000);

  it('without mongodump the backup command fails, writes no archive and records no marker', async () => {
    const dir = path.join(workDir, 'no-tool');
    const result = await runBackupScript({ uri: withDatabase(baseUri, SOURCE_DB), dir, env: { MONGODUMP_PATH: path.join(workDir, 'missing-mongodump' + exe) } });
    expect(result.code).toBe(1);
    expect(result.output).toMatch(/not found/);
    expect(result.output).not.toMatch(/mongodb:\/\//);
    expect(existsSync(dir) ? readdirSync(dir) : []).toEqual([]);
    expect(await snapshot(SOURCE_DB)).toEqual(afterBackup);
  }, 60_000);

  it('when the database is unreachable the backup command fails, leaves no partial archive and never prints the URI', async () => {
    const dir = path.join(workDir, 'unreachable');
    // Port 1 refuses connections; credentials in the URI must never be printed.
    const uri = 'mongodb://backupuser:s3cret-pw@127.0.0.1:1/syncspace?serverSelectionTimeoutMS=1500&connectTimeoutMS=1500';
    const result = await runBackupScript({ uri, dir });
    expect(result.code).toBe(1);
    expect(result.output).toMatch(/Cannot reach MongoDB/);
    expect(result.output).not.toContain('s3cret-pw');
    expect(result.output).not.toMatch(/mongodb:\/\//);
    expect(existsSync(dir) ? readdirSync(dir) : []).toEqual([]);
  }, 60_000);
});
