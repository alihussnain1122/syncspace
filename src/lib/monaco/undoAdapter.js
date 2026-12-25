import { monaco } from './setup';

/**
 * Connects one Monaco editor + model + y-monaco binding to a SessionUndo
 * (src/lib/collab/undo.js). Public Monaco API only. Offsets are model offsets,
 * which equal Y.Text indices because the model always uses LF.
 */
export function monacoUndoAdapter(editor, model, binding) {
  const own = () => editor.getModel() === model && !model.isDisposed();
  return {
    origin: binding,
    textLength: () => (own() ? model.getValueLength() : -1),
    getSelections() {
      if (!own()) return null;
      return (editor.getSelections() || []).map((sel) => ({
        anchor: model.getOffsetAt({ lineNumber: sel.selectionStartLineNumber, column: sel.selectionStartColumn }),
        head: model.getOffsetAt({ lineNumber: sel.positionLineNumber, column: sel.positionColumn }),
      }));
    },
    setSelections(list) {
      if (!own() || !list.length) return;
      editor.setSelections(
        list.map(({ anchor, head }) => {
          const a = model.getPositionAt(anchor);
          const h = model.getPositionAt(head);
          return new monaco.Selection(a.lineNumber, a.column, h.lineNumber, h.column);
        }),
      );
    },
    onSelectionChange(listener) {
      const sub = editor.onDidChangeCursorSelection(listener);
      return () => sub.dispose();
    },
  };
}
