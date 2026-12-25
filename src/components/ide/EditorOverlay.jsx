'use client';

import { useMemo } from 'react';
import { loginUrl } from '../../lib/api';
import { remoteCursorCss, useRoomState } from '../../lib/collab/hooks';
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
  return null;
}
