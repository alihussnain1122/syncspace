'use client';

import dynamic from 'next/dynamic';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from 'react';
import { api, ApiError, loginUrl } from '../../lib/api';
import { FileSession, WorkspaceSession } from '../../lib/collab/FileSession';
import { remoteCursorCss, uniqueUsers, useAwarenessPeers, useRoomState, useRoomStatus } from '../../lib/collab/hooks';
import { useMediaQuery } from '../../lib/useMediaQuery';
import { useSession } from '../../lib/useSession';
import { Button, Dialog, FullPageLoading, FullPageMessage, Logo, Spinner } from '../ui/primitives';
import EditorTabs from './EditorTabs';
import ExplorerDrawer from './ExplorerDrawer';
import FileExplorer, { pathOf } from './FileExplorer';
import MembersDialog from './MembersDialog';
import StatusBar from './StatusBar';
import TopBar from './TopBar';

const MonacoHost = dynamic(() => import('./MonacoHost'), {
  ssr: false,
  loading: () => (
    <div className="flex h-full items-center justify-center text-sm text-muted" role="status">
      <Spinner className="mr-2" /> Loading editor…
    </div>
  ),
});

const SHORTCUTS = [
  ['Ctrl/⌘ + B', 'Show or hide the sidebar'],
  ['Alt + W', 'Close the active tab'],
  ['Alt + 1…9', 'Switch to tab 1–9'],
  ['Ctrl/⌘ + S', 'Show save status (saving is automatic)'],
  ['F2', 'Rename the focused file or folder'],
  ['Delete', 'Delete the focused file or folder'],
  ['↑ ↓ ← →', 'Navigate the file tree / tabs'],
  ['Ctrl/⌘ + F', 'Find in file'],
  ['Ctrl/⌘ + Z / Shift + Z', 'Undo / redo your own edits'],
];

function tabsKey(workspaceId) {
  return `syncspace:tabs:${workspaceId}`;
}

function RemoteCursorStyles({ peers }) {
  const css = useMemo(() => remoteCursorCss(peers), [peers]);
  return <style data-testid="remote-cursor-styles">{css}</style>;
}

function EditorOverlay({ session, onCloseTab }) {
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

export default function IdeApp({ workspaceId }) {
  const router = useRouter();
  const session = useSession();
  const user = session.user;

  const [workspace, setWorkspace] = useState({ status: 'loading', data: null, error: null });
  const [tree, setTree] = useState({ status: 'loading', nodes: [], error: null });
  const [tabs, setTabs] = useState([]);
  const [activeId, setActiveId] = useState(null);
  const [sidebarOpen, setSidebarOpen] = useState(true);
  // Below 768px the Explorer is a drawer over the editor instead of a column.
  const wide = useMediaQuery('(min-width: 768px)');
  const closeSidebar = useCallback(() => setSidebarOpen(false), []);
  const [membersOpen, setMembersOpen] = useState(false);
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const [pendingDelete, setPendingDelete] = useState(null);
  const [deleteState, setDeleteState] = useState({ busy: false, error: null });
  const [cursor, setCursor] = useState(null);
  const [toast, setToast] = useState(null);
  const [wsSession, setWsSession] = useState(null);
  const sessionsRef = useRef(new Map());
  const [, bump] = useReducer((x) => x + 1, 0);
  const restoredRef = useRef(false);

  const handleAuthError = useCallback(
    (err) => {
      if (err instanceof ApiError && err.status === 401) {
        router.replace(loginUrl(`/w/${workspaceId}`));
        return true;
      }
      return false;
    },
    [router, workspaceId],
  );

  // --- workspace + file tree ---------------------------------------------
  const loadWorkspace = useCallback(async () => {
    setWorkspace((w) => ({ ...w, status: 'loading', error: null }));
    try {
      const { workspace: data } = await api(`/api/workspaces/${workspaceId}`);
      setWorkspace({ status: 'ready', data, error: null });
    } catch (err) {
      if (handleAuthError(err)) return;
      setWorkspace({ status: err.status === 404 ? 'notfound' : 'error', data: null, error: err.message });
    }
  }, [workspaceId, handleAuthError]);

  const loadTree = useCallback(
    async ({ quiet } = {}) => {
      if (!quiet) setTree((t) => ({ ...t, status: t.nodes.length ? t.status : 'loading', error: null }));
      try {
        const { nodes } = await api(`/api/workspaces/${workspaceId}/files`);
        setTree({ status: 'ready', nodes, error: null });
      } catch (err) {
        if (handleAuthError(err)) return;
        setTree((t) => ({ ...t, status: t.nodes.length ? 'ready' : 'error', error: err.message }));
        if (quiet) setToast({ kind: 'error', text: `Could not refresh files: ${err.message}` });
      }
    },
    [workspaceId, handleAuthError],
  );

  useEffect(() => {
    if (session.status !== 'ready') return;

    loadWorkspace();
    loadTree();
  }, [session.status, loadWorkspace, loadTree]);

  // --- workspace presence channel ------------------------------------------
  const loadTreeRef = useRef(loadTree);
  useEffect(() => {
    loadTreeRef.current = loadTree;
  });
  useEffect(() => {
    if (!user || workspace.status !== 'ready') return undefined;
    const s = new WorkspaceSession({ workspaceId, user, onTreeChanged: () => loadTreeRef.current({ quiet: true }) });

    setWsSession(s);
    return () => {
      s.destroy();
      setWsSession(null);
    };
  }, [user, workspace.status, workspaceId]);
  useEffect(() => {
    wsSession?.setActiveFile(activeId);
  }, [wsSession, activeId]);
  // When the workspace channel reconnects, refresh the tree in case we missed changes.
  const wsState = useRoomState(wsSession);
  const wsSynced = wsState?.synced;
  useEffect(() => {
    if (wsSynced) loadTreeRef.current({ quiet: true });
  }, [wsSynced]);

  // --- tabs ----------------------------------------------------------------
  const nodesById = useMemo(() => new Map(tree.nodes.map((n) => [n.id, n])), [tree.nodes]);

  // Restore open tabs from the previous visit once the tree is known.
  useEffect(() => {
    if (restoredRef.current || tree.status !== 'ready') return;
    restoredRef.current = true;
    try {
      const saved = JSON.parse(localStorage.getItem(tabsKey(workspaceId)) || 'null');
      if (saved && Array.isArray(saved.tabs)) {
        const valid = saved.tabs.filter((id) => nodesById.get(id)?.type === 'file').slice(0, 20);

        setTabs(valid);
        setActiveId(valid.includes(saved.active) ? saved.active : valid[0] || null);
        return;
      }
    } catch {
      /* ignore corrupt storage */
    }
    const readme = tree.nodes.find((n) => n.type === 'file' && !n.parentId && n.name.toLowerCase() === 'readme.md');
    if (readme) {
      setTabs([readme.id]);
      setActiveId(readme.id);
    }
  }, [tree.status, tree.nodes, nodesById, workspaceId]);

  useEffect(() => {
    if (!restoredRef.current) return;
    try {
      localStorage.setItem(tabsKey(workspaceId), JSON.stringify({ tabs, active: activeId }));
    } catch {
      /* storage full or disabled */
    }
  }, [tabs, activeId, workspaceId]);

  // One FileSession (Y.Doc + provider) per open tab.
  useEffect(() => {
    if (!user) return;
    const map = sessionsRef.current;
    let changed = false;
    for (const id of tabs) {
      if (!map.has(id)) {
        map.set(id, new FileSession({ fileId: id, user }));
        changed = true;
      }
    }
    for (const [id, s] of map) {
      if (!tabs.includes(id)) {
        s.destroy();
        map.delete(id);
        changed = true;
      }
    }
    if (changed) bump();
  }, [tabs, user]);
  useEffect(() => {
    const map = sessionsRef.current;
    return () => {
      for (const s of map.values()) s.destroy();
      map.clear();
    };
  }, []);

  const getSession = useCallback((id) => sessionsRef.current.get(id) || null, []);
  const activeSession = activeId ? getSession(activeId) : null;

  const openFile = useCallback((node) => {
    if (node.type !== 'file') return;
    setTabs((t) => (t.includes(node.id) ? t : [...t, node.id]));
    setActiveId(node.id);
  }, []);

  const closeTab = useCallback(
    (id) => {
      setTabs((t) => {
        const idx = t.indexOf(id);
        if (idx < 0) return t;
        const next = t.filter((x) => x !== id);
        if (id === activeId) setActiveId(next[idx] || next[idx - 1] || null);
        return next;
      });
    },
    [activeId],
  );

  // --- file operations ----------------------------------------------------
  const createNode = useCallback(
    async ({ name, type, parentId }) => {
      try {
        const { node } = await api(`/api/workspaces/${workspaceId}/files`, { method: 'POST', body: { name, type, parentId } });
        setTree((t) => ({ ...t, nodes: [...t.nodes.filter((n) => n.id !== node.id), node] }));
        return node;
      } catch (err) {
        if (handleAuthError(err)) return null;
        throw err;
      }
    },
    [workspaceId, handleAuthError],
  );

  const renameNode = useCallback(
    async (node, name) => {
      try {
        const { node: updated } = await api(`/api/files/${node.id}`, { method: 'PATCH', body: { name } });
        setTree((t) => ({ ...t, nodes: t.nodes.map((n) => (n.id === updated.id ? updated : n)) }));
      } catch (err) {
        if (handleAuthError(err)) return;
        throw err;
      }
    },
    [handleAuthError],
  );

  async function confirmDelete() {
    const node = pendingDelete;
    setDeleteState({ busy: true, error: null });
    try {
      const { deleted } = await api(`/api/files/${node.id}`, { method: 'DELETE' });
      const gone = new Set(deleted);
      setTree((t) => ({ ...t, nodes: t.nodes.filter((n) => !gone.has(n.id)) }));
      setTabs((t) => {
        const next = t.filter((id) => !gone.has(id));
        if (gone.has(activeId)) setActiveId(next[next.length - 1] || null);
        return next;
      });
      setPendingDelete(null);
      setDeleteState({ busy: false, error: null });
    } catch (err) {
      if (handleAuthError(err)) return;
      setDeleteState({ busy: false, error: err.message });
    }
  }

  const deleteDescendantCount = useMemo(() => {
    if (!pendingDelete || pendingDelete.type !== 'folder') return 0;
    let count = 0;
    const stack = [pendingDelete.id];
    while (stack.length) {
      const id = stack.pop();
      for (const n of tree.nodes) {
        if (n.parentId === id) {
          count += 1;
          stack.push(n.id);
        }
      }
    }
    return count;
  }, [pendingDelete, tree.nodes]);

  // --- presence -------------------------------------------------------------
  const workspacePeers = useAwarenessPeers(wsSession?.awareness);
  const onlineUsers = useMemo(() => uniqueUsers(workspacePeers), [workspacePeers]);
  const onlineUserIds = useMemo(() => new Set(onlineUsers.map((u) => u.id)), [onlineUsers]);
  const presenceByFile = useMemo(() => {
    const map = new Map();
    for (const u of onlineUsers) {
      if (u.isLocal) continue;
      for (const fid of u.fileIds) {
        if (!map.has(fid)) map.set(fid, []);
        map.get(fid).push(u);
      }
    }
    return map;
  }, [onlineUsers]);
  const filePeers = useAwarenessPeers(activeSession?.awareness);
  const fileUsers = useMemo(() => uniqueUsers(filePeers), [filePeers]);

  const fileStatus = useRoomStatus(activeSession);
  const wsStatus = useRoomStatus(wsSession);
  const activeState = useRoomState(activeSession);
  // With no file open, show the workspace channel's connection (it stores nothing, so never "Saved").
  const topStatus = activeSession
    ? fileStatus
    : wsStatus.kind === 'saved'
      ? { ...wsStatus, label: 'Connected', detail: 'Connected to the workspace.' }
      : wsStatus;

  // Workspace access revoked or session ended on the presence channel.
  useEffect(() => {
    if (wsState?.fatal?.code === 'access_denied') {

      setWorkspace({ status: 'notfound', data: null, error: wsState.fatal.message });
    }
  }, [wsState?.fatal]);

  // --- keyboard -------------------------------------------------------------
  const commands = useMemo(
    () => ({
      toggleSidebar: () => setSidebarOpen((o) => !o),
      closeTab: () => activeId && closeTab(activeId),
      save: () => {
        const st = activeSession?.getStatus();
        setToast({
          kind: st?.kind === 'error' ? 'error' : 'info',
          text: st?.kind === 'saved' ? 'All changes are saved. SyncSpace saves automatically.' : `${st?.label || ''} SyncSpace saves automatically.`,
        });
      },
    }),
    [activeId, closeTab, activeSession],
  );

  useEffect(() => {
    function onKey(e) {
      const mod = e.ctrlKey || e.metaKey;
      if (mod && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'b') {
        e.preventDefault();
        commands.toggleSidebar();
      } else if (mod && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 's') {
        e.preventDefault();
        commands.save();
      } else if (e.altKey && !mod && e.code === 'KeyW') {
        e.preventDefault();
        commands.closeTab();
      } else if (e.altKey && !mod && /^Digit[1-9]$/.test(e.code)) {
        const id = tabs[Number(e.code.slice(5)) - 1];
        if (id) {
          e.preventDefault();
          setActiveId(id);
        }
      }
    }
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [commands, tabs]);

  useEffect(() => {
    if (!toast) return undefined;
    const t = setTimeout(() => setToast(null), 3500);
    return () => clearTimeout(t);
  }, [toast]);

  // Narrow screens start (and, after resizing down, continue) with the drawer closed.
  useEffect(() => {
    if (!wide) setSidebarOpen(false);
  }, [wide]);

  // --- render ---------------------------------------------------------------
  if (session.status === 'loading') return <FullPageLoading label="Loading workspace…" />;
  if (session.status === 'error') {
    return (
      <FullPageMessage title="Cannot reach SyncSpace" action={<Button onClick={session.reload}>Try again</Button>}>
        {session.error?.message}
      </FullPageMessage>
    );
  }
  if (workspace.status === 'notfound') {
    return (
      <FullPageMessage
        title="Workspace unavailable"
        action={
          <Link href="/" className="rounded-md bg-elevated px-3.5 py-2 text-sm font-medium hover:bg-hover">
            Back to workspaces
          </Link>
        }
      >
        This workspace does not exist or you do not have access to it. Ask the workspace owner to add you as a member.
      </FullPageMessage>
    );
  }
  if (workspace.status === 'error') {
    return (
      <FullPageMessage title="Could not open workspace" action={<Button onClick={loadWorkspace}>Try again</Button>}>
        {workspace.error}
      </FullPageMessage>
    );
  }

  const tabItems = tabs.map((id) => {
    const node = nodesById.get(id);
    return { id, name: node?.name || 'Loading…', path: node ? pathOf(node, nodesById) : '' };
  });
  const activeNode = activeId ? nodesById.get(activeId) : null;
  const activeFile = activeId ? { id: activeId, name: activeNode?.name || '' } : null;
  const readOnly = !activeState?.everSynced || !!activeState?.fatal;

  const explorer = (
    <FileExplorer
      workspaceName={workspace.data?.name}
      nodes={tree.nodes}
      status={tree.status}
      error={tree.error}
      onRetry={() => loadTree()}
      activeFileId={activeId}
      presenceByFile={presenceByFile}
      onOpenFile={(node) => {
        openFile(node);
        // On narrow screens the drawer gets out of the way once a file is chosen.
        if (!wide && node.type === 'file') closeSidebar();
      }}
      onCreate={createNode}
      onRename={renameNode}
      onRequestDelete={(node) => {
        setDeleteState({ busy: false, error: null });
        setPendingDelete(node);
      }}
      onCollapseSidebar={closeSidebar}
    />
  );

  return (
    <div className="flex h-full flex-col" data-testid="ide">
      <TopBar
        workspace={workspace.data}
        user={user}
        onlineUsers={onlineUsers}
        status={topStatus}
        sidebarOpen={sidebarOpen}
        onToggleSidebar={commands.toggleSidebar}
        onOpenMembers={() => setMembersOpen(true)}
        onLogout={session.logout}
      />
      <div className="flex min-h-0 flex-1">
        {sidebarOpen && wide && (
          <aside className="w-64 shrink-0 border-r border-border bg-panel lg:w-72" data-testid="sidebar">
            {explorer}
          </aside>
        )}
        {sidebarOpen && !wide && <ExplorerDrawer onClose={closeSidebar}>{explorer}</ExplorerDrawer>}
        <main className="flex min-w-0 flex-1 flex-col bg-[#16171b]">
          <EditorTabs tabs={tabItems} activeId={activeId} getSession={getSession} onSelect={setActiveId} onClose={closeTab} />
          <div className="relative min-h-0 flex-1">
            {activeSession && <RemoteCursorStyles peers={filePeers} />}
            <MonacoHost
              openFiles={tabItems}
              activeFile={activeFile}
              session={activeSession}
              readOnly={readOnly}
              onCursor={setCursor}
              commands={commands}
            />
            {activeSession && <EditorOverlay session={activeSession} onCloseTab={() => closeTab(activeId)} />}
            {!activeId && (
              <div className="absolute inset-0 z-10 flex items-center justify-center bg-[#16171b]">
                <div className="max-w-xs text-center">
                  <Logo className="justify-center text-muted opacity-70" />
                  <p className="mt-4 text-sm text-muted">
                    {tree.status === 'ready' && tree.nodes.some((n) => n.type === 'file')
                      ? 'Select a file in the Explorer to start editing.'
                      : 'Create a file in the Explorer to start editing.'}
                  </p>
                  {!sidebarOpen && (
                    <Button className="mt-4" size="sm" onClick={() => setSidebarOpen(true)}>
                      Show Explorer
                    </Button>
                  )}
                  <p className="mt-6 text-xs text-subtle">Ctrl/⌘ + B toggles the sidebar</p>
                </div>
              </div>
            )}
          </div>
        </main>
      </div>
      <StatusBar activeFile={activeFile} status={fileStatus} cursor={cursor} filePeers={fileUsers} onShowShortcuts={() => setShortcutsOpen(true)} />

      {toast && (
        <div
          role={toast.kind === 'error' ? 'alert' : 'status'}
          className="fixed bottom-9 right-4 z-50 max-w-sm rounded-md border border-border bg-elevated px-3.5 py-2.5 text-sm shadow-xl"
        >
          {toast.text}
        </div>
      )}

      <MembersDialog
        open={membersOpen}
        onClose={() => setMembersOpen(false)}
        workspace={workspace.data}
        currentUser={user}
        onlineUserIds={onlineUserIds}
        onLeft={() => router.replace('/')}
      />

      <Dialog
        open={!!pendingDelete}
        onClose={() => !deleteState.busy && setPendingDelete(null)}
        title={pendingDelete ? `Delete ${pendingDelete.type === 'folder' ? 'folder' : 'file'} "${pendingDelete.name}"?` : ''}
        description={
          pendingDelete?.type === 'folder'
            ? `This permanently deletes the folder${deleteDescendantCount ? ` and its ${deleteDescendantCount} item${deleteDescendantCount === 1 ? '' : 's'}` : ''} for every member. Collaborators editing these files will be disconnected.`
            : 'This permanently deletes the file and its contents for every member. Collaborators editing it will be disconnected.'
        }
        footer={
          <>
            <Button onClick={() => setPendingDelete(null)} disabled={deleteState.busy}>
              Cancel
            </Button>
            <Button variant="danger" onClick={confirmDelete} loading={deleteState.busy}>
              Delete
            </Button>
          </>
        }
      >
        {deleteState.error && <p className="text-sm text-danger" role="alert">{deleteState.error}</p>}
      </Dialog>

      <Dialog
        open={shortcutsOpen}
        onClose={() => setShortcutsOpen(false)}
        title="Keyboard shortcuts"
        footer={<Button onClick={() => setShortcutsOpen(false)}>Close</Button>}
      >
        <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-2 text-sm">
          {SHORTCUTS.map(([k, d]) => (
            <div key={k} className="contents">
              <dt>
                <kbd className="rounded border border-border bg-bg px-1.5 py-0.5 font-mono text-xs">{k}</kbd>
              </dt>
              <dd className="text-muted">{d}</dd>
            </div>
          ))}
        </dl>
      </Dialog>
    </div>
  );
}
