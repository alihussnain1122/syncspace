import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { ObjectId } from 'mongodb';
import { addMember, createFile, createWorkspace, openFile, registerUser, startMongo, startServer, waitFor, verifyEmail } from '../helpers/harness.js';
import { toUint8 } from '../../server/collab/persistence.js';
import { auditFileSizes, m005FileSizeAudit } from '../../server/migrations/m005-file-size-audit.js';

// M2-T3 (pre-apply size limits, 4413, read-only client) and M2-T5 (audit of
// existing over-limit files) against the real server, MongoDB replica set and
// the browser FileSession.

const MAX_CHARS = 1000;
const MAX_STATE = 64 * 1024;

let mongod;
let server;
let alice;
let bob;
let ws;
const sessions = [];
const track = (s) => (sessions.push(s), s);
const synced = (s) => waitFor(() => s.state.synced, { message: 'sync' });
const saved = (s) => waitFor(() => s.getStatus().kind === 'saved', { message: `saved (was ${s.getStatus().kind})`, timeout: 8000 });

async function storedText(fileId) {
  const rows = await server.db.docUpdates.find({ fileId: new ObjectId(fileId) }).toArray();
  const doc = new Y.Doc();
  for (const r of rows) Y.applyUpdate(doc, toUint8(r.update));
  return doc.getText('content').toString();
}

beforeAll(async () => {
  mongod = await startMongo();
  server = await startServer(mongod.getUri(), {
    dbName: 'size-limits-test',
    configOverrides: { maxFileTextChars: MAX_CHARS, maxFileStateBytes: MAX_STATE },
  });
  alice = await registerUser(server.baseUrl, 'Alice');
  bob = await registerUser(server.baseUrl, 'Bob');
  await verifyEmail(server, bob); // M4-T16: only verified accounts can be added (Q13)
  ws = await createWorkspace(server.baseUrl, alice, 'Limits');
  await addMember(server.baseUrl, alice, ws.id, bob.email);
});

afterEach(() => {
  while (sessions.length) sessions.pop().destroy();
});

afterAll(async () => {
  await server?.stop();
  await mongod?.stop();
});

describe('size limits (M2-T3)', () => {
  it('refuses growth past the text limit: last valid state kept and persisted, other clients unaffected, client read-only "too large"', async () => {
    const file = await createFile(server.baseUrl, alice, ws.id, 'big.txt');
    const a = track(openFile(server, alice, file.id));
    const b = track(openFile(server, bob, file.id));
    await Promise.all([synced(a), synced(b)]);

    a.ytext.insert(0, 'a'.repeat(500));
    await saved(a);
    a.ytext.insert(500, 'b'.repeat(400)); // 900 characters: 90% of the limit
    await saved(a);
    await waitFor(() => b.ytext.length === 900, { message: 'bob receives 900 chars' });
    // Both clients are warned at 90%, and nothing is blocked yet.
    await waitFor(() => a.state.sizeStatus === 'near' && b.state.sizeStatus === 'near', { message: 'near warning' });
    expect(b.getStatus().warning).toBe('near');
    expect(b.getStatus().kind).toBe('saved');

    // 900 + ~220 bytes > 1000: refused before it is applied.
    a.ytext.insert(900, 'c'.repeat(200));
    await waitFor(() => a.state.tooLarge, { message: 'alice too large' });
    const status = a.getStatus();
    expect(status.kind).toBe('error');
    expect(status.label).toBe('Too large — not saved');
    expect(status.detail).toMatch(/size limit.*not saved/);
    expect(a.state.connected).toBe(false);
    // Alice's tab keeps the refused text locally, never marked saved.
    expect(a.ytext.length).toBe(1100);
    await new Promise((r) => setTimeout(r, 600)); // longer than the client's reconnect back-off start
    expect(a.state.connected).toBe(false);
    expect(a.getStatus().kind).toBe('error');

    // The server and the database keep the last valid state.
    const room = server.collab.rooms.get(`file:${file.id}`);
    expect(room.doc.getText('content').length).toBe(900);
    expect(await storedText(file.id)).toBe('a'.repeat(500) + 'b'.repeat(400));

    // Bob is still connected, still editing, and the room still persists.
    expect(b.state.connected).toBe(true);
    b.ytext.delete(0, 100);
    b.ytext.insert(0, 'B');
    await saved(b);
    expect(await storedText(file.id)).toBe('B' + 'a'.repeat(400) + 'b'.repeat(400));
    await waitFor(() => b.state.sizeStatus === 'ok', { message: 'warning cleared below 90%' });
    expect(b.getStatus().warning).toBeUndefined();
  });

  it('refuses growth past the state limit (bytes), using the exact size before refusing', async () => {
    const s2 = await startServer(mongod.getUri(), {
      dbName: 'size-limits-state',
      configOverrides: { maxFileTextChars: 1_000_000, maxFileStateBytes: 4096 },
    });
    try {
      const owner = await registerUser(s2.baseUrl, 'Owner');
      const w = await createWorkspace(s2.baseUrl, owner, 'State');
      const file = await createFile(s2.baseUrl, owner, w.id, 'state.txt');
      const a = track(openFile(s2, owner, file.id));
      await synced(a);
      a.ytext.insert(0, 'q'.repeat(3000));
      await saved(a);
      a.ytext.insert(0, 'r'.repeat(2000));
      await waitFor(() => a.state.tooLarge, { message: 'refused by state limit' });
      const room = s2.collab.rooms.get(`file:${file.id}`);
      expect(room.doc.getText('content').length).toBe(3000);
      expect(room.stateBytesEstimate).toBe(Y.encodeStateAsUpdate(room.doc).byteLength); // refreshed to exact
      const metrics = s2.metrics.registry.render();
      expect(metrics).toMatch(/updates_rejected_total\{reason="too_large"\} 1/);
    } finally {
      await s2.stop();
    }
  });
});

describe('existing over-limit files (M2-T5)', () => {
  async function seedPhase1File(name, content) {
    // Phase 1 had no limits: write the history directly, as Phase 1 code would have.
    const file = await createFile(server.baseUrl, alice, ws.id, name);
    const doc = new Y.Doc();
    doc.getText('content').insert(0, content);
    const update = Y.encodeStateAsUpdate(doc);
    await server.db.docUpdates.insertOne({ fileId: new ObjectId(file.id), update: Buffer.from(update), size: update.byteLength, createdAt: new Date() });
    return file;
  }

  it('the audit flags over-limit files without touching content, and re-running is a no-op', async () => {
    const big = await seedPhase1File('phase1-big.txt', 'P'.repeat(1500));
    const small = await seedPhase1File('phase1-small.txt', 'small');
    const config = { maxFileTextChars: MAX_CHARS, maxFileStateBytes: MAX_STATE };
    const rowsBefore = await server.db.docUpdates.find({}).sort({ _id: 1 }).toArray();

    const first = await auditFileSizes(server.db, { config });
    expect(first.overLimit.map((f) => f.fileId)).toContain(big.id);
    expect(first.overLimit.map((f) => f.fileId)).not.toContain(small.id);
    expect((await server.db.files.findOne({ _id: new ObjectId(big.id) })).overLimit).toBe(true);
    expect((await server.db.files.findOne({ _id: new ObjectId(small.id) })).overLimit).toBeUndefined();
    expect(await m005FileSizeAudit.verify(server.db)).toBe(true);

    const second = await auditFileSizes(server.db, { config });
    expect(second.overLimit).toEqual(first.overLimit);
    // Never truncated: every history row is byte-for-byte unchanged.
    const rowsAfter = await server.db.docUpdates.find({}).sort({ _id: 1 }).toArray();
    expect(rowsAfter.length).toBe(rowsBefore.length);
    expect(rowsAfter.map((r) => [String(r._id), Buffer.from(toUint8(r.update)).toString('base64')])).toEqual(
      rowsBefore.map((r) => [String(r._id), Buffer.from(toUint8(r.update)).toString('base64')]),
    );
    expect(await storedText(big.id)).toBe('P'.repeat(1500));
  });

  it('an over-limit Phase 1 file loads and stays readable, accepts deletions, and refuses growth', async () => {
    const file = await seedPhase1File('phase1-open.txt', 'Q'.repeat(1500));
    const a = track(openFile(server, alice, file.id));
    await synced(a);
    expect(a.ytext.toString()).toBe('Q'.repeat(1500));
    await waitFor(() => a.state.sizeStatus === 'over', { message: 'over-limit status' });
    expect(a.getStatus().warning).toBe('over');

    a.ytext.delete(0, 200); // deletions are accepted and persisted
    await saved(a);
    expect(await storedText(file.id)).toBe('Q'.repeat(1300));
    expect(a.state.tooLarge).toBe(false);

    a.ytext.insert(0, 'more'); // growth is refused
    await waitFor(() => a.state.tooLarge, { message: 'growth refused' });
    expect(await storedText(file.id)).toBe('Q'.repeat(1300));
  });
});
