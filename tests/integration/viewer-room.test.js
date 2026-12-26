import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { ObjectId } from 'mongodb';
import WebSocket from 'ws';
import * as Y from 'yjs';
import * as encoding from 'lib0/encoding';
import * as decoding from 'lib0/decoding';
import * as syncProtocol from 'y-protocols/sync';
import * as awarenessProtocol from 'y-protocols/awareness';
import { createFile, createWorkspace, openFile, ORIGIN, registerUser, request, startMongo, startServer, waitFor, verifyEmail } from '../helpers/harness.js';
import { CLOSE_ROLE_CHANGED, MESSAGE_AWARENESS, MESSAGE_SYNC } from '../../src/shared/protocol.js';

// M4-T3: the viewer allow-list in Room, with hand-written protocol messages
// over a raw WebSocket (no client library deciding what to send). The same
// script run as an editor is the negative control: there the write lands.

const METRICS_TOKEN = 'viewer-room-test-metrics-token';
let mongod;
let server;
let owner;
const open = [];

beforeAll(async () => {
  mongod = await startMongo();
  server = await startServer(mongod.getUri(), { dbName: 'viewer-room-test', configOverrides: { metricsToken: METRICS_TOKEN } });
  owner = await registerUser(server.baseUrl, 'Owner');
});

afterEach(() => {
  while (open.length) open.pop().destroy();
});

afterAll(async () => {
  await server?.stop();
  await mongod?.stop();
});

async function memberWithRole(ws, role) {
  const u = await registerUser(server.baseUrl, role);
  await verifyEmail(server, u); // M4-T16: only verified accounts can be added (Q13)
  const res = await request(server.baseUrl, `/api/workspaces/${ws.id}/members`, { method: 'POST', cookie: owner.cookie, body: { email: u.email, role } });
  expect(res.status).toBe(201);
  return u;
}

async function viewerRejections() {
  const res = await fetch(`${server.baseUrl}/api/metrics`, { headers: { authorization: `Bearer ${METRICS_TOKEN}` } });
  const m = /updates_rejected_total\{reason="viewer"\} (\d+)/.exec(await res.text());
  return m ? Number(m[1]) : 0;
}

const storedRows = (fileId) => server.db.docUpdates.countDocuments({ fileId: new ObjectId(fileId) });

/** A raw socket that records what it receives and when it closes. */
function rawSocket(user, fileId) {
  const ws = new WebSocket(`${server.wsUrl}/file/${fileId}`, { headers: { cookie: user.cookie, origin: ORIGIN } });
  ws.binaryType = 'arraybuffer';
  const doc = new Y.Doc();
  const state = { ws, doc, closed: null, messages: 0 };
  ws.on('message', (data) => {
    state.messages += 1;
    const dec = decoding.createDecoder(new Uint8Array(data));
    if (decoding.readVarUint(dec) === MESSAGE_SYNC) {
      const enc = encoding.createEncoder();
      encoding.writeVarUint(enc, MESSAGE_SYNC);
      // Apply what the server sends (step 2 / updates) to our copy; ignore step 1.
      syncProtocol.readSyncMessage(dec, enc, doc, 'server');
    }
  });
  ws.on('close', (code) => {
    state.closed = code;
  });
  state.opened = new Promise((resolve, reject) => {
    ws.once('open', resolve);
    ws.once('unexpected-response', (_, res) => reject(new Error(`upgrade ${res.statusCode}`)));
  });
  state.send = (bytes) => ws.send(bytes);
  state.destroy = () => ws.close();
  open.push(state);
  return state;
}

function updateMessage(text) {
  const d = new Y.Doc();
  d.getText('content').insert(0, text);
  const enc = encoding.createEncoder();
  encoding.writeVarUint(enc, MESSAGE_SYNC);
  syncProtocol.writeUpdate(enc, Y.encodeStateAsUpdate(d));
  return encoding.toUint8Array(enc);
}

function step2Message(text) {
  const d = new Y.Doc();
  d.getText('content').insert(0, text);
  const enc = encoding.createEncoder();
  encoding.writeVarUint(enc, MESSAGE_SYNC);
  syncProtocol.writeSyncStep2(enc, d);
  return encoding.toUint8Array(enc);
}

function awarenessMessage(clientDoc, name) {
  const aw = new awarenessProtocol.Awareness(clientDoc);
  aw.setLocalState({ user: { id: 'spoofed', name }, selection: { anchor: 1, head: 1 } });
  const enc = encoding.createEncoder();
  encoding.writeVarUint(enc, MESSAGE_AWARENESS);
  encoding.writeVarUint8Array(enc, awarenessProtocol.encodeAwarenessUpdate(aw, [clientDoc.clientID]));
  aw.destroy();
  return encoding.toUint8Array(enc);
}

describe('viewer allow-list in Room (M4-T3)', () => {
  for (const role of ['viewer', 'editor']) {
    it(`${role}: ${role === 'viewer' ? 'updates are dropped and counted; still connected; cursor broadcast' : 'negative control: the same messages are applied and stored'}`, async () => {
      const ws = await createWorkspace(server.baseUrl, owner, `WS ${role}`);
      const file = await createFile(server.baseUrl, owner, ws.id, `${role}.js`);
      const u = await memberWithRole(ws, role);

      // The owner's real client, to observe what everyone else sees.
      const watcher = openFile(server, owner, file.id);
      open.push(watcher);
      await waitFor(() => watcher.state.synced, { message: 'watcher synced' });

      const before = await viewerRejections();
      const rowsBefore = await storedRows(file.id);
      const sock = rawSocket(u, file.id);
      await sock.opened;
      await waitFor(() => sock.messages > 0, { message: 'server sync step 1' });

      sock.send(updateMessage(`${role}-update`));
      sock.send(step2Message(`${role}-step2`));
      sock.send(awarenessMessage(sock.doc, `${role} cursor`));

      // Awareness is allowed for both roles, with the server-asserted identity.
      await waitFor(
        () => [...watcher.awareness.getStates().values()].some((s) => s.user?.id === u.id && s.selection),
        { message: 'cursor broadcast to other members' },
      );
      expect([...watcher.awareness.getStates().values()].some((s) => s.user?.id === 'spoofed')).toBe(false);

      // An unknown message type is ignored for both roles and does not drop the connection.
      sock.send(Uint8Array.of(120, 1, 2, 3));

      if (role === 'editor') {
        await waitFor(() => watcher.ytext.toString().includes('editor-update') && watcher.ytext.toString().includes('editor-step2'), { message: 'editor write applied' });
        await waitFor(async () => (await storedRows(file.id)) > rowsBefore, { message: 'stored', timeout: 8000 });
        expect(await viewerRejections()).toBe(before);
      } else {
        await waitFor(async () => (await viewerRejections()) >= before + 2, { message: 'both writes counted' });
        // Give persistence well over its flush delay: nothing may reach MongoDB.
        await new Promise((r) => setTimeout(r, 1200));
        expect(watcher.ytext.toString()).toBe('');
        expect(await storedRows(file.id)).toBe(rowsBefore);
        // Still connected, and still receives other members' edits (read access).
        expect(sock.closed).toBe(null);
        expect(sock.ws.readyState).toBe(WebSocket.OPEN);
        watcher.ytext.insert(0, 'owner-edit');
        await waitFor(() => sock.doc.getText('content').toString() === 'owner-edit', { message: 'viewer receives edits' });
        expect(await viewerRejections()).toBe(before + 2);
      }
      expect(sock.closed).toBe(null);
    });
  }

  it("a role change closes that user's sockets with 4405; the reconnect has the new role", async () => {
    const ws = await createWorkspace(server.baseUrl, owner, 'Role change');
    const file = await createFile(server.baseUrl, owner, ws.id, 'role.js');
    const u = await memberWithRole(ws, 'editor');
    const other = await memberWithRole(ws, 'editor');
    const sock = rawSocket(u, file.id);
    const otherSock = rawSocket(other, file.id);
    await Promise.all([sock.opened, otherSock.opened]);

    const res = await request(server.baseUrl, `/api/workspaces/${ws.id}/members/${u.id}`, { method: 'PATCH', cookie: owner.cookie, body: { role: 'viewer' } });
    expect(res.status).toBe(200);
    await waitFor(() => sock.closed !== null, { message: 'socket closed' });
    expect(sock.closed).toBe(CLOSE_ROLE_CHANGED);
    expect(otherSock.closed).toBe(null); // only the affected user

    const before = await viewerRejections();
    const again = rawSocket(u, file.id);
    await again.opened;
    again.send(updateMessage('after-downgrade'));
    await waitFor(async () => (await viewerRejections()) === before + 1, { message: 'reconnected as viewer' });
  });
});
