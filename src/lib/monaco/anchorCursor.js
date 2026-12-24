import * as Y from 'yjs';
import { monaco } from './setup';

/**
 * Keeps the local cursor attached to the user's own text when remote edits
 * arrive.
 *
 * y-monaco re-anchors the selection with right-associated relative positions,
 * so a collaborator's character inserted exactly at our cursor (e.g. both
 * people typing at the end of a file) pushes the cursor past it, and the next
 * local keystroke lands after the remote one: the two users' text interleaves
 * character by character. Here a collapsed cursor (and a selection's end)
 * associates with the character on its left instead, so remote text inserted
 * at the caret appears after it and each person's typing stays contiguous.
 *
 * Only remote transactions are handled. The saved selection is keyed to the
 * transaction it was captured for, because Yjs may open nested (local)
 * transactions before observers run. Must be registered after the
 * MonacoBinding so its observer runs after y-monaco's.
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
    saved = {
      tr,
      start: Y.createRelativePositionFromTypeIndex(ytext, start, start === end ? -1 : 0),
      end: Y.createRelativePositionFromTypeIndex(ytext, end, -1),
      direction: sel.getDirection(),
    };
  };

  const onText = (event) => {
    const current = saved;
    if (!current || current.tr !== event.transaction) return;
    saved = null;
    if (editor.getModel() !== model) return;
    const start = Y.createAbsolutePositionFromRelativePosition(current.start, doc);
    const end = Y.createAbsolutePositionFromRelativePosition(current.end, doc);
    if (!start || !end || start.type !== ytext || end.type !== ytext) return;
    const s = model.getPositionAt(start.index);
    const e = model.getPositionAt(Math.max(start.index, end.index));
    editor.setSelection(monaco.Selection.createWithDirection(s.lineNumber, s.column, e.lineNumber, e.column, current.direction));
  };

  doc.on('beforeTransaction', onBeforeTransaction);
  ytext.observe(onText);
  return () => {
    doc.off('beforeTransaction', onBeforeTransaction);
    ytext.unobserve(onText);
  };
}
