import { MongoClient, ObjectId } from 'mongodb';
import * as Y from 'yjs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createFile,
  createWorkspace,
  openFile,
  openWorkspace,
  registerUser,
  request,
  startMongo,
  startServer,
  testDbName,
  tryUpgrade,
  verifyEmail,
  waitFor,
  withDatabase,
} from '../helpers/harness.js';
import { connectDatabase } from '../../server/db.js';
import { m003WorkspaceState } from '../../server/migrations/m003-workspace-state.js';
import { m004M4Indexes } from '../../server/migrations/m004-m4-indexes.js';
import { runMigrations } from '../../server/migrations/runner.js';
import { createWorkspaceLifecycle, WORKSPACE_RETENTION_MS } from '../../server/services/workspace-lifecycle.js';

// M4-T8 and M-003: workspace deletion through the M2 fence + state lifecycle,
// restore within 30 days, 30-day purge by the sweeper.

let mongod;
let server;
const sessions = [];
const quiet = { info() {}, warn() {}, error() {}, log() {} };
const DAY = 24 * 60 * 60 * 1000;

beforeAll(async () => {
  mongod = await startMongo();
  // Many accounts are registered here; the sign-up limit itself is tested in api.test.js.
  server = await startServer(mongod.getUri(), { dbName: 'workspace-lifecycle-test', configOverrides: { authRateLimit: 1000, inviteManageRateLimit: 1000 } });
  await m004M4Indexes.up(server.db, {});
});

afterAll(async () => {
  for (const s of sessions) s.destroy();
  await server?.stop();
  await mongod?.stop();
});

const call = (method, path, user, body) => request(server.baseUrl, path, { method, cookie: user?.cookie, body });
const oid = (hex) => new ObjectId(hex);
let n = 0;
const unique = (p) => `${p}${++n}`;
const sweep = (now = new Date()) => server.workspaces.lifecycle.sweep({ now });
const wsDoc = (ws) => server.db.workspaces.findOne({ _id: oid(ws.id) });
const fileUrl = (id) => `${server.wsUrl}/file/${id}`;
const roomUrl = (id) => `${server.wsUrl}/workspace/${id}`;

async function verified(name) {
  const u = await registerUser(server.baseUrl, name);
  await verifyEmail(server, u);
  return u;
}

/** Owner with an editor and a viewer, a file with history. */
async function setup() {
  const owner = await verified(unique('Owner'));
  const editor = await verified(unique('Editor'));
  const viewer = await verified(unique('Viewer'));
  const ws = await createWorkspace(server.baseUrl, owner, unique('Space'));
  expect((await call('POST', `/api/workspaces/${ws.id}/members`, owner, { email: editor.email })).status).toBe(201);
  expect((await call('POST', `/api/workspaces/${ws.id}/members`, owner, { email: viewer.email, role: 'viewer' })).status).toBe(201);
  const file = await createFile(server.baseUrl, owner, ws.id, 'main.js');
  return { owner, editor, viewer, ws, file };
}

/** Text of a file as stored in MongoDB (all persisted updates applied). */
async function storedText(fileId) {
  const rows = await server.db.docUpdates.find({ fileId: oid(fileId) }).sort({ _id: 1 }).toArray();
  const doc = new Y.Doc();
  for (const r of rows) Y.applyUpdate(doc, new Uint8Array(r.update.buffer));
  return doc.getText('content').toString();
}

/** History rows of every file in the workspace (the README always has its seed). */
async function historyRows(ws) {
  const ids = (await server.db.files.find({ workspaceId: oid(ws.id) }, { projection: { _id: 1 } }).toArray()).map((x) => x._id);
  return { ids, rows: await server.db.docUpdates.countDocuments({ fileId: { $in: ids } }) };
}
const del = (ws, u) => call('DELETE', `/api/workspaces/${ws.id}`, u);
const restore = (ws, u) => call('POST', `/api/workspaces/${ws.id}/restore`, u, {});
const ageTrash = (ws, days) => server.db.workspaces.updateOne({ _id: oid(ws.id) }, { $set: { trashedAt: new Date(Date.now() - days * DAY) } });

describe('M-003 workspace state', () => {
  it('sets state: active on Phase 1 workspaces only, idempotently, changing nothing else', async () => {
    const uri = withDatabase(mongod.getUri(), testDbName('m003-fixture'));
    const raw = await MongoClient.connect(uri);
    const coll = raw.db().collection('workspaces');
    await coll.insertMany([
      { name: 'Phase 1 A', ownerId: new ObjectId(), createdAt: new Date('2025-01-01') },
      { name: 'Phase 1 B', ownerId: new ObjectId(), createdAt: new Date('2025-02-01') },
      { name: 'Already trashed', ownerId: new ObjectId(), createdAt: new Date(), state: 'trashed', trashedAt: new Date() },
    ]);
    const before = await coll.find({}).sort({ _id: 1 }).toArray();
    const db = await connectDatabase(uri, { logger: quiet });
    try {
      expect(await m003WorkspaceState.verify(db)).toBe(false);
      expect((await runMigrations(db, { migrations: [m003WorkspaceState], logger: quiet })).applied).toEqual(['M-003-workspace-state']);
      expect((await runMigrations(db, { migrations: [m003WorkspaceState], logger: quiet })).applied).toEqual([]);
      await m003WorkspaceState.up(db, { logger: quiet }); // `up` itself is idempotent too
      expect(await m003WorkspaceState.verify(db)).toBe(true);
      const after = await coll.find({}).sort({ _id: 1 }).toArray();
      expect(after.map((w) => w.state)).toEqual(['active', 'active', 'trashed']);
      expect(after.map(({ state: _s, ...rest }) => rest)).toEqual(before.map(({ state: _s, ...rest }) => rest));
    } finally {
      await db.close();
      await raw.close();
    }
  });

  it('new workspaces are created active', async () => {
    const { ws } = await setup();
    expect((await wsDoc(ws)).state).toBe('active');
  });
});

describe('deleting a workspace (M4-T8)', () => {
  it('only the owner can delete; editors and viewers get 403, outsiders 404', async () => {
    const { owner, editor, viewer, ws } = await setup();
    const outsider = await verified(unique('Out'));
    expect((await del(ws, editor)).status).toBe(403);
    expect((await del(ws, viewer)).status).toBe(403);
    expect((await del(ws, outsider)).status).toBe(404);
    expect((await wsDoc(ws)).state).toBe('active');
    const res = await del(ws, owner);
    expect(res.status).toBe(200);
    expect(res.json).toMatchObject({ deleted: true });
    expect(new Date(res.json.restoreUntil) - new Date(res.json.trashedAt)).toBe(WORKSPACE_RETENTION_MS);
  });

  it('a deleted workspace and its files are unreachable for every member, over REST and WebSocket', async () => {
    const { owner, editor, viewer, ws, file } = await setup();
    expect((await del(ws, owner)).status).toBe(200);
    for (const u of [owner, editor, viewer]) {
      for (const path of [`/api/workspaces/${ws.id}`, `/api/workspaces/${ws.id}/files`, `/api/workspaces/${ws.id}/members`, `/api/workspaces/${ws.id}/trash`, `/api/files/${file.id}`]) {
        expect((await call('GET', path, u)).status, `${path}`).toBe(404);
      }
      expect((await call('POST', `/api/workspaces/${ws.id}/files`, u, { name: 'x.js', type: 'file', parentId: null })).status).toBe(404);
      expect((await call('PATCH', `/api/files/${file.id}`, u, { name: 'y.js' })).status).toBe(404);
      expect((await call('GET', '/api/workspaces', u)).json.workspaces.map((w) => w.id)).not.toContain(ws.id);
      expect(await tryUpgrade(fileUrl(file.id), { cookie: u.cookie })).toBe(404);
      expect(await tryUpgrade(roomUrl(ws.id), { cookie: u.cookie })).toBe(404);
    }
    // Membership changes are refused too.
    const late = await verified(unique('Late'));
    expect((await call('POST', `/api/workspaces/${ws.id}/members`, owner, { email: late.email })).status).toBe(404);
    expect((await call('POST', `/api/workspaces/${ws.id}/transfer`, owner, { memberId: editor.id })).status).toBe(404);
    // Only the owner sees it among deleted workspaces.
    const listed = (await call('GET', '/api/workspaces/deleted', owner)).json.workspaces;
    expect(listed.find((w) => w.id === ws.id)).toMatchObject({ name: ws.name, state: 'trashed', restoreUntil: expect.any(String) });
    for (const u of [editor, viewer]) expect((await call('GET', '/api/workspaces/deleted', u)).json.workspaces).toEqual([]);
  });

  it('open sockets close with 4410; edits accepted before the deletion are kept and come back on restore', async () => {
    const { owner, editor, viewer, ws, file } = await setup();
    const fileSession = openFile(server, editor, file.id);
    const viewerSession = openFile(server, viewer, file.id);
    const room = openWorkspace(server, owner, ws.id);
    sessions.push(fileSession, viewerSession, room);
    const closes = { file: [], viewer: [], room: [] };
    fileSession.provider.on('connection-close', (e) => e && closes.file.push(e.code));
    viewerSession.provider.on('connection-close', (e) => e && closes.viewer.push(e.code));
    room.provider.on('connection-close', (e) => e && closes.room.push(e.code));
    await waitFor(() => fileSession.state.synced && viewerSession.state.synced && room.state.synced, { message: 'synced' });
    fileSession.ytext.insert(fileSession.ytext.length, '\n// kept across deletion');

    expect((await del(ws, owner)).status).toBe(200);
    await waitFor(() => closes.file.includes(4410) && closes.viewer.includes(4410) && closes.room.includes(4410), { message: '4410 everywhere' });
    expect(fileSession.state.fatal?.code).toBe('workspace_deleted');
    expect(room.state.fatal?.code).toBe('workspace_deleted');
    expect(server.collab.rooms.size === 0 || ![...server.collab.rooms.values()].some((r) => r.workspaceId === ws.id)).toBe(true);
    expect(await storedText(file.id)).toContain('// kept across deletion');
    // Nothing is written while it is deleted.
    const rows = await server.db.docUpdates.countDocuments({ fileId: oid(file.id) });

    expect((await restore(ws, owner)).status).toBe(200);
    expect(await server.db.docUpdates.countDocuments({ fileId: oid(file.id) })).toBe(rows);
    const reopened = openFile(server, editor, file.id);
    sessions.push(reopened);
    await waitFor(() => reopened.state.synced, { message: 'reopened' });
    expect(reopened.ytext.toString()).toContain('// kept across deletion');
  });

  it('concurrent deletes: exactly one wins, the others get 409', async () => {
    const { owner, ws } = await setup();
    const results = await Promise.all(Array.from({ length: 8 }, () => del(ws, owner)));
    expect(results.filter((r) => r.status === 200)).toHaveLength(1);
    for (const r of results) if (r.status !== 200) expect(['deletion_in_progress', 'already_deleted']).toContain(r.json.error.code);
    expect((await wsDoc(ws)).state).toBe('trashed');
    expect(await server.db.auditEvents.countDocuments({ type: 'workspace_deleted', workspaceId: oid(ws.id) })).toBe(1);
  });

  it('a join racing the deletion never ends up connected to the deleted workspace', async () => {
    const { owner, editor, ws, file } = await setup();
    const attempts = Array.from({ length: 6 }, () => tryUpgrade(fileUrl(file.id), { cookie: editor.cookie }));
    const deleted = del(ws, owner);
    await Promise.all(attempts);
    expect((await deleted).status).toBe(200);
    expect([...server.collab.rooms.values()].some((r) => r.workspaceId === ws.id && r.conns.size > 0)).toBe(false);
    expect(await tryUpgrade(fileUrl(file.id), { cookie: editor.cookie })).toBe(404);
  });
});

describe('restoring a workspace (M4-T8)', () => {
  it('within 30 days the owner restores everything: files, history, members, roles, trash, invitations', async () => {
    const { owner, editor, viewer, ws, file } = await setup();
    const trashed = await createFile(server.baseUrl, owner, ws.id, 'old.js');
    expect((await call('DELETE', `/api/files/${trashed.id}`, owner)).status).toBe(200);
    const inv = await call('POST', `/api/workspaces/${ws.id}/invitations`, owner, { email: `${unique('inv')}@example.test`, delivery: 'manual' });
    const token = new URL(inv.json.link).hash.slice('#token='.length);
    const membersBefore = (await call('GET', `/api/workspaces/${ws.id}/members`, owner)).json.members;
    const textBefore = await storedText(file.id);

    expect((await del(ws, owner)).status).toBe(200);
    expect((await call('POST', '/api/invitations/preview', null, { token })).status).toBe(400);
    expect((await restore(ws, editor)).status).toBe(403);
    expect((await restore(ws, viewer)).status).toBe(403);
    expect((await restore(ws, await verified(unique('Out')))).status).toBe(404);
    await ageTrash(ws, 29); // still inside the 30 days
    const res = await restore(ws, owner);
    expect(res.status).toBe(200);
    expect(res.json.workspace).toMatchObject({ id: ws.id, role: 'owner' });

    const doc = await wsDoc(ws);
    expect(doc.state).toBe('active');
    for (const f of ['deletionId', 'deletedBy', 'deletingAt', 'trashedAt']) expect(doc[f]).toBeUndefined();
    expect((await call('GET', `/api/workspaces/${ws.id}/members`, owner)).json.members).toEqual(membersBefore);
    expect((await call('GET', `/api/workspaces/${ws.id}`, editor)).json.workspace.role).toBe('editor');
    expect((await call('GET', `/api/workspaces/${ws.id}`, viewer)).json.workspace.role).toBe('viewer');
    expect((await call('GET', `/api/workspaces/${ws.id}/files`, editor)).json.nodes.map((x) => x.id)).toContain(file.id);
    expect((await call('GET', `/api/workspaces/${ws.id}/trash`, owner)).json.items.map((x) => x.id)).toContain(trashed.id);
    expect(await storedText(file.id)).toBe(textBefore);
    expect((await call('POST', '/api/invitations/preview', null, { token })).status).toBe(200);
    expect(await tryUpgrade(fileUrl(file.id), { cookie: editor.cookie })).toBe(101);
    expect((await call('GET', '/api/workspaces/deleted', owner)).json.workspaces.map((w) => w.id)).not.toContain(ws.id);
    expect(await server.db.auditEvents.countDocuments({ type: 'workspace_restored', workspaceId: oid(ws.id) })).toBe(1);
  });

  it('restore is refused for an active workspace, and after 30 days', async () => {
    const { owner, ws } = await setup();
    expect((await restore(ws, owner)).json.error.code).toBe('not_deleted');
    expect((await del(ws, owner)).status).toBe(200);
    await ageTrash(ws, 31);
    const res = await restore(ws, owner);
    expect(res.status).toBe(409);
    expect(res.json.error.code).toBe('restore_expired');
    expect((await wsDoc(ws)).state).toBe('trashed');
  });

  it('concurrent restores: exactly one wins', async () => {
    const { owner, ws } = await setup();
    expect((await del(ws, owner)).status).toBe(200);
    const results = await Promise.all(Array.from({ length: 6 }, () => restore(ws, owner)));
    expect(results.filter((r) => r.status === 200)).toHaveLength(1);
    for (const r of results) if (r.status !== 200) expect(r.status).toBe(409);
    expect((await wsDoc(ws)).state).toBe('active');
    expect(await server.db.auditEvents.countDocuments({ type: 'workspace_restored', workspaceId: oid(ws.id) })).toBe(1);
  });
});

describe('the sweeper (M4-T8)', () => {
  it('keeps deleted workspaces for 30 days, then purges them completely; other data is untouched', async () => {
    const keep = await setup();
    const young = await setup();
    const old = await setup();
    await createFile(server.baseUrl, old.owner, old.ws.id, 'second.js');
    const oldHistory = await historyRows(old.ws);
    expect(oldHistory.ids).toHaveLength(3);
    expect(oldHistory.rows).toBeGreaterThan(0);
    const youngRows = (await historyRows(young.ws)).rows;
    expect(youngRows).toBeGreaterThan(0);
    const keepRows = (await historyRows(keep.ws)).rows;
    await call('POST', `/api/workspaces/${old.ws.id}/invitations`, old.owner, { email: `${unique('gone')}@example.test`, delivery: 'manual' });
    // A Phase 1 orphaned history row: never deleted by any purge (§9.6, Q12).
    const orphanFile = new ObjectId();
    await server.db.docUpdates.insertOne({ fileId: orphanFile, update: Buffer.from([0, 0]), size: 2, createdAt: new Date(), orphan: { detectedAt: new Date(), runId: 'fixture' } });

    expect((await del(young.ws, young.owner)).status).toBe(200);
    expect((await del(old.ws, old.owner)).status).toBe(200);
    await ageTrash(young.ws, 29);
    await ageTrash(old.ws, 31);
    const expiredElsewhere = await server.db.workspaces.countDocuments({ state: 'trashed', trashedAt: { $lte: new Date(Date.now() - WORKSPACE_RETENTION_MS) } });
    const summary = await sweep();
    // `old` plus any workspace an earlier test left in the trash for 30+ days.
    expect(summary.workspacesPurged).toBe(expiredElsewhere);
    expect(expiredElsewhere).toBeGreaterThanOrEqual(1);

    expect(await wsDoc(old.ws)).toBeNull();
    expect(await server.db.files.countDocuments({ workspaceId: oid(old.ws.id) })).toBe(0);
    expect(await server.db.docUpdates.countDocuments({ fileId: { $in: oldHistory.ids } })).toBe(0);
    expect(await server.db.memberships.countDocuments({ workspaceId: oid(old.ws.id) })).toBe(0);
    expect(await server.db.invitations.countDocuments({ workspaceId: oid(old.ws.id) })).toBe(0);
    expect(await server.db.auditEvents.countDocuments({ type: 'workspace_purged', workspaceId: oid(old.ws.id) })).toBe(1);
    expect((await call('POST', `/api/workspaces/${old.ws.id}/restore`, old.owner, {})).status).toBe(404);

    expect((await wsDoc(young.ws)).state).toBe('trashed');
    expect((await historyRows(young.ws)).rows).toBe(youngRows);
    expect((await wsDoc(keep.ws)).state).toBe('active');
    expect((await historyRows(keep.ws)).rows).toBe(keepRows);
    expect(await server.db.docUpdates.countDocuments({ fileId: orphanFile })).toBe(1);
    // A second sweep finds nothing to do.
    expect((await sweep()).workspacesPurged).toBe(0);
  });

  it('finishes a deletion left in `deleting` (crash) and an interrupted purge', async () => {
    const a = await setup();
    const b = await setup();
    // As if the process stopped right after the first conditional update.
    await server.db.workspaces.updateOne({ _id: oid(a.ws.id) }, { $set: { state: 'deleting', deletionId: 'crashed', deletedBy: oid(a.owner.id), deletingAt: new Date(Date.now() - 5 * 60_000) } });
    // As if a purge stopped after deleting the history.
    await server.db.workspaces.updateOne({ _id: oid(b.ws.id) }, { $set: { state: 'purging', deletionId: 'crashed-purge', trashedAt: new Date(Date.now() - 31 * DAY) } });
    await server.db.docUpdates.deleteMany({ fileId: oid(b.file.id) });
    const summary = await sweep();
    expect(summary.workspacesResumed).toBe(1);
    expect((await wsDoc(a.ws)).state).toBe('trashed');
    expect(await wsDoc(b.ws)).toBeNull();
    expect(await server.db.files.countDocuments({ workspaceId: oid(b.ws.id) })).toBe(0);
    expect(await server.db.memberships.countDocuments({ workspaceId: oid(b.ws.id) })).toBe(0);
  });

  it('restore and purge racing at the 30-day boundary: one wins, the result is whole', async () => {
    for (let round = 0; round < 5; round += 1) {
      const s = await setup();
      const before = await historyRows(s.ws);
      expect((await del(s.ws, s.owner)).status).toBe(200);
      // Restore still sees it inside 30 days; the purge runs as if a minute later.
      await ageTrash(s.ws, 30 - 1 / (24 * 60 * 2));
      const later = new Date(Date.now() + 2 * 60_000);
      const [r] = await Promise.all([restore(s.ws, s.owner), server.workspaces.lifecycle.workspaces.purgeExpired(oid(s.ws.id), later)]);
      const doc = await wsDoc(s.ws);
      if (r.status === 200) {
        expect(doc.state).toBe('active');
        expect(await server.db.memberships.countDocuments({ workspaceId: oid(s.ws.id) })).toBe(3);
        expect((await historyRows(s.ws)).rows).toBeGreaterThan(0);
        expect(await server.db.files.countDocuments({ workspaceId: oid(s.ws.id) })).toBe(2);
      } else {
        expect([404, 409]).toContain(r.status);
        expect(doc).toBeNull();
        expect(await server.db.docUpdates.countDocuments({ fileId: { $in: before.ids } })).toBe(0);
        expect(await server.db.files.countDocuments({ workspaceId: oid(s.ws.id) })).toBe(0);
        expect(await server.db.memberships.countDocuments({ workspaceId: oid(s.ws.id) })).toBe(0);
      }
    }
  });

  it('a delete whose drain fails stays `deleting` (503) and the sweeper finishes it', async () => {
    const { owner, ws } = await setup();
    let fail = true;
    const realtime = {
      fenceWorkspace() {},
      unfenceWorkspace() {},
      async drainWorkspace() {
        if (fail) throw new Error('flush failed');
      },
    };
    const lc = createWorkspaceLifecycle({ db: server.db, realtime, logger: quiet });
    const workspace = await server.db.workspaces.findOne({ _id: oid(ws.id) });
    await expect(lc.delete(oid(owner.id), workspace)).rejects.toMatchObject({ status: 503, code: 'database_unavailable' });
    expect((await wsDoc(ws)).state).toBe('deleting');
    fail = false;
    const summary = await lc.sweep({ now: new Date(Date.now() + 3 * 60_000) });
    expect(summary.workspacesResumed).toBe(1);
    expect((await wsDoc(ws)).state).toBe('trashed');
  });
});
