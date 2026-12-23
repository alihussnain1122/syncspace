// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import FileExplorer from '../../src/components/ide/FileExplorer';
import EditorTabs from '../../src/components/ide/EditorTabs';
import { StatusIndicator } from '../../src/components/ide/StatusIndicator';
import { deriveStatus } from '../../src/lib/collab/status';

afterEach(cleanup);

const nodes = [
  { id: 'f1', parentId: null, name: 'src', type: 'folder' },
  { id: 'a', parentId: 'f1', name: 'app.js', type: 'file' },
  { id: 'r', parentId: null, name: 'README.md', type: 'file' },
];

function renderExplorer(props = {}) {
  const handlers = {
    onOpenFile: vi.fn(),
    onCreate: vi.fn(async ({ name, type, parentId }) => ({ id: 'new', name, type, parentId })),
    onRename: vi.fn(async () => {}),
    onRequestDelete: vi.fn(),
    onCollapseSidebar: vi.fn(),
    onRetry: vi.fn(),
  };
  render(
    <FileExplorer workspaceName="WS" nodes={nodes} status="ready" activeFileId={null} presenceByFile={new Map()} {...handlers} {...props} />,
  );
  return handlers;
}

describe('FileExplorer', () => {
  it('renders folders first and expands/collapses on click', () => {
    renderExplorer();
    const items = screen.getAllByRole('treeitem');
    expect(items.map((i) => i.getAttribute('aria-label'))).toEqual(['src', 'README.md']);
    expect(screen.queryByText('app.js')).toBeNull();
    fireEvent.click(screen.getByTestId('tree-folder-src'));
    expect(screen.getByText('app.js')).toBeTruthy();
    expect(screen.getByRole('treeitem', { name: 'src' }).getAttribute('aria-expanded')).toBe('true');
    fireEvent.click(screen.getByTestId('tree-folder-src'));
    expect(screen.queryByText('app.js')).toBeNull();
  });

  it('opens files on click and supports keyboard navigation', () => {
    const h = renderExplorer();
    fireEvent.click(screen.getByTestId('tree-file-README.md'));
    expect(h.onOpenFile).toHaveBeenCalledWith(expect.objectContaining({ id: 'r' }));

    const tree = screen.getByRole('tree');
    const src = screen.getByTestId('tree-folder-src');
    fireEvent.focus(src);
    fireEvent.keyDown(tree, { key: 'ArrowRight' }); // expand
    expect(screen.getByText('app.js')).toBeTruthy();
    fireEvent.keyDown(tree, { key: 'ArrowDown' });
    fireEvent.keyDown(tree, { key: 'Enter' });
    expect(h.onOpenFile).toHaveBeenLastCalledWith(expect.objectContaining({ id: 'a' }));
    fireEvent.keyDown(tree, { key: 'Delete' });
    expect(h.onRequestDelete).toHaveBeenCalledWith(expect.objectContaining({ id: 'a' }));
  });

  it('creates a file inline and validates names before calling the API', async () => {
    const h = renderExplorer();
    fireEvent.click(screen.getByRole('button', { name: 'New file' }));
    const input = screen.getByRole('textbox', { name: 'File name' });
    fireEvent.change(input, { target: { value: '../evil' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(await screen.findByRole('alert')).toBeTruthy();
    expect(h.onCreate).not.toHaveBeenCalled();
    fireEvent.change(input, { target: { value: 'main.py' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => expect(h.onCreate).toHaveBeenCalledWith({ name: 'main.py', type: 'file', parentId: null }));
    await waitFor(() => expect(h.onOpenFile).toHaveBeenCalled());
  });

  it('shows server errors from rename inline', async () => {
    const h = renderExplorer({
      onRename: vi.fn(async () => {
        throw new Error('"x" already exists in this folder.');
      }),
    });
    const row = screen.getByTestId('tree-file-README.md');
    fireEvent.focus(row);
    fireEvent.keyDown(screen.getByRole('tree'), { key: 'F2' });
    const input = screen.getByRole('textbox', { name: 'File name' });
    fireEvent.change(input, { target: { value: 'x' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(await screen.findByText('"x" already exists in this folder.')).toBeTruthy();
    expect(h.onOpenFile).not.toHaveBeenCalled();
  });

  it('renders loading, error and empty states', () => {
    const { rerender } = render(<FileExplorer nodes={[]} status="loading" presenceByFile={new Map()} />);
    expect(screen.getByText('Loading files…')).toBeTruthy();
    const onRetry = vi.fn();
    rerender(<FileExplorer nodes={[]} status="error" error="Database down" onRetry={onRetry} presenceByFile={new Map()} />);
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(onRetry).toHaveBeenCalled();
    rerender(<FileExplorer nodes={[]} status="ready" presenceByFile={new Map()} onCreate={vi.fn()} />);
    expect(screen.getByText('This workspace is empty.')).toBeTruthy();
  });

  it('shows collaborator presence on files', () => {
    renderExplorer({ presenceByFile: new Map([['r', [{ id: 'u2', name: 'Bob', color: '#4ade80' }]]]) });
    expect(screen.getByLabelText('Open by Bob')).toBeTruthy();
  });
});

describe('EditorTabs', () => {
  it('renders tabs, marks the active one, switches and closes', () => {
    const onSelect = vi.fn();
    const onClose = vi.fn();
    render(
      <EditorTabs
        tabs={[
          { id: 'a', name: 'a.js', path: 'a.js' },
          { id: 'b', name: 'b.js', path: 'b.js' },
        ]}
        activeId="a"
        getSession={() => null}
        onSelect={onSelect}
        onClose={onClose}
      />,
    );
    const tabs = screen.getAllByRole('tab');
    expect(tabs[0].getAttribute('aria-selected')).toBe('true');
    fireEvent.click(tabs[1]);
    expect(onSelect).toHaveBeenCalledWith('b');
    fireEvent.keyDown(tabs[0], { key: 'ArrowRight' });
    expect(onSelect).toHaveBeenLastCalledWith('b');
    fireEvent.click(screen.getByRole('button', { name: 'Close a.js' }));
    expect(onClose).toHaveBeenCalledWith('a');
  });
});

describe('StatusIndicator', () => {
  const base = { online: true, connected: false, everConnected: false, synced: false, unsaved: false, persistError: false, serviceIssue: null, fatal: null };
  it.each([
    [{}, 'connecting', 'Connecting…'],
    [{ connected: true, everConnected: true }, 'syncing', 'Syncing…'],
    [{ connected: true, everConnected: true, synced: true }, 'saved', 'Saved'],
    [{ connected: true, everConnected: true, synced: true, unsaved: true }, 'saving', 'Saving…'],
    [{ everConnected: true }, 'reconnecting', 'Reconnecting…'],
    [{ online: false }, 'offline', 'Offline'],
    [{ fatal: { label: 'No access', message: 'gone' } }, 'error', 'No access'],
  ])('renders %o as %s', (patch, kind, label) => {
    render(<StatusIndicator status={deriveStatus({ ...base, ...patch })} />);
    const el = screen.getByTestId('status-indicator');
    expect(el.getAttribute('data-status')).toBe(kind);
    expect(within(el).getByText(label)).toBeTruthy();
  });
});
