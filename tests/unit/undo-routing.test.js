// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest';

// M3-T4 routing rules (src/lib/monaco/undoRouting.js). Monaco itself is covered
// by tests/e2e/undo.spec.js; here `monaco.editor.addCommand` is recorded so the
// decision logic can be checked case by case.

let routeEditorUndo;
let commands;
let monaco;

function fakeEditor() {
  const node = document.createElement('div');
  document.body.append(node);
  const editor = { focused: true, hasTextFocus: () => editor.focused, getContainerDomNode: () => node, getDomNode: () => null, node };
  return editor;
}

function fakeUndo() {
  return { undo: vi.fn(() => true), redo: vi.fn(() => true) };
}

const run = (id) => commands.get(id).run({});
const historyEvent = (inputType) => new InputEvent('beforeinput', { inputType, bubbles: true, cancelable: true });

beforeEach(async () => {
  vi.resetModules(); // fresh module state: the override is registered once per page
  ({ routeEditorUndo } = await import('../../src/lib/monaco/undoRouting.js'));
  commands = new Map();
  monaco = { editor: { addCommand: vi.fn((d) => (commands.set(d.id, { ...d, dispose: vi.fn() }), commands.get(d.id))) } };
  document.execCommand = vi.fn(() => true);
  document.body.replaceChildren();
});

describe('undo routing (M3-T4)', () => {
  it('replaces the global undo and redo commands once, and never disposes them', () => {
    const e1 = fakeEditor();
    const off1 = routeEditorUndo(monaco, e1, { getUndo: fakeUndo, isReadOnly: () => false });
    off1();
    const off2 = routeEditorUndo(monaco, fakeEditor(), { getUndo: fakeUndo, isReadOnly: () => false });
    off2();
    expect(monaco.editor.addCommand).toHaveBeenCalledTimes(2);
    expect([...commands.keys()]).toEqual(['undo', 'redo']);
    for (const c of commands.values()) expect(c.dispose).not.toHaveBeenCalled();
  });

  it('with editor text focus, undo and redo go to the session, never to the native fallback', () => {
    const undo = fakeUndo();
    routeEditorUndo(monaco, fakeEditor(), { getUndo: () => undo, isReadOnly: () => false });
    run('undo');
    run('redo');
    expect(undo.undo).toHaveBeenCalledTimes(1);
    expect(undo.redo).toHaveBeenCalledTimes(1);
    expect(document.execCommand).not.toHaveBeenCalled();
  });

  it('without editor text focus (find box, palette, other inputs) the native undo runs and the document is untouched', () => {
    const undo = fakeUndo();
    const editor = fakeEditor();
    routeEditorUndo(monaco, editor, { getUndo: () => undo, isReadOnly: () => false });
    editor.focused = false;
    run('undo');
    run('redo');
    expect(document.execCommand.mock.calls).toEqual([['undo'], ['redo']]);
    expect(undo.undo).not.toHaveBeenCalled();
    expect(undo.redo).not.toHaveBeenCalled();
  });

  it('read-only: nothing happens, neither the session nor the native fallback', () => {
    const undo = fakeUndo();
    routeEditorUndo(monaco, fakeEditor(), { getUndo: () => undo, isReadOnly: () => true });
    run('undo');
    run('redo');
    const ev = historyEvent('historyUndo');
    document.body.firstChild.dispatchEvent(ev);
    expect(ev.defaultPrevented).toBe(true);
    expect(undo.undo).not.toHaveBeenCalled();
    expect(undo.redo).not.toHaveBeenCalled();
    expect(document.execCommand).not.toHaveBeenCalled();
  });

  it('read-only is checked on every request, not when routing starts', () => {
    const undo = fakeUndo();
    let readOnly = false;
    routeEditorUndo(monaco, fakeEditor(), { getUndo: () => undo, isReadOnly: () => readOnly });
    readOnly = true;
    run('undo');
    readOnly = false;
    run('undo');
    expect(undo.undo).toHaveBeenCalledTimes(1);
  });

  it('native historyUndo/historyRedo in the text area are cancelled and routed; other input and unfocused targets are left alone', () => {
    const undo = fakeUndo();
    const editor = fakeEditor();
    routeEditorUndo(monaco, editor, { getUndo: () => undo, isReadOnly: () => false });
    const u = historyEvent('historyUndo');
    const r = historyEvent('historyRedo');
    editor.node.dispatchEvent(u);
    editor.node.dispatchEvent(r);
    expect(u.defaultPrevented && r.defaultPrevented).toBe(true);
    expect(undo.undo).toHaveBeenCalledTimes(1);
    expect(undo.redo).toHaveBeenCalledTimes(1);

    const typing = historyEvent('insertText');
    editor.node.dispatchEvent(typing);
    expect(typing.defaultPrevented).toBe(false);

    editor.focused = false; // e.g. the find box inside the editor
    const inFind = historyEvent('historyUndo');
    editor.node.dispatchEvent(inFind);
    expect(inFind.defaultPrevented).toBe(false);
    expect(undo.undo).toHaveBeenCalledTimes(1);
  });

  it('no session (no file open): document undo does nothing', () => {
    routeEditorUndo(monaco, fakeEditor(), { getUndo: () => null, isReadOnly: () => false });
    expect(() => run('undo')).not.toThrow();
    expect(document.execCommand).not.toHaveBeenCalled();
  });

  it('after disposal no listener or editor reference remains; the override stays and only does the native fallback', () => {
    const undo = fakeUndo();
    const editor = fakeEditor();
    const off = routeEditorUndo(monaco, editor, { getUndo: () => undo, isReadOnly: () => false });
    off();
    const ev = historyEvent('historyUndo');
    editor.node.dispatchEvent(ev);
    expect(ev.defaultPrevented).toBe(false);
    run('undo');
    expect(undo.undo).not.toHaveBeenCalled();
    expect(document.execCommand).toHaveBeenCalledWith('undo');
    expect(commands.get('undo').dispose).not.toHaveBeenCalled();
  });

  it('a remounted editor takes over; disposing the old one late does not detach the new one', () => {
    const first = fakeUndo();
    const second = fakeUndo();
    const offFirst = routeEditorUndo(monaco, fakeEditor(), { getUndo: () => first, isReadOnly: () => false });
    routeEditorUndo(monaco, fakeEditor(), { getUndo: () => second, isReadOnly: () => false });
    offFirst();
    run('undo');
    expect(first.undo).not.toHaveBeenCalled();
    expect(second.undo).toHaveBeenCalledTimes(1);
  });
});
