import { afterEach, describe, expect, it, vi } from 'vitest';
import * as Y from 'yjs';
import { SessionUndo, UNDO_CAPTURE_TIMEOUT_MS } from '../../src/lib/collab/undo.js';

// M3-T2 and M3-T5 (architecture §3.1, D2-14): the session UndoManager captures
// only the attached editor binding's transactions, does nothing while
// read-only, keeps an IME composition one step, and restores every selection.

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

/** Local doc A and a remote peer B, synced with y-websocket-like origins. */
function peers() {
  const a = new Y.Doc();
  const b = new Y.Doc();
  const provider = { name: 'provider' }; // y-websocket applies remote updates with itself as origin
  a.on('update', (u, origin) => origin !== provider && Y.applyUpdate(b, u, provider));
  b.on('update', (u, origin) => origin !== provider && Y.applyUpdate(a, u, provider));
  return { a, b, ta: a.getText('content'), tb: b.getText('content'), provider };
}

/**
 * Stand-in for the Monaco adapter. Like Monaco + y-monaco, the edit's
 * transaction runs first and the cursor moves afterwards (selection event).
 */
function fakeEditor(ytext) {
  const origin = { name: 'binding' };
  const listeners = new Set();
  let sels = [{ anchor: 0, head: 0 }];
  const notify = () => listeners.forEach((l) => l());
  return {
    origin,
    getSelections: () => sels.map((s) => ({ ...s })),
    setSelections(list) {
      sels = list.map((s) => ({ ...s }));
      notify();
    },
    onSelectionChange(l) {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    get selections() {
      return sels;
    },
    select(list) {
      sels = list;
      notify();
    },
    /** Types `text` at every cursor (one transaction, like one Monaco change). */
    type(text) {
      const ordered = [...sels].sort((x, y) => Math.min(y.anchor, y.head) - Math.min(x.anchor, x.head));
      ytext.doc.transact(() => {
        for (const s of ordered) {
          const start = Math.min(s.anchor, s.head);
          const end = Math.max(s.anchor, s.head);
          if (end > start) ytext.delete(start, end - start);
          ytext.insert(start, text);
        }
      }, origin);
      // New carets after the typed text, shifted by the edits before them.
      const starts = sels.map((s) => Math.min(s.anchor, s.head)).sort((x, y) => x - y);
      let shift = 0;
      const next = starts.map((start, i) => {
        const s = sels.find((q) => Math.min(q.anchor, q.head) === start);
        const removed = Math.abs(s.head - s.anchor);
        const pos = start + shift + text.length;
        shift += text.length - removed;
        return { anchor: pos, head: pos, i };
      });
      this.select(next.map(({ anchor, head }) => ({ anchor, head })));
    },
  };
}

afterEach(() => {
  vi.useRealTimers();
});

describe('origin tracking (M3-T2)', () => {
  it('tracks nothing by default: local, persistence, provider and other origins are never captured', () => {
    const { a, ta, tb, provider } = peers();
    const undo = new SessionUndo(ta);
    expect([...undo.manager.trackedOrigins]).toEqual([undo.manager]); // only itself (needed for redo)
    expect(undo.manager.captureTimeout).toBe(UNDO_CAPTURE_TIMEOUT_MS);
    ta.insert(0, 'null-origin '); // a local transaction with no origin
    a.transact(() => ta.insert(0, 'persisted '), 'persistence');
    a.transact(() => ta.insert(0, 'other '), { name: 'something else' });
    tb.insert(0, 'remote '); // arrives in A with the provider as origin
    expect(ta.toString()).toContain('remote ');
    expect(provider).toBeTruthy();
    expect(undo.manager.undoStack).toHaveLength(0);
    expect(undo.undo()).toBe(false);
    expect(ta.toString()).toBe('remote other persisted null-origin ');
  });

  it("captures only the attached binding's edits, and stops when it detaches; earlier steps stay undoable", async () => {
    const { ta, tb } = peers();
    const undo = new SessionUndo(ta);
    const ed = fakeEditor(ta);
    const detach = undo.attach(ed);
    expect(undo.manager.trackedOrigins.has(ed.origin)).toBe(true);
    ed.type('mine');
    await flush();
    tb.insert(0, 'bob ');
    expect(undo.manager.undoStack).toHaveLength(1);
    detach();
    expect(undo.manager.trackedOrigins.has(ed.origin)).toBe(false);
    ta.doc.transact(() => ta.insert(ta.length, ' after-detach'), ed.origin); // e.g. a late event from a disposed binding
    expect(undo.manager.undoStack).toHaveLength(1);
    // Re-attaching a new binding (tab switch) keeps the history.
    const ed2 = fakeEditor(ta);
    undo.attach(ed2);
    expect(undo.undo()).toBe(true);
    expect(ta.toString()).toBe('bob  after-detach');
    expect(tb.toString()).toBe('bob  after-detach');
  });

  it('attaching a second editor replaces the first as the tracked origin', () => {
    const { ta } = peers();
    const undo = new SessionUndo(ta);
    const ed1 = fakeEditor(ta);
    const ed2 = fakeEditor(ta);
    undo.attach(ed1);
    undo.attach(ed2);
    expect(undo.manager.trackedOrigins.has(ed1.origin)).toBe(false);
    expect(undo.manager.trackedOrigins.has(ed2.origin)).toBe(true);
  });

  it("undo removes only the local user's text; text the remote user typed inside it survives; redo restores", async () => {
    const { ta, tb } = peers();
    const undo = new SessionUndo(ta);
    const ed = fakeEditor(ta);
    undo.attach(ed);
    ed.type('hello world');
    await flush();
    tb.insert(5, ' BOB'); // inside A's text
    expect(undo.undo()).toBe(true);
    expect(ta.toString()).toBe(' BOB');
    expect(tb.toString()).toBe(' BOB');
    expect(undo.redo()).toBe(true);
    expect(ta.toString()).toBe('hello BOB world');
    expect(tb.toString()).toBe('hello BOB world');
  });
});

describe('read-only guard (M3-T2)', () => {
  it('undo and redo change nothing and send nothing while the session is read-only', async () => {
    const { a, ta } = peers();
    let readOnly = false;
    const undo = new SessionUndo(ta, { isReadOnly: () => readOnly });
    const ed = fakeEditor(ta);
    undo.attach(ed);
    ed.type('abc');
    await flush();
    const updates = [];
    a.on('update', (u) => updates.push(u));
    readOnly = true;
    expect(undo.canUndo()).toBe(false);
    expect(undo.undo()).toBe(false);
    expect(ta.toString()).toBe('abc');
    readOnly = false;
    expect(undo.undo()).toBe(true);
    expect(ta.toString()).toBe('');
    readOnly = true;
    expect(undo.canRedo()).toBe(false);
    expect(undo.redo()).toBe(false);
    expect(ta.toString()).toBe('');
    expect(updates).toHaveLength(1); // only the one undo made while writable
  });

  it('a destroyed session undoes nothing', () => {
    const { ta } = peers();
    const undo = new SessionUndo(ta);
    const ed = fakeEditor(ta);
    undo.attach(ed);
    ed.type('x');
    undo.destroy();
    expect(undo.undo()).toBe(false);
    expect(ta.toString()).toBe('x');
  });
});

describe('IME composition (M3-T2)', () => {
  // Real time on purpose: Yjs reads the clock through lib0's getUnixTime, bound
  // to the real Date.now at import, so fake timers would not reach it.
  it('a composition is one step even with gaps longer than captureTimeout, and starts a new step', async () => {
    const GAP = UNDO_CAPTURE_TIMEOUT_MS + 100;
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const { ta } = peers();
    const undo = new SessionUndo(ta);
    const ed = fakeEditor(ta);
    undo.attach(ed);
    ed.type('before ');
    await sleep(50); // within captureTimeout of the typing above
    undo.beginComposition();
    // Composition updates replace the composed text, like Monaco does.
    let composed = '';
    for (const t of ['k', 'ka', 'かn', 'かん']) {
      ta.doc.transact(() => {
        ta.delete(7, composed.length);
        ta.insert(7, t);
      }, ed.origin);
      composed = t;
      await sleep(GAP);
    }
    undo.endComposition();
    // The commit can arrive right after compositionend.
    ta.doc.transact(() => {
      ta.delete(7, composed.length);
      ta.insert(7, '漢');
    }, ed.origin);
    await sleep(0);
    expect(undo.manager.captureTimeout).toBe(UNDO_CAPTURE_TIMEOUT_MS); // normal grouping again
    await sleep(GAP);
    ed.select([{ anchor: ta.length, head: ta.length }]);
    ed.type(' after');
    expect(ta.toString()).toBe('before 漢 after');
    expect(undo.manager.undoStack).toHaveLength(3);
    const steps = [];
    while (undo.undo()) steps.push(ta.toString());
    expect(steps).toEqual(['before 漢', 'before ', '']);
  }, 10_000);

  it('without the composition handling, the same gaps would split it (control)', async () => {
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const { ta } = peers();
    const undo = new SessionUndo(ta);
    const ed = fakeEditor(ta);
    undo.attach(ed);
    for (const t of ['k', 'a']) {
      ta.doc.transact(() => ta.insert(ta.length, t), ed.origin);
      await sleep(UNDO_CAPTURE_TIMEOUT_MS + 100);
    }
    expect(undo.manager.undoStack).toHaveLength(2);
  }, 10_000);

  it('detaching mid-composition ends it, so later grouping is normal', () => {
    const { ta } = peers();
    const undo = new SessionUndo(ta);
    const detach = undo.attach(fakeEditor(ta));
    undo.beginComposition();
    expect(undo.manager.captureTimeout).toBe(Number.POSITIVE_INFINITY);
    vi.useFakeTimers({ toFake: ['setTimeout'] });
    detach();
    vi.advanceTimersByTime(1);
    expect(undo.composing).toBe(false);
    expect(undo.manager.captureTimeout).toBe(UNDO_CAPTURE_TIMEOUT_MS);
  });
});

describe('selection restore (M3-T5)', () => {
  it('after remote inserts before the caret, undo and redo put the caret at the right place', async () => {
    const { ta, tb } = peers();
    tb.insert(0, 'line one\n');
    const undo = new SessionUndo(ta);
    const ed = fakeEditor(ta);
    undo.attach(ed);
    ed.select([{ anchor: 9, head: 9 }]);
    await flush();
    ed.type('mine');
    await flush();
    tb.insert(0, 'REMOTE\n'); // 7 characters before the caret
    ed.select([{ anchor: 20, head: 20 }]); // where y-monaco keeps the caret
    await flush();
    undo.undo();
    expect(ta.toString()).toBe('REMOTE\nline one\n');
    expect(ed.selections).toEqual([{ anchor: 16, head: 16 }]); // where "mine" started, shifted by 7
    undo.redo();
    expect(ta.toString()).toBe('REMOTE\nline one\nmine');
    expect(ed.selections).toEqual([{ anchor: 20, head: 20 }]); // after the re-applied text
  });

  it('restores every cursor of a multi-cursor edit, on undo and on redo', async () => {
    const { ta, tb } = peers();
    tb.insert(0, 'a\nb\nc');
    const undo = new SessionUndo(ta);
    const ed = fakeEditor(ta);
    undo.attach(ed);
    ed.select([
      { anchor: 1, head: 1 },
      { anchor: 3, head: 3 },
      { anchor: 5, head: 5 },
    ]);
    await flush();
    ed.type('X');
    await flush();
    expect(ta.toString()).toBe('aX\nbX\ncX');
    const after = ed.selections.map((s) => ({ ...s }));
    ed.select([{ anchor: 0, head: 0 }]); // the user moves away
    await flush();
    undo.undo();
    expect(ta.toString()).toBe('a\nb\nc');
    expect(ed.selections).toEqual([
      { anchor: 1, head: 1 },
      { anchor: 3, head: 3 },
      { anchor: 5, head: 5 },
    ]);
    undo.redo();
    expect(ta.toString()).toBe('aX\nbX\ncX');
    expect(ed.selections).toEqual(after);
  });

  it('restores a replaced selection, with its direction, and a remote edit inside the range does not break it', async () => {
    const { ta, tb } = peers();
    tb.insert(0, 'keep foo keep');
    const undo = new SessionUndo(ta);
    const ed = fakeEditor(ta);
    undo.attach(ed);
    ed.select([{ anchor: 8, head: 5 }]); // "foo", selected right to left
    await flush();
    ed.type('bar'); // replaces the selection
    await flush();
    expect(ta.toString()).toBe('keep bar keep');
    tb.insert(0, '>> ');
    ed.select([{ anchor: 11, head: 11 }]);
    await flush();
    undo.undo();
    expect(ta.toString()).toBe('>> keep foo keep');
    expect(ed.selections).toEqual([{ anchor: 11, head: 8 }]); // "foo" again, still reversed
  });

  it('multi-cursor selections replaced at once are all restored', async () => {
    const { ta, tb } = peers();
    tb.insert(0, 'one two one');
    const undo = new SessionUndo(ta);
    const ed = fakeEditor(ta);
    undo.attach(ed);
    ed.select([
      { anchor: 0, head: 3 },
      { anchor: 8, head: 11 },
    ]);
    await flush();
    ed.type('1');
    await flush();
    expect(ta.toString()).toBe('1 two 1');
    undo.undo();
    expect(ta.toString()).toBe('one two one');
    expect(ed.selections).toEqual([
      { anchor: 0, head: 3 },
      { anchor: 8, head: 11 },
    ]);
  });

  it('does not touch the selection when no editor is attached', async () => {
    const { ta } = peers();
    const undo = new SessionUndo(ta);
    const ed = fakeEditor(ta);
    const detach = undo.attach(ed);
    ed.type('abc');
    await flush();
    detach();
    const before = ed.selections;
    expect(undo.undo()).toBe(true);
    expect(ed.selections).toBe(before);
  });
});
