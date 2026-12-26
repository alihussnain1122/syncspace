import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { ObjectId } from 'mongodb';
import { createFile, createWorkspace, openFile, registerUser, request, startMongo, startServer, waitFor, verifyEmail } from '../helpers/harness.js';
import { CLOSE_ROLE_CHANGED } from '../../src/shared/protocol.js';

// M4-T4 with the real browser FileSession: role changes close sockets with 4405,
// a downgraded editor reconnects as a viewer, and edits the server never
// confirmed are frozen in the tab, never merged, never sent, never stored.

const METRICS_TOKEN = 'role-change-test-metrics-token';
let mongod;
let server;
let owner;
const sessions = [];

beforeAll(async () => {
  mongod = await startMongo();
  server = await startServer(mongod.getUri(), { dbName: 'role-change-test', configOverrides: { metricsToken: METRICS_TOKEN } });
  owner = await registerUser(server.baseUrl, 'Owner');
});

afterEach(() => {
  while (sessions.length) sessions.pop().destroy();
});

afterAll(async () => {
  await server?.stop();
  await mongod?.stop();
});

async function setup(role) {
  const ws = await createWorkspace(server.baseUrl, owner, `Roles ${Math.random()}`);
  const file = await createFile(server.baseUrl, owner, ws.id, 'main.js');
  const member = await registerUser(server.baseUrl, 'Member');
  await verifyEmail(server, member); // M4-T16: only verified accounts can be added (Q13)
  const res = await request(server.baseUrl, `/api/workspaces/${ws.id}/members`, { method: 'POST', cookie: owner.cookie, body: { email: member.email, role } });
  expect(res.status).toBe(201);
  return { ws, file, member };
}

/** A FileSession wired like IdeApp: a role change reloads the role over REST and applies it. */
function open(user, ws, fileId, role) {
  const roleLoads = [];
  const s = openFile(server, user, fileId, {
    onRoleChanged: async () => {
      const res = await request(server.baseUrl, `/api/workspaces/${ws.id}`, { cookie: user.cookie });
      roleLoads.push(res.json.workspace.role);
      s.setRole(res.json.workspace.role);
    },
  });
  s.setRole(role);
  s.roleLoads = roleLoads;
  const closes = [];
  s.provider.on('connection-close', (e) => e && closes.push(e.code));
  s.closes = closes;
  sessions.push(s);
  return s;
}

const synced = (s) => waitFor(() => s.state.synced && s.state.connected, { message: 'synced' });
const saved = (s) => waitFor(() => s.status.kind === 'saved', { message: 'saved' });
const patchRole = (ws, member, role) =>
  request(server.baseUrl, `/api/workspaces/${ws.id}/members/${member.id}`, { method: 'PATCH', cookie: owner.cookie, body: { role } });
const storedRows = (fileId) => server.db.docUpdates.countDocuments({ fileId: new ObjectId(fileId) });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Types through a tracked editor origin, as the Monaco binding does, so M3 undo records it. */
function editorTyping(s) {
  const origin = {};
  s.undo.attach({ origin, getSelections: () => null, setSelections() {}, onSelectionChange: () => () => {} });
  return (index, text) => s.doc.transact(() => s.ytext.insert(index, text), origin);
}

/** M3 undo and redo must do nothing while read-only (viewer or frozen). */
function expectUndoBlocked(s) {
  const text = s.ytext.toString();
  expect(s.undo.canUndo()).toBe(false);
  expect(s.undo.undo()).toBe(false);
  expect(s.undo.redo()).toBe(false);
  expect(s.ytext.toString()).toBe(text);
}

async function viewerRejections() {
  const res = await fetch(`${server.baseUrl}/api/metrics`, { headers: { authorization: `Bearer ${METRICS_TOKEN}` } });
  const m = /updates_rejected_total\{reason="viewer"\} (\d+)/.exec(await res.text());
  return m ? Number(m[1]) : 0;
}

/** What MongoDB holds for the file, read through a fresh session. */
async function storedText(ws, fileId) {
  const s = open(owner, ws, fileId, 'owner');
  await synced(s);
  return s.ytext.toString();
}

describe('role changes (M4-T4)', () => {
  it('a downgrade with nothing unsaved closes with 4405 within 2 s and reconnects as a viewer whose edits are refused', async () => {
    const { ws, file, member } = await setup('editor');
    const ed = open(member, ws, file.id, 'editor');
    const own = open(owner, ws, file.id, 'owner');
    await Promise.all([synced(ed), synced(own)]);
    const type = editorTyping(ed);
    type(0, 'typed as editor\n');
    await saved(ed);
    expect(ed.isReadOnly()).toBe(false);
    expect(ed.undo.canUndo()).toBe(true);

    const t0 = Date.now();
    expect((await patchRole(ws, member, 'viewer')).status).toBe(200);
    await waitFor(() => ed.closes.includes(CLOSE_ROLE_CHANGED), { timeout: 2000, message: '4405' });
    expect(Date.now() - t0).toBeLessThan(2000);
    // The owner's socket was not touched.
    expect(own.closes).toEqual([]);
    expect(ed.state.frozen).toBeNull();
    await waitFor(() => ed.roleLoads.includes('viewer') && ed.state.viewer, { message: 'role reloaded' });
    expect(ed.isReadOnly()).toBe(true);
    expectUndoBlocked(ed);
    // Reconnected by itself, now as a viewer: still receives the owner's edits.
    await synced(ed);
    own.ytext.insert(own.ytext.length, 'owner after downgrade\n');
    await waitFor(() => ed.ytext.toString().includes('owner after downgrade'), { message: 'owner edit reaches viewer' });

    await saved(own);

    // An edit pushed past the read-only editor is dropped by the server.
    const rows = await storedRows(file.id);
    const before = await viewerRejections();
    ed.ytext.insert(0, 'VIEWER-WRITE ');
    await waitFor(async () => (await viewerRejections()) > before, { timeout: 2000, message: 'viewer rejection counted' });
    await sleep(1000);
    expect(own.ytext.toString()).not.toContain('VIEWER-WRITE');
    expect(await storedRows(file.id)).toBe(rows);
    expect(await storedText(ws, file.id)).toBe('typed as editor\nowner after downgrade\n');
  });

  it('a downgrade with unconfirmed edits freezes them: kept in the tab, never merged, sent, stored or shown as Saved', async () => {
    const { ws, file, member } = await setup('editor');
    const ed = open(member, ws, file.id, 'editor');
    const own = open(owner, ws, file.id, 'owner');
    await Promise.all([synced(ed), synced(own)]);
    const type = editorTyping(ed);
    type(0, 'base\n');
    await saved(ed);

    // Edits in flight when the role changes: the network drops them.
    const realSend = ed.provider.ws.send.bind(ed.provider.ws);
    ed.provider.ws.send = () => {};
    type(ed.ytext.length, 'FROZEN-EDIT\n');
    ed.provider.ws.send = realSend;

    expect((await patchRole(ws, member, 'viewer')).status).toBe(200);
    await waitFor(() => ed.state.frozen === 'role', { timeout: 2000, message: 'frozen' });
    expect(ed.isReadOnly()).toBe(true);
    expect(ed.status.kind).toBe('error');
    expect(ed.status.label).toBe('Not saved — you are now a viewer');
    expect(ed.localText()).toBe('base\nFROZEN-EDIT\n');
    expectUndoBlocked(ed);
    await waitFor(() => ed.state.viewer, { message: 'role reloaded' });

    // Frozen: remote edits no longer merge in, and the tab does not reconnect.
    own.ytext.insert(0, 'owner-later\n');
    await saved(own);
    await sleep(1000);
    expect(ed.provider.shouldConnect).toBe(false);
    expect(ed.state.connected).toBe(false);
    expect(ed.localText()).toBe('base\nFROZEN-EDIT\n');
    expect(ed.status.label).toBe('Not saved — you are now a viewer');
    expect(await storedText(ws, file.id)).toBe('owner-later\nbase\n');
  });

  it('downgraded while offline: on reconnect the role is reloaded and the unconfirmed edits freeze instead of hanging on "Saving"', async () => {
    const { ws, file, member } = await setup('editor');
    const ed = open(member, ws, file.id, 'editor');
    await synced(ed);
    ed.ytext.insert(0, 'online\n');
    await saved(ed);

    ed.provider.disconnect();
    await waitFor(() => !ed.state.connected, { message: 'offline' });
    ed.ytext.insert(ed.ytext.length, 'OFFLINE-EDIT\n');
    expect((await patchRole(ws, member, 'viewer')).status).toBe(200);
    expect(ed.closes).not.toContain(CLOSE_ROLE_CHANGED);

    const rows = await storedRows(file.id);
    ed.provider.connect();
    await waitFor(() => ed.state.frozen === 'role', { message: 'frozen after reconnect' });
    expect(ed.roleLoads).toEqual(['viewer']);
    expect(ed.isReadOnly()).toBe(true);
    expect(ed.localText()).toBe('online\nOFFLINE-EDIT\n');
    await sleep(1000);
    expect(await storedRows(file.id)).toBe(rows);
    expect(await storedText(ws, file.id)).toBe('online\n');
  });

  it("an upgrade never freezes a viewer, even with other people's edits still being saved", async () => {
    const { ws, file, member } = await setup('viewer');
    const vw = open(member, ws, file.id, 'viewer');
    const own = open(owner, ws, file.id, 'owner');
    await Promise.all([synced(vw), synced(own)]);
    expect(vw.isReadOnly()).toBe(true);
    own.ytext.insert(0, 'owner typing\n');
    await waitFor(() => vw.ytext.length > 0, { message: 'viewer receives' });

    expect((await patchRole(ws, member, 'editor')).status).toBe(200);
    await waitFor(() => vw.closes.includes(CLOSE_ROLE_CHANGED), { timeout: 2000, message: '4405' });
    await waitFor(() => vw.roleLoads.includes('editor') && !vw.state.viewer, { message: 'role reloaded' });
    expect(vw.state.frozen).toBeNull();
    await synced(vw);
    expect(vw.isReadOnly()).toBe(false);
    vw.ytext.insert(vw.ytext.length, 'now an editor\n');
    await saved(vw);
    expect(await storedText(ws, file.id)).toBe('owner typing\nnow an editor\n');
  });
});
