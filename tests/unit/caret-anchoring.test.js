import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { captureSelection, resolveSelection } from '../../src/lib/collab/caret.js';

// Two editors typing at the same place at the same time, simulated with Yjs
// replicas. Each replica has a caret that is re-anchored around every remote
// update exactly as the editor does it (src/lib/collab/caret.js). Client ids
// are fixed so Yjs' tie-breaking, and therefore every result, is deterministic.

function editor(clientID, anchor = captureSelection) {
  const doc = new Y.Doc();
  doc.clientID = clientID;
  return { doc, text: doc.getText('content'), caret: 0, anchor };
}

/** Applies a remote update and moves the caret the way the editor does. */
function receive(ed, update) {
  const saved = ed.anchor(ed.text, ed.caret);
  Y.applyUpdate(ed.doc, update, 'remote');
  ed.caret = resolveSelection(ed.text, saved).start;
}

/** Types one character at the caret and returns the resulting update. */
function type(ed, ch) {
  let update;
  const capture = (u) => (update = u);
  ed.doc.on('update', capture);
  ed.text.insert(ed.caret, ch);
  ed.doc.off('update', capture);
  ed.caret += ch.length;
  return update;
}

/** Shares `initial` with both editors and puts both carets at its end. */
function setup(initial, anchor, [idA, idB] = [1, 2]) {
  const a = editor(idA, anchor);
  const b = editor(idB, anchor);
  a.text.insert(0, initial);
  Y.applyUpdate(b.doc, Y.encodeStateAsUpdate(a.doc));
  a.caret = b.caret = initial.length;
  return { a, b };
}

/** Both type one character per tick; each sees the other's character before its next keystroke. */
function typeSimultaneously(a, b, textA, textB) {
  for (let i = 0; i < Math.max(textA.length, textB.length); i++) {
    const ua = i < textA.length ? type(a, textA[i]) : null;
    const ub = i < textB.length ? type(b, textB[i]) : null;
    if (ub) receive(a, ub);
    if (ua) receive(b, ua);
  }
}

// y-monaco's default: relative positions associated to the right.
const rightAnchored = (ytext, index) => {
  const p = Y.createRelativePositionFromTypeIndex(ytext, index, 0);
  return { start: p, end: p };
};

describe('caret anchoring during simultaneous typing', () => {
  it('keeps each person\'s text contiguous when both type at the same spot', () => {
    const { a, b } = setup('const x = 1;', captureSelection);
    typeSimultaneously(a, b, '\n// alice-concurrent', '\n// bob-concurrent');

    expect(a.text.toString()).toBe(b.text.toString());
    expect(a.text.toString()).toBe('const x = 1;\n// alice-concurrent\n// bob-concurrent');
  });

  it('control: right-anchored carets (y-monaco default) interleave characters', () => {
    const { a, b } = setup('const x = 1;', rightAnchored);
    typeSimultaneously(a, b, '\n// alice-concurrent', '\n// bob-concurrent');

    const result = a.text.toString();
    expect(result).toBe(b.text.toString()); // still converges...
    expect(result).not.toContain('alice-concurrent'); // ...but neither run survives intact
    expect(result).not.toContain('bob-concurrent');
  });

  it('converges with separate lines for every timing and tie-break order when nobody moves their caret', () => {
    // Each person's keystrokes reach the other after 0-3 ticks, Bob starts 0-2
    // ticks after Alice, and both client-id orders are tried.
    const outcomes = new Set();
    for (const ids of [[1, 2], [2, 1]]) {
      for (const lagAB of [0, 1, 2, 3]) {
        for (const lagBA of [0, 1, 2, 3]) {
          for (const startB of [0, 1, 2]) {
            const { a, b } = setup('X;', captureSelection, ids);
            const textA = '\nAAA';
            const textB = '\nBBB';
            const toB = [];
            const toA = [];
            for (let t = 0; t < 12; t++) {
              if (t < textA.length) toB.push([t + lagAB, type(a, textA[t])]);
              if (t >= startB && t - startB < textB.length) toA.push([t + lagBA, type(b, textB[t - startB])]);
              while (toB.length && toB[0][0] <= t) receive(b, toB.shift()[1]);
              while (toA.length && toA[0][0] <= t) receive(a, toA.shift()[1]);
            }
            expect(a.text.toString()).toBe(b.text.toString());
            outcomes.add(a.text.toString());
          }
        }
      }
    }
    expect([...outcomes].sort()).toEqual(['X;\nAAA\nBBB', 'X;\nBBB\nAAA']);
  });

  it('a caret moved onto a collaborator\'s fresh line types there (documented behaviour)', () => {
    // What the E2E's click + Ctrl+End can do while the other page is typing:
    // Alice presses Enter, Bob receives it and then jumps to the end of the
    // document, i.e. onto Alice's new empty line, and both keep typing.
    const { a, b } = setup('const x = 1;', captureSelection, [2, 1]);
    receive(b, type(a, '\n'));
    b.caret = b.text.length;
    typeSimultaneously(a, b, '// alice', '\n// bob');

    // Converged and no run is split, but both runs started at the same
    // position, so Yjs orders them by client id: Bob's newline and text come
    // first, followed by Alice's text on the same line.
    expect(a.text.toString()).toBe(b.text.toString());
    expect(a.text.toString()).toBe('const x = 1;\n\n// bob// alice');
  });

  it('keeps a remote insertion at the caret outside a selection and the caret on the left', () => {
    const { a, b } = setup('hello world', captureSelection);
    // Bob inserts at index 5, exactly where Alice's collapsed caret is.
    a.caret = 5;
    b.caret = 5;
    receive(a, type(b, ','));
    expect(a.text.toString()).toBe('hello, world');
    expect(a.caret).toBe(5);

    // A selection does not grow when text is inserted at either edge.
    const sel = captureSelection(a.text, 0, 5); // "hello"
    b.text.insert(0, '>');
    b.text.insert(6, '!'); // right after "hello" in Bob's doc ('>hello!, world')
    Y.applyUpdate(a.doc, Y.encodeStateAsUpdate(b.doc, Y.encodeStateVector(a.doc)), 'remote');
    const r = resolveSelection(a.text, sel);
    expect(a.text.toString()).toBe('>hello!, world');
    expect(a.text.toString().slice(r.start, r.end)).toBe('hello');
  });
});
