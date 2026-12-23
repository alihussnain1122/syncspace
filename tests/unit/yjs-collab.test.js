import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';

// Pure CRDT behaviour the collaboration layer relies on. Each replica is an
// independent Y.Doc (as in two browsers); updates are exchanged explicitly.

function replica() {
  const doc = new Y.Doc();
  return { doc, text: doc.getText('content') };
}

/** Wires replicas so every local update is delivered to the others (like the server relay). */
function connect(...replicas) {
  for (const a of replicas) {
    a.doc.on('update', (update, origin) => {
      if (origin === 'remote') return;
      for (const b of replicas) if (b !== a) Y.applyUpdate(b.doc, update, 'remote');
    });
  }
}

function syncFull(a, b) {
  Y.applyUpdate(b.doc, Y.encodeStateAsUpdate(a.doc, Y.encodeStateVector(b.doc)), 'remote');
  Y.applyUpdate(a.doc, Y.encodeStateAsUpdate(b.doc, Y.encodeStateVector(a.doc)), 'remote');
}

describe('Yjs replicas', () => {
  it('propagates edits from one replica to another (scenario A/B)', () => {
    const alice = replica();
    const bob = replica();
    connect(alice, bob);
    alice.text.insert(0, 'const a = 1;\n');
    expect(bob.text.toString()).toBe('const a = 1;\n');
    bob.text.insert(bob.text.length, 'const b = 2;\n');
    expect(alice.text.toString()).toBe('const a = 1;\nconst b = 2;\n');
  });

  it('a late joiner receives the full existing state', () => {
    const alice = replica();
    alice.text.insert(0, 'hello world');
    const bob = replica();
    syncFull(alice, bob);
    expect(bob.text.toString()).toBe('hello world');
  });

  it('keeps simultaneous edits at different positions (scenario C)', () => {
    const alice = replica();
    const bob = replica();
    alice.text.insert(0, 'line1\nline2\nline3\n');
    syncFull(alice, bob);
    // Concurrent: neither sees the other's edit before both are made.
    alice.text.insert(0, '// top\n');
    bob.text.insert(bob.text.length, '// bottom\n');
    syncFull(alice, bob);
    const expected = '// top\nline1\nline2\nline3\n// bottom\n';
    expect(alice.text.toString()).toBe(expected);
    expect(bob.text.toString()).toBe(expected);
  });

  it('converges on concurrent inserts at the same position without losing text (scenario D)', () => {
    const alice = replica();
    const bob = replica();
    alice.text.insert(0, 'ab');
    syncFull(alice, bob);
    alice.text.insert(1, 'ALICE');
    bob.text.insert(1, 'BOB');
    syncFull(alice, bob);
    const a = alice.text.toString();
    expect(a).toBe(bob.text.toString());
    expect(a).toContain('ALICE');
    expect(a).toContain('BOB');
    expect(a.startsWith('a') && a.endsWith('b')).toBe(true);
    expect(a.length).toBe(2 + 5 + 3);
  });

  it('converges regardless of delivery order (3 replicas, interleaved)', () => {
    const r = [replica(), replica(), replica()];
    r[0].text.insert(0, 'base');
    for (const x of r.slice(1)) syncFull(r[0], x);
    const updates = [];
    r.forEach((x) => x.doc.on('update', (u, origin) => origin !== 'remote' && updates.push(u)));
    r[0].text.insert(2, 'X');
    r[1].text.delete(0, 1);
    r[2].text.insert(4, 'Z');
    // Deliver every update to every replica in reverse order.
    for (const x of r) for (const u of [...updates].reverse()) Y.applyUpdate(x.doc, u, 'remote');
    const s = r[0].text.toString();
    expect(r[1].text.toString()).toBe(s);
    expect(r[2].text.toString()).toBe(s);
    expect(s).toBe('aXseZ');
  });

  it('applies duplicate update delivery idempotently', () => {
    const alice = replica();
    const bob = replica();
    const updates = [];
    alice.doc.on('update', (u) => updates.push(u));
    alice.text.insert(0, 'hello');
    alice.text.delete(0, 1);
    alice.text.insert(4, '!');
    for (let i = 0; i < 3; i++) for (const u of updates) Y.applyUpdate(bob.doc, u);
    Y.applyUpdate(bob.doc, Y.encodeStateAsUpdate(alice.doc));
    Y.applyUpdate(bob.doc, Y.mergeUpdates(updates));
    expect(bob.text.toString()).toBe('ello!');
    expect(bob.text.toString()).toBe(alice.text.toString());
  });

  it('reconnecting replica exchanges missing updates in both directions (scenario E)', () => {
    const alice = replica();
    const bob = replica();
    alice.text.insert(0, 'shared\n');
    syncFull(alice, bob);
    // Alice goes offline; both keep editing.
    bob.text.insert(bob.text.length, 'bob while alice offline\n');
    alice.text.insert(0, 'alice offline edit\n');
    // Reconnect: state-vector based diff in both directions.
    syncFull(alice, bob);
    expect(alice.text.toString()).toBe(bob.text.toString());
    expect(alice.text.toString()).toContain('bob while alice offline');
    expect(alice.text.toString()).toContain('alice offline edit');
  });

  it('merged (compacted) updates restore the same document', () => {
    const alice = replica();
    const updates = [];
    alice.doc.on('update', (u) => updates.push(u));
    for (let i = 0; i < 50; i++) alice.text.insert(alice.text.length, `${i},`);
    alice.text.delete(0, 10);
    const restored = replica();
    Y.applyUpdate(restored.doc, Y.mergeUpdates(updates));
    expect(restored.text.toString()).toBe(alice.text.toString());
  });
});
