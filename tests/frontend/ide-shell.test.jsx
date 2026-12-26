// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

// --- mocks -------------------------------------------------------------------
const router = { replace: vi.fn(), push: vi.fn() };
vi.mock('next/navigation', () => ({
  useRouter: () => router,
  useSearchParams: () => new URLSearchParams(),
}));

// Monaco cannot run in jsdom: replace the dynamic editor host with a probe.
vi.mock('next/dynamic', () => ({
  default: () =>
    function EditorProbe({ activeFile, session, readOnly, reveal }) {
      return (
        <div
          data-testid="editor"
          data-file={activeFile?.id || ''}
          data-has-session={String(!!session)}
          data-readonly={String(readOnly)}
          data-reveal={reveal ? `${reveal.fileId}:${reveal.line}:${reveal.column}:${reveal.length}` : ''}
        />
      );
    },
}));

const created = { files: [], workspaces: [] };
vi.mock('../../src/lib/collab/FileSession', async () => {
  const { deriveStatus } = await import('../../src/lib/collab/status.js');
  const { Awareness } = await import('y-protocols/awareness');
  const Y = await import('yjs');
  class FakeSession {
    constructor(opts) {
      this.opts = opts;
      this.listeners = new Set();
      this.doc = new Y.Doc();
      this.awareness = new Awareness(this.doc);
      this.awareness.setLocalStateField('user', opts.user);
      this.state = { online: true, connected: false, everConnected: false, synced: false, everSynced: false, unsaved: false, persistError: false, serviceIssue: null, fatal: null };
      this.status = deriveStatus(this.state);
    }
    update(p) {
      this.state = { ...this.state, ...p };
      this.status = deriveStatus(this.state);
      this.listeners.forEach((l) => l());
    }
    subscribe(l) {
      this.listeners.add(l);
      return () => this.listeners.delete(l);
    }
    getStatus() {
      return this.status;
    }
    setActiveFile() {}
    // Same rules as RoomSession.setRole / FileSession.isReadOnly (unit-tested in file-session-roles.test.js).
    setRole(role) {
      this.roles = [...(this.roles || []), role];
      this.update({ viewer: role === 'viewer', awaitingRole: false });
    }
    isReadOnly() {
      const s = this.state;
      return !s.everSynced || !!s.fatal || !!s.tooLarge || !!s.frozen || !!s.viewer || !!s.awaitingRole;
    }
    localText() {
      return 'local text';
    }
    destroy() {
      this.destroyed = true;
    }
  }
  return {
    FileSession: class extends FakeSession {
      constructor(o) {
        super(o);
        created.files.push(this);
      }
    },
    WorkspaceSession: class extends FakeSession {
      constructor(o) {
        super(o);
        created.workspaces.push(this);
      }
    },
  };
});

const { default: IdeApp } = await import('../../src/components/ide/IdeApp');

// --- fake API ----------------------------------------------------------------
const user = { id: 'u1', name: 'Alice Example', email: 'alice@example.test', color: '#f87171' };
const nodes = [
  { id: 'readme', parentId: null, name: 'README.md', type: 'file' },
  { id: 'src', parentId: null, name: 'src', type: 'folder' },
  { id: 'app', parentId: 'src', name: 'app.js', type: 'file' },
];

function mockApi(overrides = {}) {
  global.fetch = vi.fn(async (url) => {
    const path = String(url);
    const reply = (status, body) => ({ status, ok: status < 400, json: async () => body });
    if (overrides[path]) return overrides[path]();
    if (path === '/api/auth/me') return reply(200, { user });
    if (path === '/api/workspaces/w1') return reply(200, { workspace: { id: 'w1', name: 'Demo Project', role: 'owner' } });
    if (path === '/api/workspaces/w1/files') return reply(200, { nodes });
    return reply(404, { error: { code: 'not_found', message: 'Not found.' } });
  });
}

beforeEach(() => {
  created.files.length = 0;
  created.workspaces.length = 0;
  localStorage.clear();
  router.replace.mockReset();
  window.innerWidth = 1280;
  window.history.replaceState(null, '', '/w/w1');
});
afterEach(cleanup);

describe('IDE shell', () => {
  it('renders top bar, explorer, tabs and the editor for the default file', async () => {
    mockApi();
    render(<IdeApp workspaceId="w1" />);
    expect(await screen.findByTestId('workspace-name')).toBeTruthy();
    await waitFor(() => expect(screen.getByTestId('workspace-name').textContent).toBe('Demo Project'));
    expect(screen.getByRole('tree', { name: 'Workspace files' })).toBeTruthy();
    // README opens automatically on first visit
    await waitFor(() => expect(screen.getByRole('tab', { name: /README.md/ })).toBeTruthy());
    await waitFor(() => expect(screen.getByTestId('editor').dataset.hasSession).toBe('true'));
    const editor = screen.getByTestId('editor');
    expect(editor.dataset.file).toBe('readme');
    // Read-only until the document has synced from the server
    expect(editor.dataset.readonly).toBe('true');
    expect(screen.getByText('Connecting…', { selector: '.text-sm' })).toBeTruthy();
  });

  it('reflects honest connection states and unlocks editing after sync', async () => {
    mockApi();
    render(<IdeApp workspaceId="w1" />);
    await waitFor(() => expect(created.files).toHaveLength(1));
    // The session is constructed inside an effect and becomes the active session on the
    // following render; until then the top bar shows the workspace channel's status.
    await waitFor(() => expect(screen.getByTestId('editor').dataset.hasSession).toBe('true'));
    const s = created.files[0];
    act(() => s.update({ connected: true, everConnected: true }));
    expect(screen.getAllByTestId('status-indicator')[0].dataset.status).toBe('syncing');
    act(() => s.update({ synced: true, everSynced: true }));
    await waitFor(() => expect(screen.getAllByTestId('status-indicator')[0].dataset.status).toBe('saved'));
    expect(screen.getByTestId('editor').dataset.readonly).toBe('false');
    act(() => s.update({ unsaved: true }));
    expect(screen.getAllByTestId('status-indicator')[0].dataset.status).toBe('saving');
    act(() => s.update({ connected: false, synced: false }));
    expect(screen.getAllByTestId('status-indicator')[0].dataset.status).toBe('reconnecting');
    act(() => s.update({ online: false }));
    expect(screen.getAllByTestId('status-indicator')[0].dataset.status).toBe('offline');
  });

  it('makes the editor read-only when the server refused an edit as too large (M2-T3)', async () => {
    mockApi();
    render(<IdeApp workspaceId="w1" />);
    await waitFor(() => expect(created.files).toHaveLength(1));
    await waitFor(() => expect(screen.getByTestId('editor').dataset.hasSession).toBe('true'));
    const s = created.files[0];
    act(() => s.update({ connected: true, everConnected: true, synced: true, everSynced: true }));
    await waitFor(() => expect(screen.getByTestId('editor').dataset.readonly).toBe('false'));
    // What FileSession.setTooLarge() does: freeze with the too-large reason.
    act(() => s.update({ tooLarge: true, frozen: 'too-large', connected: false, unsaved: true }));
    expect(screen.getByTestId('editor').dataset.readonly).toBe('true');
    expect(screen.getAllByTestId('status-indicator')[0].dataset.status).toBe('error');
    expect(screen.getAllByTestId('status-indicator')[0].textContent).toContain('Too large — not saved');
    expect(screen.getByTestId('frozen-panel').dataset.reason).toBe('too-large');
  });

  it('a viewer gets a read-only editor, a View only badge and no file actions (M4)', async () => {
    mockApi({ '/api/workspaces/w1': () => ({ status: 200, ok: true, json: async () => ({ workspace: { id: 'w1', name: 'Demo Project', role: 'viewer' } }) }) });
    render(<IdeApp workspaceId="w1" />);
    await waitFor(() => expect(created.files).toHaveLength(1));
    const s = created.files[0];
    await waitFor(() => expect(s.roles).toContain('viewer'));
    await waitFor(() => expect(screen.getByTestId('editor').dataset.hasSession).toBe('true'));
    act(() => s.update({ connected: true, everConnected: true, synced: true, everSynced: true }));
    expect(screen.getByTestId('editor').dataset.readonly).toBe('true');
    expect(screen.getByTestId('role-badge').textContent).toBe('View only');
    expect(screen.queryByRole('button', { name: /new file/i })).toBeNull();
    expect(screen.queryByRole('button', { name: /new folder/i })).toBeNull();
  });

  it('a role change (4405) reloads the role and applies it to every open file', async () => {
    let role = 'editor';
    mockApi({ '/api/workspaces/w1': () => ({ status: 200, ok: true, json: async () => ({ workspace: { id: 'w1', name: 'Demo Project', role } }) }) });
    render(<IdeApp workspaceId="w1" />);
    await waitFor(() => expect(created.files).toHaveLength(1));
    const s = created.files[0];
    await waitFor(() => expect(s.roles).toContain('editor'));
    await waitFor(() => expect(screen.getByTestId('editor').dataset.hasSession).toBe('true'));
    act(() => s.update({ connected: true, everConnected: true, synced: true, everSynced: true }));
    expect(screen.getByTestId('editor').dataset.readonly).toBe('false');
    expect(screen.getByTestId('role-badge').textContent).toBe('Editor');
    // The server closes with 4405: the session goes read-only and asks for the new role.
    role = 'viewer';
    act(() => s.update({ awaitingRole: true }));
    expect(screen.getByTestId('editor').dataset.readonly).toBe('true');
    await act(async () => s.opts.onRoleChanged());
    await waitFor(() => expect(screen.getByTestId('role-badge').textContent).toBe('View only'));
    expect(s.state.viewer).toBe(true);
    expect(s.state.awaitingRole).toBe(false);
    expect(screen.getByTestId('editor').dataset.readonly).toBe('true');
  });

  it('a deleted workspace (4410 on the workspace channel) replaces the IDE with the "Workspace deleted" page (M4-T8)', async () => {
    mockApi();
    render(<IdeApp workspaceId="w1" />);
    await waitFor(() => expect(created.workspaces).toHaveLength(1));
    const ws = created.workspaces[0];
    act(() => ws.update({ connected: true, everConnected: true, synced: true, everSynced: true }));
    expect(screen.queryByText('Workspace deleted')).toBeNull();
    act(() => ws.update({ connected: false, fatal: { code: 'workspace_deleted', label: 'Workspace deleted', message: 'The owner deleted this workspace.' } }));
    expect(await screen.findByText('Workspace deleted')).toBeTruthy();
    expect(screen.getByText(/can restore the workspace within 30 days/)).toBeTruthy();
    expect(screen.queryByTestId('editor')).toBeNull();
    expect(screen.getByRole('link', { name: 'Back to workspaces' }).getAttribute('href')).toBe('/');
  });

  it('lost access (access_denied) still shows the generic "Workspace unavailable" page', async () => {
    mockApi();
    render(<IdeApp workspaceId="w1" />);
    await waitFor(() => expect(created.workspaces).toHaveLength(1));
    act(() => created.workspaces[0].update({ fatal: { code: 'access_denied', label: 'No access', message: 'No access.' } }));
    expect(await screen.findByText('Workspace unavailable')).toBeTruthy();
    expect(screen.queryByText('Workspace deleted')).toBeNull();
  });

  it('a frozen tab asks before closing and warns before leaving the page (M4-T4)', async () => {
    mockApi();
    render(<IdeApp workspaceId="w1" />);
    await waitFor(() => expect(created.files).toHaveLength(1));
    // Act on the session only once it is the rendered active session (as above).
    await waitFor(() => expect(screen.getByTestId('editor').dataset.hasSession).toBe('true'));
    const s = created.files[0];
    act(() => s.update({ connected: true, everConnected: true, synced: true, everSynced: true }));
    const unload = () => {
      const e = new Event('beforeunload', { cancelable: true });
      window.dispatchEvent(e);
      return e.defaultPrevented;
    };
    expect(unload()).toBe(false);
    act(() => s.update({ frozen: 'role', connected: false, unsaved: true }));
    expect(screen.getAllByTestId('status-indicator')[0].textContent).toContain('Not saved — you are now a viewer');
    expect(unload()).toBe(true);
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
    fireEvent.click(screen.getByRole('button', { name: 'Close README.md' }));
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(screen.getAllByRole('tab')).toHaveLength(1);
    expect(s.destroyed).toBeUndefined();
    // Discard replaces the session with a fresh one from the server.
    fireEvent.click(screen.getByRole('button', { name: 'Discard and continue as viewer' }));
    await waitFor(() => expect(created.files).toHaveLength(2));
    expect(s.destroyed).toBe(true);
    expect(created.files[1].opts.fileId).toBe(s.opts.fileId);
    expect(unload()).toBe(false);
    confirm.mockRestore();
  });

  it('opens a file from the explorer in a new tab with its own session', async () => {
    mockApi();
    render(<IdeApp workspaceId="w1" />);
    await screen.findByTestId('tree-folder-src');
    fireEvent.click(screen.getByTestId('tree-folder-src'));
    fireEvent.click(screen.getByTestId('tree-file-app.js'));
    await waitFor(() => expect(screen.getByTestId('editor').dataset.file).toBe('app'));
    expect(screen.getAllByRole('tab')).toHaveLength(2);
    expect(created.files.map((f) => f.opts.fileId).sort()).toEqual(['app', 'readme']);
    // Closing the tab destroys its realtime session.
    fireEvent.click(screen.getByRole('button', { name: 'Close app.js' }));
    await waitFor(() => expect(screen.getAllByRole('tab')).toHaveLength(1));
    expect(created.files.find((f) => f.opts.fileId === 'app').destroyed).toBe(true);
  });

  it('shows a fatal overlay when access to the file is lost', async () => {
    mockApi();
    render(<IdeApp workspaceId="w1" />);
    await waitFor(() => expect(created.files).toHaveLength(1));
    act(() => created.files[0].update({ fatal: { code: 'file_deleted', label: 'File deleted', message: 'This file was deleted by a collaborator.' } }));
    expect(await screen.findByText('This file was deleted by a collaborator.')).toBeTruthy();
    expect(screen.getByTestId('editor').dataset.readonly).toBe('true');
  });

  it('shows an access message for workspaces the user cannot see', async () => {
    mockApi({
      '/api/workspaces/w1': () => ({ status: 404, ok: false, json: async () => ({ error: { code: 'not_found', message: 'Workspace not found.' } }) }),
    });
    render(<IdeApp workspaceId="w1" />);
    expect(await screen.findByText('Workspace unavailable')).toBeTruthy();
    expect(created.workspaces).toHaveLength(0);
  });

  it('redirects to sign-in when the session has expired', async () => {
    mockApi({ '/api/auth/me': () => ({ status: 401, ok: false, json: async () => ({ error: { code: 'unauthenticated', message: 'x' } }) }) });
    render(<IdeApp workspaceId="w1" />);
    await waitFor(() => expect(router.replace).toHaveBeenCalledWith('/login?next=%2Fw%2Fw1'));
  });

  it('shows a retryable error when the server is unreachable', async () => {
    mockApi({ '/api/auth/me': () => Promise.reject(new TypeError('Failed to fetch')) });
    render(<IdeApp workspaceId="w1" />);
    expect(await screen.findByText('Cannot reach SyncSpace')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Try again' })).toBeTruthy();
  });

  it('toggles the sidebar with the button and Ctrl+B', async () => {
    mockApi();
    render(<IdeApp workspaceId="w1" />);
    await screen.findByTestId('sidebar');
    fireEvent.keyDown(window, { key: 'b', ctrlKey: true });
    expect(screen.queryByTestId('sidebar')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /Show sidebar/ }));
    expect(screen.getByTestId('sidebar')).toBeTruthy();
  });
});

// --- M5-T1 to T3: quick open, command palette, move -------------------------
describe('navigation (M5-T1, T2, T3)', () => {
  const navNodes = [
    { id: 'readme', parentId: null, name: 'README.md', type: 'file' },
    { id: 'src', parentId: null, name: 'src', type: 'folder' },
    { id: 'lib', parentId: 'src', name: 'lib', type: 'folder' },
    { id: 'app', parentId: 'src', name: 'app.js', type: 'file' },
    { id: 'util', parentId: 'lib', name: 'util.js', type: 'file' },
    { id: 'docs', parentId: null, name: 'docs', type: 'folder' },
  ];
  let calls;
  function mockNav({ role = 'owner', patch, search } = {}) {
    calls = [];
    global.fetch = vi.fn(async (url, init = {}) => {
      const path = String(url);
      const method = init.method || 'GET';
      const body = init.body ? JSON.parse(init.body) : undefined;
      calls.push({ method, path, body });
      const reply = (status, b) => ({ status, ok: status < 400, json: async () => b });
      if (path === '/api/auth/me') return reply(200, { user });
      if (path === '/api/workspaces/w1') return reply(200, { workspace: { id: 'w1', name: 'Demo Project', role } });
      if (path === '/api/workspaces/w1/files') return reply(200, { nodes: navNodes });
      if (method === 'PATCH' && patch) return patch(path, body, reply);
      if (search && path.startsWith('/api/workspaces/w1/search?')) return search(new URL(path, 'http://x').searchParams.get('q'), reply);
      if (path === '/api/workspaces/w1/members') return reply(200, { members: [] });
      if (path === '/api/workspaces/w1/invitations') return reply(200, { invitations: [], mail: { available: true } });
      if (path === '/api/workspaces/w1/trash') return reply(200, { items: [] });
      return reply(404, { error: { code: 'not_found', message: 'Not found.' } });
    });
  }
  async function ready() {
    render(<IdeApp workspaceId="w1" />);
    await waitFor(() => expect(screen.getByTestId('editor').dataset.file).toBe('readme'));
  }
  const press = (key, mods = {}) => {
    const e = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...mods });
    act(() => {
      window.dispatchEvent(e);
    });
    return e;
  };
  const combo = (name) => screen.getByRole('combobox', { name });
  const options = () => screen.queryAllByTestId('picker-option').map((o) => o.textContent);

  it('Ctrl+P opens quick open (and stops the print dialog); typing filters, ↓ and Enter open the file', async () => {
    mockNav();
    await ready();
    const e = press('p', { ctrlKey: true });
    expect(e.defaultPrevented).toBe(true);
    const input = combo('Go to file');
    expect(document.activeElement).toBe(input);
    // Open tabs first, then every file by path; folders are not listed.
    expect(options()).toEqual(['README.mdopen', 'src/app.js', 'src/lib/util.js']);
    fireEvent.change(input, { target: { value: 'utl' } });
    expect(options()).toEqual(['src/lib/util.js']);
    fireEvent.change(input, { target: { value: 'js' } });
    expect(options()).toEqual(['src/app.js', 'src/lib/util.js']);
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    expect(screen.getAllByTestId('picker-option')[1].getAttribute('aria-selected')).toBe('true');
    await act(async () => fireEvent.keyDown(input, { key: 'Enter' }));
    await waitFor(() => expect(screen.getByTestId('editor').dataset.file).toBe('util'));
    expect(screen.queryByTestId('picker')).toBeNull();
    // Escape closes without opening anything.
    press('P', { metaKey: true });
    fireEvent.change(combo('Go to file'), { target: { value: 'zzz' } });
    expect(screen.getByText('No file matches.')).toBeTruthy();
  });

  it('the palette runs every command in src/lib/ide/commands.js (each one checked by what it does)', async () => {
    const { IDE_COMMANDS } = await import('../../src/lib/ide/commands.js');
    const effects = {
      quickOpen: () => expect(combo('Go to file')).toBeTruthy(),
      searchFiles: () => expect(document.activeElement).toBe(screen.getByRole('searchbox', { name: 'Search in files' })),
      newFile: () => expect(screen.getByRole('textbox', { name: 'File name' })).toBeTruthy(),
      newFolder: () => expect(screen.getByRole('textbox', { name: 'Folder name' })).toBeTruthy(),
      renameFile: () => expect(screen.getByRole('textbox', { name: 'File name' }).value).toBe('README.md'),
      moveFile: () => expect(combo('Move "README.md" to…')).toBeTruthy(),
      deleteFile: () => expect(screen.getByText('Delete file "README.md"?')).toBeTruthy(),
      closeTab: () => expect(screen.queryByRole('tab', { name: /README.md/ })).toBeNull(),
      toggleSidebar: () => expect(screen.queryByTestId('sidebar')).toBeNull(),
      saveStatus: () => expect(screen.getByText(/SyncSpace saves automatically/)).toBeTruthy(),
      members: () => expect(screen.getByText('Workspace members')).toBeTruthy(),
      trash: () => expect(screen.getByRole('heading', { name: 'Trash' })).toBeTruthy(),
      shortcuts: () => expect(screen.getByText('Keyboard shortcuts')).toBeTruthy(),
      allWorkspaces: () => expect(router.push).toHaveBeenCalledWith('/'),
    };
    // Every registered command has a check, and nothing else is checked.
    expect(Object.keys(effects).sort()).toEqual(IDE_COMMANDS.map((c) => c.id).sort());
    for (const command of IDE_COMMANDS) {
      router.push.mockReset();
      localStorage.clear(); // open tabs are remembered per workspace; start each command from the same state
      mockNav();
      await ready();
      press('P', { ctrlKey: true, shiftKey: true });
      const input = combo('Command palette');
      fireEvent.change(input, { target: { value: command.title } });
      expect(options()[0]).toContain(command.title);
      await act(async () => fireEvent.keyDown(input, { key: 'Enter' }));
      await waitFor(() => effects[command.id](), { timeout: 2000 });
      cleanup();
    }
  });

  it('viewers see no editing commands in the palette, and no Move buttons', async () => {
    mockNav({ role: 'viewer' });
    await ready();
    press('p', { ctrlKey: true, shiftKey: true });
    const titles = options().join('|');
    for (const t of ['New file', 'New folder', 'Rename the open file', 'Move the open file…', 'Delete the open file…']) expect(titles).not.toContain(t);
    expect(titles).toContain('Go to file…');
    expect(titles).toContain('Close the open file');
    expect(screen.queryByRole('button', { name: /^Move / })).toBeNull();
  });

  it('the move dialog offers only valid folders, sends just the target id, and shows a refusal in place', async () => {
    let refuse = true;
    mockNav({
      patch: (path, body, reply) =>
        refuse
          ? reply(409, { error: { code: 'conflict', message: '"lib" already exists in that folder.' } })
          : reply(200, { node: { id: 'lib', parentId: body.parentId, name: 'lib', type: 'folder' } }),
    });
    await ready();
    fireEvent.click(screen.getByTestId('tree-folder-src'));
    fireEvent.click(screen.getByRole('button', { name: 'Move lib…' }));
    const input = combo('Move "lib" to…');
    // Not itself; its current folder (src) is listed but cannot be picked.
    expect(options()).toEqual(['Workspace root', 'docs', 'srccurrent folder']);
    const current = screen.getAllByTestId('picker-option')[2];
    expect(current.getAttribute('aria-disabled')).toBe('true');
    fireEvent.change(input, { target: { value: 'doc' } });
    await act(async () => fireEvent.keyDown(input, { key: 'Enter' }));
    expect(calls.find((c) => c.method === 'PATCH')).toEqual({ method: 'PATCH', path: '/api/files/lib', body: { parentId: 'docs' } });
    expect((await screen.findByRole('alert')).textContent).toContain('already exists');
    expect(combo('Move "lib" to…')).toBeTruthy();
    refuse = false;
    await act(async () => fireEvent.keyDown(combo('Move "lib" to…'), { key: 'Enter' }));
    await waitFor(() => expect(screen.queryByTestId('picker')).toBeNull());
    // The tree shows lib under docs now.
    fireEvent.click(screen.getByTestId('tree-folder-docs'));
    expect(screen.getByTestId('tree-folder-lib')).toBeTruthy();
  });

  it('a folder cannot be moved into its own subfolders: they are not offered', async () => {
    mockNav();
    await ready();
    fireEvent.click(screen.getByRole('button', { name: 'Move src…' }));
    expect(options()).toEqual(['Workspace rootcurrent folder', 'docs']);
  });

  // --- M5-T7: search panel ---------------------------------------------------
  const hit = (fileId, path, line, preview, column = 1, length = 4) => ({ fileId, path, matches: [{ line, column, length, preview, previewOffset: column - 1, previewLength: length }] });
  const searchbox = () => screen.getByRole('searchbox', { name: 'Search in files' });
  const searchCalls = () => calls.filter((c) => c.path.startsWith('/api/workspaces/w1/search'));

  it('Ctrl+Shift+F opens Search with the box focused; the Explorer keeps its state behind the view switch', async () => {
    mockNav({ search: (q, reply) => reply(200, { status: 'ok', query: q, results: [], truncated: false }) });
    await ready();
    expect(screen.getByRole('treeitem', { name: /README\.md/ })).toBeTruthy();
    const e = press('F', { ctrlKey: true, shiftKey: true });
    expect(e.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(searchbox());
    expect(screen.getByRole('button', { name: 'Search', pressed: true })).toBeTruthy();
    expect(screen.queryByRole('treeitem', { name: /README\.md/ })).toBeNull(); // Explorer hidden
    expect(screen.getByText('Searches saved text in this workspace’s files.')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Explorer', pressed: false }));
    expect(screen.queryByRole('searchbox', { name: 'Search in files' })).toBeNull();
    expect(screen.getByRole('treeitem', { name: /README\.md/ })).toBeTruthy();
    // Hidden sidebar: the shortcut shows it again on the Search view.
    press('b', { ctrlKey: true });
    expect(screen.queryByTestId('sidebar')).toBeNull();
    press('f', { metaKey: true, shiftKey: true });
    expect(screen.getByTestId('sidebar')).toBeTruthy();
    expect(document.activeElement).toBe(searchbox());
  });

  it('debounces typing into one request, shows results with paths from the tree, and opens a match at its line', async () => {
    let release;
    mockNav({
      search: (q, reply) =>
        new Promise((r) => {
          release = () => r(reply(200, { status: 'ok', query: q, results: [hit('util', 'stale/path/util.js', 12, 'export function need()', 17, 4), hit('app', 'src/app.js', 3, 'need it')], truncated: false }));
        }),
    });
    await ready();
    press('f', { ctrlKey: true, shiftKey: true });
    for (const v of ['n', 'ne', 'nee', 'need']) fireEvent.change(searchbox(), { target: { value: v } });
    await waitFor(() => expect(screen.getAllByText('Searching…').length).toBeGreaterThan(0));
    expect(searchCalls()).toHaveLength(1);
    expect(searchCalls()[0].path).toBe('/api/workspaces/w1/search?q=need');
    await act(async () => release());
    await waitFor(() => expect(screen.getByText('2 results in 2 files')).toBeTruthy());
    // Paths come from the current tree, not from the response.
    expect(screen.getAllByTestId('search-file').map((b) => b.getAttribute('title'))).toEqual(['src/lib/util.js', 'src/app.js']);
    expect(screen.getAllByTestId('search-match')[0].getAttribute('aria-label')).toBe('src/lib/util.js, line 12: export function need()');
    expect(screen.getAllByTestId('search-match')[0].querySelector('mark').textContent).toBe('need');
    // Keyboard: ↓ from the box into the list, ↓ again to the first match, Enter opens it.
    fireEvent.keyDown(searchbox(), { key: 'ArrowDown' });
    expect(document.activeElement).toBe(screen.getAllByTestId('search-file')[0]);
    fireEvent.keyDown(document.activeElement, { key: 'ArrowDown' });
    expect(document.activeElement).toBe(screen.getAllByTestId('search-match')[0]);
    fireEvent.keyDown(document.activeElement, { key: 'End' });
    expect(document.activeElement).toBe(screen.getAllByTestId('search-match')[1]);
    fireEvent.keyDown(document.activeElement, { key: 'Home' });
    fireEvent.keyDown(document.activeElement, { key: 'ArrowUp' });
    expect(document.activeElement).toBe(searchbox());
    fireEvent.keyDown(searchbox(), { key: 'ArrowDown' });
    fireEvent.keyDown(document.activeElement, { key: 'ArrowDown' });
    await act(async () => fireEvent.click(document.activeElement));
    await waitFor(() => expect(screen.getByTestId('editor').dataset.file).toBe('util'));
    expect(screen.getByTestId('editor').dataset.reveal).toBe('util:12:17:4');
    expect(screen.getByRole('tab', { name: /util\.js/, selected: true })).toBeTruthy();
    // Escape in the box clears it and returns to the hint.
    fireEvent.keyDown(searchbox(), { key: 'Escape' });
    expect(searchbox().value).toBe('');
  });

  it('opening a result for an open file reuses its session (unsaved edits and sync untouched)', async () => {
    mockNav({ search: (q, reply) => reply(200, { status: 'ok', query: q, results: [hit('readme', 'README.md', 2, 'some text')], truncated: false }) });
    await ready();
    const before = created.files.slice();
    const readmeSession = before.find((f) => f.opts.fileId === 'readme');
    press('f', { ctrlKey: true, shiftKey: true });
    fireEvent.change(searchbox(), { target: { value: 'some' } });
    await waitFor(() => expect(screen.getAllByTestId('search-match')).toHaveLength(1));
    await act(async () => fireEvent.click(screen.getAllByTestId('search-match')[0]));
    expect(screen.getByTestId('editor').dataset.reveal).toBe('readme:2:1:4');
    expect(created.files).toEqual(before);
    expect(readmeSession.destroyed).toBeUndefined();
    expect(screen.getAllByRole('tab')).toHaveLength(1);
  });

  it('shows empty, unavailable, error (with retry), rate-limit and too-long states', async () => {
    let mode = 'empty';
    mockNav({
      search: (q, reply) => {
        if (mode === 'empty') return reply(200, { status: 'ok', query: q, results: [], truncated: false });
        if (mode === 'off') return reply(200, { status: 'unavailable', query: q, results: [], truncated: false });
        if (mode === 'limited') return reply(429, { error: { code: 'rate_limited', message: 'Too many searches. Please wait a moment and try again.' } });
        if (mode === 'error') return reply(503, { error: { code: 'search_timeout', message: 'The search took too long.' } });
        return reply(200, { status: 'ok', query: q, results: [hit('app', 'src/app.js', 1, 'zzz here', 1, 3)], truncated: true });
      },
    });
    await ready();
    press('f', { ctrlKey: true, shiftKey: true });
    fireEvent.change(searchbox(), { target: { value: 'zzz' } });
    await waitFor(() => expect(screen.getByText('No results for “zzz”.')).toBeTruthy());
    // Enter in the box searches again (results are a snapshot, never polled).
    const before = searchCalls().length;
    fireEvent.keyDown(searchbox(), { key: 'Enter' });
    await waitFor(() => expect(searchCalls()).toHaveLength(before + 1));
    mode = 'off';
    fireEvent.change(searchbox(), { target: { value: 'zzz1' } });
    await waitFor(() => expect(screen.getByText('Search is turned off on this server.')).toBeTruthy());
    mode = 'error';
    fireEvent.change(searchbox(), { target: { value: 'zzz2' } });
    await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('The search took too long.'));
    mode = 'limited';
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('Too many searches'));
    mode = 'ok';
    const n = searchCalls().length;
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(screen.getByText('1 result in 1 file (more not shown; refine the search)')).toBeTruthy());
    expect(searchCalls()).toHaveLength(n + 1);
    fireEvent.change(searchbox(), { target: { value: 'x'.repeat(201) } });
    expect(screen.getByText('Searches are limited to 200 characters.')).toBeTruthy();
    await new Promise((r) => setTimeout(r, 400));
    expect(searchCalls()).toHaveLength(n + 1);
  });

  it('drops results whose file left the tree; viewers can search and open files read-only', async () => {
    mockNav({ role: 'viewer', search: (q, reply) => reply(200, { status: 'ok', query: q, results: [hit('gone', 'gone.js', 1, 'word here'), hit('app', 'src/app.js', 4, 'word too')], truncated: false }) });
    await ready();
    press('f', { ctrlKey: true, shiftKey: true });
    fireEvent.change(searchbox(), { target: { value: 'word' } });
    await waitFor(() => expect(screen.getByText('1 result in 1 file')).toBeTruthy());
    expect(screen.getAllByTestId('search-file').map((b) => b.getAttribute('title'))).toEqual(['src/app.js']);
    await act(async () => fireEvent.click(screen.getAllByTestId('search-match')[0]));
    await waitFor(() => expect(screen.getByTestId('editor').dataset.file).toBe('app'));
    expect(screen.getByTestId('editor').dataset.readonly).toBe('true');
    expect(screen.getByTestId('editor').dataset.reveal).toBe('app:4:1:4');
  });
});
