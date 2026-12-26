'use client';

import Link from 'next/link';
import { useEffect, useRef, useState } from 'react';
import { api, ApiError, loginUrl } from '../lib/api';
import { INVITE_PATH, storedInviteToken } from '../lib/invitation-token';
import { FullPageMessage, Spinner } from './ui/primitives';

// Opens a verification link (architecture §5.4 method A). The token arrives in
// the URL fragment (never sent to any server), is removed from the address bar
// at once, and is kept in this tab's sessionStorage only while the user may
// still need to sign in. It is sent once, in a POST body.
const KEY = 'ss_verify_token';

function takeToken() {
  const hash = new URLSearchParams(window.location.hash.slice(1)).get('token');
  if (hash) {
    sessionStorage.setItem(KEY, hash);
    window.history.replaceState(null, '', window.location.pathname);
    return hash;
  }
  return sessionStorage.getItem(KEY);
}

export default function VerifyEmail() {
  const [state, setState] = useState({ status: 'verifying', message: null });
  const started = useRef(false);

  useEffect(() => {
    if (started.current) return;
    started.current = true;
    (async () => {
      const token = takeToken();
      if (!token) {
        setState({ status: 'invalid', message: 'This link is incomplete. Open the link from the email again, or request a new one.' });
        return;
      }
      try {
        await api('/api/auth/verify-email/confirm', { method: 'POST', body: { token } });
        sessionStorage.removeItem(KEY);
        setState({ status: 'verified', message: null, pendingInvite: Boolean(storedInviteToken()) });
      } catch (err) {
        if (err instanceof ApiError && err.status === 401) {
          setState({ status: 'signin', message: null });
          return;
        }
        if (err instanceof ApiError && err.status === 400) sessionStorage.removeItem(KEY);
        setState({ status: 'invalid', message: err.message });
      }
    })();
  }, []);

  if (state.status === 'verifying') {
    return (
      <FullPageMessage title="Verifying your email address">
        <span className="inline-flex items-center gap-2" role="status">
          <Spinner /> One moment…
        </span>
      </FullPageMessage>
    );
  }
  if (state.status === 'verified') {
    return (
      <FullPageMessage
        title="Email address verified"
        action={
          state.pendingInvite ? (
            <Link className="text-accent underline" href={INVITE_PATH}>Continue to your invitation</Link>
          ) : (
            <Link className="text-accent underline" href="/">Go to your workspaces</Link>
          )
        }
      >
        Workspace owners can now add you to their workspaces.
      </FullPageMessage>
    );
  }
  if (state.status === 'signin') {
    return (
      <FullPageMessage title="Sign in to finish" action={<Link className="text-accent underline" href={loginUrl('/verify-email')}>Sign in</Link>}>
        Sign in to the account this link was sent to. You will come back here to finish.
      </FullPageMessage>
    );
  }
  return (
    <FullPageMessage title="This link can't be used" action={<Link className="text-accent underline" href="/">Go to your workspaces</Link>}>
      {state.message}
    </FullPageMessage>
  );
}
