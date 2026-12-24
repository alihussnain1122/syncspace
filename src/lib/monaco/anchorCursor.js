import { captureSelection, resolveSelection } from '../collab/caret.js';
import { monaco } from './setup';

/**
 * Keeps the local cursor attached to the user's own text when remote edits
 * arrive (see src/lib/collab/caret.js for the anchoring rule and its tests).
 *
 * Only remote transactions are handled. The saved selection is keyed to the
 * transaction it was captured for, because Yjs may open nested (local)
 * transactions before observers run. Must be registered after the
 * MonacoBinding so its observer runs after y-monaco's and has the last word.
 *
 * @returns {() => void} dispose
 */
export function anchorLocalCursor(editor, model, ytext) {
  const doc = ytext.doc;
  let saved = null;

  const onBeforeTransaction = (tr) => {
    if (tr.local || editor.getModel() !== model) return;
    const sel = editor.getSelection();
    if (!sel) return;
    const start = model.getOffsetAt(sel.getStartPosition());
    const end = model.getOffsetAt(sel.getEndPosition());
    saved = { tr, selection: captureSelection(ytext, start, end), direction: sel.getDirection() };
  };

  const onText = (event) => {
    const current = saved;
    if (!current || current.tr !== event.transaction) return;
    saved = null;
    if (editor.getModel() !== model) return;
    const range = resolveSelection(ytext, current.selection);
    if (!range) return;
    const s = model.getPositionAt(range.start);
    const e = model.getPositionAt(range.end);
    editor.setSelection(monaco.Selection.createWithDirection(s.lineNumber, s.column, e.lineNumber, e.column, current.direction));
  };

  doc.on('beforeTransaction', onBeforeTransaction);
  ytext.observe(onText);
  return () => {
    doc.off('beforeTransaction', onBeforeTransaction);
    ytext.unobserve(onText);
  };
}
