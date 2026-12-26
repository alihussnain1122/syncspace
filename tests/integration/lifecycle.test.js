import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { MongoClient, ObjectId } from 'mongodb';
import { addMember, createFile, createWorkspace, openFile, registerUser, request, startMongo, startServer, testDbName, tryUpgrade, waitFor, withDatabase, verifyEmail } from '../helpers/harness.js';
import { toUint8 } from '../../server/collab/persistence.js';
import { runMigrations } from '../../server/migrations/runner.js';
import { m001FileState, m002ActiveNameIndex } from '../../server/migrations/m001-file-state.js';
import { connectDatabase, FILE_NAME_INDEX, LEGACY_FILE_NAME_INDEX } from '../../server/db.js';

// Deletion lifecycle, part 1 (roadmap M2-T6..M2-T9): file state and the
// active-name index, the deletion fence (G2), the room write stop (G3/G4) and
// the active → deleting → trashed state machine, against the real server and
// a MongoDB replica set.

const quiet = { warn() {}, error() {}, log() {}, info() {} };
let mongod;
let server;
let alice;
let bob;
let ws;
const sessions = [];
const track = (s) => (sessions.push(s), s);
const synced = (s) => waitFor(() => s.state.synced, { message: 'sync' });
const saved = (s) => waitFor(() => s.getStatus().kind === 'saved', { message: `saved (was ${s.getStatus().kind})`, timeout: 8000 });
const oid = (id) => new ObjectId(id);
const del = (id, user = alice) => request(server.baseUrl, `/api/files/${id}`, { method: 'DELETE', cookie: user.cookie });
const rename = (id, name, user = alice) => request(server.baseUrl, `/api/files/${id}`, { method: 'PATCH', cookie: user.cookie, body: { name } });
const create = (name, parentId, type = 'file') =>
  request(server.baseUrl, `/api/workspaces/${ws.id}/files`, { method: 'POST', cookie: alice.cookie, body: { name, type, parentId } });

async function storedText(fileId) {
  const doc = new Y.Doc();
  for (const r of await server.db.docUpdates.find({ fileId: oid(fileId) }).toArray()) Y.applyUpdate(doc, toUint8(r.update));
  return doc.getText('content').toString();
}

beforeAll(async () => {
  mongod = await startMongo();
  server = await startServer(mongod.getUri(), { dbName: 'lifecycle-test' });
  alice = await registerUser(server.baseUrl, 'Alice');
  bob = await registerUser(server.baseUrl, 'Bob');
  await verifyEmail(server, bob); // M4-T16: only verified accounts can be added (Q13)
  ws = await createWorkspace(server.baseUrl, alice, 'Lifecycle');
  await addMember(server.baseUrl, alice, ws.id, bob.email);
});

afterEach(() => {
  while (sessions.length) sessions.pop().destroy();
  for (const k of Object.keys(server.collab.testHooks)) delete server.collab.testHooks[k];
});

afterAll(async () => {
  await server?.stop();
  await mongod?.stop();
});

describe('file state and active-name index (M2-T6)', () => {
  it('migrates a Phase 1 database idempotently; uniqueness holds among active nodes; trashed and active may share a name', async () => {
    // Build the database exactly as Phase 1 left it: no `state`, full unique index.
    const uri = withDatabase(mongod.getUri(), testDbName('phase1-fixture'));
    const raw = await MongoClient.connect(uri);
    const files = raw.db().collection('files');
    await files.createIndex({ workspaceId: 1, parentId: 1, name: 1 }, { unique: true });
    const wsId = new ObjectId();
    const folder = new ObjectId();
    await files.insertMany([
      { _id: folder, workspaceId: wsId, parentId: null, name: 'src', type: 'folder', createdAt: new Date() },
      { workspaceId: wsId, parentId: folder, name: 'a.js', type: 'file', createdAt: new Date() },
      { workspaceId: wsId, parentId: null, name: 'README.md', type: 'file', createdAt: new Date() },
    ]);
    const before = await files.find({}, { projection: { state: 0 } }).sort({ _id: 1 }).toArray();

    const db = await connectDatabase(uri, { logger: quiet });
    try {
      const migrations = [m001FileState, m002ActiveNameIndex];
      expect((await runMigrations(db, { migrations, logger: quiet })).applied).toEqual(migrations.map((m) => m.id));
      expect((await runMigrations(db, { migrations, logger: quiet })).applied).toEqual([]);
      // `up` itself is idempotent too (a crash before the record is written re-runs it).
      for (const m of migrations) await m.up(db, { logger: quiet });
      for (const m of migrations) expect(await m.verify(db)).toBe(true);

      const after = await files.find({}).sort({ _id: 1 }).toArray();
      expect(after.every((n) => n.state === 'active')).toBe(true);
      expect(after.map(({ state: _state, ...rest }) => rest)).toEqual(before); // nothing else changed
      const names = (await files.listIndexes().toArray()).map((i) => i.name);
      expect(names).toContain(FILE_NAME_INDEX.options.name);
      expect(names).not.toContain(LEGACY_FILE_NAME_INDEX);

      // Uniqueness among active nodes is still enforced...
      await expect(files.insertOne({ workspaceId: wsId, parentId: null, name: 'README.md', type: 'file', state: 'active' })).rejects.toMatchObject({ code: 11000 });
      // ...but a trashed node may share its name with an active one.
      await files.updateOne({ name: 'README.md' }, { $set: { state: 'trashed' } });
      await files.insertOne({ workspaceId: wsId, parentId: null, name: 'README.md', type: 'file', state: 'active' });
      expect(await files.countDocuments({ name: 'README.md' })).toBe(2);
    } finally {
      await db.close();
      await raw.close();
    }
  });

  it('new nodes are created active; the tree lists active nodes only', async () => {
    const file = await createFile(server.baseUrl, alice, ws.id, 'state-new.js');
    expect((await server.db.files.findOne({ _id: oid(file.id) })).state).toBe('active');
    await del(file.id);
    const tree = await request(server.baseUrl, `/api/workspaces/${ws.id}/files`, { cookie: alice.cookie });
    expect(tree.json.nodes.map((n) => n.id)).not.toContain(file.id);
    expect((await request(server.baseUrl, `/api/files/${file.id}`, { cookie: alice.cookie })).status).toBe(404);
    // The name is free again among active nodes.
    expect((await create('state-new.js', null)).status).toBe(201);
  });
});

describe('deletion fence (M2-T7)', () => {
  function gate() {
    let release;
    let arrived;
    const reached = new Promise((r) => (arrived = r));
    const open = new Promise((r) => (release = r));
    return { hook: async () => (arrived(), open), reached, release };
  }

  for (const stage of ['afterAuthorize', 'afterLoad']) {
    it(`an upgrade that started before the fence and completes after it is rejected (${stage})`, async () => {
      const file = await createFile(server.baseUrl, alice, ws.id, `fence-${stage}.js`);
      const g = gate();
      server.collab.testHooks[stage] = g.hook;
      const attempt = tryUpgrade(`${server.wsUrl}/file/${file.id}`, { cookie: alice.cookie });
      await g.reached;
      server.collab.realtime.fence([file.id], 'fence-test');
      g.release();
      expect(await attempt).toBe(404);
      delete server.collab.testHooks[stage];
      // A fenced file gets no new room.
      expect(await tryUpgrade(`${server.wsUrl}/file/${file.id}`, { cookie: alice.cookie })).toBe(404);
      if (stage === 'afterAuthorize') expect(server.collab.rooms.has(`file:${file.id}`)).toBe(false);
      // Only this deletion's fence is released, and then joins work again.
      server.collab.realtime.unfence([file.id], 'other-deletion');
      expect(await tryUpgrade(`${server.wsUrl}/file/${file.id}`, { cookie: alice.cookie })).toBe(404);
      server.collab.realtime.unfence([file.id], 'fence-test');
      expect(await tryUpgrade(`${server.wsUrl}/file/${file.id}`, { cookie: alice.cookie })).toBe(101);
    });
  }
});

describe('room write stop (M2-T8)', () => {
  it('edits sent after the write stop never reach MongoDB; edits accepted before it survive', async () => {
    const file = await createFile(server.baseUrl, alice, ws.id, 'writestop.js');
    const a = track(openFile(server, alice, file.id));
    const b = track(openFile(server, bob, file.id));
    await Promise.all([synced(a), synced(b)]);
    a.ytext.insert(0, 'acknowledged ');
    await saved(a);

    // Accepted by the server but not flushed yet (the flush debounce is 250 ms).
    const room = server.collab.rooms.get(`file:${file.id}`);
    a.ytext.insert(a.ytext.length, 'pending ');
    await waitFor(() => room.doc.getText('content').toString() === 'acknowledged pending ', { message: 'server applied pending edit' });
    expect(room.persistence.hasPending).toBe(true);

    server.collab.realtime.fence([file.id], 'ws-test');
    await room.stopWritesAndFlush(); // G3 + final flush
    expect(await storedText(file.id)).toBe('acknowledged pending ');

    const rowsBefore = await server.db.docUpdates.countDocuments({ fileId: oid(file.id) });
    b.ytext.insert(0, 'LATE ');
    await new Promise((r) => setTimeout(r, 700));
    expect(room.doc.getText('content').toString()).toBe('acknowledged pending ');
    expect(await server.db.docUpdates.countDocuments({ fileId: oid(file.id) })).toBe(rowsBefore);
    expect(server.metrics.registry.render()).toMatch(/updates_rejected_total\{reason="deleting"\} [1-9]/);

    await server.collab.realtime.drainFiles([file.id]);
    await waitFor(() => a.state.fatal?.code === 'file_deleted' && b.state.fatal?.code === 'file_deleted', { message: '4404 to both' });
    expect(room.destroyed).toBe(true);
    expect(room.persistence.disabled).toBe(true); // G4
    expect(await server.db.docUpdates.countDocuments({ fileId: oid(file.id) })).toBe(rowsBefore);
    server.collab.realtime.unfence([file.id], 'ws-test');
  });

  it('DELETE drains live rooms: content typed before the delete is kept in the trashed history', async () => {
    const file = await createFile(server.baseUrl, alice, ws.id, 'keep-on-delete.js');
    const a = track(openFile(server, alice, file.id));
    await synced(a);
    a.ytext.insert(0, 'typed just before delete');
    const room = server.collab.rooms.get(`file:${file.id}`);
    await waitFor(() => room.doc.getText('content').length === 24, { message: 'applied' });
    const res = await del(file.id);
    expect(res.status).toBe(200);
    expect(res.json).toMatchObject({ trashed: true, deletionId: expect.any(String), deleted: [file.id] });
    expect(await storedText(file.id)).toBe('typed just before delete');
    const node = await server.db.files.findOne({ _id: oid(file.id) });
    expect(node).toMatchObject({ state: 'trashed', deletionId: res.json.deletionId, trashRootId: oid(file.id), deletedBy: oid(alice.id) });
    expect(node.trashedAt).toBeInstanceOf(Date);
    expect(server.collab.realtime.isFenced(file.id)).toBe(false); // released after trashed; G1 refuses from now on
    expect(await tryUpgrade(`${server.wsUrl}/file/${file.id}`, { cookie: alice.cookie })).toBe(404);
  });
});

describe('deletion state machine (M2-T9)', () => {
  it('marks a folder subtree with one deletionId and trashes it; history is kept', async () => {
    const folder = (await create('tree', null, 'folder')).json.node;
    const sub = (await create('sub', folder.id, 'folder')).json.node;
    const f1 = (await create('f1.js', folder.id)).json.node;
    const f2 = (await create('f2.js', sub.id)).json.node;
    const res = await del(folder.id);
    expect(res.status).toBe(200);
    expect(res.json.deleted.sort()).toEqual([folder.id, sub.id, f1.id, f2.id].sort());
    const nodes = await server.db.files.find({ _id: { $in: [folder, sub, f1, f2].map((n) => oid(n.id)) } }).toArray();
    expect(new Set(nodes.map((n) => n.state))).toEqual(new Set(['trashed']));
    expect(new Set(nodes.map((n) => n.deletionId))).toEqual(new Set([res.json.deletionId]));
    expect(nodes.every((n) => n.trashRootId.equals(oid(folder.id)))).toBe(true);
    expect(nodes.find((n) => n._id.equals(oid(folder.id))).originalParentId).toBeNull();
  });

  it('concurrent creates inside a folder being deleted leave no active orphan', async () => {
    for (let round = 0; round < 8; round++) {
      const folder = (await create(`race-${round}`, null, 'folder')).json.node;
      const results = await Promise.all([
        del(folder.id),
        ...Array.from({ length: 6 }, (_, i) => create(`child-${i}.js`, folder.id)),
        ...Array.from({ length: 2 }, (_, i) => create(`dir-${i}`, folder.id, 'folder')),
      ]);
      expect(results[0].status).toBe(200);
      for (const r of results.slice(1)) expect([201, 409]).toContain(r.status);
      const children = await server.db.files.find({ parentId: oid(folder.id) }).toArray();
      // Every child that exists was swept into the same deletion; none is active.
      expect(children.filter((c) => c.state === 'active')).toEqual([]);
      expect(children.every((c) => c.deletionId === results[0].json.deletionId)).toBe(true);
    }
    // Global invariant: no active node has a non-active parent.
    const active = await server.db.files.find({ workspaceId: oid(ws.id), state: 'active', parentId: { $ne: null } }).toArray();
    const parents = await server.db.files.find({ _id: { $in: active.map((n) => n.parentId) } }).toArray();
    expect(parents.every((p) => p.state === 'active')).toBe(true);
  });

  it('concurrent deletes of the same node: exactly one wins, the other gets 409', async () => {
    for (let round = 0; round < 5; round++) {
      const file = await createFile(server.baseUrl, alice, ws.id, `dd-${round}.js`);
      const [r1, r2] = await Promise.all([del(file.id), del(file.id, bob)]);
      const statuses = [r1.status, r2.status].sort();
      expect(statuses).toEqual([200, 409]);
      const loser = r1.status === 409 ? r1 : r2;
      expect(['deletion_in_progress', 'already_deleted']).toContain(loser.json.error.code);
    }
  });

  it('rename and delete of the same node never both act on it out of order', async () => {
    for (let round = 0; round < 6; round++) {
      const file = await createFile(server.baseUrl, alice, ws.id, `rd-${round}.js`);
      const [r, d] = await Promise.all([rename(file.id, `renamed-${round}.js`, bob), del(file.id)]);
      expect(d.status).toBe(200);
      const node = await server.db.files.findOne({ _id: oid(file.id) });
      expect(node.state).toBe('trashed');
      if (r.status === 200) expect(node.name).toBe(`renamed-${round}.js`); // rename won the race, then the delete
      else {
        expect(r.status).toBe(409); // delete won: the rename lost with 409 and changed nothing
        expect(node.name).toBe(`rd-${round}.js`);
      }
    }
  });

  it('mutations on deleting or trashed nodes get 409 with the lifecycle code', async () => {
    const file = await createFile(server.baseUrl, alice, ws.id, 'lc-codes.js');
    await server.db.files.updateOne({ _id: oid(file.id) }, { $set: { state: 'deleting' } });
    expect((await rename(file.id, 'x.js')).json.error.code).toBe('deletion_in_progress');
    expect((await del(file.id)).json.error.code).toBe('deletion_in_progress');
    await server.db.files.updateOne({ _id: oid(file.id) }, { $set: { state: 'trashed' } });
    const r = await rename(file.id, 'x.js');
    expect(r.status).toBe(409);
    expect(r.json.error.code).toBe('already_deleted');
    expect((await del(file.id)).status).toBe(409);
    const folder = (await create('lc-folder', null, 'folder')).json.node;
    await server.db.files.updateOne({ _id: oid(folder.id) }, { $set: { state: 'trashed' } });
    expect((await create('inside.js', folder.id)).status).toBe(409);
    // Reads stay 404 (G1); outsiders still get 404 for everything.
    expect((await request(server.baseUrl, `/api/files/${file.id}`, { cookie: alice.cookie })).status).toBe(404);
    const mallory = await registerUser(server.baseUrl, 'MalloryLc');
    expect((await del(file.id, mallory)).status).toBe(404);
  });

  it('if the final flush fails, DELETE answers 503, the node stays deleting and fenced, and the deletion can be resumed', async () => {
    const file = await createFile(server.baseUrl, alice, ws.id, 'drain-fail.js');
    const a = track(openFile(server, alice, file.id));
    await synced(a);
    a.ytext.insert(0, 'must not be lost');
    const room = server.collab.rooms.get(`file:${file.id}`);
    await waitFor(() => room.doc.getText('content').length === 16, { message: 'applied' });
    const realFlush = room.stopWritesAndFlush.bind(room);
    room.stopWritesAndFlush = async () => {
      room.acceptingUpdates = false;
      throw Object.assign(new Error('simulated outage'), { name: 'MongoNetworkError' });
    };
    const res = await del(file.id);
    expect(res.status).toBe(503);
    const node = await server.db.files.findOne({ _id: oid(file.id) });
    expect(node.state).toBe('deleting');
    expect(server.collab.realtime.isFenced(file.id)).toBe(true);
    expect(server.collab.rooms.get(`file:${file.id}`)).toBe(room); // kept in memory with the edit
    expect(room.destroyed).toBe(false);
    expect(await tryUpgrade(`${server.wsUrl}/file/${file.id}`, { cookie: bob.cookie })).toBe(404);

    room.stopWritesAndFlush = realFlush; // MongoDB is back
    const deleted = await server.workspaces.lifecycle.resumeDeletion(node.deletionId);
    expect(deleted).toEqual([file.id]);
    expect((await server.db.files.findOne({ _id: oid(file.id) })).state).toBe('trashed');
    expect(await storedText(file.id)).toBe('must not be lost');
    expect(server.collab.realtime.isFenced(file.id)).toBe(false);
  });
});
