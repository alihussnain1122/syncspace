import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import {
  addMember,
  createFile,
  createWorkspace,
  openFile,
  openWorkspace,
  registerUser,
  request,
  startMongo,
  startServer,
  tryUpgrade,
  waitFor,
  verifyEmail,
} from '../helpers/harness.js';
import { toUint8 } from '../../server/collab/persistence.js';

// End-to-end realtime tests: real HTTP/WebSocket server, real MongoDB
// (in-memory), and the same FileSession class the browser uses.

let mongod;
let server;
let alice;
let bob;
let mallory;
let ws;
const sessions = [];

function track(s) {
  sessions.push(s);
  return s;
}

const text = (s) => s.ytext.toString();
const synced = (s) => waitFor(() => s.state.synced, { message: 'sync' });
const saved = (s) => waitFor(() => s.getStatus().kind === 'saved', { message: `saved (was ${s.getStatus().kind})`, timeout: 8000 });

beforeAll(async () => {
  mongod = await startMongo();
  server = await startServer(mongod.getUri(), { dbName: 'collab-test' });
  alice = await registerUser(server.baseUrl, 'Alice');
  bob = await registerUser(server.baseUrl, 'Bob');
  await verifyEmail(server, bob); // M4-T16: only verified accounts can be added (Q13)
  mallory = await registerUser(server.baseUrl, 'Mallory');
  ws = await createWorkspace(server.baseUrl, alice, 'Collab');
  await addMember(server.baseUrl, alice, ws.id, bob.email);
});

afterEach(() => {
  while (sessions.length) sessions.pop().destroy();
});

afterAll(async () => {
  await server?.stop();
  await mongod?.stop();
});

describe('realtime document sync', () => {
  it('Scenario A/B: edits flow both ways without refresh', async () => {
    const file = await createFile(server.baseUrl, alice, ws.id, 'ab.js');
    const a = track(openFile(server, alice, file.id));
    await synced(a);
    a.ytext.insert(0, 'function hello() {}\n');
    const b = track(openFile(server, bob, file.id));
    await synced(b);
    await waitFor(() => text(b) === 'function hello() {}\n', { message: 'bob receives alice text' });
    b.ytext.insert(text(b).length, '// bob\n');
    await waitFor(() => text(a) === 'function hello() {}\n// bob\n', { message: 'alice receives bob text' });
  });

  it('Scenario C: simultaneous edits at different positions both survive', async () => {
    const file = await createFile(server.baseUrl, alice, ws.id, 'c.js');
    const a = track(openFile(server, alice, file.id));
    const b = track(openFile(server, bob, file.id));
    await Promise.all([synced(a), synced(b)]);
    a.ytext.insert(0, 'line1\nline2\n');
    await waitFor(() => text(b) === 'line1\nline2\n');
    // Same tick on both replicas: neither has seen the other's edit.
    a.ytext.insert(0, 'TOP\n');
    b.ytext.insert(text(b).length, 'BOTTOM\n');
    const expected = 'TOP\nline1\nline2\nBOTTOM\n';
    await waitFor(() => text(a) === expected && text(b) === expected, { message: 'convergence' });
  });

  it('Scenario D: concurrent inserts at the same position converge', async () => {
    const file = await createFile(server.baseUrl, alice, ws.id, 'd.js');
    const a = track(openFile(server, alice, file.id));
    const b = track(openFile(server, bob, file.id));
    await Promise.all([synced(a), synced(b)]);
    a.ytext.insert(0, '()');
    await waitFor(() => text(b) === '()');
    for (let i = 0; i < 20; i++) {
      a.ytext.insert(1, 'a');
      b.ytext.insert(1, 'b');
    }
    await waitFor(() => text(a) === text(b) && text(a).length === 42, { message: 'same-position convergence' });
    expect(text(a).match(/a/g)).toHaveLength(20);
    expect(text(a).match(/b/g)).toHaveLength(20);
    expect(text(a).startsWith('(') && text(a).endsWith(')')).toBe(true);
  });

  it('Scenario E: a client that was offline receives missed updates and uploads its own', async () => {
    const file = await createFile(server.baseUrl, alice, ws.id, 'e.js');
    const a = track(openFile(server, alice, file.id));
    const b = track(openFile(server, bob, file.id));
    await Promise.all([synced(a), synced(b)]);
    a.ytext.insert(0, 'base\n');
    await waitFor(() => text(b) === 'base\n');

    a.provider.disconnect();
    await waitFor(() => !a.state.connected);
    expect(a.getStatus().kind).toBe('reconnecting');
    b.ytext.insert(text(b).length, 'bob-while-offline\n');
    a.ytext.insert(0, 'alice-offline\n');
    expect(a.getStatus().detail).toMatch(/unsaved changes/);

    a.provider.connect();
    await waitFor(() => text(a) === text(b) && text(a).includes('bob-while-offline') && text(b).includes('alice-offline'), {
      message: 'reconnect convergence',
    });
    await saved(a);
    await saved(b);
  });

  it('duplicate update delivery does not corrupt state', async () => {
    const file = await createFile(server.baseUrl, alice, ws.id, 'dup.js');
    const a = track(openFile(server, alice, file.id));
    const b = track(openFile(server, bob, file.id));
    await Promise.all([synced(a), synced(b)]);
    const updates = [];
    a.doc.on('update', (u, origin) => origin !== a.provider && updates.push(u));
    a.ytext.insert(0, 'abc');
    a.ytext.delete(1, 1);
    await waitFor(() => text(b) === 'ac');
    // Replay every update (and a full-state update) through the server again.
    const replay = new Y.Doc();
    for (const u of updates) Y.applyUpdate(replay, u);
    for (let i = 0; i < 3; i++) {
      Y.applyUpdate(a.doc, Y.encodeStateAsUpdate(replay));
      a.provider.disconnect();
      a.provider.connect();
      await synced(a);
    }
    await new Promise((r) => setTimeout(r, 300));
    expect(text(a)).toBe('ac');
    expect(text(b)).toBe('ac');
  });
});

describe('awareness / presence over the server', () => {
  it('shares identity and cursor, enforces server identity, and cleans up on leave', async () => {
    const file = await createFile(server.baseUrl, alice, ws.id, 'aw.js');
    const a = track(openFile(server, alice, file.id));
    // Bob tries to impersonate Alice in his presence state.
    const b = track(openFile(server, { ...bob, name: 'Alice (fake)', id: alice.id, color: '#000000' }, file.id));
    await Promise.all([synced(a), synced(b)]);
    b.awareness.setLocalStateField('selection', { anchor: 'x', head: 'y' });
    await waitFor(() => a.awareness.getStates().get(b.awareness.clientID)?.selection, { message: 'bob cursor at alice' });
    const bobSeenByAlice = a.awareness.getStates().get(b.awareness.clientID);
    expect(bobSeenByAlice.user).toEqual({ id: bob.id, name: 'Bob', color: bob.color });
    expect(bobSeenByAlice.selection).toEqual({ anchor: 'x', head: 'y' });

    b.destroy();
    await waitFor(() => !a.awareness.getStates().has(b.awareness.clientID), { message: 'presence cleanup' });
  });

  it('cleans up presence when a socket drops without a goodbye', async () => {
    const file = await createFile(server.baseUrl, alice, ws.id, 'aw2.js');
    const a = track(openFile(server, alice, file.id));
    const b = track(openFile(server, bob, file.id));
    await Promise.all([synced(a), synced(b)]);
    await waitFor(() => a.awareness.getStates().has(b.awareness.clientID));
    b.provider.ws.terminate?.(); // abrupt close
    b.provider.disconnect();
    await waitFor(() => !a.awareness.getStates().has(b.awareness.clientID), { message: 'cleanup after drop' });
  });

  it('workspace channel shows who is online and which file they have open', async () => {
    const wa = track(openWorkspace(server, alice, ws.id));
    const wb = track(openWorkspace(server, bob, ws.id));
    await Promise.all([synced(wa), synced(wb)]);
    wb.setActiveFile('abc');
    await waitFor(() => [...wa.awareness.getStates().values()].some((s) => s.user?.id === bob.id && s.fileId === 'abc'));
  });

  it('workspace channel notifies members when the file tree changes', async () => {
    let changes = 0;
    const wb = track(openWorkspace(server, bob, ws.id, () => (changes += 1)));
    await synced(wb);
    await createFile(server.baseUrl, alice, ws.id, `tree-${Date.now()}.js`);
    await waitFor(() => changes > 0, { message: 'tree-changed notification' });
  });
});

describe('room authorization (Scenario F)', () => {
  it('rejects non-members, anonymous users, foreign origins and bad room names', async () => {
    const file = await createFile(server.baseUrl, alice, ws.id, 'secret.js');
    const url = `${server.wsUrl}/file/${file.id}`;
    expect(await tryUpgrade(url, { cookie: alice.cookie })).toBe(101);
    expect(await tryUpgrade(url, { cookie: bob.cookie })).toBe(101);
    expect(await tryUpgrade(url, { cookie: mallory.cookie })).toBe(403);
    expect(await tryUpgrade(url, {})).toBe(401);
    expect(await tryUpgrade(url, { cookie: 'ss_session=forged-token-value-that-is-long' })).toBe(401);
    expect(await tryUpgrade(url, { cookie: alice.cookie, origin: 'https://evil.example' })).toBe(403);
    expect(await tryUpgrade(`${server.wsUrl}/workspace/${ws.id}`, { cookie: mallory.cookie })).toBe(403);
    expect(await tryUpgrade(`${server.wsUrl}/file/../../etc`, { cookie: alice.cookie })).toBe(404);
    expect(await tryUpgrade(`${server.wsUrl}/file/not-an-id`, { cookie: alice.cookie })).toBe(404);
    expect(await tryUpgrade(`${server.wsUrl}/file/000000000000000000000000`, { cookie: alice.cookie })).toBe(403);
  });

  it('a non-member FileSession never receives content and reports no access', async () => {
    const file = await createFile(server.baseUrl, alice, ws.id, 'private.js');
    const a = track(openFile(server, alice, file.id));
    await synced(a);
    a.ytext.insert(0, 'TOP SECRET');
    const m = track(openFile(server, mallory, file.id));
    await waitFor(() => m.state.fatal, { message: 'fatal for mallory' });
    expect(m.state.fatal.code).toBe('access_denied');
    expect(text(m)).toBe('');
  });

  it('disconnects a member as soon as they are removed from the workspace', async () => {
    const dave = await registerUser(server.baseUrl, 'Dave');
    await verifyEmail(server, dave); // M4-T16: only verified accounts can be added (Q13)
    await addMember(server.baseUrl, alice, ws.id, dave.email);
    const file = await createFile(server.baseUrl, alice, ws.id, 'kick.js');
    const d = track(openFile(server, dave, file.id));
    await synced(d);
    await request(server.baseUrl, `/api/workspaces/${ws.id}/members/${dave.id}`, { method: 'DELETE', cookie: alice.cookie });
    await waitFor(() => d.state.fatal?.code === 'access_denied', { message: 'revoked' });
  });

  it('disconnects editors of a file when it is deleted', async () => {
    const file = await createFile(server.baseUrl, alice, ws.id, 'gone.js');
    const b = track(openFile(server, bob, file.id));
    await synced(b);
    await request(server.baseUrl, `/api/files/${file.id}`, { method: 'DELETE', cookie: alice.cookie });
    await waitFor(() => b.state.fatal?.code === 'file_deleted', { message: 'file deleted' });
    // Phase 2 (M2-T9): the file moves to the trash with its history kept for restore.
    const { ObjectId } = await import('mongodb');
    expect((await server.db.files.findOne({ _id: new ObjectId(file.id) })).state).toBe('trashed');
    expect(server.collab.rooms.has(`file:${file.id}`)).toBe(false);
  });

  it('ends realtime sessions on logout', async () => {
    const eve = await registerUser(server.baseUrl, 'Eve');
    await verifyEmail(server, eve); // M4-T16: only verified accounts can be added (Q13)
    await addMember(server.baseUrl, alice, ws.id, eve.email);
    const file = await createFile(server.baseUrl, alice, ws.id, 'logout.js');
    const e = track(openFile(server, eve, file.id));
    await synced(e);
    await request(server.baseUrl, '/api/auth/logout', { method: 'POST', cookie: eve.cookie, body: {} });
    await waitFor(() => e.state.fatal?.code === 'session_expired', { message: 'session ended' });
  });
});

describe('persistence', () => {
  it('"Saved" is only reported after MongoDB has the data', async () => {
    const file = await createFile(server.baseUrl, alice, ws.id, 'persist.js');
    const a = track(openFile(server, alice, file.id));
    await synced(a);
    await saved(a);
    a.ytext.insert(0, 'persist me');
    expect(a.getStatus().kind).toBe('saving');
    await saved(a);
    const { ObjectId } = await import('mongodb');
    const rows = await server.db.docUpdates.find({ fileId: new ObjectId(file.id) }).toArray();
    const restored = new Y.Doc();
    for (const r of rows) Y.applyUpdate(restored, toUint8(r.update));
    expect(restored.getText('content').toString()).toBe('persist me');
  });

  it('a deletion-only change is not reported saved until persisted', async () => {
    const file = await createFile(server.baseUrl, alice, ws.id, 'del.js');
    const a = track(openFile(server, alice, file.id));
    await synced(a);
    a.ytext.insert(0, 'abcdef');
    await saved(a);
    a.ytext.delete(0, 3);
    expect(a.getStatus().kind).toBe('saving');
    await saved(a);
  });

  it('documents survive a server restart and a crash right after "Saved"', async () => {
    const mongoUri = mongod.getUri();
    const s1 = await startServer(mongoUri, { dbName: 'restart-test' });
    const owner = await registerUser(s1.baseUrl, 'Owner');
    const w = await createWorkspace(s1.baseUrl, owner, 'Restart');
    const file = await createFile(s1.baseUrl, owner, w.id, 'restart.js');

    const c1 = openFile(s1, owner, file.id);
    await synced(c1);
    c1.ytext.insert(0, 'before graceful restart\n');
    // Wait until the server has applied the edit, then stop inside the
    // 250 ms write debounce: the graceful shutdown path must flush it.
    await waitFor(() => s1.collab.rooms.get(`file:${file.id}`)?.doc.getText('content').toString() === 'before graceful restart\n');
    c1.destroy();
    await s1.stop();

    const s2 = await startServer(mongoUri, { dbName: 'restart-test' });
    const c2 = openFile(s2, owner, file.id);
    await synced(c2);
    expect(text(c2)).toBe('before graceful restart\n');
    c2.ytext.insert(text(c2).length, 'before crash\n');
    await saved(c2); // the server has confirmed durability
    c2.destroy();
    await s2.crash(); // no flush, no cleanup

    const s3 = await startServer(mongoUri, { dbName: 'restart-test' });
    const c3 = openFile(s3, owner, file.id);
    await synced(c3);
    expect(text(c3)).toBe('before graceful restart\nbefore crash\n');
    c3.destroy();
    await s3.stop();
  }, 30000);

  it('a client reconnecting to a restarted server merges its offline edits', async () => {
    const mongoUri = mongod.getUri();
    const s1 = await startServer(mongoUri, { dbName: 'reconnect-test' });
    const owner = await registerUser(s1.baseUrl, 'Owner');
    const w = await createWorkspace(s1.baseUrl, owner, 'Reconnect');
    const file = await createFile(s1.baseUrl, owner, w.id, 'r.js');
    const c = openFile(s1, owner, file.id);
    await synced(c);
    c.ytext.insert(0, 'online\n');
    await saved(c);
    const port = new URL(s1.baseUrl).port;
    await s1.stop();
    await waitFor(() => !c.state.connected);
    c.ytext.insert(text(c).length, 'typed while server down\n');
    expect(c.getStatus().kind).toBe('reconnecting');

    // Restart on the same port; the provider reconnects by itself and
    // uploads the edit made while the server was down.
    const s2 = await startServer(mongoUri, { dbName: 'reconnect-test', port: Number(port) });
    await saved(c);
    expect(text(c)).toBe('online\ntyped while server down\n');
    c.destroy();
    const v = openFile(s2, owner, file.id);
    await synced(v);
    expect(text(v)).toBe('online\ntyped while server down\n');
    v.destroy();
    await s2.stop();
  }, 30000);

  it('concurrent first joins initialise a room once (no double-load)', async () => {
    const file = await createFile(server.baseUrl, alice, ws.id, 'race.js');
    const clients = [alice, bob, alice, bob, alice].map((u) => track(openFile(server, u, file.id)));
    await Promise.all(clients.map(synced));
    clients[0].ytext.insert(0, 'x');
    await waitFor(() => clients.every((c) => text(c) === 'x'));
    await saved(clients[0]);
    const { ObjectId } = await import('mongodb');
    const rows = await server.db.docUpdates.find({ fileId: new ObjectId(file.id) }).toArray();
    const restored = new Y.Doc();
    for (const r of rows) Y.applyUpdate(restored, toUint8(r.update));
    expect(restored.getText('content').toString()).toBe('x');
  });
});
