// Loads Monaco from the local bundle (no CDN) and configures its web workers
// and the SyncSpace theme. Imported only from client components rendered
// with ssr:false, because Monaco requires a browser environment.
import * as monaco from 'monaco-editor';

if (typeof self !== 'undefined' && !self.MonacoEnvironment) {
  self.MonacoEnvironment = {
    getWorker(_workerId, label) {
      switch (label) {
        case 'json':
          return new Worker(new URL('monaco-editor/language/json/json.worker.js', import.meta.url), { type: 'module' });
        case 'css':
        case 'scss':
        case 'less':
          return new Worker(new URL('monaco-editor/language/css/css.worker.js', import.meta.url), { type: 'module' });
        case 'html':
        case 'handlebars':
        case 'razor':
          return new Worker(new URL('monaco-editor/language/html/html.worker.js', import.meta.url), { type: 'module' });
        case 'typescript':
        case 'javascript':
          return new Worker(new URL('monaco-editor/language/typescript/ts.worker.js', import.meta.url), { type: 'module' });
        default:
          return new Worker(new URL('monaco-editor/editor/editor.worker.js', import.meta.url), { type: 'module' });
      }
    },
  };
}

let configured = false;
export function configureMonaco() {
  if (configured) return monaco;
  configured = true;

  // Files are edited in isolation (no project-wide module resolution in
  // Phase 1), so semantic "cannot find module" errors would be noise.
  // monaco-editor >= 0.55 exposes the TypeScript service as `monaco.typescript`.
  const ts = monaco.typescript || monaco.languages.typescript;
  if (ts?.typescriptDefaults) {
    ts.typescriptDefaults.setDiagnosticsOptions({ noSemanticValidation: true, noSyntaxValidation: false });
    ts.javascriptDefaults.setDiagnosticsOptions({ noSemanticValidation: true, noSyntaxValidation: false });
    const compilerOptions = { allowJs: true, allowNonTsExtensions: true, jsx: ts.JsxEmit?.React ?? 2, target: ts.ScriptTarget?.ESNext ?? 99 };
    ts.typescriptDefaults.setCompilerOptions(compilerOptions);
    ts.javascriptDefaults.setCompilerOptions(compilerOptions);
  }

  monaco.editor.defineTheme('syncspace-dark', {
    base: 'vs-dark',
    inherit: true,
    rules: [
      { token: 'comment', foreground: '6b7280', fontStyle: 'italic' },
      { token: 'keyword', foreground: 'c792ea' },
      { token: 'string', foreground: 'a5d6a7' },
      { token: 'number', foreground: 'f5b84d' },
      { token: 'type', foreground: '7dd3fc' },
    ],
    colors: {
      'editor.background': '#16171b',
      'editor.foreground': '#e6e7ea',
      'editorLineNumber.foreground': '#4b4f58',
      'editorLineNumber.activeForeground': '#a1a4ad',
      'editor.lineHighlightBackground': '#1d1f2480',
      'editor.lineHighlightBorder': '#00000000',
      'editorCursor.foreground': '#ffffff',
      'editor.selectionBackground': '#6ea8fe40',
      'editor.inactiveSelectionBackground': '#6ea8fe20',
      'editorIndentGuide.background1': '#25272d',
      'editorIndentGuide.activeBackground1': '#3a3d45',
      'editorWidget.background': '#1d1f24',
      'editorWidget.border': '#2a2c32',
      'editorGutter.background': '#16171b',
      'scrollbarSlider.background': '#3a3d4566',
      'scrollbarSlider.hoverBackground': '#3a3d45aa',
      'focusBorder': '#6ea8fe80',
    },
  });
  return monaco;
}

export { monaco };
