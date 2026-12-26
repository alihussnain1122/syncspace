import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { addMember, createFile, createWorkspace, openFile, registerUser, startMongo, startServer, waitFor, verifyEmail } from '../helpers/harness.js';

// M3-T6: undo history across the tab lifecycle, with the real server, real
// MongoDB and the browser's FileSession class. A tab switch is the editor
// binding detaching and a new one attaching (MonacoHost); closing a tab
// destroys the session (useFileSessions); reopening creates a new one.

let mongod;
let server;
let alice;
let bob;
let ws;
const sessions = [];
const track = (s) => (sessions.push(s), s);
const text = (s) => s.ytext.toString();
const synced = (s) => waitFor(() => s.state.synced, { message: 'sync' });

/** Stands in for MonacoHost's binding: its edits are transactions with this origin. */
function editorFor(session) {
  const origin = { name: 'binding' };
  const adapter = { origin, getSelections: () => null, setSelections() {}, onSelectionChange: () => () => {} };
  const detach = session.undo.attach(adapter);
  const insert = (index, str) => session.doc.transact(() => session.ytext.insert(index, str), origin);
  return { detach, insert };
}

beforeAll(async () => {
  mongod = await startMongo();
  server = await startServer(mongod.getUri(), { dbName: 'undo-lifecycle-test' });
  alice = await registerUser(server.baseUrl, 'Alice');
  bob = await registerUser(server.baseUrl, 'Bob');
  await verifyEmail(server, bob); // M4-T16: only verified accounts can be added (Q13)
  ws = await createWorkspace(server.baseUrl, alice, 'Undo');
  await addMember(server.baseUrl, alice, ws.id, bob.email);
});

afterEach(() => {
  while (sessions.length) sessions.pop().destroy();
});

afterAll(async () => {
  await server?.stop();
  await mongod?.stop();
});

describe('undo across the tab lifecycle (M3-T6)', () => {
  it('history survives a tab switch, and undo/redo leave the other user\'s text intact', async () => {
    const file = await createFile(server.baseUrl, alice, ws.id, 'switch.js');
    const a = track(openFile(server, alice, file.id));
    const b = track(openFile(server, bob, file.id));
    await Promise.all([synced(a), synced(b)]);

    let editor = editorFor(a);
    editor.insert(0, 'alice();\n');
    await waitFor(() => text(b) === 'alice();\n', { message: 'bob receives alice' });
    b.ytext.insert(b.ytext.length, 'bob();\n');
    await waitFor(() => text(a) === 'alice();\nbob();\n', { message: 'alice receives bob' });

    // Switch to another tab and back: the binding is replaced, history is kept.
    editor.detach();
    expect(a.undo.canUndo()).toBe(true);
    editor = editorFor(a);

    expect(a.undo.undo()).toBe(true);
    await waitFor(() => text(a) === 'bob();\n' && text(b) === 'bob();\n', { message: 'undo converges' });
    expect(a.undo.redo()).toBe(true);
    await waitFor(() => text(a) === 'alice();\nbob();\n' && text(b) === text(a), { message: 'redo converges' });
    editor.detach();
  });

  it('closing the tab clears its history; reopening starts empty and keeps everyone\'s text', async () => {
    const file = await createFile(server.baseUrl, alice, ws.id, 'reopen.js');
    const a = openFile(server, alice, file.id);
    const b = track(openFile(server, bob, file.id));
    await Promise.all([synced(a), synced(b)]);

    const editor = editorFor(a);
    editor.insert(0, 'alice();\n');
    b.ytext.insert(0, 'bob();\n');
    await waitFor(() => text(a) === text(b) && text(a).includes('alice') && text(a).includes('bob'), { message: 'converged' });
    const before = text(b);
    const manager = a.undo.manager;
    expect(manager.undoStack.length).toBeGreaterThan(0);

    // Close the tab.
    editor.detach();
    a.destroy();
    expect(manager.undoStack).toHaveLength(0);
    expect(manager.redoStack).toHaveLength(0);
    expect(a.undo.undo()).toBe(false);
    expect(a.undo.attach({ origin: {} })).toBeTypeOf('function'); // a no-op on a destroyed session
    expect(manager.trackedOrigins.size).toBe(0);

    // Reopen the same file: new session, empty local history, nobody's text lost.
    const again = track(openFile(server, alice, file.id));
    await synced(again);
    await waitFor(() => text(again) === before, { message: 'reopened text' });
    editorFor(again);
    expect(again.undo.manager.undoStack).toHaveLength(0);
    expect(again.undo.canUndo()).toBe(false);
    expect(again.undo.undo()).toBe(false);
    expect(text(again)).toBe(before);
    expect(text(b)).toBe(before);
  });
});
