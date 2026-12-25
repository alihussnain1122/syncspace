'use client';

import { useMemo } from 'react';
import { loginUrl } from '../../lib/api';
import { remoteCursorCss, useRoomState } from '../../lib/collab/hooks';
import { SIZE_WARNINGS, TOO_LARGE_MESSAGE } from '../../lib/collab/status';
import { Button, Spinner } from '../ui/primitives';

// Moved unchanged from IdeApp.jsx (M1-T8).

export function RemoteCursorStyles({ peers }) {
  const css = useMemo(() => remoteCursorCss(peers), [peers]);
  return <style data-testid="remote-cursor-styles">{css}</style>;
}

export function EditorOverlay({ session, onCloseTab }) {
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
  // Size limits (M2-T3): the document stays visible; these banners do not block it.
  if (state.tooLarge) {
    return (
      <div role="alert" data-testid="size-banner" data-size="too-large" className="pointer-events-none absolute inset-x-0 top-0 z-20 border-b border-danger/40 bg-surface px-3 py-2 text-sm text-danger">
        {TOO_LARGE_MESSAGE} The file is read-only in this tab.
      </div>
    );
  }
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
