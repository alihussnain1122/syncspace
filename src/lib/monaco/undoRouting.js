// M3-T4: every document undo/redo entry point goes to the active file's
// session UndoManager (architecture §3.1, decision D2-14), never to Monaco's
// own history. Design from the M3-T1 spike (PHASE_2_REPORT.md, Q3):
//
//  1. `monaco.editor.addCommand({ id: 'undo' | 'redo' })` replaces Monaco's
//     global commands. That catches every default keybinding (Ctrl/Cmd+Z,
//     Ctrl/Cmd+Shift+Z, Ctrl+Y) and `editor.trigger(…, 'undo' | 'redo')`.
//  2. The command acts on the document only while the editor's text area has
//     focus. Anywhere else (the find box, the command palette input, other
//     controls) it calls `document.execCommand`, Monaco's own fallback, so
//     those inputs keep their native undo.
//  3. A capture-phase `beforeinput` listener on the editor's container handles native
//     `historyUndo` / `historyRedo` (OS Edit menu, touch, other browsers),
//     which Monaco itself ignores.
//
// The override bypasses Monaco's read-only option, so the handler checks
// read-only itself. Disposing the override would bring Monaco's default
// handler (and its private history) back, so it is registered once per page
// and never disposed; with no editor mounted it only does the native fallback.
// Only public Monaco API is used.

let current = null; // { editor, target } of the mounted editor
let registered = false;

function perform(entry, kind) {
  const { target } = entry;
  // Read-only (not synced, fatal, too large, later viewers): do nothing, and
  // never fall back to anything that could change the document.
  if (target.isReadOnly()) return;
  const undo = target.getUndo();
  if (undo) undo[kind]();
}

function runCommand(kind) {
  const entry = current;
  if (entry && entry.editor.hasTextFocus()) {
    perform(entry, kind);
    return;
  }
  // Not the document: let the focused input (find box, palette, …) undo itself.
  if (typeof document !== 'undefined') document.execCommand(kind);
}

/**
 * Routes undo/redo for `editor` to `target.getUndo()` (a SessionUndo or null)
 * until the returned function is called. `target.isReadOnly()` is checked on
 * every request.
 *
 * @param {typeof import('monaco-editor')} monaco
 * @param {import('monaco-editor').editor.IStandaloneCodeEditor} editor
 * @param {{ getUndo: () => ({ undo(): boolean, redo(): boolean } | null), isReadOnly: () => boolean }} target
 */
export function routeEditorUndo(monaco, editor, target) {
  if (!registered) {
    registered = true;
    // Deliberately never disposed (see above).
    monaco.editor.addCommand({ id: 'undo', run: () => runCommand('undo') });
    monaco.editor.addCommand({ id: 'redo', run: () => runCommand('redo') });
  }
  const entry = { editor, target };
  current = entry;

  // The container, not getDomNode(): that is null while no model is set (at mount).
  const node = editor.getContainerDomNode();
  const onBeforeInput = (event) => {
    const kind = event.inputType === 'historyUndo' ? 'undo' : event.inputType === 'historyRedo' ? 'redo' : null;
    if (!kind || !editor.hasTextFocus()) return; // inputs inside the editor (find box) keep native undo
    event.preventDefault();
    event.stopPropagation();
    perform(entry, kind);
  };
  node.addEventListener('beforeinput', onBeforeInput, true);

  return () => {
    node.removeEventListener('beforeinput', onBeforeInput, true);
    if (current === entry) current = null;
  };
}
