'use client';

import { useCallback, useEffect, useState } from 'react';
import { api } from '../../lib/api';
import { Button, cx, ErrorBanner, Spinner, TextField } from '../ui/primitives';

// Owner-only invitations (architecture §5.3, M4-T5/T9/T13): invite by email,
// see each invitation's status, revoke pending ones and email them (again).
// A manual invitation's link is shown once, right after it is created; the
// server keeps only a hash, so a lost link is recovered by emailing the
// invitation (new link) or creating it again.

const SELECT_CLASS = 'h-9 rounded-md border border-border bg-elevated px-1.5 text-xs text-fg disabled:opacity-60';
const STATUS = {
  pending: { label: 'Pending', className: 'border-accent/40 text-accent' },
  expired: { label: 'Expired', className: 'border-border text-subtle' },
  accepted: { label: 'Accepted', className: 'border-ok/40 text-ok' },
  revoked: { label: 'Revoked', className: 'border-border text-subtle' },
};
export const OWNER_NO_MAIL_TEXT =
  "This server can't send email. You'll get a link to share yourself, and an administrator must verify the invitee's email address before they can accept.";

/**
 * @param draft  null, or the invitation form's values { email, role, delivery? } (owned by the parent
 *               so "invite instead" from the add-member form can open it prefilled).
 */
export default function InvitationsPanel({ workspace, draft, setDraft }) {
  const [state, setState] = useState({ status: 'loading', invitations: [], mailAvailable: false, error: null });
  const [formError, setFormError] = useState(null);
  const [creating, setCreating] = useState(false);
  const [created, setCreated] = useState(null); // { email, link? } after a successful create
  const [busy, setBusy] = useState(null); // invitation id with an action in flight
  const [copied, setCopied] = useState(false);

  const load = useCallback(async () => {
    setState((s) => ({ ...s, status: 'loading', error: null }));
    try {
      const { invitations, mail } = await api(`/api/workspaces/${workspace.id}/invitations`);
      setState({ status: 'ready', invitations, mailAvailable: Boolean(mail?.available), error: null });
    } catch (err) {
      setState((s) => ({ ...s, status: 'error', error: err.message }));
    }
  }, [workspace]);

  useEffect(() => {
    load();
  }, [load]);

  const mailAvailable = state.mailAvailable;
  const delivery = mailAvailable ? (draft?.delivery ?? 'system') : 'manual';

  async function onCreate(e) {
    e.preventDefault();
    setFormError(null);
    setCreating(true);
    try {
      const res = await api(`/api/workspaces/${workspace.id}/invitations`, {
        method: 'POST',
        body: { email: draft.email, role: draft.role, delivery },
      });
      setCreated({ email: res.invitation.email, link: res.link ?? null });
      setCopied(false);
      setDraft(null);
      await load();
    } catch (err) {
      setFormError(err.message);
    } finally {
      setCreating(false);
    }
  }

  async function act(inv, kind) {
    setBusy(inv.id);
    setState((s) => ({ ...s, error: null }));
    try {
      if (kind === 'revoke') await api(`/api/workspaces/${workspace.id}/invitations/${inv.id}`, { method: 'DELETE' });
      else {
        await api(`/api/workspaces/${workspace.id}/invitations/${inv.id}/send`, { method: 'POST', body: {} });
        setCreated({ email: inv.email, link: null, resent: true });
      }
      await load();
    } catch (err) {
      setState((s) => ({ ...s, error: err.message }));
    } finally {
      setBusy(null);
    }
  }

  async function copyLink() {
    try {
      await navigator.clipboard.writeText(created.link);
      setCopied(true);
    } catch {
      setCopied(false);
    }
  }

  return (
    <section className="mt-5" aria-labelledby="invitations-heading">
      <div className="mb-2 flex items-center justify-between">
        <h3 id="invitations-heading" className="text-sm font-semibold">Invitations</h3>
        {!draft && (
          <Button size="sm" onClick={() => { setCreated(null); setFormError(null); setDraft({ email: '', role: 'editor' }); }}>
            Invite by email
          </Button>
        )}
      </div>

      {draft && (
        <form onSubmit={onCreate} className="mb-3 flex flex-col gap-2 rounded-md border border-border p-3" aria-label="Invite by email">
          <div className="flex items-start gap-2">
            <TextField
              className="flex-1"
              type="email"
              autoFocus
              aria-label="Email address to invite"
              placeholder="new.teammate@example.com"
              value={draft.email}
              onChange={(e) => { setDraft({ ...draft, email: e.target.value }); setFormError(null); }}
              error={formError}
            />
            <select aria-label="Role for the invitation" className={SELECT_CLASS} value={draft.role} onChange={(e) => setDraft({ ...draft, role: e.target.value })}>
              <option value="editor">Editor</option>
              <option value="viewer">Viewer</option>
            </select>
          </div>
          {mailAvailable ? (
            <fieldset className="flex flex-wrap gap-4 text-xs text-muted">
              <legend className="sr-only">How to deliver the invitation</legend>
              <label className="inline-flex items-center gap-1.5">
                <input type="radio" name="delivery" value="system" checked={delivery === 'system'} onChange={() => setDraft({ ...draft, delivery: 'system' })} />
                Send it by email
              </label>
              <label className="inline-flex items-center gap-1.5">
                <input type="radio" name="delivery" value="manual" checked={delivery === 'manual'} onChange={() => setDraft({ ...draft, delivery: 'manual' })} />
                Give me a link to share
              </label>
            </fieldset>
          ) : (
            <p role="note" className="text-xs text-muted" data-testid="invite-no-mail-owner">{OWNER_NO_MAIL_TEXT}</p>
          )}
          <p className="text-xs text-subtle">
            Only someone signed in with this exact address, after verifying it, can accept. The invitation works once and expires in 7 days.
          </p>
          <div className="flex justify-end gap-2">
            <Button size="sm" onClick={() => { setDraft(null); setFormError(null); }}>Cancel</Button>
            <Button size="sm" type="submit" variant="primary" loading={creating} disabled={!draft.email.trim()}>
              {delivery === 'system' ? 'Send invitation' : 'Create invitation link'}
            </Button>
          </div>
        </form>
      )}

      {created && (
        <div role="status" className="mb-3 rounded-md border border-border bg-bg/40 p-3 text-xs" data-testid="invite-created">
          {created.link ? (
            <>
              <p className="text-fg">
                Invitation link for <span className="font-medium">{created.email}</span>. Copy it now: it is shown only once. Share it only with that person.
              </p>
              <div className="mt-2 flex gap-2">
                <input
                  readOnly
                  aria-label="Invitation link"
                  data-testid="invite-link"
                  className="h-7 flex-1 rounded-md border border-border bg-elevated px-2 font-mono text-[11px] text-fg"
                  value={created.link}
                  onFocus={(e) => e.target.select()}
                />
                <Button size="sm" onClick={copyLink}>{copied ? 'Copied' : 'Copy'}</Button>
              </div>
              {!mailAvailable && (
                <p className="mt-2 text-muted">
                  They can register with that address using the link. An administrator then verifies their address (npm run admin:verify-email), and they open the link again to accept.
                </p>
              )}
            </>
          ) : (
            <p className="text-fg">
              {created.resent ? 'A new invitation email was sent to ' : 'Invitation emailed to '}
              <span className="font-medium">{created.email}</span>
              {created.resent ? '. Earlier links for it no longer work.' : '.'}
            </p>
          )}
        </div>
      )}

      {state.error && (
        <ErrorBanner onRetry={load} className="mb-2">
          {state.error}
        </ErrorBanner>
      )}
      {state.status === 'loading' && state.invitations.length === 0 && (
        <div className="flex items-center gap-2 py-2 text-xs text-muted" role="status">
          <Spinner /> Loading invitations…
        </div>
      )}
      {state.status !== 'loading' && state.invitations.length === 0 && !state.error && (
        <p className="text-xs text-subtle">No invitations yet.</p>
      )}
      {state.invitations.length > 0 && (
        <ul className="max-h-48 divide-y divide-border overflow-y-auto rounded-md border border-border" aria-label="Invitations">
          {state.invitations.map((inv) => {
            const status = STATUS[inv.status] ?? STATUS.revoked;
            return (
              <li key={inv.id} className="flex items-center gap-2 px-3 py-2" data-testid="invitation-row" data-status={inv.status}>
                <div className="min-w-0 flex-1">
                  <p className="truncate text-sm">{inv.email}</p>
                  <p className="truncate text-xs text-muted">
                    {inv.role === 'viewer' ? 'Viewer' : 'Editor'} · {inv.delivery === 'system' ? 'emailed' : 'link'} ·{' '}
                    {inv.status === 'pending' && `expires ${new Date(inv.expiresAt).toLocaleDateString()}`}
                    {inv.status === 'expired' && `expired ${new Date(inv.expiresAt).toLocaleDateString()}`}
                    {inv.status === 'accepted' && `accepted ${new Date(inv.usedAt).toLocaleDateString()}`}
                    {inv.status === 'revoked' && `revoked ${new Date(inv.revokedAt).toLocaleDateString()}`}
                  </p>
                </div>
                <span className={cx('rounded border px-1 py-px text-[10px] font-medium uppercase tracking-wide', status.className)} data-testid="invitation-status">
                  {status.label}
                </span>
                {inv.status === 'pending' && mailAvailable && (
                  <Button size="sm" variant="ghost" loading={busy === inv.id} onClick={() => act(inv, 'send')} title="Emails a new link; earlier links stop working.">
                    {inv.delivery === 'system' ? 'Resend' : 'Email it'}
                  </Button>
                )}
                {inv.status === 'pending' && (
                  <Button size="sm" variant="ghost" disabled={busy === inv.id} onClick={() => act(inv, 'revoke')}>
                    Revoke
                  </Button>
                )}
                {inv.status === 'expired' && (
                  <Button size="sm" variant="ghost" onClick={() => { setCreated(null); setDraft({ email: inv.email, role: inv.role }); }}>
                    Invite again
                  </Button>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
