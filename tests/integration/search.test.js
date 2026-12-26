import { createHash } from 'node:crypto';
import { ObjectId } from 'mongodb';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { addMember, createFile, createWorkspace, openFile, registerUser, request, startMongo, startServer, verifyEmail, waitFor } from '../helpers/harness.js';
import { createLogger } from '../../server/lib/logger.js';
import { indexFromLog, newestCursor, textFromLog, textHash, writeEntry } from '../../server/search/indexer.js';
import { checkSearchIndex, rebuildSearchIndex } from '../../server/search/rebuild.js';
import { MAX_FILE_RESULTS, MAX_MATCHES_PER_FILE, MAX_QUERY_CHARS } from '../../server/search/query.js';
import { m007SearchIndex } from '../../server/migrations/m007-search-index.js';

// M5 Batch 2: search index (T4), rebuild (T5), search API (T6), checker (T8).
// The live indexer is driven through real FileSessions against the real server;
// races are forced with test-only pause points (indexer.testHooks.beforeWrite,
// rebuild testHooks.afterFile), never with timing.

let mongod;
let server;
let logLines;
const sessions = [];

beforeAll(async () => {
  mongod = await startMongo();
  logLines = [];
  const logger = createLogger({ level: 'debug', stream: { write: (l) => logLines.push(l) } });
  server = await startServer(mongod.getUri(), { dbName: 'search-test', logger, configOverrides: { authRateLimit: 1000, searchIndexRetryMs: 100 } });
  await m007SearchIndex.up(server.db, { config: server.config });
});

afterEach(() => {
  for (const k of Object.keys(server.indexer.testHooks)) delete server.indexer.testHooks[k];
  for (const s of sessions.splice(0)) s.destroy();
});

afterAll(async () => {
  await server?.stop();
  await mongod?.stop();
});

const call = (method, path, user, body) => request(server.baseUrl, path, { method, cookie: user?.cookie, body });
const oid = (hex) => new ObjectId(hex);
let n = 0;
const unique = (p) => `${p}${++n}`;
const search = (ws, user, q) => call('GET', `/api/workspaces/${ws.id}/search${q === undefined ? '' : `?q=${encodeURIComponent(q)}`}`, user);
const searchRaw = (ws, user, qs) => call('GET', `/api/workspaces/${ws.id}/search?${qs}`, user);
const entry = (file) => server.db.searchIndex.findOne({ _id: oid(file.id) });

async function setup() {
  const owner = await registerUser(server.baseUrl, unique('Owner'));
  const editor = await registerUser(server.baseUrl, unique('Editor'));
  const viewer = await registerUser(server.baseUrl, unique('Viewer'));
  const outsider = await registerUser(server.baseUrl, unique('Out'));
  for (const u of [editor, viewer]) await verifyEmail(server, u);
  const ws = await createWorkspace(server.baseUrl, owner, unique('Search'));
  await addMember(server.baseUrl, owner, ws.id, editor.email);
  expect((await call('POST', `/api/workspaces/${ws.id}/members`, owner, { email: viewer.email, role: 'viewer' })).status).toBe(201);
  const mk = (name, parent = null, type = 'file') => createFile(server.baseUrl, owner, ws.id, name, parent?.id ?? null, type);
  return { owner, editor, viewer, outsider, ws, mk };
}

function open(user, file) {
  const s = openFile(server, user, file.id);
  sessions.push(s);
  return s;
}
const synced = (s) => waitFor(() => s.state.synced, { message: 'sync' });
const saved = (s) => waitFor(() => s.getStatus().kind === 'saved', { message: `saved (was ${s.getStatus().kind})`, timeout: 8000 });

/** Types `text` into the file and waits until it is saved and the room closed (final index). */
async function writeAndClose(user, file, text) {
  const s = open(user, file);
  await synced(s);
  s.ytext.insert(s.ytext.length, text);
  await saved(s);
  s.destroy();
  sessions.splice(sessions.indexOf(s), 1);
  await waitFor(() => !server.collab.rooms.has(`file:${file.id}`), { message: 'room closed', timeout: 8000 });
}

/** Waits for the file's entry to reflect its newest history row. */
async function indexed(file) {
  return waitFor(
    async () => {
      const [e, newest] = await Promise.all([entry(file), newestCursor(server.db, oid(file.id))]);
      return e && newest && e.logCursor.equals(newest) ? e : null;
    },
    { message: 'entry current', timeout: 8000 },
  );
}

async function historyDigest() {
  const rows = await server.db.docUpdates.find({}).sort({ _id: 1 }).toArray();
  const h = createHash('sha256');
  for (const r of rows) h.update(r._id.toHexString()).update(r.fileId.toHexString()).update(Buffer.from(r.update.buffer ?? r.update));
  return { count: rows.length, digest: h.digest('hex') };
}

async function indexSnapshot(filter = {}) {
  return (await server.db.searchIndex.find(filter).sort({ _id: 1 }).toArray()).map((e) => ({ ...e, indexedAt: undefined }));
}

function gate() {
  let release;
  let reached;
  const reachedP = new Promise((r) => (reached = r));
  const releaseP = new Promise((r) => (release = r));
  return { hook: async () => (reached(), releaseP), reached: reachedP, release };
}

describe('T4: live index', () => {
  it('indexes saved text with its workspace, hash and history cursor; finds it within 2 s of "Saved"', async () => {
    const { owner, ws, mk } = await setup();
    const file = await mk('notes.md');
    const s = open(owner, file);
    await synced(s);
    s.ytext.insert(0, 'alpha\nfind the zebra here\n');
    await saved(s);
    const savedAt = Date.now();
    const body = await waitFor(
      async () => {
        const r = await search(ws, owner, 'zebra');
        return r.json.results.length ? r.json : null;
      },
      { interval: 50, timeout: 4000, message: 'search hit' },
    );
    expect(Date.now() - savedAt).toBeLessThan(2000);
    expect(body).toEqual({
      status: 'ok',
      query: 'zebra',
      truncated: false,
      results: [{ fileId: file.id, path: 'notes.md', matches: [{ line: 2, column: 10, length: 5, preview: 'find the zebra here', previewOffset: 9, previewLength: 5 }] }],
    });
    const e = await indexed(file);
    expect(e.workspaceId.toHexString()).toBe(ws.id);
    expect(e.text).toBe('alpha\nfind the zebra here\n');
    expect(e.chars).toBe(e.text.length);
    expect(e.textHash).toBe(textHash(e.text));
  });

  it('follows later edits from two collaborators; the entry never moves backwards', async () => {
    const { owner, editor, ws, mk } = await setup();
    const file = await mk('pair.js');
    const a = open(owner, file);
    const b = open(editor, file);
    await Promise.all([synced(a), synced(b)]);
    a.ytext.insert(0, 'const owl = 1;\n');
    await saved(a);
    const first = await waitFor(async () => (await entry(file))?.text.includes('owl') && (await entry(file)), { message: 'first index' });
    await waitFor(() => b.ytext.toString().includes('owl'), { message: 'b receives' });
    b.ytext.insert(b.ytext.length, 'const lynx = 2;\n');
    await saved(b);
    await saved(a);
    const second = await waitFor(async () => {
      const e = await entry(file);
      return e?.text.includes('lynx') ? e : null;
    }, { message: 'second index' });
    expect(second.text).toBe(a.ytext.toString());
    expect(second.logCursor.toHexString() > first.logCursor.toHexString()).toBe(true);
    expect((await search(ws, owner, 'LYNX')).json.results[0].matches[0]).toMatchObject({ line: 2, column: 7 });
    expect(await server.db.searchIndex.countDocuments({ _id: oid(file.id) })).toBe(1);
  });

  it('indexes only what is saved: unsaved text in the room is never written', async () => {
    const { owner, mk } = await setup();
    const file = await mk('unsaved.txt');
    const s = open(owner, file);
    await synced(s);
    s.ytext.insert(0, 'saved part\n');
    await saved(s);
    await indexed(file);
    // Hold the write that carries "second part", then add text that has not been
    // flushed yet. Only that write is held: a further flush of the already-saved
    // text (new history row, same text) can schedule an earlier write, which must
    // pass (seen on CI; reproduced by forcing that flush and its timing).
    const g = gate();
    server.indexer.testHooks.beforeWrite = (room) => (room.text.toString().includes('second part') ? g.hook() : undefined);
    s.ytext.insert(s.ytext.length, 'second part\n');
    await saved(s);
    await g.reached;
    const room = server.collab.rooms.get(`file:${file.id}`);
    room.persistence.flushDelayMs = 60_000;
    s.ytext.insert(s.ytext.length, 'not yet saved\n');
    await waitFor(() => room.text.toString().includes('not yet saved'), { message: 'room has unsaved text' });
    expect(room.persistence.hasPending).toBe(true);
    g.release();
    const e = await waitFor(async () => {
      const x = await entry(file);
      return x?.text.includes('second part') ? x : null;
    }, { message: 'second index' });
    expect(e.text).toBe('saved part\nsecond part\n');
    // A further pass while edits are unsaved writes nothing.
    delete server.indexer.testHooks.beforeWrite;
    expect(await server.indexer.indexNow(room)).toBe('pending');
    expect((await entry(file)).text).not.toContain('not yet saved');
    room.persistence.flushDelayMs = 250;
    await room.persistence.flush();
  });

  it('an index failure never affects saving; logs carry no text; the index catches up after recovery', async () => {
    const { owner, ws, mk } = await setup();
    const file = await mk('fail.txt');
    let failures = 0;
    server.indexer.testHooks.beforeWrite = async () => {
      failures += 1;
      const err = new Error('injected index failure');
      err.code = 'INJECTED';
      throw err;
    };
    const s = open(owner, file);
    await synced(s);
    s.ytext.insert(0, 'secret-penguin-text\n');
    await saved(s);
    await waitFor(() => failures >= 2, { message: 'retries' });
    expect(s.getStatus().kind).toBe('saved');
    expect(await server.db.docUpdates.countDocuments({ fileId: oid(file.id) })).toBeGreaterThan(0);
    expect(await entry(file)).toBeNull();
    expect((await search(ws, owner, 'penguin')).json.results).toEqual([]);
    // Recovery: the scheduled retry writes the entry.
    delete server.indexer.testHooks.beforeWrite;
    await indexed(file);
    expect((await search(ws, owner, 'penguin')).json.results.map((r) => r.fileId)).toEqual([file.id]);
    const failLines = logLines.filter((l) => l.includes('search.index_failed'));
    expect(failLines.length).toBeGreaterThan(0);
    expect(failLines.some((l) => l.includes('INJECTED'))).toBe(true);
    expect(logLines.some((l) => l.includes('penguin'))).toBe(false);
  });

  it('writes are conditional on the history cursor: never backwards, never duplicated, whatever the order', async () => {
    const { ws, mk } = await setup();
    const file = await mk('cas.txt');
    const fileId = oid(file.id);
    const workspaceId = oid(ws.id);
    const base = Math.floor(Date.now() / 1000);
    const cursors = [0, 1, 2, 3, 4, 5].map((i) => ObjectId.createFromTime(base + i));
    const write = (i, force = false) => writeEntry(server.db, { fileId, workspaceId, text: `v${i}`, cursor: cursors[i], force });
    expect(await write(2)).toBe('written');
    expect(await write(1)).toBe('skipped');
    expect(await write(2)).toBe('skipped');
    expect(await write(1, true)).toBe('skipped');
    expect(await write(2, true)).toBe('written');
    expect(await write(3)).toBe('written');
    // Concurrent writers in a shuffled order: the newest always wins.
    await Promise.all([5, 0, 4, 1, 3, 2].map((i) => write(i)));
    const e = await server.db.searchIndex.find({ _id: fileId }).toArray();
    expect(e).toHaveLength(1);
    expect(e[0].text).toBe('v5');
    expect(e[0].logCursor.equals(cursors[5])).toBe(true);
    await server.db.searchIndex.deleteOne({ _id: fileId });
  });
});

describe('T4: lifecycle consistency', () => {
  it('rename and move change result paths at once without touching the entry', async () => {
    const { owner, ws, mk } = await setup();
    const dir = await mk('src', null, 'folder');
    const file = await mk('a.js');
    await writeAndClose(owner, file, 'const heron = 1;\n');
    const before = await indexed(file);
    expect((await search(ws, owner, 'heron')).json.results[0].path).toBe('a.js');
    expect((await call('PATCH', `/api/files/${file.id}`, owner, { name: 'b.js' })).status).toBe(200);
    expect((await search(ws, owner, 'heron')).json.results[0].path).toBe('b.js');
    expect((await call('PATCH', `/api/files/${file.id}`, owner, { parentId: dir.id })).status).toBe(200);
    expect((await search(ws, owner, 'heron')).json.results[0].path).toBe('src/b.js');
    expect((await call('PATCH', `/api/files/${dir.id}`, owner, { name: 'lib' })).status).toBe(200);
    expect((await search(ws, owner, 'heron')).json.results[0].path).toBe('lib/b.js');
    expect(await entry(file)).toEqual(before);
  });

  it('trashed files (directly or through a folder) never appear; restore brings them back; purge deletes the entry', async () => {
    const { owner, ws, mk } = await setup();
    const dir = await mk('docs', null, 'folder');
    const inner = await mk('in.md', dir);
    const top = await mk('top.md');
    await writeAndClose(owner, inner, 'walrus inside\n');
    await writeAndClose(owner, top, 'walrus on top\n');
    await indexed(inner);
    await indexed(top);
    const ids = async () => (await search(ws, owner, 'walrus')).json.results.map((r) => r.path);
    expect(await ids()).toEqual(['docs/in.md', 'top.md']);

    expect((await call('DELETE', `/api/files/${dir.id}`, owner)).status).toBe(200);
    expect(await ids()).toEqual(['top.md']);
    expect(await entry(inner)).not.toBeNull(); // kept for restore, never returned
    expect((await call('DELETE', `/api/files/${top.id}`, owner)).status).toBe(200);
    expect(await ids()).toEqual([]);

    expect((await call('POST', `/api/files/${dir.id}/restore`, owner, {})).status).toBe(200);
    expect(await ids()).toEqual(['docs/in.md']);

    expect((await call('DELETE', `/api/files/${top.id}/purge`, owner)).status).toBe(200);
    expect(await entry(top)).toBeNull();
    expect(await ids()).toEqual(['docs/in.md']);
  });

  it('a deleted file gets no index write after its room is drained, even one already in flight', async () => {
    const { owner, ws, mk } = await setup();
    const file = await mk('drain.txt');
    const s = open(owner, file);
    await synced(s);
    s.ytext.insert(0, 'first\n');
    await saved(s);
    await indexed(file);
    const g = gate();
    server.indexer.testHooks.beforeWrite = g.hook;
    s.ytext.insert(s.ytext.length, 'otter\n');
    await saved(s);
    await g.reached; // a write is in flight for this room
    const del = call('DELETE', `/api/files/${file.id}`, owner);
    // The drain waits for the in-flight write before the deletion completes.
    let done = false;
    del.then(() => (done = true));
    await new Promise((r) => setTimeout(r, 300));
    expect(done).toBe(false);
    g.release();
    expect((await del).status).toBe(200);
    expect(server.indexer.busy).toBe(0);
    const afterDelete = await entry(file);
    expect(afterDelete.text).toContain('otter');
    // Owner purges at once: the entry goes and nothing writes it back.
    expect((await call('DELETE', `/api/files/${file.id}/purge`, owner)).status).toBe(200);
    await new Promise((r) => setTimeout(r, 300));
    expect(await entry(file)).toBeNull();
    expect((await search(ws, owner, 'otter')).json.results).toEqual([]);
  });

  it('a file deleted before its delayed index write is indexed by the drain, so a restore is searchable at once', async () => {
    const { owner, ws, mk } = await setup();
    const file = await mk('drained.txt');
    const s = open(owner, file);
    await synced(s);
    s.ytext.insert(0, 'early words\n');
    await saved(s);
    await indexed(file);
    // Hold back the delayed write, so only the drain can index what comes next.
    const delay = server.indexer.delayMs;
    server.indexer.delayMs = 600_000;
    try {
      s.ytext.insert(s.ytext.length, 'final-albatross\n');
      await saved(s);
      expect((await entry(file)).text).not.toContain('albatross');
      expect((await call('DELETE', `/api/files/${file.id}`, owner)).status).toBe(200);
      const e = await entry(file);
      expect(e.text).toBe('early words\nfinal-albatross\n');
      expect(e.logCursor.equals(await newestCursor(server.db, oid(file.id)))).toBe(true);
      expect(server.indexer.busy).toBe(0);
      expect((await search(ws, owner, 'albatross')).json.results).toEqual([]);
      expect((await call('POST', `/api/files/${file.id}/restore`, owner, {})).status).toBe(200);
      expect((await search(ws, owner, 'albatross')).json.results.map((r) => r.fileId)).toEqual([file.id]);
    } finally {
      server.indexer.delayMs = delay;
    }
  });

  it('indexing from history never recreates the entry of a purging file or workspace', async () => {
    const { owner, mk, ws } = await setup();
    const file = await mk('late.txt');
    await writeAndClose(owner, file, 'late text\n');
    await server.db.searchIndex.deleteOne({ _id: oid(file.id) });
    const record = await server.db.files.findOne({ _id: oid(file.id) });
    await server.db.files.updateOne({ _id: record._id }, { $set: { state: 'purging' } });
    expect(await indexFromLog(server.db, record)).toBe('gone');
    await server.db.files.updateOne({ _id: record._id }, { $set: { state: 'active' } });
    await server.db.workspaces.updateOne({ _id: oid(ws.id) }, { $set: { state: 'purging' } });
    expect(await indexFromLog(server.db, record)).toBe('gone');
    await server.db.workspaces.updateOne({ _id: oid(ws.id) }, { $set: { state: 'active' } });
    expect(await entry(file)).toBeNull();
    expect(await indexFromLog(server.db, record)).toBe('written');
  });

  it('workspace deletion hides results at once (the workspace is no longer readable)', async () => {
    const { owner, ws, mk } = await setup();
    const file = await mk('w.txt');
    await writeAndClose(owner, file, 'mongoose\n');
    await indexed(file);
    expect((await search(ws, owner, 'mongoose')).json.results).toHaveLength(1);
    expect((await call('DELETE', `/api/workspaces/${ws.id}`, owner)).status).toBe(200);
    expect((await search(ws, owner, 'mongoose')).status).toBe(404);
  });
});

describe('T6: search API', () => {
  it('owner, editor and viewer can search; outsiders and bad ids get 404; signed-out 401', async () => {
    const { owner, editor, viewer, outsider, ws, mk } = await setup();
    const file = await mk('roles.txt');
    await writeAndClose(owner, file, 'kestrel\n');
    await indexed(file);
    for (const u of [owner, editor, viewer]) {
      const r = await search(ws, u, 'kestrel');
      expect(r.status).toBe(200);
      expect(r.json.results.map((x) => x.fileId)).toEqual([file.id]);
    }
    const out = await search(ws, outsider, 'kestrel');
    expect(out.status).toBe(404);
    expect(JSON.stringify(out.json)).not.toContain('kestrel');
    expect((await call('GET', `/api/workspaces/${new ObjectId().toHexString()}/search?q=kestrel`, owner)).status).toBe(404);
    expect((await call('GET', `/api/workspaces/not-an-id/search?q=kestrel`, owner)).status).toBe(404);
    expect((await search(ws, null, 'kestrel')).status).toBe(401);
    // Outsiders get 404 whatever the query, so validity leaks nothing either.
    expect((await search(ws, outsider, '')).status).toBe(404);
  });

  it('never returns another workspace\u2019s files, even with a forged index entry', async () => {
    const a = await setup();
    const b = await setup();
    const fa = await a.mk('a.txt');
    const fb = await b.mk('b.txt');
    await writeAndClose(a.owner, fa, 'shared-word in A\n');
    await writeAndClose(b.owner, fb, 'shared-word in B\n');
    await indexed(fa);
    await indexed(fb);
    expect((await search(a.ws, a.owner, 'shared-word')).json.results.map((r) => r.fileId)).toEqual([fa.id]);
    expect((await search(b.ws, b.owner, 'shared-word')).json.results.map((r) => r.fileId)).toEqual([fb.id]);
    expect((await search(b.ws, a.owner, 'shared-word')).status).toBe(404);
    // Corrupt B's entry to claim workspace A: the join on A's active files drops it.
    await server.db.searchIndex.updateOne({ _id: oid(fb.id) }, { $set: { workspaceId: oid(a.ws.id) } });
    expect((await search(a.ws, a.owner, 'shared-word')).json.results.map((r) => r.fileId)).toEqual([fa.id]);
    await server.db.searchIndex.updateOne({ _id: oid(fb.id) }, { $set: { workspaceId: oid(b.ws.id) } });
  });

  it('validates queries: missing, empty, blank, repeated, oversized and control characters are 400', async () => {
    const { owner, ws } = await setup();
    for (const qs of ['', 'q=', 'q=%20%20%20', 'q=a&q=b', `q=${'x'.repeat(MAX_QUERY_CHARS + 1)}`, `q=${'x'.repeat(5000)}`, 'q=a%0Ab', 'q=%00']) {
      const r = await searchRaw(ws, owner, qs);
      expect(r.status, qs.slice(0, 20)).toBe(400);
      expect(r.json.error.code).toBe('invalid_request');
    }
    const ok = await search(ws, owner, `  ${'y'.repeat(MAX_QUERY_CHARS)}  `);
    expect(ok.status).toBe(200);
    expect(ok.json).toEqual({ status: 'ok', query: 'y'.repeat(MAX_QUERY_CHARS), results: [], truncated: false });
  });

  it('matches literally and case-insensitively; returns only ids, paths and positions', async () => {
    const { owner, ws, mk } = await setup();
    const file = await mk('re.txt');
    await writeAndClose(owner, file, 'abc\na.c\n(x+y)*\nMiXeD Case\n\ttabbed target\n');
    await indexed(file);
    const lines = async (q) => (await search(ws, owner, q)).json.results.flatMap((r) => r.matches.map((m) => m.line));
    expect(await lines('a.c')).toEqual([2]);
    expect(await lines('(x+y)*')).toEqual([3]);
    expect(await lines('mixed case')).toEqual([4]);
    expect(await lines('.*')).toEqual([]);
    const r = (await search(ws, owner, 'target')).json.results[0];
    expect(Object.keys(r).sort()).toEqual(['fileId', 'matches', 'path']);
    expect(r.matches[0]).toEqual({ line: 5, column: 9, length: 6, preview: 'tabbed target', previewOffset: 7, previewLength: 6 });
  });

  it('caps matches per file and files per query, and says so', async () => {
    const { owner, ws, mk } = await setup();
    const many = await mk('many.txt');
    await writeAndClose(owner, many, 'hit\n'.repeat(MAX_MATCHES_PER_FILE + 5));
    await indexed(many);
    let body = (await search(ws, owner, 'hit')).json;
    expect(body.results[0].matches).toHaveLength(MAX_MATCHES_PER_FILE);
    expect(body.truncated).toBe(true);
    // Files: seed entries directly (the cap is about the query, not the indexer).
    const docs = [];
    for (let i = 0; i < MAX_FILE_RESULTS + 5; i++) {
      const f = await server.db.files.insertOne({ workspaceId: oid(ws.id), parentId: null, name: `f${String(i).padStart(3, '0')}.txt`, type: 'file', state: 'active', createdAt: new Date(), updatedAt: new Date() });
      docs.push({ _id: f.insertedId, workspaceId: oid(ws.id), text: 'capword', chars: 7, textHash: textHash('capword'), logCursor: new ObjectId(), indexedAt: new Date() });
    }
    await server.db.searchIndex.insertMany(docs);
    body = (await search(ws, owner, 'capword')).json;
    expect(body.results).toHaveLength(MAX_FILE_RESULTS);
    expect(body.truncated).toBe(true);
    await server.db.searchIndex.deleteMany({ _id: { $in: docs.map((d) => d._id) } });
    await server.db.files.deleteMany({ _id: { $in: docs.map((d) => d._id) } });
  });

  it('rate-limits each account separately (429 with Retry-After)', async () => {
    const { owner, editor, ws } = await setup();
    for (let i = 0; i < 60; i++) expect((await search(ws, owner, 'x')).status).toBe(200);
    const limited = await search(ws, owner, 'x');
    expect(limited.status).toBe(429);
    expect(Number(limited.headers.get('retry-after'))).toBeGreaterThan(0);
    expect((await search(ws, editor, 'x')).status).toBe(200);
  });
});

describe('T5: rebuild', () => {
  it('rebuilds a dropped index to the same entries and results, leaving history byte-identical', async () => {
    const { owner, ws, mk } = await setup();
    const files = [await mk('r1.txt'), await mk('r2.txt'), await mk('r3.txt')];
    for (const [i, f] of files.entries()) await writeAndClose(owner, f, `rebuild-word ${i}\nline two ${i}\n`);
    for (const f of files) await indexed(f);
    // This workspace's live entries are compared exactly; every other entry in the
    // database (left by earlier tests, possibly mid-update) must come out of the
    // rebuild consistent with its history (deep check below).
    const mine = { workspaceId: oid(ws.id) };
    const before = await indexSnapshot(mine);
    expect(before).toHaveLength(4); // three files and the seeded README
    const results = (await search(ws, owner, 'rebuild-word')).json;
    const history = await historyDigest();

    await server.db.searchIndex.drop();
    await m007SearchIndex.up(server.db, { config: server.config });
    expect(await m007SearchIndex.verify(server.db)).toBe(true);

    expect(await indexSnapshot(mine)).toEqual(before);
    expect((await search(ws, owner, 'rebuild-word')).json).toEqual(results);
    expect(await historyDigest()).toEqual(history);
    // (Entries of files still open in a room from an earlier test are the live indexer's; counted as live.)
    const check = await checkSearchIndex(server.db, { deep: true, isLive: (id) => server.collab.rooms.has(`file:${id}`) });
    expect(check.issueCount).toBe(0);
    expect(check.errors).toBe(0);
    // Idempotent: a second run changes nothing.
    const all = await indexSnapshot();
    const again = await rebuildSearchIndex(server.db);
    expect(again.written).toBe(0);
    expect(again.errors).toBe(0);
    expect(await indexSnapshot()).toEqual(all);
  });

  it('an interrupted rebuild leaves only complete entries; a rerun finishes without duplicates', async () => {
    const { owner, ws, mk } = await setup();
    const files = [];
    for (let i = 0; i < 5; i++) {
      const f = await mk(`i${i}.txt`);
      await writeAndClose(owner, f, `interrupt-${i}\n`);
      files.push(f);
    }
    for (const f of files) await indexed(f);
    const expected = await indexSnapshot({ workspaceId: oid(ws.id) });
    await server.db.searchIndex.deleteMany({ workspaceId: oid(ws.id) });
    const history = await historyDigest();

    const crash = new Error('simulated crash');
    await expect(
      rebuildSearchIndex(server.db, {
        workspaceId: oid(ws.id),
        testHooks: {
          afterFile: (count) => {
            if (count === 2) throw crash;
          },
        },
      }),
    ).rejects.toBe(crash);
    const partial = await indexSnapshot({ workspaceId: oid(ws.id) });
    expect(partial).toHaveLength(2);
    for (const e of partial) expect(e.textHash).toBe(textHash(e.text));

    const resumed = await rebuildSearchIndex(server.db, { workspaceId: oid(ws.id) });
    // Six files: the five above and the workspace's seeded README.
    expect(resumed).toMatchObject({ files: 6, current: 2, written: 4, errors: 0 });
    expect(await indexSnapshot({ workspaceId: oid(ws.id) })).toEqual(expected);
    expect(await historyDigest()).toEqual(history);
  });

  it('a rebuild racing a live edit never overwrites the newer live entry', async () => {
    const { owner, mk } = await setup();
    const file = await mk('race.txt');
    await writeAndClose(owner, file, 'old text\n');
    const old = await textFromLog(server.db, oid(file.id)); // rebuild read the log here...
    await writeAndClose(owner, file, 'new text\n'); // ...then the live indexer moved on
    const live = await indexed(file);
    expect(await writeEntry(server.db, { fileId: oid(file.id), workspaceId: live.workspaceId, ...old })).toBe('skipped');
    expect(await writeEntry(server.db, { fileId: oid(file.id), workspaceId: live.workspaceId, ...old, force: true })).toBe('skipped');
    expect((await entry(file)).text).toBe('old text\nnew text\n');
    const r = await rebuildSearchIndex(server.db, { force: true, workspaceId: live.workspaceId });
    expect(r.errors).toBe(0);
    expect((await entry(file)).logCursor.equals(live.logCursor)).toBe(true);
  });

  it('removes orphaned entries and reports progress with counts only', async () => {
    const { owner, ws, mk } = await setup();
    const file = await mk('o.txt');
    await writeAndClose(owner, file, 'orphan-check\n');
    await indexed(file);
    const ghost = new ObjectId();
    await server.db.searchIndex.insertOne({ _id: ghost, workspaceId: oid(ws.id), text: 'ghost', chars: 5, textHash: textHash('ghost'), logCursor: new ObjectId(), indexedAt: new Date() });
    const progress = [];
    const r = await rebuildSearchIndex(server.db, { workspaceId: oid(ws.id), progressEvery: 1, onProgress: (p) => progress.push(p) });
    expect(r.orphansRemoved).toBe(1);
    expect(await server.db.searchIndex.findOne({ _id: ghost })).toBeNull();
    expect(progress.at(-1)).toMatchObject({ done: true, files: 2 }); // o.txt and the seeded README
    expect(JSON.stringify(progress)).not.toContain('orphan-check');
  });
});

describe('T8: staleness checker and verifier', () => {
  async function seedIssues() {
    const { owner, ws, mk } = await setup();
    const names = ['missing', 'stale', 'ahead', 'corrupt', 'mismatch', 'content', 'fine'];
    const files = {};
    for (const name of names) {
      files[name] = await mk(`${name}.txt`);
      await writeAndClose(owner, files[name], `${name} body\n`);
      await indexed(files[name]);
    }
    const set = (k, $set) => server.db.searchIndex.updateOne({ _id: oid(files[k].id) }, { $set });
    await server.db.searchIndex.deleteOne({ _id: oid(files.missing.id) });
    await set('stale', { logCursor: ObjectId.createFromTime(1) });
    await set('ahead', { logCursor: ObjectId.createFromTime(Math.floor(Date.now() / 1000) + 3600) });
    await set('corrupt', { text: 'tampered' });
    await set('mismatch', { workspaceId: new ObjectId() });
    await set('content', { text: 'wrong but hashed', textHash: textHash('wrong but hashed'), chars: 16 });
    const orphan = new ObjectId();
    await server.db.searchIndex.insertOne({ _id: orphan, workspaceId: oid(ws.id), text: 'x', chars: 1, textHash: textHash('x'), logCursor: new ObjectId(), indexedAt: new Date() });
    return { owner, ws, files, orphan };
  }

  it('detects every kind of issue without modifying anything, then repairs them all', async () => {
    const { ws, files, orphan } = await seedIssues();
    const scope = { workspaceId: oid(ws.id) };
    const indexBefore = await indexSnapshot();
    const history = await historyDigest();
    const filesBefore = await server.db.files.find(scope).sort({ _id: 1 }).toArray();

    const shallow = await checkSearchIndex(server.db, scope);
    expect(shallow.counts).toEqual({ missing: 1, stale: 1, ahead: 1, corrupt: 1, workspace_mismatch: 1, content_mismatch: 0, orphan: 1 });
    const deep = await checkSearchIndex(server.db, { ...scope, deep: true });
    expect(deep.counts.content_mismatch).toBe(1);
    expect(deep.issues.find((i) => i.kind === 'content_mismatch').fileId).toBe(files.content.id);
    expect(deep.issues.find((i) => i.kind === 'orphan').fileId).toBe(orphan.toHexString());
    // Read-only: index, history and files untouched; the report has no text.
    expect(await indexSnapshot()).toEqual(indexBefore);
    expect(await historyDigest()).toEqual(history);
    expect(await server.db.files.find(scope).sort({ _id: 1 }).toArray()).toEqual(filesBefore);
    expect(JSON.stringify(deep)).not.toMatch(/body|tampered|wrong but hashed/);

    const repaired = await checkSearchIndex(server.db, { ...scope, deep: true, repair: true });
    expect(repaired.repaired).toBe(7);
    expect(repaired.errors).toBe(0);
    const after = await checkSearchIndex(server.db, { ...scope, deep: true });
    expect(after.issueCount).toBe(0);
    for (const f of Object.values(files)) {
      const e = await entry(f);
      expect(e.text).toBe((await textFromLog(server.db, oid(f.id))).text);
      expect(e.workspaceId.toHexString()).toBe(ws.id);
    }
    expect(await historyDigest()).toEqual(history);
  });

  it('the background verifier repairs stale entries but leaves files with a live room to the live indexer', async () => {
    const { owner, ws, mk } = await setup();
    const closed = await mk('closed.txt');
    const live = await mk('live.txt');
    await writeAndClose(owner, closed, 'closed text\n');
    await indexed(closed);
    const s = open(owner, live);
    await synced(s);
    s.ytext.insert(0, 'live text\n');
    await saved(s);
    await indexed(live);
    for (const f of [closed, live]) await server.db.searchIndex.updateOne({ _id: oid(f.id) }, { $set: { logCursor: ObjectId.createFromTime(1) } });

    const report = await checkSearchIndex(server.db, {
      workspaceId: oid(ws.id),
      repair: true,
      isLive: (id) => server.collab.rooms.has(`file:${id}`),
    });
    expect(report.counts.stale).toBe(1);
    expect(report.live).toBe(1);
    expect((await entry(closed)).logCursor.equals(await newestCursor(server.db, oid(closed.id)))).toBe(true);
    expect((await entry(live)).logCursor.equals(ObjectId.createFromTime(1))).toBe(true);
    // The live file is caught up by its room on the next save, not by the verifier.
    s.ytext.insert(s.ytext.length, 'more\n');
    await saved(s);
    await indexed(live);
    // The server's own verifier runs the same repairing pass.
    await server.db.searchIndex.deleteOne({ _id: oid(closed.id) });
    expect(server.searchVerifier).not.toBeNull();
    const pass = await server.searchVerifier.runNow();
    expect(pass.repaired).toBeGreaterThanOrEqual(1);
    await indexed(closed);
  });

  it('checks run alongside editing without affecting it', async () => {
    const { owner, mk, ws } = await setup();
    const file = await mk('busy.txt');
    const s = open(owner, file);
    await synced(s);
    const check = (async () => {
      for (let i = 0; i < 5; i++) await checkSearchIndex(server.db, { workspaceId: oid(ws.id), deep: true, repair: true, isLive: (id) => server.collab.rooms.has(`file:${id}`) });
    })();
    for (let i = 0; i < 20; i++) s.ytext.insert(s.ytext.length, `line ${i}\n`);
    await saved(s);
    await check;
    const e = await indexed(file);
    expect(e.text).toBe(s.ytext.toString());
  });
});

describe('M-007 migration', () => {
  it('is idempotent and verifies', async () => {
    await m007SearchIndex.up(server.db, { config: server.config });
    await m007SearchIndex.up(server.db, { config: server.config });
    expect(await m007SearchIndex.verify(server.db)).toBe(true);
    const names = (await server.db.searchIndex.listIndexes().toArray()).map((i) => i.name);
    expect(names).toContain('search_index_workspace');
  });
});

describe('SEARCH_INDEX=off', () => {
  let off;
  beforeAll(async () => {
    off = await startServer(mongod.getUri(), { dbName: 'search-off-test', configOverrides: { authRateLimit: 1000, searchIndex: false } });
  });
  afterAll(async () => off?.stop());

  it('writes no entries and the API reports unavailable; saving still works', async () => {
    const owner = await registerUser(off.baseUrl, unique('Off'));
    const ws = await createWorkspace(off.baseUrl, owner, unique('Off'));
    const file = await createFile(off.baseUrl, owner, ws.id, 'x.txt');
    const s = openFile(off, owner, file.id);
    sessions.push(s);
    await synced(s);
    s.ytext.insert(0, 'not indexed\n');
    await saved(s);
    await new Promise((r) => setTimeout(r, 2000));
    expect(await off.db.docUpdates.countDocuments({ fileId: oid(file.id) })).toBeGreaterThan(0);
    expect(await off.db.searchIndex.countDocuments({})).toBe(0);
    const r = await request(off.baseUrl, `/api/workspaces/${ws.id}/search?q=indexed`, { cookie: owner.cookie });
    expect(r.status).toBe(200);
    expect(r.json).toEqual({ status: 'unavailable', query: 'indexed', results: [], truncated: false });
    expect(off.searchVerifier).toBeNull();
  });
});
