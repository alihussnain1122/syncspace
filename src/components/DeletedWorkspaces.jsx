'use client';

import { useCallback, useEffect, useState } from 'react';
import { api } from '../lib/api';
import { Button, ErrorBanner } from './ui/primitives';

/**
 * The owner's deleted workspaces (M4-T8, approved default 4). Each can be
 * restored until 30 days after its deletion; after that the sweeper deletes it
 * forever. Shown only when there is something to restore.
 */
export default function DeletedWorkspaces({ onRestored }) {
  const [items, setItems] = useState([]);
  const [error, setError] = useState(null);
  const [busy, setBusy] = useState(null);

  const load = useCallback(async () => {
    try {
      const { workspaces } = await api('/api/workspaces/deleted');
      setItems(workspaces);
      setError(null);
    } catch (err) {
      setError(err.message);
    }
  }, []);

  useEffect(() => {
    // Fetch on mount, the same pattern as the workspace list.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    load();
  }, [load]);

  async function restore(w) {
    setBusy(w.id);
    setError(null);
    try {
      await api(`/api/workspaces/${w.id}/restore`, { method: 'POST', body: {} });
      setItems((list) => list.filter((x) => x.id !== w.id));
      onRestored?.();
    } catch (err) {
      // Reload first (the workspace may be gone or purged), then show why.
      await load();
      setError(err.message);
    } finally {
      setBusy(null);
    }
  }

  if (!items.length && !error) return null;
  return (
    <section className="mt-8" aria-labelledby="deleted-heading" data-testid="deleted-workspaces">
      <h2 id="deleted-heading" className="mb-1 text-xs font-medium uppercase tracking-wide text-subtle">
        Deleted workspaces
      </h2>
      <p className="mb-2 text-xs text-muted">Only you can see these. Restore one to give every member their access back; after the date shown it is deleted forever.</p>
      {error && (
        <ErrorBanner onRetry={load} className="mb-2">
          {error}
        </ErrorBanner>
      )}
      {items.length > 0 && (
        <ul className="divide-y divide-border overflow-hidden rounded-lg border border-border bg-panel" aria-label="Deleted workspaces">
          {items.map((w) => (
            <li key={w.id} className="flex items-center justify-between gap-3 px-4 py-3 text-sm" data-testid="deleted-workspace">
              <div className="min-w-0">
                <p className="truncate font-medium">{w.name}</p>
                <p className="text-xs text-muted">
                  {w.state === 'deleting'
                    ? 'Being deleted…'
                    : `Can be restored until ${new Date(w.restoreUntil).toLocaleDateString()}`}
                </p>
              </div>
              <Button size="sm" loading={busy === w.id} disabled={w.state !== 'trashed'} onClick={() => restore(w)}>
                Restore
              </Button>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
