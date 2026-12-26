'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from '../../lib/api';
import { Avatar, Button, cx, Dialog, ErrorBanner, Spinner, TextField } from '../ui/primitives';
import InvitationsPanel from './InvitationsPanel';

const ROLE_NAMES = { owner: 'Owner', editor: 'Editor', viewer: 'Viewer' };
const SELECT_CLASS = 'h-7 rounded-md border border-border bg-elevated px-1.5 text-xs text-fg disabled:opacity-60';

export default function MembersDialog({ open, onClose, workspace, currentUser, onlineUserIds, onLeft }) {
  const [state, setState] = useState({ status: 'loading', members: [], error: null });
  const [email, setEmail] = useState('');
  const [newRole, setNewRole] = useState('editor');
  const [changingRole, setChangingRole] = useState(null);
  const [addError, setAddError] = useState(null);
  const [addErrorCode, setAddErrorCode] = useState(null);
  // The invitation form's values (M4-T9); null while it is closed.
  const [inviteDraft, setInviteDraft] = useState(null);
  const [adding, setAdding] = useState(false);
  const [removing, setRemoving] = useState(null);
  const [confirmRemove, setConfirmRemove] = useState(null);
  const inputRef = useRef(null);
  const isOwner = workspace?.role === 'owner';

  const load = useCallback(async () => {
    if (!workspace) return;
    setState((s) => ({ ...s, status: 'loading', error: null }));
    try {
      const { members } = await api(`/api/workspaces/${workspace.id}/members`);
      setState({ status: 'ready', members, error: null });
    } catch (err) {
      setState({ status: 'error', members: [], error: err.message });
    }
  }, [workspace]);

  useEffect(() => {

    if (open) load();
  }, [open, load]);

  async function onAdd(e) {
    e.preventDefault();
    setAddError(null);
    setAddErrorCode(null);
    setAdding(true);
    try {
      const { member } = await api(`/api/workspaces/${workspace.id}/members`, { method: 'POST', body: { email, role: newRole } });
      setState((s) => ({ ...s, members: [...s.members, member] }));
      setEmail('');
    } catch (err) {
      setAddError(err.message);
      setAddErrorCode(err.code ?? null);
    } finally {
      setAdding(false);
    }
  }

  async function changeRole(member, role) {
    setChangingRole(member.id);
    try {
      const { member: updated } = await api(`/api/workspaces/${workspace.id}/members/${member.id}`, { method: 'PATCH', body: { role } });
      setState((s) => ({ ...s, error: null, members: s.members.map((m) => (m.id === updated.id ? updated : m)) }));
    } catch (err) {
      setState((s) => ({ ...s, error: err.message }));
    } finally {
      setChangingRole(null);
    }
  }

  async function doRemove(member) {
    setRemoving(member.id);
    try {
      await api(`/api/workspaces/${workspace.id}/members/${member.id}`, { method: 'DELETE' });
      if (member.id === currentUser.id) {
        onLeft();
        return;
      }
      setState((s) => ({ ...s, members: s.members.filter((m) => m.id !== member.id) }));
    } catch (err) {
      setState((s) => ({ ...s, error: err.message }));
    } finally {
      setRemoving(null);
      setConfirmRemove(null);
    }
  }

  if (confirmRemove) {
    const self = confirmRemove.id === currentUser.id;
    return (
      <Dialog
        open
        onClose={() => setConfirmRemove(null)}
        title={self ? 'Leave workspace?' : `Remove ${confirmRemove.name}?`}
        description={
          self
            ? 'You will lose access to every file in this workspace immediately.'
            : `${confirmRemove.name} will lose access immediately and be disconnected from any open files.`
        }
        footer={
          <>
            <Button onClick={() => setConfirmRemove(null)}>Cancel</Button>
            <Button variant="danger" loading={removing === confirmRemove.id} onClick={() => doRemove(confirmRemove)}>
              {self ? 'Leave' : 'Remove'}
            </Button>
          </>
        }
      />
    );
  }

  return (
    <Dialog
      open={open}
      onClose={onClose}
      title="Workspace members"
      description="Editors can open and edit every file in this workspace; viewers can open files but not change them. While a file is open, other members see your edits, cursor and selection in real time; presence is not stored."
      initialFocusRef={isOwner ? inputRef : undefined}
      footer={<Button onClick={onClose}>Done</Button>}
    >
      {isOwner && (
        <form onSubmit={onAdd} className="mb-4 flex items-start gap-2">
          <TextField
            ref={inputRef}
            className="flex-1"
            type="email"
            aria-label="Email of an existing SyncSpace user"
            placeholder="teammate@example.com"
            value={email}
            onChange={(e) => {
              setEmail(e.target.value);
              setAddError(null);
              setAddErrorCode(null);
            }}
            error={addError}
            hint="Adds an existing SyncSpace account with a verified email address. For anyone else, invite them by email below."
          />
          <select aria-label="Role for the new member" className={cx(SELECT_CLASS, 'h-9')} value={newRole} onChange={(e) => setNewRole(e.target.value)}>
            <option value="editor">Editor</option>
            <option value="viewer">Viewer</option>
          </select>
          <Button type="submit" variant="primary" loading={adding} disabled={!email.trim()}>
            Add
          </Button>
        </form>
      )}
      {isOwner && addErrorCode === 'user_not_found' && !inviteDraft && (
        <div className="-mt-2 mb-4">
          <Button
            size="sm"
            onClick={() => {
              setInviteDraft({ email: email.trim(), role: newRole });
              setAddError(null);
              setAddErrorCode(null);
            }}
          >
            Invite {email.trim()} by email instead
          </Button>
        </div>
      )}
      {state.status === 'loading' && (
        <div className="flex items-center gap-2 py-3 text-sm text-muted" role="status">
          <Spinner /> Loading members…
        </div>
      )}
      {state.error && (
        <ErrorBanner onRetry={load} className="mb-2">
          {state.error}
        </ErrorBanner>
      )}
      {state.status === 'ready' && (
        <ul className="max-h-64 divide-y divide-border overflow-y-auto rounded-md border border-border" aria-label="Members">
          {state.members.map((m) => {
            const online = onlineUserIds.has(m.id);
            const canRemove = (isOwner && m.role !== 'owner') || (!isOwner && m.id === currentUser.id);
            return (
              <li key={m.id} className="flex items-center gap-3 px-3 py-2">
                <span className="relative">
                  <Avatar name={m.name} color={m.color} size={28} />
                  {online && <span className="absolute -bottom-0.5 -right-0.5 h-2.5 w-2.5 rounded-full bg-ok ring-2 ring-surface" title="Online" />}
                </span>
                <div className="min-w-0 flex-1">
                  <p className="truncate text-sm">
                    {m.name}
                    {m.id === currentUser.id && <span className="text-muted"> (you)</span>}
                    {m.emailVerified === false && (
                      <span
                        data-testid="unverified-badge"
                        title="This account has not verified its email address. It keeps its access here, but cannot be added to new workspaces until it does."
                        className="ml-2 rounded border border-warn/40 px-1 py-px text-[10px] font-medium uppercase tracking-wide text-warn"
                      >
                        Unverified
                      </span>
                    )}
                  </p>
                  <p className="truncate text-xs text-muted">{m.email}</p>
                </div>
                {isOwner && m.role !== 'owner' ? (
                  <select
                    aria-label={`Role for ${m.name}`}
                    className={SELECT_CLASS}
                    value={m.role}
                    disabled={changingRole === m.id}
                    onChange={(e) => changeRole(m, e.target.value)}
                  >
                    <option value="editor">Editor</option>
                    <option value="viewer">Viewer</option>
                  </select>
                ) : (
                  <span className="text-xs text-subtle" data-testid="member-role">
                    {ROLE_NAMES[m.role] ?? m.role}
                  </span>
                )}
                {canRemove && (
                  <Button size="sm" variant="ghost" onClick={() => setConfirmRemove(m)}>
                    {m.id === currentUser.id ? 'Leave' : 'Remove'}
                  </Button>
                )}
              </li>
            );
          })}
        </ul>
      )}
      {isOwner && open && <InvitationsPanel workspace={workspace} draft={inviteDraft} setDraft={setInviteDraft} />}
    </Dialog>
  );
}
