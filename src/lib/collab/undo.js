import * as Y from 'yjs';

// Collaboration-aware undo for one file (Phase 2 M3, architecture §3.1,
// decision D2-14). One Y.UndoManager per FileSession. Its tracked-origin set
// starts EMPTY: only the editor binding attached with attach() is tracked, so
// remote updates, persistence and every other origin are never captured, and
// undo can only reverse the local user's own edits. Monaco's own undo is not
// involved (M3-T4 routes the editor's entry points here).
//
// The editor is reached through a small adapter, so this module has no Monaco
// dependency:
//   { origin, getSelections(): [{ anchor, head }], setSelections(list), onSelectionChange(fn) => dispose, textLength?() }
// Offsets are Y.Text indices (the editor model always uses LF, like the Y.Text).

export const UNDO_CAPTURE_TIMEOUT_MS = 500;

/**
 * A selection as Yjs relative positions, so it survives remote edits.
 * Collapsed carets associate with the character to their right: undoing an
 * insertion removes the text before that character, and redoing re-inserts it
 * there. A range's start associates left and its end right, so the range
 * stretches over text an undo restores inside it (restored text is new items).
 */
function toRelative(ytext, { anchor, head }) {
  const start = Math.min(anchor, head);
  const end = Math.max(anchor, head);
  const reversed = head < anchor;
  if (start === end) {
    const pos = Y.createRelativePositionFromTypeIndex(ytext, start, 0);
    return { start: pos, end: pos, reversed: false };
  }
  return {
    start: Y.createRelativePositionFromTypeIndex(ytext, start, -1),
    end: Y.createRelativePositionFromTypeIndex(ytext, end, 0),
    reversed,
  };
}

function fromRelative(ytext, rel) {
  const s = Y.createAbsolutePositionFromRelativePosition(rel.start, ytext.doc);
  const e = Y.createAbsolutePositionFromRelativePosition(rel.end, ytext.doc);
  if (!s || !e || s.type !== ytext || e.type !== ytext) return null;
  const start = Math.min(s.index, e.index);
  const end = Math.max(s.index, e.index);
  return rel.reversed ? { anchor: end, head: start } : { anchor: start, head: end };
}

export class SessionUndo {
  /**
   * @param {Y.Text} ytext
   * @param {{ isReadOnly?: () => boolean }} [options]
   */
  constructor(ytext, { isReadOnly = () => false } = {}) {
    this.ytext = ytext;
    this.isReadOnly = isReadOnly;
    this.manager = new Y.UndoManager(ytext, { trackedOrigins: new Set(), captureTimeout: UNDO_CAPTURE_TIMEOUT_MS });
    this.editor = null;
    this.disposeSelectionListener = null;
    // Last known selections of the attached editor, as relative positions.
    this.selections = null;
    this.selectionCaptureScheduled = false;
    // The newest undo-stack item still waiting for its "after" selection.
    this.awaitingAfter = null;
    // The item Yjs pushed onto the other stack during the current undo/redo.
    this.pushedDuringPop = null;
    this.composing = false;
    this.destroyed = false;

    this.manager.on('stack-item-added', (event) => this.onItemAdded(event));
    this.manager.on('stack-item-updated', (event) => this.onItemUpdated(event));
    this.manager.on('stack-item-popped', (event) => this.onItemPopped(event));
  }

  /**
   * Tracks the editor binding's transactions until the returned function is
   * called (editor hidden or disposed). History is kept across attach/detach,
   * so it survives tab switches.
   */
  attach(adapter) {
    if (this.destroyed) return () => {};
    if (this.editor) this.detach();
    this.editor = adapter;
    this.manager.addTrackedOrigin(adapter.origin);
    this.captureSelections();
    this.disposeSelectionListener = adapter.onSelectionChange?.(() => this.scheduleSelectionCapture()) || null;
    return () => {
      if (this.editor === adapter) this.detach();
    };
  }

  detach() {
    const adapter = this.editor;
    if (!adapter) return;
    if (this.composing) this.endComposition();
    this.manager.removeTrackedOrigin(adapter.origin);
    this.disposeSelectionListener?.();
    this.disposeSelectionListener = null;
    this.editor = null;
    this.selections = null;
    this.awaitingAfter = null;
  }

  // Deferred to a microtask: a remote change can move the cursor several times
  // while it is applied piece by piece; capture once the editor and the Y.Text agree.
  scheduleSelectionCapture() {
    if (this.selectionCaptureScheduled) return;
    this.selectionCaptureScheduled = true;
    queueMicrotask(() => {
      this.selectionCaptureScheduled = false;
      this.captureSelections();
    });
  }

  captureSelections() {
    if (this.destroyed || !this.editor) return;
    const list = this.editor.getSelections?.();
    if (!list?.length) return;
    const length = this.ytext.length;
    // Not in sync (mid-change): keep the previous capture.
    if (this.editor.textLength && this.editor.textLength() !== length) return;
    if (list.some((s) => s.anchor > length || s.head > length)) return;
    this.selections = list.map((s) => toRelative(this.ytext, s));
    if (this.awaitingAfter) {
      this.awaitingAfter.meta.set('after', this.selections);
      this.awaitingAfter = null;
    }
  }

  onItemAdded({ stackItem, origin }) {
    if (origin === this.manager) {
      // Pushed by undo() or redo(); its selections are copied when the pop completes.
      this.pushedDuringPop = stackItem;
      return;
    }
    // A new step of the local user's own edits: the selection before it is the
    // last one captured before this edit; the one after arrives with the next capture.
    if (this.selections) stackItem.meta.set('before', this.selections);
    this.awaitingAfter = stackItem;
  }

  onItemUpdated({ stackItem, origin }) {
    if (origin !== this.manager) this.awaitingAfter = stackItem;
  }

  onItemPopped({ stackItem, type }) {
    // Yjs pushed the inverse onto the other stack during this pop (before this
    // event): give it the same selections so a later redo/undo can restore them.
    const pushed = this.pushedDuringPop;
    this.pushedDuringPop = null;
    if (pushed && pushed !== stackItem) for (const [k, v] of stackItem.meta) pushed.meta.set(k, v);
    // Runs after y-monaco restored its own saved selection (verified order,
    // M3-T1), so this has the final word.
    const target = stackItem.meta.get(type === 'undo' ? 'before' : 'after');
    if (!target || !this.editor) return;
    const resolved = target.map((rel) => fromRelative(this.ytext, rel)).filter(Boolean);
    if (resolved.length) this.editor.setSelections(resolved);
  }

  /** Reverts the local user's newest step. Returns true if something changed. */
  undo() {
    if (!this.canUndo()) return false;
    return this.manager.undo() !== null;
  }

  /** Re-applies the newest undone step. Returns true if something changed. */
  redo() {
    if (!this.canRedo()) return false;
    return this.manager.redo() !== null;
  }

  // Read-only (not yet synced, fatal, frozen, a viewer or a role change loading): undo and redo
  // would create edits that cannot be sent or would be refused, so they do nothing.
  canUndo() {
    return !this.destroyed && !this.isReadOnly() && this.manager.undoStack.length > 0;
  }

  canRedo() {
    return !this.destroyed && !this.isReadOnly() && this.manager.redoStack.length > 0;
  }

  /**
   * IME composition (M3-T1): keep a whole composition one undo step, however
   * long it takes. It starts a new step, and while it lasts every captured edit
   * joins that step regardless of captureTimeout (public UndoManager options).
   */
  beginComposition() {
    if (this.destroyed || this.composing) return;
    this.composing = true;
    this.manager.stopCapturing();
    this.manager.captureTimeout = Number.POSITIVE_INFINITY;
  }

  endComposition() {
    if (this.destroyed || !this.composing) return;
    this.composing = false;
    // The editor may commit the final text right after its compositionend
    // event; keep merging until that has run, then return to normal grouping.
    setTimeout(() => {
      if (!this.composing && !this.destroyed) this.manager.captureTimeout = UNDO_CAPTURE_TIMEOUT_MS;
    }, 0);
  }

  destroy() {
    if (this.destroyed) return;
    this.detach();
    this.destroyed = true;
    // Tab closed (M3-T6): drop the history (local bookkeeping only, no document
    // change), then the manager's document listeners.
    this.manager.clear();
    this.manager.destroy();
  }
}
