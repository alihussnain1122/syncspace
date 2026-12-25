'use client';

import { useMemo, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { loginUrl } from '../../lib/api';
import { remoteCursorCss, useRoomState } from '../../lib/collab/hooks';
import { FROZEN_ROLE_LABEL, FROZEN_ROLE_MESSAGE, SIZE_WARNINGS, TOO_LARGE_MESSAGE } from '../../lib/collab/status';
import { Button, Spinner } from '../ui/primitives';

// Moved unchanged from IdeApp.jsx (M1-T8).

export function RemoteCursorStyles({ peers }) {
  const css = useMemo(() => remoteCursorCss(peers), [peers]);
  return <style data-testid="remote-cursor-styles">{css}</style>;
}

/**
 * A frozen tab (architecture §3.2, M4-T4): a downgrade to viewer with unsaved
 * edits, or an edit refused for size (4413). The local text stays on screen,
 * read-only; nothing is sent or merged. The user can copy it, then discard it.
 * Copy uses the Clipboard API, or on non-secure origins (no Clipboard API) a
 * read-only text area with the text selected (decision Q15).
 */
function FrozenPanel({ session, reason, onDiscard }) {
  const [copy, setCopy] = useState({ status: 'idle', text: null });
  const fallbackRef = useRef(null);
  const tooLarge = reason === 'too-large';

  async function onCopy() {
    const text = session.localText();
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      try {
        await navigator.clipboard.writeText(text);
        setCopy({ status: 'copied', text: null });
        return;
      } catch {
        // Permission refused or not allowed here: fall back below.
      }
    }
    // No Clipboard API (plain HTTP) or it refused: show the text selected in a
    // read-only text area and try the legacy copy command; Ctrl/⌘+C also works.
    flushSync(() => setCopy({ status: 'fallback', text, copied: false }));
    const ta = fallbackRef.current;
    ta.focus();
    ta.select();
    let ok = false;
    try {
      ok = document.execCommand('copy');
    } catch {
      ok = false;
    }
    if (ok) setCopy({ status: 'fallback', text, copied: true });
  }

  return (
    <div
      role="alert"
      data-testid="frozen-panel"
      data-reason={reason}
      className="absolute inset-x-0 top-0 z-20 border-b border-danger/40 bg-surface px-3 py-2 text-sm shadow-lg"
    >
      <p className="font-medium text-danger">{tooLarge ? 'Too large — not saved' : FROZEN_ROLE_LABEL}</p>
      <p className="mt-0.5 text-muted">
        {tooLarge ? `${TOO_LARGE_MESSAGE} The file is read-only in this tab.` : `${FROZEN_ROLE_MESSAGE} The file is read-only in this tab.`}
      </p>
      <div className="mt-2 flex flex-wrap items-center gap-2">
        <Button size="sm" variant="primary" onClick={onCopy}>
          Copy unsaved text
        </Button>
        <Button size="sm" onClick={onDiscard}>
          {tooLarge ? 'Discard unsaved changes' : 'Discard and continue as viewer'}
        </Button>
        <span className="text-xs text-subtle">Copies your local version, not saved.</span>
        {(copy.status === 'copied' || copy.copied) && (
          <span role="status" className="text-xs text-ok">
            Copied to the clipboard.
          </span>
        )}
      </div>
      {copy.status === 'fallback' && (
        <div className="mt-2">
          <label className="text-xs text-muted" htmlFor="frozen-copy">
            Your local version, not saved{copy.copied ? '' : '. Press Ctrl+C (⌘C on a Mac) to copy the selected text'}:
          </label>
          <textarea
            id="frozen-copy"
            ref={fallbackRef}
            readOnly
            value={copy.text}
            data-testid="frozen-copy-text"
            className="mt-1 h-24 w-full resize-y rounded border border-border bg-bg p-2 font-mono text-xs text-fg"
          />
        </div>
      )}
    </div>
  );
}

export function EditorOverlay({ session, onCloseTab, onDiscard }) {
  const state = useRoomState(session);
  if (!state) return null;
  if (state.fatal) {
    const signedOut = state.fatal.code === 'session_expired';
    return (
      <div className="absolute inset-0 z-20 flex items-center justify-center bg-bg/85 backdrop-blur-[1px]">
        <div role="alert" className="max-w-sm rounded-lg border border-border bg-surface p-5 text-center shadow-xl">
          <p className="font-medium">{state.fatal.label}</p>
          <p className="mt-1.5 text-sm text-muted">{state.fatal.message}</p>
          <div className="mt-4 flex justify-center gap-2">
            {signedOut ? (
              <Button variant="primary" onClick={() => window.location.assign(loginUrl(window.location.pathname))}>
                Sign in again
              </Button>
            ) : null}
            <Button onClick={onCloseTab}>Close tab</Button>
          </div>
        </div>
      </div>
    );
  }
  // Frozen (4413 too large, or downgraded with unsaved edits): the document stays visible.
  if (state.frozen) return <FrozenPanel key={state.frozen} session={session} reason={state.frozen} onDiscard={onDiscard} />;
  // Size limits (M2-T3): the document stays visible; these banners do not block it.
  if (!state.everSynced) {
    return (
      <div className="absolute inset-0 z-20 flex items-center justify-center bg-[#16171b]" role="status" aria-live="polite">
        <div className="flex items-center gap-2 text-sm text-muted">
          <Spinner />
          {state.serviceIssue ? `${state.serviceIssue} Retrying…` : state.connected ? 'Loading document…' : 'Connecting…'}
        </div>
      </div>
    );
  }
  if (SIZE_WARNINGS[state.sizeStatus]) {
    return (
      <div role="status" data-testid="size-banner" data-size={state.sizeStatus} className="pointer-events-none absolute inset-x-0 top-0 z-20 border-b border-warn/40 bg-surface px-3 py-1.5 text-xs text-warn">
        {SIZE_WARNINGS[state.sizeStatus]}
      </div>
    );
  }
  return null;
}
