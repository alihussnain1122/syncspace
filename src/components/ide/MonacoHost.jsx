'use client';

import { useEffect, useRef } from 'react';
import { MonacoBinding } from 'y-monaco';
import { anchorLocalCursor } from '../../lib/monaco/anchorCursor';
import { configureMonaco, monaco } from '../../lib/monaco/setup';
import { exposeEditorForE2E } from '../../lib/monaco/e2eHook';
import { monacoUndoAdapter } from '../../lib/monaco/undoAdapter';
import { routeEditorUndo } from '../../lib/monaco/undoRouting';
import { languageForFile } from '../../shared/languages.js';

/**
 * Hosts a single Monaco editor instance. Each open tab owns a Monaco model;
 * the active tab's model is bound to its Y.Text with y-monaco, which also
 * renders remote cursors/selections from Yjs Awareness.
 */
export default function MonacoHost({ openFiles, activeFile, session, readOnly, onCursor, commands, reveal, onRevealed }) {
  const containerRef = useRef(null);
  const editorRef = useRef(null);
  const modelsRef = useRef(new Map());
  const viewStatesRef = useRef(new Map());
  const commandsRef = useRef(commands);
  const onCursorRef = useRef(onCursor);
  const sessionRef = useRef(session);
  const readOnlyRef = useRef(readOnly);

  useEffect(() => {
    commandsRef.current = commands;
    onCursorRef.current = onCursor;
    sessionRef.current = session;
    readOnlyRef.current = readOnly;
  });

  useEffect(() => {
    configureMonaco();
    const models = modelsRef.current;
    const editor = monaco.editor.create(containerRef.current, {
      model: null,
      theme: 'syncspace-dark',
      automaticLayout: true,
      fontFamily: 'ui-monospace, "Cascadia Code", "JetBrains Mono", "SF Mono", Menlo, Consolas, monospace',
      fontSize: 13.5,
      lineHeight: 21,
      padding: { top: 18, bottom: 18 },
      minimap: { enabled: false },
      scrollBeyondLastLine: false,
      smoothScrolling: true,
      cursorBlinking: 'smooth',
      cursorWidth: 2,
      renderLineHighlight: 'line',
      tabSize: 2,
      wordWrap: 'off',
      bracketPairColorization: { enabled: true },
      guides: { indentation: true },
      fixedOverflowWidgets: true,
      ariaLabel: 'Code editor',
    });
    editorRef.current = editor;

    const sub = editor.onDidChangeCursorSelection((e) => {
      const model = editor.getModel();
      const sel = e.selection;
      onCursorRef.current?.({
        line: sel.positionLineNumber,
        column: sel.positionColumn,
        selected: model ? model.getValueInRange(sel).length : 0,
      });
    });
    const { KeyMod, KeyCode } = monaco;
    editor.addCommand(KeyMod.CtrlCmd | KeyCode.KeyB, () => commandsRef.current?.toggleSidebar());
    editor.addCommand(KeyMod.CtrlCmd | KeyCode.KeyS, () => commandsRef.current?.save());
    editor.addCommand(KeyMod.Alt | KeyCode.KeyW, () => commandsRef.current?.closeTab());
    editor.addCommand(KeyMod.CtrlCmd | KeyCode.KeyP, () => commandsRef.current?.quickOpen());
    editor.addCommand(KeyMod.CtrlCmd | KeyMod.Shift | KeyCode.KeyP, () => commandsRef.current?.commandPalette());
    editor.addCommand(KeyMod.CtrlCmd | KeyMod.Shift | KeyCode.KeyF, () => commandsRef.current?.searchFiles());
    // M3-T4: every undo/redo entry point goes to the active file's session
    // UndoManager; Monaco's own history is never used.
    const unrouteUndo = routeEditorUndo(monaco, editor, {
      getUndo: () => sessionRef.current?.undo ?? null,
      isReadOnly: () => !!readOnlyRef.current || !sessionRef.current || sessionRef.current.isReadOnly(),
    });
    const unexpose = exposeEditorForE2E(editor, monaco);

    return () => {
      unexpose();
      unrouteUndo();
      sub.dispose();
      editor.dispose();
      for (const m of models.values()) m.dispose();
      models.clear();
      editorRef.current = null;
    };
  }, []);

  // Dispose models of tabs that were closed; keep language in sync with renames.
  useEffect(() => {
    const models = modelsRef.current;
    const open = new Map(openFiles.map((f) => [f.id, f]));
    for (const [id, model] of models) {
      if (!open.has(id)) {
        model.dispose();
        models.delete(id);
        viewStatesRef.current.delete(id);
      } else {
        const lang = languageForFile(open.get(id).name);
        if (model.getLanguageId() !== lang) monaco.editor.setModelLanguage(model, lang);
      }
    }
  }, [openFiles]);

  const activeId = activeFile?.id;
  const activeName = activeFile?.name;
  useEffect(() => {
    const editor = editorRef.current;
    if (!editor) return undefined;
    if (!activeId || !session) {
      editor.setModel(null);
      return undefined;
    }
    const viewStates = viewStatesRef.current;
    let model = modelsRef.current.get(activeId);
    if (!model || model.isDisposed()) {
      model = monaco.editor.createModel('', languageForFile(activeName), monaco.Uri.parse(`inmemory://syncspace/${activeId}`));
      model.setEOL(monaco.editor.EndOfLineSequence.LF);
      modelsRef.current.set(activeId, model);
    }
    editor.setModel(model);
    // The shared document always uses LF. Load its content and pin the model's
    // EOL *before* binding: model.setValue() resets the EOL to the platform
    // default (CRLF on Windows), and an EOL change made after binding would be
    // reported as a whole-document replace. A CRLF model would put "\r\n" into
    // the Y.Text and shift every offset for LF collaborators.
    const initial = session.ytext.toString();
    if (model.getValue() !== initial) model.setValue(initial);
    model.setEOL(monaco.editor.EndOfLineSequence.LF);
    const binding = new MonacoBinding(session.ytext, model, new Set([editor]), session.awareness);
    const unanchor = anchorLocalCursor(editor, model, session.ytext);
    // M3: this binding is the session UndoManager's only tracked origin while the
    // file is shown; undo entry points reach it through routeEditorUndo.
    const detachUndo = session.undo.attach(monacoUndoAdapter(editor, model, binding));
    const compositionStart = editor.onDidCompositionStart(() => session.undo.beginComposition());
    const compositionEnd = editor.onDidCompositionEnd(() => session.undo.endComposition());
    const viewState = viewStates.get(activeId);
    if (viewState) editor.restoreViewState(viewState);
    editor.focus();
    return () => {
      if (editor.getModel() === model) viewStates.set(activeId, editor.saveViewState());
      compositionStart.dispose();
      compositionEnd.dispose();
      detachUndo();
      unanchor();
      binding.destroy();
      // Our cursor leaves this file: stop showing it to collaborators.
      if (!session.destroyed) session.awareness.setLocalStateField('selection', null);
    };
    // activeName intentionally omitted: renames must not rebind the document.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeId, session]);

  useEffect(() => {
    editorRef.current?.updateOptions({ readOnly: !!readOnly, domReadOnly: !!readOnly });
  }, [readOnly]);

  // Search results (M5-T7): select the match once the file is shown and its
  // content has arrived. Only the selection and scroll position change; the
  // document, its binding and any unsaved edits are untouched.
  const onRevealedRef = useRef(onRevealed);
  useEffect(() => {
    onRevealedRef.current = onRevealed;
  });
  useEffect(() => {
    const editor = editorRef.current;
    if (!editor || !reveal || !session || reveal.fileId !== activeId) return undefined;
    let done = false;
    const apply = () => {
      const model = editor.getModel();
      if (done || !model || model.isDisposed() || model.uri.path !== `/${reveal.fileId}`) return;
      // Wait for the first sync unless the line is already there.
      if (!session.state.synced && model.getLineCount() < reveal.line) return;
      done = true;
      const line = Math.min(reveal.line, model.getLineCount());
      const startColumn = Math.min(reveal.column, model.getLineMaxColumn(line));
      const endColumn = Math.min(startColumn + (reveal.length || 0), model.getLineMaxColumn(line));
      const range = new monaco.Range(line, startColumn, line, endColumn);
      editor.setSelection(range);
      editor.revealRangeInCenter(range);
      editor.focus();
      onRevealedRef.current?.(reveal.nonce);
    };
    apply();
    if (done) return undefined;
    // Content arrives inside a remote Yjs transaction, and anchorLocalCursor puts
    // the caret back where it was when that transaction ends: select afterwards.
    let timer = null;
    const later = () => {
      if (!timer) timer = setTimeout(() => {
        timer = null;
        apply();
      }, 0);
    };
    const unsubscribe = session.subscribe(later);
    const sub = editor.onDidChangeModelContent(later);
    return () => {
      clearTimeout(timer);
      unsubscribe();
      sub.dispose();
    };
  }, [reveal, activeId, session]);

  return <div ref={containerRef} className="absolute inset-0" data-testid="monaco-container" />;
}
