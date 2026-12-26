import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { ObjectId } from 'mongodb';
import { addMember, createFile, createWorkspace, openFile, registerUser, request, startMongo, startServer, waitFor, verifyEmail } from '../helpers/harness.js';
import { toUint8 } from '../../server/collab/persistence.js';
import { TRASH_RETENTION_MS } from '../../server/services/lifecycle.js';
import { restoredName } from '../../src/shared/names.js';

// Deletion lifecycle, part 2 (roadmap M2-T10..M2-T12): restore, purge, the
// 30-day sweeper and startup recovery, against the real server and replica set.

let mongod;
let server;
let alice; // owner
let bob; // editor
let ws;
const sessions = [];
const track = (s) => (sessions.push(s), s);
const synced = (s) => waitFor(() => s.state.synced, { message: 'sync' });
const saved = (s) => waitFor(() => s.getStatus().kind === 'saved', { message: `saved (was ${s.getStatus().kind})`, timeout: 8000 });
const oid = (id) => new ObjectId(id);
const del = (id, user = alice) => request(server.baseUrl, `/api/files/${id}`, { method: 'DELETE', cookie: user.cookie });
const restore = (id, user = alice) => request(server.baseUrl, `/api/files/${id}/restore`, { method: 'POST', cookie: user.cookie, body: {} });
const purge = (id, user = alice) => request(server.baseUrl, `/api/files/${id}/purge`, { method: 'DELETE', cookie: user.cookie });
const trash = (user = alice, wsId = ws.id) => request(server.baseUrl, `/api/workspaces/${wsId}/trash`, { cookie: user.cookie });
const create = (name, parentId = null, type = 'file') =>
  request(server.baseUrl, `/api/workspaces/${ws.id}/files`, { method: 'POST', cookie: alice.cookie, body: { name, type, parentId } }).then((r) => r.json.node);

async function storedText(fileId, s = server) {
  const doc = new Y.Doc();
  for (const r of await s.db.docUpdates.find({ fileId: oid(fileId) }).toArray()) Y.applyUpdate(doc, toUint8(r.update));
  return doc.getText('content').toString();
}

async function writeFile(fileId, text) {
  const a = track(openFile(server, alice, fileId));
  await synced(a);
  a.ytext.insert(0, text);
  await saved(a);
  a.destroy();
}

beforeAll(async () => {
  mongod = await startMongo();
  server = await startServer(mongod.getUri(), { dbName: 'trash-test' });
  alice = await registerUser(server.baseUrl, 'Alice');
  bob = await registerUser(server.baseUrl, 'Bob');
  await verifyEmail(server, bob); // M4-T16: only verified accounts can be added (Q13)
  ws = await createWorkspace(server.baseUrl, alice, 'Trash');
  await addMember(server.baseUrl, alice, ws.id, bob.email);
});

afterEach(() => {
  while (sessions.length) sessions.pop().destroy();
});

afterAll(async () => {
  await server?.stop();
  await mongod?.stop();
});

describe('restore (M2-T10)', () => {
  it('restored content equals the pre-delete Y.Text, including edits accepted just before the delete', async () => {
    const file = await createFile(server.baseUrl, alice, ws.id, 'restore-me.js');
    await writeFile(file.id, 'saved long ago\n');
    const a = track(openFile(server, alice, file.id));
    await synced(a);
    a.ytext.insert(a.ytext.length, 'typed right before the delete');
    const room = server.collab.rooms.get(`file:${file.id}`);
    await waitFor(() => room.doc.getText('content').toString().endsWith('delete'), { message: 'applied' });
    const before = room.doc.getText('content').toString();
    expect((await del(file.id)).status).toBe(200);
    await waitFor(() => a.state.fatal?.code === 'file_deleted', { message: 'closed' });

    const res = await restore(file.id, bob); // editors can restore
    expect(res.status).toBe(200);
    expect(res.json).toMatchObject({ restored: 1, name: 'restore-me.js', parentId: null });
    const node = await server.db.files.findOne({ _id: oid(file.id) });
    expect(node.state).toBe('active');
    for (const f of ['deletionId', 'trashRootId', 'deletedBy', 'deletingAt', 'trashedAt', 'originalParentId']) expect(node).not.toHaveProperty(f);

    const b = track(openFile(server, bob, file.id));
    await synced(b);
    expect(b.ytext.toString()).toBe(before);
    expect(before).toBe('saved long ago\ntyped right before the delete');
  });

  it('restores a folder subtree to its original parent, or to the root if that parent is gone', async () => {
    const parent = await create('parent', null, 'folder');
    const folder = await create('restorable', parent.id, 'folder');
    const inner = await create('inner.js', folder.id);
    await writeFile(inner.id, 'inner content');
    expect((await del(folder.id)).status).toBe(200);
    let res = await restore(folder.id);
    expect(res.json).toMatchObject({ restored: 2, parentId: parent.id, name: 'restorable' });
    expect((await server.db.files.findOne({ _id: oid(inner.id) })).state).toBe('active');
    expect(await storedText(inner.id)).toBe('inner content');

    // Delete the folder, then its parent separately: restoring the folder puts it at the root.
    await del(folder.id);
    await del(parent.id);
    res = await restore(folder.id);
    expect(res.json).toMatchObject({ restored: 2, parentId: null, name: 'restorable' });
    const tree = await request(server.baseUrl, `/api/workspaces/${ws.id}/files`, { cookie: alice.cookie });
    expect(tree.json.nodes.find((n) => n.id === folder.id).parentId).toBeNull();
    expect(tree.json.nodes.map((n) => n.id)).not.toContain(parent.id); // still in the trash
  });

  it('resolves name clashes with " (restored)" suffixes', async () => {
    const first = await create('clash.js');
    await del(first.id);
    const second = await create('clash.js');
    await del(second.id);
    await create('clash.js'); // an active node holds the name
    expect((await restore(first.id)).json.name).toBe('clash.js (restored)');
    expect((await restore(second.id)).json.name).toBe('clash.js (restored 2)');
    const names = (await request(server.baseUrl, `/api/workspaces/${ws.id}/files`, { cookie: alice.cookie })).json.nodes.map((n) => n.name);
    expect(names.filter((n) => n.startsWith('clash.js'))).toEqual(expect.arrayContaining(['clash.js', 'clash.js (restored)', 'clash.js (restored 2)']));
    expect(restoredName('x'.repeat(120), 3)).toHaveLength(120);
    expect(restoredName('x'.repeat(120), 3).endsWith(' (restored 3)')).toBe(true);
    expect(restoredName('name.', 1)).toBe('name (restored)');
  });

  it('concurrent restores: exactly one wins; non-roots and active nodes are refused', async () => {
    const folder = await create('twice', null, 'folder');
    const child = await create('child.js', folder.id);
    await del(folder.id);
    expect((await restore(child.id)).json.error.code).toBe('not_trash_root');
    const [r1, r2] = await Promise.all([restore(folder.id), restore(folder.id, bob)]);
    expect([r1.status, r2.status].sort()).toEqual([200, 409]);
    expect((r1.status === 409 ? r1 : r2).json.error.code).toBe('not_in_trash');
    expect((await restore(folder.id)).json.error.code).toBe('not_in_trash');
  });

  it('lists trashed roots with their item count and who deleted them; members only', async () => {
    const folder = await create('listed', null, 'folder');
    await create('a.js', folder.id);
    await create('b.js', folder.id);
    await del(folder.id, bob);
    const res = await trash(bob);
    expect(res.status).toBe(200);
    const item = res.json.items.find((i) => i.id === folder.id);
    expect(item).toMatchObject({ name: 'listed', type: 'folder', items: 3, deletedBy: { id: bob.id, name: 'Bob' } });
    expect(new Date(item.purgeAfter) - new Date(item.trashedAt)).toBe(TRASH_RETENTION_MS);
    expect(res.json.items.every((i) => i.name !== 'a.js')).toBe(true); // roots only
    const mallory = await registerUser(server.baseUrl, 'Mallory');
    expect((await trash(mallory)).status).toBe(404);
    expect((await restore(folder.id, mallory)).status).toBe(404);
  });
});

describe('purge (M2-T11)', () => {
  it('removes history, search entries and records of the purged files only; owner only', async () => {
    const folder = await create('purgeable', null, 'folder');
    const p1 = await create('p1.js', folder.id);
    const keep = await create('keep.js');
    await writeFile(p1.id, 'purge me');
    await writeFile(keep.id, 'keep me');
    await server.db.searchIndex.insertMany([{ _id: oid(p1.id), workspaceId: oid(ws.id) }, { _id: oid(keep.id), workspaceId: oid(ws.id) }]);
    const totalBefore = await server.db.docUpdates.countDocuments({});
    const p1Rows = await server.db.docUpdates.countDocuments({ fileId: oid(p1.id) });
    const keepRowsBefore = await server.db.docUpdates.find({ fileId: oid(keep.id) }).toArray();
    expect(p1Rows).toBeGreaterThan(0);

    expect((await purge(folder.id)).json.error.code).toBe('not_in_trash'); // must be trashed first
    await del(folder.id);
    const denied = await purge(folder.id, bob);
    expect(denied.status).toBe(403);
    const res = await purge(folder.id);
    expect(res.status).toBe(200);
    expect(res.json.purged.sort()).toEqual([folder.id, p1.id].sort());
    expect(res.json.historyRows).toBe(p1Rows);

    expect(await server.db.files.countDocuments({ _id: { $in: [oid(folder.id), oid(p1.id)] } })).toBe(0);
    expect(await server.db.docUpdates.countDocuments({ fileId: oid(p1.id) })).toBe(0);
    expect(await server.db.docUpdates.countDocuments({})).toBe(totalBefore - p1Rows);
    expect(await server.db.docUpdates.find({ fileId: oid(keep.id) }).toArray()).toEqual(keepRowsBefore);
    expect(await server.db.searchIndex.countDocuments({ _id: oid(p1.id) })).toBe(0);
    expect(await server.db.searchIndex.countDocuments({ _id: oid(keep.id) })).toBe(1);
    expect((await trash()).json.items.map((i) => i.id)).not.toContain(folder.id);
  });

  for (const crashAfter of ['purging state set', 'history deleted']) {
    it(`a purge interrupted after "${crashAfter}" is completed by the next sweep`, async () => {
      const file = await create(`crash-${crashAfter.replace(' ', '-')}.js`);
      await writeFile(file.id, 'gone soon');
      await del(file.id);
      const node = await server.db.files.findOne({ _id: oid(file.id) });
      // Simulate the crash: run the purge's first step(s) by hand, then stop.
      await server.db.files.updateOne({ _id: node._id }, { $set: { state: 'purging', purgingAt: new Date() } });
      if (crashAfter === 'history deleted') await server.db.docUpdates.deleteMany({ fileId: node._id });
      const otherRows = await server.db.docUpdates.countDocuments({ fileId: { $ne: node._id } });

      const summary = await server.workspaces.lifecycle.sweep();
      expect(summary.purged).toBeGreaterThanOrEqual(1);
      expect(await server.db.files.countDocuments({ _id: node._id })).toBe(0);
      expect(await server.db.docUpdates.countDocuments({ fileId: node._id })).toBe(0);
      expect(await server.db.docUpdates.countDocuments({ fileId: { $ne: node._id } })).toBe(otherRows);
    });
  }

  it('the sweeper purges trash older than 30 days and keeps younger trash', async () => {
    const old = await create('old.js');
    const young = await create('young.js');
    await del(old.id);
    await del(young.id);
    const now = new Date();
    await server.db.files.updateOne({ _id: oid(old.id) }, { $set: { trashedAt: new Date(now - TRASH_RETENTION_MS - 60_000) } });
    await server.db.files.updateOne({ _id: oid(young.id) }, { $set: { trashedAt: new Date(now - TRASH_RETENTION_MS + 60 * 60_000) } });
    const summary = await server.workspaces.lifecycle.sweep({ now });
    expect(summary.expired).toBeGreaterThanOrEqual(1);
    expect(await server.db.files.countDocuments({ _id: oid(old.id) })).toBe(0);
    expect((await server.db.files.findOne({ _id: oid(young.id) })).state).toBe('trashed');
  });

  it('restore racing purge ends either fully restored or fully purged, never mixed', async () => {
    for (let round = 0; round < 5; round++) {
      const folder = await create(`race-rp-${round}`, null, 'folder');
      const kids = await Promise.all([create('k1.js', folder.id), create('k2.js', folder.id), create('k3.js', folder.id)]);
      await del(folder.id);
      const [r, p] = await Promise.all([restore(folder.id), purge(folder.id)]);
      const ids = [folder, ...kids].map((n) => oid(n.id));
      const nodes = await server.db.files.find({ _id: { $in: ids } }).toArray();
      if (r.status === 200) {
        expect(nodes.map((n) => n.state)).toEqual(['active', 'active', 'active', 'active']);
        expect(p.status).toBe(409);
      } else {
        // The restore lost: 409 while the purge was in flight, or 404 if the purge
        // had already removed every record before the restore read the file.
        expect([409, 404]).toContain(r.status);
        expect(p.status).toBe(200);
        expect(nodes).toEqual([]);
      }
    }
  });

  it('a restore during an in-flight purge gets 409 not_in_trash and changes nothing', async () => {
    const f = await create('mid-purge.js');
    await del(f.id);
    // Freeze the purge after step 1 (state → purging), as a crash or a slow purge would.
    await server.db.files.updateOne({ _id: oid(f.id) }, { $set: { state: 'purging' } });
    const r = await restore(f.id);
    expect(r.status).toBe(409);
    expect(r.json.error.code).toBe('not_in_trash');
    expect((await server.db.files.findOne({ _id: oid(f.id) })).state).toBe('purging');
  });

  it('a restore after a completed purge gets 404: the file no longer exists', async () => {
    const f = await create('gone.js');
    await del(f.id);
    expect((await purge(f.id)).status).toBe(200);
    const r = await restore(f.id);
    expect(r.status).toBe(404);
    expect(await server.db.files.findOne({ _id: oid(f.id) })).toBeNull();
  });
});

describe('startup recovery (M2-T12)', () => {
  it('on restart, stuck deleting completes to trashed and purging completes; history drops only for purged files', async () => {
    const dbName = 'recovery-test';
    const s1 = await startServer(mongod.getUri(), { dbName });
    const owner = await registerUser(s1.baseUrl, 'Owner');
    const w = await createWorkspace(s1.baseUrl, owner, 'Recovery');
    const mk = async (name, parentId = null, type = 'file') =>
      (await request(s1.baseUrl, `/api/workspaces/${w.id}/files`, { method: 'POST', cookie: owner.cookie, body: { name, type, parentId } })).json.node;
    const folder = await mk('stuck-folder', null, 'folder');
    const inFolder = await mk('in-folder.js', folder.id);
    const purging = await mk('stuck-purging.js');
    const untouched = await mk('untouched.js');
    for (const f of [inFolder, purging, untouched]) {
      const doc = new Y.Doc();
      doc.getText('content').insert(0, `content of ${f.name}`);
      const u = Y.encodeStateAsUpdate(doc);
      await s1.db.docUpdates.insertOne({ fileId: oid(f.id), update: Buffer.from(u), size: u.byteLength, createdAt: new Date() });
    }
    await s1.stop();

    // Seed the crash states directly: a deletion that stopped right after its root
    // CAS (child still active), a half-marked one, and a purge after its first step.
    const raw = (await import('mongodb')).MongoClient;
    // The database the server actually used (startServer prefixes names when TEST_MONGODB_URI is set).
    const client = await raw.connect(s1.config.mongoUri);
    const files = client.db().collection('files');
    const recent = new Date(); // younger than 2 minutes: only startup recovery may resume it
    await files.updateOne(
      { _id: oid(folder.id) },
      { $set: { state: 'deleting', deletionId: 'stuck-del', trashRootId: oid(folder.id), deletedBy: oid(owner.id), deletingAt: recent, originalParentId: null } },
    );
    await files.updateOne({ _id: oid(purging.id) }, { $set: { state: 'purging', deletionId: 'stuck-purge', trashRootId: oid(purging.id), trashedAt: recent, purgingAt: recent } });
    const rowsBefore = await client.db().collection('doc_updates').countDocuments({});
    await client.close();

    const s2 = await startServer(mongod.getUri(), { dbName });
    try {
      await s2.sweeper.firstRun;
      const byId = async (id) => s2.db.files.findOne({ _id: oid(id) });
      expect((await byId(folder.id)).state).toBe('trashed');
      expect(await byId(inFolder.id)).toMatchObject({ state: 'trashed', deletionId: 'stuck-del' }); // swept by the re-sweep
      expect(await byId(purging.id)).toBeNull();
      expect((await byId(untouched.id)).state).toBe('active');
      // Only the purged file's history is gone; the trashed file keeps its history.
      expect(await s2.db.docUpdates.countDocuments({})).toBe(rowsBefore - 1);
      expect(await storedText(inFolder.id, s2)).toBe('content of in-folder.js');
      expect(await s2.db.docUpdates.countDocuments({ fileId: oid(purging.id) })).toBe(0);
      // Consistent end state: no deleting or purging left, no active node under a trashed parent.
      expect(await s2.db.files.countDocuments({ state: { $in: ['deleting', 'purging'] } })).toBe(0);
    } finally {
      await s2.stop();
    }
  });

  it('a normal sweep leaves a recent deleting node alone (it may still be draining); an old one is finished', async () => {
    const file = await create('recent-deleting.js');
    const recent = new Date();
    await server.db.files.updateOne(
      { _id: oid(file.id) },
      { $set: { state: 'deleting', deletionId: 'recent-del', trashRootId: oid(file.id), deletedBy: oid(alice.id), deletingAt: recent, originalParentId: null } },
    );
    await server.workspaces.lifecycle.sweep({ now: new Date(recent.getTime() + 60_000) });
    expect((await server.db.files.findOne({ _id: oid(file.id) })).state).toBe('deleting');
    await server.workspaces.lifecycle.sweep({ now: new Date(recent.getTime() + 3 * 60_000) });
    expect((await server.db.files.findOne({ _id: oid(file.id) })).state).toBe('trashed');
  });
});
