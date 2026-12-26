'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useCallback, useEffect, useRef, useState } from 'react';
import { api, ApiError, loginUrl } from '../lib/api';
import { forgetInviteToken, INVITE_PATH, takeInviteToken } from '../lib/invitation-token';
import { Button, ErrorBanner, FullPageLoading, FullPageMessage, Logo } from './ui/primitives';

// The page an invitation link opens (architecture §5.3, M4-T5/T6/T13).
// Shows what the invitation is for (masked address), then lets the right,
// verified account accept it. Signing in, registering and verifying happen in
// the same tab and come back here; the server decides everything.

export const INVITE_NO_MAIL_TEXT = "This server can't send email. Ask the workspace owner or an administrator to verify your address.";
const roleText = (role) => (role === 'viewer' ? 'a viewer (read-only)' : 'an editor');

export default function AcceptInvitation() {
  const router = useRouter();
  const [state, setState] = useState({ status: 'loading' });
  const [token, setToken] = useState(null);
  const [acceptState, setAcceptState] = useState({ status: 'idle' });
  const [verifyState, setVerifyState] = useState({ status: 'idle', message: null });
  const started = useRef(false);

  const loadMe = useCallback(async () => {
    try {
      return await api('/api/auth/me');
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) return null;
      throw err;
    }
  }, []);

  useEffect(() => {
    if (started.current) return;
    started.current = true;
    (async () => {
      const t = takeInviteToken();
      if (!t) {
        setState({ status: 'invalid', message: 'This link is incomplete. Open the invitation link again.' });
        return;
      }
      setToken(t);
      try {
        const [{ invitation }, me] = await Promise.all([api('/api/invitations/preview', { method: 'POST', body: { token: t } }), loadMe()]);
        setState({ status: 'ready', invitation, me });
      } catch (err) {
        if (err instanceof ApiError && err.code === 'invalid_invitation') forgetInviteToken();
        setState({ status: 'invalid', message: err.message });
      }
    })();
  }, [loadMe]);

  async function refreshMe() {
    try {
      const me = await loadMe();
      setState((s) => ({ ...s, me }));
      setAcceptState({ status: 'idle' });
    } catch (err) {
      setAcceptState({ status: 'error', message: err.message });
    }
  }

  async function accept() {
    setAcceptState({ status: 'accepting' });
    try {
      const res = await api('/api/invitations/accept', { method: 'POST', body: { token } });
      forgetInviteToken();
      setAcceptState({ status: 'accepted' });
      router.replace(`/w/${res.workspace.id}`);
    } catch (err) {
      if (err instanceof ApiError && err.code === 'invalid_invitation') {
        forgetInviteToken();
        setState({ status: 'invalid', message: err.message });
        return;
      }
      if (err instanceof ApiError && err.code === 'already_member') forgetInviteToken();
      setAcceptState({ status: 'error', code: err.code, message: err.message, details: err.details });
    }
  }

  async function sendVerification() {
    setVerifyState({ status: 'sending', message: null });
    try {
      const res = await api('/api/auth/verify-email/request', { method: 'POST', body: {} });
      if (res.alreadyVerified) {
        setVerifyState({ status: 'idle', message: null });
        await refreshMe();
      } else {
        setVerifyState({
          status: 'sent',
          message: `We sent a link to ${state.me.user.email}. Open it in this browser tab; you can then come back here to accept.`,
        });
      }
    } catch (err) {
      setVerifyState({ status: 'error', message: err.message });
    }
  }

  async function signOut() {
    try {
      await api('/api/auth/logout', { method: 'POST', body: {} });
    } finally {
      router.replace(loginUrl(INVITE_PATH));
    }
  }

  if (state.status === 'loading') return <FullPageLoading label="Opening invitation…" />;
  if (state.status === 'invalid') {
    return (
      <FullPageMessage title="This invitation can't be used" action={<Link className="text-accent underline" href="/">Go to SyncSpace</Link>}>
        <p>{state.message}</p>
        <p className="mt-2">Ask the workspace owner to send you a new invitation.</p>
      </FullPageMessage>
    );
  }

  const { invitation, me } = state;
  const user = me?.user ?? null;
  const mailAvailable = me?.mail?.available ?? invitation.mailAvailable;
  const unverified = user && !user.emailVerified;

  return (
    <main className="flex h-full items-center justify-center overflow-auto p-6">
      <div className="w-full max-w-md">
        <div className="mb-8 flex justify-center">
          <Logo className="text-lg" />
        </div>
        <section className="rounded-lg border border-border bg-panel p-6" data-testid="invite-preview">
          <h1 className="text-base font-semibold">You&apos;re invited to {invitation.workspaceName}</h1>
          <p className="mt-2 text-sm text-muted">
            {invitation.inviterName ? `${invitation.inviterName} invited you` : 'You were invited'} to join as {roleText(invitation.role)}. This invitation is for{' '}
            <span className="font-medium text-fg" data-testid="invite-email">{invitation.email}</span> and expires{' '}
            {new Date(invitation.expiresAt).toLocaleDateString()}.
          </p>

          {!user && (
            <div className="mt-5 flex flex-col gap-3">
              <p className="text-sm text-muted">Sign in, or create an account, with that email address to accept.</p>
              <div className="flex flex-wrap gap-2">
                <Link className="inline-flex h-9 items-center rounded-md bg-accent-strong px-3.5 text-sm font-medium text-white hover:bg-accent" href={loginUrl(INVITE_PATH)}>
                  Sign in
                </Link>
                <Link
                  className="inline-flex h-9 items-center rounded-md border border-border bg-elevated px-3.5 text-sm font-medium hover:border-border-strong hover:bg-hover"
                  href={`/register?next=${encodeURIComponent(INVITE_PATH)}`}
                >
                  Create an account
                </Link>
              </div>
            </div>
          )}

          {user && (
            <p className="mt-4 text-sm text-muted">
              Signed in as <span className="font-medium text-fg">{user.email}</span>.
            </p>
          )}

          {unverified && (
            <div role="status" data-testid="invite-verify" className="mt-4 rounded-md border border-warn/40 bg-warn/10 px-4 py-3 text-sm">
              <p className="font-medium text-fg">Verify your email address to accept this invitation.</p>
              {mailAvailable ? (
                <div className="mt-2 flex flex-wrap items-center gap-2">
                  <Button size="sm" variant="primary" loading={verifyState.status === 'sending'} disabled={verifyState.status === 'sent'} onClick={sendVerification}>
                    {verifyState.status === 'sent' ? 'Email sent' : 'Send verification email'}
                  </Button>
                  <Button size="sm" onClick={refreshMe}>I&apos;ve verified it</Button>
                  {verifyState.message && <p className={verifyState.status === 'error' ? 'w-full text-danger' : 'w-full text-muted'}>{verifyState.message}</p>}
                </div>
              ) : (
                <div className="mt-1 flex flex-col items-start gap-2">
                  <p className="text-muted" data-testid="invite-no-mail">{INVITE_NO_MAIL_TEXT}</p>
                  <p className="text-muted">Keep this invitation link. Once your address is verified, open it again (or press the button) to accept.</p>
                  <Button size="sm" onClick={refreshMe}>Check again</Button>
                </div>
              )}
            </div>
          )}

          {user && !unverified && (
            <div className="mt-5">
              <Button variant="primary" loading={acceptState.status === 'accepting' || acceptState.status === 'accepted'} onClick={accept}>
                Accept invitation
              </Button>
            </div>
          )}

          {acceptState.status === 'error' && (
            <div className="mt-4" data-testid="invite-error">
              <ErrorBanner>{acceptState.message}</ErrorBanner>
              {acceptState.code === 'invitation_email_mismatch' && (
                <Button size="sm" className="mt-2" onClick={signOut}>Sign out and use another account</Button>
              )}
              {acceptState.code === 'already_member' && acceptState.details?.workspaceId && (
                <Link className="mt-2 inline-block text-sm text-accent underline" href={`/w/${acceptState.details.workspaceId}`}>Open the workspace</Link>
              )}
              {acceptState.code === 'email_unverified' && (
                <Button size="sm" className="mt-2" onClick={refreshMe}>Check again</Button>
              )}
            </div>
          )}
        </section>
      </div>
    </main>
  );
}
