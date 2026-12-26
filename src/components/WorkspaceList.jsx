'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useCallback, useEffect, useState } from 'react';
import { api } from '../lib/api';
import { useSession } from '../lib/useSession';
import { Avatar, Button, ErrorBanner, FullPageLoading, FullPageMessage, Logo, Spinner, TextField } from './ui/primitives';
import VerifyEmailBanner from './VerifyEmailBanner';
import DeletedWorkspaces from './DeletedWorkspaces';

export default function WorkspaceList() {
  const router = useRouter();
  const session = useSession({ redirectTo: '/' });
  const [list, setList] = useState({ status: 'loading', items: [], error: null });
  const [name, setName] = useState('');
  const [createError, setCreateError] = useState(null);
  const [creating, setCreating] = useState(false);

  const load = useCallback(async () => {
    setList((l) => ({ ...l, status: 'loading', error: null }));
    try {
      const { workspaces } = await api('/api/workspaces');
      setList({ status: 'ready', items: workspaces, error: null });
    } catch (err) {
      setList({ status: 'error', items: [], error: err.message });
    }
  }, []);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    if (session.status === 'ready') load();
  }, [session.status, load]);

  async function onCreate(e) {
    e.preventDefault();
    setCreateError(null);
    setCreating(true);
    try {
      const { workspace } = await api('/api/workspaces', { method: 'POST', body: { name } });
      router.push(`/w/${workspace.id}`);
    } catch (err) {
      setCreateError(err.message);
      setCreating(false);
    }
  }

  if (session.status === 'loading') return <FullPageLoading />;
  if (session.status === 'error') {
    return (
      <FullPageMessage title="Cannot load SyncSpace" action={<Button onClick={session.reload}>Try again</Button>}>
        {session.error?.message}
      </FullPageMessage>
    );
  }

  const user = session.user;
  return (
    <div className="flex h-full flex-col">
      <header className="flex h-11 shrink-0 items-center justify-between border-b border-border bg-panel px-4">
        <Logo />
        <div className="flex items-center gap-3">
          <span className="flex items-center gap-2 text-sm text-muted">
            <Avatar name={user.name} color={user.color} size={22} />
            {user.name}
          </span>
          <Button size="sm" variant="ghost" onClick={session.logout}>
            Sign out
          </Button>
        </div>
      </header>
      <main className="scroll-thin flex-1 overflow-auto">
        <div className="mx-auto max-w-2xl px-6 py-10">
          <VerifyEmailBanner user={user} mail={session.mail} />
          <h1 className="text-xl font-semibold">Workspaces</h1>
          <p className="mt-1 text-sm text-muted">Open a workspace to edit files together in real time.</p>

          <form onSubmit={onCreate} className="mt-6 flex items-start gap-2" aria-label="Create workspace">
            <TextField
              className="flex-1"
              aria-label="New workspace name"
              placeholder="New workspace name"
              value={name}
              maxLength={80}
              onChange={(e) => setName(e.target.value)}
              error={createError}
            />
            <Button type="submit" variant="primary" loading={creating} disabled={!name.trim()}>
              Create workspace
            </Button>
          </form>

          <section className="mt-8" aria-labelledby="ws-heading">
            <h2 id="ws-heading" className="mb-2 text-xs font-medium uppercase tracking-wide text-subtle">
              Your workspaces
            </h2>
            {list.status === 'loading' && (
              <div className="flex items-center gap-2 py-6 text-sm text-muted" role="status">
                <Spinner /> Loading workspaces…
              </div>
            )}
            {list.status === 'error' && <ErrorBanner onRetry={load}>{list.error}</ErrorBanner>}
            {list.status === 'ready' && list.items.length === 0 && (
              <div className="rounded-lg border border-dashed border-border px-5 py-8 text-center text-sm text-muted">
                You are not a member of any workspace yet. Create one above, or ask a workspace owner to add you by your email
                address <span className="text-fg">{user.email}</span>.
              </div>
            )}
            {list.status === 'ready' && list.items.length > 0 && (
              <ul className="divide-y divide-border overflow-hidden rounded-lg border border-border bg-panel">
                {list.items.map((w) => (
                  <li key={w.id}>
                    <Link
                      href={`/w/${w.id}`}
                      className="flex items-center justify-between px-4 py-3 text-sm transition-colors duration-100 hover:bg-hover focus-visible:bg-hover"
                    >
                      <span className="font-medium">{w.name}</span>
                      <span className="text-xs text-subtle">{{ owner: 'Owner', editor: 'Editor', viewer: 'Viewer' }[w.role] ?? 'Member'}</span>
                    </Link>
                  </li>
                ))}
              </ul>
            )}
          </section>
          {list.status === 'ready' && <DeletedWorkspaces onRestored={load} />}
        </div>
      </main>
    </div>
  );
}
