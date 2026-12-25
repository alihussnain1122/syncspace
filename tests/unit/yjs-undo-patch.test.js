import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { SessionUndo } from '../../src/lib/collab/undo.js';

// Regression test for the Yjs UndoManager bug fixed locally by
// patches/yjs+13.6.33.patch (upstream issue yjs/yjs#806, fix taken from
// PR yjs/yjs#810, commit 7c99a7666a). See docs/PHASE_2_REPORT.md, "M3: Yjs
// UndoManager patch".
//
// Undoing an insertion whose text was deleted, restored by an undo (as a new
// copy) and then partly deleted again left the rest of the copy behind:
// upstream 13.6.33 ends these scenarios with "bcd" / "basebcd" instead of
// "" / "base". The test also fails if `npm install` did not apply the patch,
// for either build that SyncSpace's dependencies load.

const require = createRequire(import.meta.url);
const YCjs = require('yjs');

/** The five steps, on a plain Y.UndoManager. Returns the text after each undo. */
function fiveSteps(Yjs, base) {
  const doc = new Yjs.Doc();
  const text = doc.getText('t');
  const origin = {};
  const um = new Yjs.UndoManager(text, { trackedOrigins: new Set([origin]) });
  text.insert(0, base); // untracked text before A's edits
  const at = base.length;
  doc.transact(() => text.insert(at, 'abcd'), origin); // 1. insert
  um.stopCapturing();
  doc.transact(() => text.delete(at, 4), origin); // 2. delete all of it
  um.undo(); // 3. undo: restores "abcd" as a new copy
  doc.transact(() => text.delete(at, 1), origin); // 4. delete one restored character
  const afterEach = [];
  while (um.undoStack.length) {
    um.undo(); // 5. undo everything
    afterEach.push(text.toString());
  }
  return afterEach;
}

describe('Yjs UndoManager patch (yjs#806 / yjs#810)', () => {
  it('the installed Yjs is the version the patch was made for', () => {
    const { version } = require('yjs/package.json');
    expect(version).toBe('13.6.33');
    expect(existsSync(new URL(`../../patches/yjs+${version}.patch`, import.meta.url))).toBe(true);
  });

  it('ESM build: undo-all after the five steps removes exactly the inserted text', () => {
    expect(fiveSteps(Y, '')).toEqual(['abcd', '']);
    expect(fiveSteps(Y, 'base')).toEqual(['baseabcd', 'base']);
  });

  it('CommonJS build (used through require by y-protocols/y-websocket/y-monaco) is patched too', () => {
    expect(YCjs).not.toBe(Y);
    expect(fiveSteps(YCjs, '')).toEqual(['abcd', '']);
    expect(fiveSteps(YCjs, 'base')).toEqual(['baseabcd', 'base']);
  });

  it('the same five steps through the session undo manager', () => {
    const doc = new Y.Doc();
    const text = doc.getText('content');
    text.insert(0, 'base');
    const undo = new SessionUndo(text);
    const adapter = { origin: { name: 'binding' }, getSelections: () => null, setSelections() {}, onSelectionChange: () => () => {} };
    undo.attach(adapter);
    doc.transact(() => text.insert(4, 'abcd'), adapter.origin);
    undo.manager.stopCapturing();
    doc.transact(() => text.delete(4, 4), adapter.origin);
    expect(undo.undo()).toBe(true);
    doc.transact(() => text.delete(4, 1), adapter.origin);
    while (undo.manager.undoStack.length) undo.undo();
    expect(text.toString()).toBe('base');
    // Redo brings back the state before undo-all, and reload agrees with it.
    while (undo.manager.redoStack.length) undo.redo();
    expect(text.toString()).toBe('basebcd');
    const reloaded = new Y.Doc();
    Y.applyUpdate(reloaded, Y.encodeStateAsUpdate(doc));
    expect(reloaded.getText('content').toString()).toBe('basebcd');
    undo.destroy();
  });

  it("upstream PR #810's own regression test for this fix passes", () => {
    // tests/undo-redo.tests.js testUndoInsertionAfterRedoneCopyMerged (yjs/yjs#810).
    const doc = new Y.Doc({ gc: false });
    const text = doc.getText('text');
    const undoManager = new Y.UndoManager(text, { captureTimeout: 0 });
    text.insert(0, 'ef');
    text.delete(0, 2);
    undoManager.undo();
    text.format(1, 1, { bold: true });
    undoManager.undo();
    undoManager.undo();
    expect(text.toString()).toBe('');
  });

  it('the patch is applied by npm install, failing the install if it cannot be applied', () => {
    const pkg = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8'));
    expect(pkg.scripts.postinstall).toBe('patch-package --error-on-fail --error-on-warn');
    expect(pkg.devDependencies['patch-package']).toBeTruthy();
  });
});
