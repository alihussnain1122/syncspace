import { ObjectId } from 'mongodb';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { addMember, createFile, createWorkspace, openFile, openWorkspace, registerUser, request, startMongo, startServer, verifyEmail, waitFor } from '../helpers/harness.js';

// M5-T3: moving files and folders (PATCH /api/files/:id { parentId }).
// Every check runs against the stored tree inside one transaction; races with
// other moves, deletions and the workspace lifecycle are forced with test-only
// pause points (afterMoveAccess: after the permission check; afterMoveHold:
// inside the transaction, after the target folder is held).

let mongod;
let server;
const sessions = [];

beforeAll(async () => {
  mongod = await startMongo();
  server = await startServer(mongod.getUri(), { dbName: 'move-test', configOverrides: { authRateLimit: 1000 } });
});

afterEach(() => {
  for (const k of Object.keys(server.workspaces.testHooks)) delete server.workspaces.testHooks[k];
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

async function setup() {
  const owner = await registerUser(server.baseUrl, unique('Owner'));
  const editor = await registerUser(server.baseUrl, unique('Editor'));
  const viewer = await registerUser(server.baseUrl, unique('Viewer'));
  for (const u of [editor, viewer]) await verifyEmail(server, u);
  const ws = await createWorkspace(server.baseUrl, owner, unique('Tree'));
  await addMember(server.baseUrl, owner, ws.id, editor.email);
  expect((await call('POST', `/api/workspaces/${ws.id}/members`, owner, { email: viewer.email, role: 'viewer' })).status).toBe(201);
  const mk = (name, parent = null, type = 'file') => createFile(server.baseUrl, owner, ws.id, name, parent?.id ?? null, type);
  return { owner, editor, viewer, ws, mk };
}

const move = (node, as, parentId) => call('PATCH', `/api/files/${node.id}`, as, { parentId: parentId && typeof parentId === 'object' ? parentId.id : parentId });
const stored = (node) => server.db.files.findOne({ _id: oid(node.id) });
const parentOf = async (node) => (await stored(node))?.parentId?.toHexString() ?? null;

/** No active node sits under a missing or inactive parent, and the folder graph has no cycle. */
async function treeIsSound(ws) {
  const all = await server.db.files.find({ workspaceId: oid(ws.id) }).toArray();
  const byId = new Map(all.map((f) => [f._id.toHexString(), f]));
  for (const f of all) {
    if (f.state === 'active' && f.parentId) {
      const p = byId.get(f.parentId.toHexString());
      expect(p?.state, `parent of active ${f.name}`).toBe('active');
    }
    let cur = f;
    for (let i = 0; cur?.parentId; i++) {
      expect(i, `cycle above ${f.name}`).toBeLessThan(all.length);
      cur = byId.get(cur.parentId.toHexString());
    }
  }
}

function gate() {
  let release;
  let reached;
  const reachedP = new Promise((r) => (reached = r));
  const releaseP = new Promise((r) => (release = r));
  let used = false;
  const hook = async () => {
    if (used) return;
    used = true;
    reached();
    await releaseP;
  };
  return { hook, reached: reachedP, release };
}
const paused = (g, pending) => Promise.race([g.reached, pending.then((r) => Promise.reject(new Error(`finished before the pause point: ${r.status} ${JSON.stringify(r.json)}`)))]);

describe('moving files and folders (M5-T3)', () => {
  it('moves a file into a folder, a folder with its subtree, and back to the root; other members see the tree change', async () => {
    const { owner, editor, ws, mk } = await setup();
    const src = await mk('src', null, 'folder');
    const lib = await mk('lib', null, 'folder');
    const util = await mk('util', lib, 'folder');
    const deep = await mk('deep.js', util);
    const app = await mk('app.js');
    let changes = 0;
    const channel = openWorkspace(server, owner, ws.id, () => (changes += 1));
    sessions.push(channel);
    await waitFor(() => channel.state.synced, { message: 'workspace channel synced' });

    const res = await move(app, editor, src);
    expect(res.status, JSON.stringify(res.json)).toBe(200);
    expect(res.json.node).toMatchObject({ id: app.id, parentId: src.id, name: 'app.js', type: 'file' });
    await waitFor(() => changes >= 1, { message: 'tree change broadcast' });

    // A folder moves with its whole subtree; ids, names and children stay.
    expect((await move(lib, editor, src)).status).toBe(200);
    expect(await parentOf(lib)).toBe(src.id);
    expect(await parentOf(util)).toBe(lib.id);
    expect(await parentOf(deep)).toBe(util.id);
    const listed = (await call('GET', `/api/workspaces/${ws.id}/files`, editor)).json.nodes;
    expect(listed.find((x) => x.id === lib.id).parentId).toBe(src.id);

    // Back to the root (null), and a no-op move to the same parent.
    expect((await move(app, owner, null)).status).toBe(200);
    expect(await parentOf(app)).toBe(null);
    const before = await stored(app);
    const same = await move(app, owner, null);
    expect(same.status).toBe(200);
    expect((await stored(app)).updatedAt.getTime()).toBe(before.updatedAt.getTime());
    await treeIsSound(ws);
  });

  it('an open file keeps syncing and saving after it is moved', async () => {
    const { editor, ws, mk } = await setup();
    const folder = await mk('docs', null, 'folder');
    const file = await mk('notes.md');
    const s = openFile(server, editor, file.id);
    sessions.push(s);
    await waitFor(() => s.state.synced, { message: 'synced' });
    s.ytext.insert(0, 'before ');
    expect((await move(file, editor, folder)).status).toBe(200);
    s.ytext.insert(s.ytext.length, 'after');
    await waitFor(() => s.getStatus().kind === 'saved', { message: 'saved after move' });
    const rows = await server.db.docUpdates.countDocuments({ fileId: oid(file.id) });
    expect(rows).toBeGreaterThan(0);
    void ws;
  });

  it('refuses moving a folder into itself or any descendant (400), changing nothing', async () => {
    const { owner, ws, mk } = await setup();
    const a = await mk('a', null, 'folder');
    const b = await mk('b', a, 'folder');
    const c = await mk('c', b, 'folder');
    for (const target of [a, b, c]) {
      const res = await move(a, owner, target);
      expect(res.status, target.name).toBe(400);
      expect(res.json.error.message).toMatch(/into itself or one of its subfolders/);
    }
    expect(await parentOf(a)).toBe(null);
    await treeIsSound(ws);
  });

  it('refuses invalid targets: malformed, unknown, a file, another workspace, wrong types, rename+move together', async () => {
    const { owner, ws, mk } = await setup();
    const file = await mk('x.js');
    const other = await mk('y.js');
    const elsewhereWs = await createWorkspace(server.baseUrl, owner, unique('Other'));
    const foreign = await createFile(server.baseUrl, owner, elsewhereWs.id, 'foreign', null, 'folder');
    const bad = [
      ['malformed', { parentId: 'nope' }],
      ['unknown', { parentId: new ObjectId().toHexString() }],
      ['a file', { parentId: other.id }],
      ['another workspace', { parentId: foreign.id }],
      ['number', { parentId: 42 }],
      ['operator object', { parentId: { $ne: null } }],
      ['array', { parentId: [foreign.id] }],
      ['rename and move', { parentId: null, name: 'z.js' }],
    ];
    for (const [label, body] of bad) {
      const res = await call('PATCH', `/api/files/${file.id}`, owner, body);
      expect(res.status, label).toBe(400);
    }
    expect(await parentOf(file)).toBe(null);
    expect((await stored(file)).name).toBe('x.js');
    void ws;
  });

  it('refuses a target folder that is in the trash (409) or being deleted (409), and moving a trashed node (409)', async () => {
    const { owner, mk } = await setup();
    const trashedDir = await mk('old', null, 'folder');
    const file = await mk('f.js');
    expect((await call('DELETE', `/api/files/${trashedDir.id}`, owner)).status).toBe(200);
    const res = await move(file, owner, trashedDir);
    expect(res.status).toBe(409);
    expect(res.json.error.code).toBe('already_deleted');

    const busy = await mk('busy', null, 'folder');
    // A deletion in progress, as the deletion's first step leaves it.
    await server.db.files.updateOne({ _id: oid(busy.id) }, { $set: { state: 'deleting', deletionId: 'test-deletion' } });
    const res2 = await move(file, owner, busy);
    expect(res2.status).toBe(409);
    expect(res2.json.error.code).toBe('deletion_in_progress');
    await server.db.files.updateOne({ _id: oid(busy.id) }, { $set: { state: 'active' }, $unset: { deletionId: '' } });

    const gone = await mk('gone.js');
    expect((await call('DELETE', `/api/files/${gone.id}`, owner)).status).toBe(200);
    expect((await move(gone, owner, busy)).status).toBe(409);
    expect(await parentOf(file)).toBe(null);
  });

  it('a name already used in the target folder is 409; the node stays where it was', async () => {
    const { owner, ws, mk } = await setup();
    const dir = await mk('dir', null, 'folder');
    await mk('same.js', dir);
    const loose = await mk('same.js');
    const res = await move(loose, owner, dir);
    expect(res.status).toBe(409);
    expect(res.json.error.message).toMatch(/already exists/);
    expect(await parentOf(loose)).toBe(null);
    await treeIsSound(ws);
  });

  it('viewers cannot move (403), outsiders get 404, and nothing changes', async () => {
    const { viewer, mk } = await setup();
    const outsider = await registerUser(server.baseUrl, unique('Out'));
    const dir = await mk('dir', null, 'folder');
    const file = await mk('f.js');
    expect((await move(file, viewer, dir)).status).toBe(403);
    expect((await move(file, outsider, dir)).status).toBe(404);
    expect(await parentOf(file)).toBe(null);
  });

  it('a move authorized before the workspace was deleted gets 404 and changes nothing', async () => {
    const { owner, editor, mk } = await setup();
    const dir = await mk('dir', null, 'folder');
    const file = await mk('f.js');
    const g = gate();
    server.workspaces.testHooks.afterMoveAccess = g.hook;
    const pending = move(file, editor, dir);
    await paused(g, pending);
    const ws = (await server.db.files.findOne({ _id: oid(file.id) })).workspaceId.toHexString();
    expect((await call('DELETE', `/api/workspaces/${ws}`, owner)).status).toBe(200);
    g.release();
    expect((await pending).status).toBe(404);
    expect(await parentOf(file)).toBe(null);
  });
});

describe('moves racing other changes (M5-T3)', () => {
  it('A into B and B into A at the same time never make a cycle: one succeeds, the other is refused (10 rounds)', async () => {
    const { owner, editor, ws, mk } = await setup();
    for (let round = 0; round < 10; round++) {
      const a = await mk(`a${round}`, null, 'folder');
      const b = await mk(`b${round}`, null, 'folder');
      const [r1, r2] = await Promise.all([move(a, owner, b), move(b, editor, a)]);
      expect([r1.status, r2.status].sort()).toEqual([200, 400]);
    }
    await treeIsSound(ws);
  });

  it('A into B held in its transaction while B into A arrives: the second waits, then is refused', async () => {
    const { owner, editor, ws, mk } = await setup();
    const a = await mk('a', null, 'folder');
    const b = await mk('b', null, 'folder');
    const g = gate();
    server.workspaces.testHooks.afterMoveHold = g.hook;
    const first = move(a, owner, b);
    await paused(g, first);
    let secondDone = false;
    const second = move(b, editor, a).then((r) => ((secondDone = true), r));
    await new Promise((r) => setTimeout(r, 300));
    expect(secondDone).toBe(false);
    g.release();
    expect((await first).status).toBe(200);
    expect((await second).status).toBe(400);
    expect(await parentOf(a)).toBe(b.id);
    expect(await parentOf(b)).toBe(null);
    await treeIsSound(ws);
  });

  it('a move into a folder whose deletion committed first is refused (409); the node stays active where it was', async () => {
    const { owner, editor, ws, mk } = await setup();
    const dir = await mk('dir', null, 'folder');
    const file = await mk('f.js');
    const g = gate();
    server.workspaces.testHooks.afterMoveAccess = g.hook;
    const pending = move(file, editor, dir);
    await paused(g, pending);
    expect((await call('DELETE', `/api/files/${dir.id}`, owner)).status).toBe(200);
    g.release();
    const res = await pending;
    expect(res.status).toBe(409);
    expect(res.json.error.code).toBe('already_deleted');
    expect((await stored(file)).state).toBe('active');
    expect(await parentOf(file)).toBe(null);
    await treeIsSound(ws);
  });

  it('a move holding the target folder makes its deletion wait; the moved node is then trashed with the folder', async () => {
    const { owner, editor, ws, mk } = await setup();
    const dir = await mk('dir', null, 'folder');
    const file = await mk('f.js');
    const g = gate();
    server.workspaces.testHooks.afterMoveHold = g.hook;
    const pending = move(file, editor, dir);
    await paused(g, pending);
    let deleted = false;
    const del = call('DELETE', `/api/files/${dir.id}`, owner).then((r) => ((deleted = true), r));
    await new Promise((r) => setTimeout(r, 300));
    expect(deleted).toBe(false);
    expect((await stored(dir)).state).toBe('active');
    g.release();
    expect((await pending).status).toBe(200);
    const d = await del;
    expect(d.status).toBe(200);
    expect(d.json.deleted).toContain(file.id);
    const after = await stored(file);
    expect(after.state).toBe('trashed');
    expect(after.deletionId).toBe((await stored(dir)).deletionId);
    // Restoring the folder brings the moved file back inside it.
    expect((await call('POST', `/api/files/${dir.id}/restore`, owner, {})).status).toBe(200);
    expect((await stored(file)).state).toBe('active');
    expect(await parentOf(file)).toBe(dir.id);
    await treeIsSound(ws);
  });

  it('moves racing deletes of the target folder and of the node itself never leave an active node in the trash (10 rounds)', async () => {
    const { owner, editor, ws, mk } = await setup();
    for (let round = 0; round < 10; round++) {
      const dir = await mk(`dir${round}`, null, 'folder');
      const file = await mk(`f${round}.js`);
      const ops = [move(file, editor, dir), call('DELETE', `/api/files/${round % 2 ? dir.id : file.id}`, owner)];
      const [m, d] = await Promise.all(ops);
      expect([200, 409]).toContain(m.status);
      expect(d.status).toBe(200);
      await treeIsSound(ws);
    }
  });

  it('two different files with the same name moved into one folder at once: exactly one wins (409 for the other)', async () => {
    const { owner, editor, ws, mk } = await setup();
    const dir = await mk('dir', null, 'folder');
    const x = await mk('x', null, 'folder');
    const one = await mk('dup.js');
    const two = await mk('dup.js', x);
    const [r1, r2] = await Promise.all([move(one, owner, dir), move(two, editor, dir)]);
    expect([r1.status, r2.status].sort()).toEqual([200, 409]);
    const inDir = await server.db.files.countDocuments({ parentId: oid(dir.id), name: 'dup.js', state: 'active' });
    expect(inDir).toBe(1);
    await treeIsSound(ws);
  });
});
