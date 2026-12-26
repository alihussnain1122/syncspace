'use client';

import dynamic from 'next/dynamic';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ApiError, loginUrl } from '../../lib/api';
import { uniqueUsers, useAwarenessPeers, useRoomState, useRoomStatus } from '../../lib/collab/hooks';
import { availableCommands } from '../../lib/ide/commands';
import { useFileSessions } from '../../lib/ide/useFileSessions';
import { useIdeShortcuts } from '../../lib/ide/useIdeShortcuts';
import { useTabs } from '../../lib/ide/useTabs';
import { useWorkspaceChannel, useWorkspacePresence } from '../../lib/ide/useWorkspaceChannel';
import { countDescendants, useWorkspaceData } from '../../lib/ide/useWorkspaceData';
import { useMediaQuery } from '../../lib/useMediaQuery';
import { useSession } from '../../lib/useSession';
import { Button, Dialog, FullPageLoading, FullPageMessage, Logo, Spinner } from '../ui/primitives';
import { EditorOverlay, RemoteCursorStyles } from './EditorOverlay';
import EditorTabs from './EditorTabs';
import ExplorerDrawer from './ExplorerDrawer';
import FileExplorer, { pathOf } from './FileExplorer';
import MembersDialog from './MembersDialog';
import { CommandPalette, MoveDialog, QuickOpen } from './NavigationDialogs';
import SearchPanel from './SearchPanel';
import TrashDialog from './TrashDialog';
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
  ['Ctrl/⌘ + P', 'Go to file (quick open)'],
  ['Ctrl/⌘ + Shift + P', 'Command palette'],
  ['Ctrl/⌘ + Shift + F', 'Search in files'],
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

export default function IdeApp({ workspaceId }) {
  const router = useRouter();
  const session = useSession();
  const user = session.user;

  const [sidebarOpen, setSidebarOpen] = useState(true);
  // Below 768px the Explorer is a drawer over the editor instead of a column.
  const wide = useMediaQuery('(min-width: 768px)');
  const closeSidebar = useCallback(() => setSidebarOpen(false), []);
  const [membersOpen, setMembersOpen] = useState(false);
  const [trashOpen, setTrashOpen] = useState(false);
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  // M5: quick open, command palette, move dialog, and palette requests to the Explorer.
  const [picker, setPicker] = useState(null); // 'quickOpen' | 'palette' | null
  const [moveTarget, setMoveTarget] = useState(null);
  const [explorerRequest, setExplorerRequest] = useState(null);
  // M5-T7: the sidebar shows the Explorer or Search; a chosen result asks the
  // editor to reveal its line once the file is shown.
  const [sidebarView, setSidebarView] = useState('explorer');
  const [searchFocus, setSearchFocus] = useState(null);
  const [reveal, setReveal] = useState(null);
  const [pendingDelete, setPendingDelete] = useState(null);
  const [deleteState, setDeleteState] = useState({ busy: false, error: null });
  const [cursor, setCursor] = useState(null);
  const [toast, setToast] = useState(null);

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
  const onRefreshError = useCallback((text) => setToast({ kind: 'error', text }), []);

  // --- workspace + file tree, tabs, sessions, presence (src/lib/ide) ----------
  const { workspace, setWorkspace, tree, nodesById, loadWorkspace, refreshWorkspace, loadTree, createNode, renameNode, moveNode, deleteNode } = useWorkspaceData({
    workspaceId,
    ready: session.status === 'ready',
    handleAuthError,
    onRefreshError,
  });
  const { tabs, activeId, setActiveId, openFile, closeTab: closeTabNow, removeTabs } = useTabs({ workspaceId, tree, nodesById });
  const onAccessDenied = useCallback(
    (message, code) => setWorkspace({ status: code === 'workspace_deleted' ? 'deleted' : 'notfound', data: null, error: message }),
    [setWorkspace],
  );
  // M4 roles: the workspace role decides whether this user may edit. A role change
  // (4405 on any socket) reloads it and applies it to every open file.
  const role = workspace.data?.role;
  const applyRoleRef = useRef(null);
  const onRoleChanged = useCallback(async () => {
    const data = await refreshWorkspace();
    if (data) applyRoleRef.current?.(data.role);
  }, [refreshWorkspace]);
  const { wsSession } = useWorkspaceChannel({ workspaceId, user, workspaceReady: workspace.status === 'ready', activeId, loadTree, onAccessDenied, onRoleChanged });
  const { getSession, activeSession, applyRole, discardSession, anyFrozen } = useFileSessions({ tabs, user, activeId, role, onRoleChanged });
  useEffect(() => {
    applyRoleRef.current = applyRole;
  });
  // A frozen tab holds text the server never confirmed (M4-T4, 4413): closing it
  // asks first, and so does leaving or reloading the page.
  const closeTab = useCallback(
    (id) => {
      if (getSession(id)?.state.frozen && !window.confirm('Close this tab? Its unsaved text will be lost. Copy it first if you need it.')) return;
      closeTabNow(id);
    },
    [getSession, closeTabNow],
  );
  useEffect(() => {
    const onBeforeUnload = (e) => {
      if (!anyFrozen()) return;
      e.preventDefault();
      e.returnValue = '';
    };
    window.addEventListener('beforeunload', onBeforeUnload);
    return () => window.removeEventListener('beforeunload', onBeforeUnload);
  }, [anyFrozen]);

  // --- file deletion ----------------------------------------------------------
  async function confirmDelete() {
    setDeleteState({ busy: true, error: null });
    try {
      removeTabs(await deleteNode(pendingDelete));
      setPendingDelete(null);
      setDeleteState({ busy: false, error: null });
    } catch (err) {
      if (handleAuthError(err)) return;
      setDeleteState({ busy: false, error: err.message });
    }
  }
  const deleteDescendantCount = useMemo(() => countDescendants(pendingDelete, tree.nodes), [pendingDelete, tree.nodes]);

  // --- presence and status ----------------------------------------------------
  const { onlineUsers, onlineUserIds, presenceByFile } = useWorkspacePresence(wsSession);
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

  // --- keyboard -------------------------------------------------------------
  const commands = useMemo(
    () => ({
      toggleSidebar: () => setSidebarOpen((o) => !o),
      quickOpen: () => setPicker('quickOpen'),
      commandPalette: () => setPicker('palette'),
      searchFiles: () => {
        setSidebarOpen(true);
        setSidebarView('search');
        setSearchFocus(Math.random());
      },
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
  useIdeShortcuts({ commands, tabs, setActiveId });

  // --- command palette (M5-T2): one handler per command in src/lib/ide/commands.js
  const activeNodeForCommands = activeId ? nodesById.get(activeId) : null;
  const askExplorer = (kind, id) => {
    setSidebarOpen(true);
    setExplorerRequest({ kind, id, nonce: Math.random() });
  };
  const COMMAND_HANDLERS = {
    quickOpen: commands.quickOpen,
    searchFiles: commands.searchFiles,
    newFile: () => askExplorer('newFile'),
    newFolder: () => askExplorer('newFolder'),
    renameFile: () => askExplorer('rename', activeId),
    moveFile: () => setMoveTarget(activeNodeForCommands),
    deleteFile: () => {
      setDeleteState({ busy: false, error: null });
      setPendingDelete(activeNodeForCommands);
    },
    closeTab: commands.closeTab,
    toggleSidebar: commands.toggleSidebar,
    saveStatus: commands.save,
    members: () => setMembersOpen(true),
    trash: () => setTrashOpen(true),
    shortcuts: () => setShortcutsOpen(true),
    allWorkspaces: () => router.push('/'),
  };

  useEffect(() => {
    if (!toast) return undefined;
    const t = setTimeout(() => setToast(null), 3500);
    return () => clearTimeout(t);
  }, [toast]);

  // Narrow screens start (and, after resizing down, continue) with the drawer closed.
  useEffect(() => {
    // Phase 1 behaviour moved unchanged in M1-T8; the React Compiler lint rules skipped it inside the old 593-line IdeApp.
    // eslint-disable-next-line react-hooks/set-state-in-effect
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
  if (workspace.status === 'deleted') {
    return (
      <FullPageMessage
        title="Workspace deleted"
        action={
          <Link href="/" className="rounded-md bg-elevated px-3.5 py-2 text-sm font-medium hover:bg-hover">
            Back to workspaces
          </Link>
        }
      >
        The owner deleted this workspace. Edits that reached the server are kept, and the owner can restore the workspace within 30 days.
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
  // activeState is read so this re-renders on every session change.
  const readOnly = !activeState || activeSession.isReadOnly();
  const canEdit = role === 'owner' || role === 'editor';

  const openSearchMatch = ({ fileId, line, column, length }) => {
    const node = nodesById.get(fileId);
    if (!node) {
      setToast({ kind: 'error', text: 'That file is no longer available.' });
      return;
    }
    openFile(node);
    setReveal({ fileId, line, column, length, nonce: Math.random() });
    if (!wide) closeSidebar();
  };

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
      onRequestMove={setMoveTarget}
      request={explorerRequest}
      onRequestHandled={(nonce) => setExplorerRequest((r) => (r?.nonce === nonce ? null : r))}
      onCollapseSidebar={closeSidebar}
      canEdit={canEdit}
    />
  );

  // Both views stay mounted (the Explorer keeps its expanded folders, Search its results).
  const viewButton = (view, label) => (
    <button
      type="button"
      aria-pressed={sidebarView === view}
      onClick={() => {
        setSidebarView(view);
        if (view === 'search') setSearchFocus(Math.random());
      }}
      className={`flex-1 px-3 py-1.5 text-xs font-medium ${sidebarView === view ? 'border-b-2 border-accent text-fg' : 'text-muted hover:text-fg'}`}
    >
      {label}
    </button>
  );
  const sidebar = (
    <div className="flex h-full flex-col">
      <div className="flex shrink-0 border-b border-border" role="group" aria-label="Sidebar view">
        {viewButton('explorer', 'Explorer')}
        {viewButton('search', 'Search')}
      </div>
      <div className="min-h-0 flex-1" hidden={sidebarView !== 'explorer'}>
        {explorer}
      </div>
      <div className="min-h-0 flex-1" hidden={sidebarView !== 'search'}>
        <SearchPanel workspaceId={workspaceId} nodesById={nodesById} focusRequest={searchFocus} onOpenMatch={openSearchMatch} onAuthError={handleAuthError} />
      </div>
    </div>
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
        onOpenTrash={() => setTrashOpen(true)}
        onLogout={session.logout}
      />
      <div className="flex min-h-0 flex-1">
        {sidebarOpen && wide && (
          <aside className="w-64 shrink-0 border-r border-border bg-panel lg:w-72" data-testid="sidebar">
            {sidebar}
          </aside>
        )}
        {sidebarOpen && !wide && <ExplorerDrawer onClose={closeSidebar}>{sidebar}</ExplorerDrawer>}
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
              reveal={reveal}
              onRevealed={(nonce) => setReveal((r) => (r?.nonce === nonce ? null : r))}
            />
            {activeSession && <EditorOverlay session={activeSession} onCloseTab={() => closeTab(activeId)} onDiscard={() => discardSession(activeId)} />}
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

      {picker === 'quickOpen' && <QuickOpen nodes={tree.nodes} openTabs={tabs} onOpen={openFile} onClose={() => setPicker(null)} />}
      {picker === 'palette' && (
        <CommandPalette
          commands={availableCommands({ canEdit, hasFile: Boolean(activeNodeForCommands) })}
          onRun={(id) => COMMAND_HANDLERS[id]()}
          onClose={() => setPicker(null)}
        />
      )}
      {moveTarget && <MoveDialog node={moveTarget} nodes={tree.nodes} onMove={moveNode} onClose={() => setMoveTarget(null)} />}

      <TrashDialog open={trashOpen} onClose={() => setTrashOpen(false)} workspace={workspace.data} />
      <MembersDialog
        open={membersOpen}
        onClose={() => setMembersOpen(false)}
        workspace={workspace.data}
        currentUser={user}
        onlineUserIds={onlineUserIds}
        onLeft={() => router.replace('/')}
        onTransferred={onRoleChanged}
        onDeleted={() => router.replace('/')}
      />

      <Dialog
        open={!!pendingDelete}
        onClose={() => !deleteState.busy && setPendingDelete(null)}
        title={pendingDelete ? `Delete ${pendingDelete.type === 'folder' ? 'folder' : 'file'} "${pendingDelete.name}"?` : ''}
        description={
          pendingDelete?.type === 'folder'
            ? `This moves the folder${deleteDescendantCount ? ` and its ${deleteDescendantCount} item${deleteDescendantCount === 1 ? '' : 's'}` : ''} to the trash for every member. Collaborators editing these files will be disconnected; their saved edits are kept in the trash.`
            : 'This moves the file to the trash for every member. Collaborators editing it will be disconnected; their saved edits are kept in the trash.'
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
