'use client';

import { useCallback, useEffect, useState } from 'react';
import { api } from '../../lib/api';
import { Button, Dialog, ErrorBanner, Spinner } from '../ui/primitives';

// Trash (Phase 2 M2-T10/T11): deleted files and folders stay here for 30 days.
// Members who can edit restore them; only the owner deletes them forever.

const dateFormat = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });
const dayFormat = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium' });

export default function TrashDialog({ open, onClose, workspace }) {
  const [state, setState] = useState({ status: 'loading', items: [], error: null });
  const [busy, setBusy] = useState(null);
  const [notice, setNotice] = useState(null);
  const [confirmPurge, setConfirmPurge] = useState(null);
  const isOwner = workspace?.role === 'owner';

  const load = useCallback(async () => {
    if (!workspace) return;
    setState((s) => ({ ...s, status: 'loading', error: null }));
    try {
      const { items } = await api(`/api/workspaces/${workspace.id}/trash`);
      setState({ status: 'ready', items, error: null });
    } catch (err) {
      setState({ status: 'error', items: [], error: err.message });
    }
  }, [workspace]);

  useEffect(() => {
    if (open) {
      setNotice(null);
      load();
    }
  }, [open, load]);

  const removeItem = (id) => setState((s) => ({ ...s, items: s.items.filter((i) => i.id !== id) }));

  async function restore(item) {
    setBusy(item.id);
    try {
      const res = await api(`/api/files/${item.id}/restore`, { method: 'POST', body: {} });
      removeItem(item.id);
      setNotice(res.name !== item.name ? `Restored as "${res.name}" (a file with that name already exists).` : `Restored "${item.name}".`);
    } catch (err) {
      setState((s) => ({ ...s, error: err.message }));
    } finally {
      setBusy(null);
    }
  }

  async function purge(item) {
    setBusy(item.id);
    try {
      await api(`/api/files/${item.id}/purge`, { method: 'DELETE' });
      removeItem(item.id);
      setNotice(`Deleted "${item.name}" forever.`);
    } catch (err) {
      setState((s) => ({ ...s, error: err.message }));
    } finally {
      setBusy(null);
      setConfirmPurge(null);
    }
  }

  if (confirmPurge) {
    return (
      <Dialog
        open
        onClose={() => busy || setConfirmPurge(null)}
        title={`Delete "${confirmPurge.name}" forever?`}
        description={`This permanently removes the ${confirmPurge.type === 'folder' ? `folder and its ${confirmPurge.items - 1} item${confirmPurge.items === 2 ? '' : 's'}` : 'file'} and all of its history for every member. This cannot be undone.`}
        footer={
          <>
            <Button onClick={() => setConfirmPurge(null)} disabled={!!busy}>
              Cancel
            </Button>
            <Button variant="danger" loading={busy === confirmPurge.id} onClick={() => purge(confirmPurge)}>
              Delete forever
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
      title="Trash"
      description="Deleted files and folders are kept for 30 days, then removed automatically. Restoring brings back the content as it was when it was deleted."
      footer={<Button onClick={onClose}>Done</Button>}
    >
      {notice && (
        <p role="status" className="mb-2 text-sm text-ok" data-testid="trash-notice">
          {notice}
        </p>
      )}
      {state.status === 'loading' && (
        <div className="flex items-center gap-2 py-3 text-sm text-muted" role="status">
          <Spinner /> Loading trash…
        </div>
      )}
      {state.error && (
        <ErrorBanner onRetry={load} className="mb-2">
          {state.error}
        </ErrorBanner>
      )}
      {state.status === 'ready' && state.items.length === 0 && <p className="py-3 text-sm text-muted">The trash is empty.</p>}
      {state.status === 'ready' && state.items.length > 0 && (
        <ul className="max-h-72 divide-y divide-border overflow-y-auto rounded-md border border-border" aria-label="Trashed items">
          {state.items.map((item) => (
            <li key={item.id} className="flex items-center gap-3 px-3 py-2" data-testid="trash-item">
              <div className="min-w-0 flex-1">
                <p className="truncate text-sm">
                  {item.name}
                  {item.type === 'folder' && item.items > 1 && <span className="text-muted"> ({item.items - 1} inside)</span>}
                </p>
                <p className="truncate text-xs text-muted">
                  Deleted {dateFormat.format(new Date(item.trashedAt))}
                  {item.deletedBy?.name ? ` by ${item.deletedBy.name}` : ''} · removed after {dayFormat.format(new Date(item.purgeAfter))}
                </p>
              </div>
              <Button size="sm" onClick={() => restore(item)} loading={busy === item.id} disabled={!!busy && busy !== item.id}>
                Restore
              </Button>
              {isOwner && (
                <Button size="sm" variant="ghost" onClick={() => setConfirmPurge(item)} disabled={!!busy}>
                  Delete forever
                </Button>
              )}
            </li>
          ))}
        </ul>
      )}
    </Dialog>
  );
}
