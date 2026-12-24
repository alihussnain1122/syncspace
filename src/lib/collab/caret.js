import * as Y from 'yjs';

// Caret anchoring for remote edits, independent of the editor.
//
// Before a remote transaction is applied the local selection is captured as
// Yjs relative positions; afterwards it is resolved back to indices. A
// collapsed caret (and a selection's end) associates with the character on its
// LEFT, i.e. with what the user just typed, so text a collaborator inserts
// exactly at the caret appears after it. Right association (y-monaco's
// default) moves the caret past the remote text, and two people typing at the
// same spot then interleave character by character.

/** @returns {{ start: Y.RelativePosition, end: Y.RelativePosition }} */
export function captureSelection(ytext, start, end = start) {
  return {
    start: Y.createRelativePositionFromTypeIndex(ytext, start, start === end ? -1 : 0),
    end: Y.createRelativePositionFromTypeIndex(ytext, end, -1),
  };
}

/** @returns {{ start: number, end: number } | null} null if the anchor no longer resolves into this text */
export function resolveSelection(ytext, saved) {
  const start = Y.createAbsolutePositionFromRelativePosition(saved.start, ytext.doc);
  const end = Y.createAbsolutePositionFromRelativePosition(saved.end, ytext.doc);
  if (!start || !end || start.type !== ytext || end.type !== ytext) return null;
  return { start: start.index, end: Math.max(start.index, end.index) };
}
