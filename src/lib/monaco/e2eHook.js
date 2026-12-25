// Test hook for the production-build Playwright suite (M3-T4): Playwright sets
// `window.__SYNCSPACE_E2E_HOOKS__ = true` with an init script before the app
// loads, and only then is the editor published, so a spec can call
// `editor.trigger` and watch Monaco's own history through public API. Inert
// otherwise. It gives page scripts nothing they could not already reach: the
// editor lives in the same page.
export function exposeEditorForE2E(editor, monaco) {
  if (typeof window === 'undefined' || window.__SYNCSPACE_E2E_HOOKS__ !== true) return () => {};
  window.__syncspaceE2E = { editor, monaco };
  return () => {
    if (window.__syncspaceE2E?.editor === editor) delete window.__syncspaceE2E;
  };
}
