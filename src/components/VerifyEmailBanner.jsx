'use client';

import { useState } from 'react';
import { api } from '../lib/api';
import { Button } from './ui/primitives';

export const VERIFY_BANNER_TEXT = 'Verify your email to be added to new workspaces.';
export const NO_MAIL_TEXT = "This server can't send email. Ask an administrator to verify your address.";

/**
 * Shown to signed-in users whose email is not verified (decision Q13, M4-T15).
 * Their existing workspaces keep working; verification is needed only before
 * someone adds them to a new one.
 */
export default function VerifyEmailBanner({ user, mail }) {
  const [state, setState] = useState({ status: 'idle', message: null });
  if (!user || user.emailVerified) return null;

  async function send() {
    setState({ status: 'sending', message: null });
    try {
      const res = await api('/api/auth/verify-email/request', { method: 'POST', body: {} });
      if (res.alreadyVerified) setState({ status: 'done', message: 'Your email address is already verified. Reload the page.' });
      else setState({ status: 'sent', message: `We sent a link to ${user.email}. It works once and expires in 24 hours.` });
    } catch (err) {
      setState({ status: 'error', message: err.message });
    }
  }

  return (
    <div role="status" data-testid="verify-email-banner" className="mb-6 rounded-md border border-warn/40 bg-warn/10 px-4 py-3 text-sm">
      <p className="font-medium text-fg">{VERIFY_BANNER_TEXT}</p>
      <p className="mt-0.5 text-muted">Your current workspaces are not affected.</p>
      {mail?.available ? (
        <div className="mt-2 flex flex-wrap items-center gap-2">
          <Button size="sm" variant="primary" loading={state.status === 'sending'} disabled={state.status === 'sent'} onClick={send}>
            {state.status === 'sent' ? 'Email sent' : 'Send verification email'}
          </Button>
          {state.message && <span className={state.status === 'error' ? 'text-danger' : 'text-muted'}>{state.message}</span>}
        </div>
      ) : (
        <p className="mt-1 text-muted">{NO_MAIL_TEXT}</p>
      )}
    </div>
  );
}
