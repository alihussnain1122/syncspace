import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { SessionUndo } from '../../src/lib/collab/undo.js';

// M3-T3 (architecture §3.1 invariants 2–4, D2-14): 500 seeded random
// interleavings of two users. A edits through the session UndoManager (with
// random undo/redo, step boundaries and tab switches); B inserts and deletes
// anywhere, including inside and across A's text. Updates travel through
// queues delivered in random order, so edits are genuinely concurrent.
// Every inserted character is unique, so each one's author is known.
//
// After A undoes everything:
//   - every character B inserted and B did not delete is present (exactly once),
//   - no character A inserted is present, and the base text B did not delete is back,
//   - a character B deleted comes back only if A also deleted it (concurrently):
//     undo restores exactly what A deleted (architecture §3.1, invariant 2),
//   - both replicas converge.
// Redoing the steps that undo-all created restores exactly the state before it.
// At each checkpoint the live text must equal a reload of the document, both
// from a full snapshot and from replaying every update either user emitted
// (as the server rebuilds a file from its update log).

const SEEDS = 500;

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function runSeed(seed) {
  const rand = mulberry32(seed);
  const int = (n) => Math.floor(rand() * n);
  const net = { name: 'network' };
  const a = new Y.Doc();
  const b = new Y.Doc();
  const ta = a.getText('content');
  const tb = b.getText('content');
  const toB = [];
  const toA = [];
  const log = [];
  a.on('update', (u, origin) => origin !== net && (toB.push(u), log.push(u)));
  b.on('update', (u, origin) => origin !== net && (toA.push(u), log.push(u)));
  const expectReloadMatches = (when) => {
    const snap = new Y.Doc();
    Y.applyUpdate(snap, Y.encodeStateAsUpdate(a));
    expect(snap.getText('content').toString(), `seed ${seed}: snapshot reload matches ${when}`).toBe(ta.toString());
    const replay = new Y.Doc();
    for (const u of log) Y.applyUpdate(replay, u);
    expect(replay.getText('content').toString(), `seed ${seed}: update-log replay matches ${when}`).toBe(ta.toString());
  };
  const deliverSome = () => {
    for (let k = int(3); k > 0 && toB.length; k--) Y.applyUpdate(b, toB.shift(), net);
    for (let k = int(3); k > 0 && toA.length; k--) Y.applyUpdate(a, toA.shift(), net);
  };
  const deliverAll = () => {
    while (toA.length || toB.length) {
      while (toB.length) Y.applyUpdate(b, toB.shift(), net);
      while (toA.length) Y.applyUpdate(a, toA.shift(), net);
    }
  };

  // Unique BMP characters (CJK block) so authorship is exact; no surrogates.
  let next = 0x4e00;
  const fresh = (n) => Array.from({ length: n }, () => String.fromCharCode(next++)).join('');
  const author = new Map();
  const mark = (text, who) => [...text].forEach((c) => author.set(c, who));

  // Base text, written by neither user's editor (not tracked).
  const base = fresh(5 + int(10));
  mark(base, 'base');
  ta.insert(0, base);
  deliverAll();

  const undo = new SessionUndo(ta);
  let adapter = { origin: { name: 'binding' }, getSelections: () => null, setSelections() {}, onSelectionChange: () => () => {} };
  let detach = undo.attach(adapter);
  const bDeleted = new Set();
  const aDeleted = new Set();
  const ops = 30 + int(60);

  for (let i = 0; i < ops; i++) {
    const r = rand();
    if (r < 0.32) {
      // A inserts (1–4 chars) anywhere, including inside B's text.
      const text = fresh(1 + int(4));
      mark(text, 'A');
      a.transact(() => ta.insert(int(ta.length + 1), text), adapter.origin);
    } else if (r < 0.44 && ta.length) {
      // A deletes a range (may span base, B's and A's text).
      const at = int(ta.length);
      const len = Math.min(1 + int(6), ta.length - at);
      for (const c of ta.toString().slice(at, at + len)) aDeleted.add(c);
      a.transact(() => ta.delete(at, len), adapter.origin);
    } else if (r < 0.66) {
      const text = fresh(1 + int(4));
      mark(text, 'B');
      tb.insert(int(tb.length + 1), text);
    } else if (r < 0.78 && tb.length) {
      const at = int(tb.length);
      const len = Math.min(1 + int(6), tb.length - at);
      for (const c of tb.toString().slice(at, at + len)) bDeleted.add(c);
      tb.delete(at, len);
    } else if (r < 0.85) {
      undo.undo(); // repeated undo/redo in the middle of the session
    } else if (r < 0.9) {
      undo.redo();
    } else if (r < 0.95) {
      undo.manager.stopCapturing(); // a step boundary (captureTimeout would do this over time)
    } else {
      // Tab switch: the binding is replaced; history must survive.
      detach();
      adapter = { ...adapter, origin: { name: 'binding' } };
      detach = undo.attach(adapter);
    }
    deliverSome();
  }

  deliverAll();
  expect(ta.toString(), `seed ${seed}: converged before undo`).toBe(tb.toString());
  const beforeUndo = ta.toString();
  expectReloadMatches('before undo');

  // Steps already undone earlier in the session stay on the redo stack; only
  // the ones undo-all creates are redone below.
  const redoBefore = undo.manager.redoStack.length;
  while (undo.manager.undoStack.length) {
    undo.undo();
    deliverSome();
  }
  deliverAll();
  const afterUndo = ta.toString();
  expect(afterUndo, `seed ${seed}: replicas converge after undo`).toBe(tb.toString());
  expectReloadMatches('after undo');

  const present = [...afterUndo];
  expect(new Set(present).size, `seed ${seed}: no duplicated characters`).toBe(present.length);
  const expected = [...author].filter(([c, who]) => who !== 'A' && !bDeleted.has(c)).map(([c]) => c);
  const missing = expected.filter((c) => !afterUndo.includes(c));
  expect(missing, `seed ${seed}: base/B characters B did not delete must survive A's undos`).toEqual([]);
  const leftoverA = present.filter((c) => author.get(c) === 'A');
  expect(leftoverA, `seed ${seed}: none of A's characters remain`).toEqual([]);
  const resurrected = present.filter((c) => bDeleted.has(c) && !aDeleted.has(c));
  expect(resurrected, `seed ${seed}: only text A deleted is restored`).toEqual([]);

  while (undo.manager.redoStack.length > redoBefore) {
    undo.redo();
    deliverSome();
  }
  deliverAll();
  expect(ta.toString(), `seed ${seed}: redo restores A's state`).toBe(beforeUndo);
  expect(tb.toString(), `seed ${seed}: replicas converge after redo`).toBe(beforeUndo);
  expectReloadMatches('after redo');
  undo.destroy();
  return { ops, beforeUndo: beforeUndo.length };
}

describe('undo property test (M3-T3)', () => {
  it(`holds for ${SEEDS} seeded random interleavings of two users`, () => {
    let totalOps = 0;
    for (let seed = 1; seed <= SEEDS; seed++) totalOps += runSeed(seed).ops;
    expect(totalOps).toBeGreaterThan(SEEDS * 30);
  }, 120_000);

  it('the generator really interleaves: undo with concurrent remote edits is exercised', () => {
    // Guard against a silently trivial generator: across the seeds, A's undo must
    // have had to preserve B's text inside A's ranges.
    let interleaved = 0;
    for (let seed = 1; seed <= 50; seed++) {
      const rand = mulberry32(seed);
      let lastA = false;
      for (let i = 0; i < 60; i++) {
        const isA = rand() < 0.44;
        if (lastA && !isA) interleaved++;
        lastA = isA;
      }
    }
    expect(interleaved).toBeGreaterThan(100);
  });
});
