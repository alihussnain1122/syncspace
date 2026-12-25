// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import TrashDialog from '../../src/components/ide/TrashDialog';

// M2-T10/T11 client: trash list, restore (JSON write), owner-only "Delete forever"
// behind a confirmation.

const items = [
  { id: 'f1', name: 'notes.md', type: 'file', items: 1, trashedAt: '2026-12-20T10:00:00Z', purgeAfter: '2027-01-19T10:00:00Z', deletedBy: { id: 'u2', name: 'Bob' } },
  { id: 'd1', name: 'src', type: 'folder', items: 4, trashedAt: '2026-12-21T10:00:00Z', purgeAfter: '2027-01-20T10:00:00Z', deletedBy: null },
];

function mockFetch(routes) {
  const calls = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url, init = {}) => {
      calls.push({ url, method: init.method || 'GET', headers: init.headers, body: init.body });
      const key = `${init.method || 'GET'} ${url}`;
      const body = routes[key] ?? { error: { code: 'not_found', message: 'nope' } };
      return { status: routes[key] ? 200 : 404, ok: Boolean(routes[key]), headers: new Headers(), json: async () => body };
    }),
  );
  return calls;
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('TrashDialog', () => {
  it('lists trashed items and restores one with a JSON request, reporting a renamed restore', async () => {
    const calls = mockFetch({
      'GET /api/workspaces/w1/trash': { items },
      'POST /api/files/f1/restore': { restored: 1, name: 'notes.md (restored)', parentId: null },
    });
    render(<TrashDialog open onClose={() => {}} workspace={{ id: 'w1', role: 'editor' }} />);
    const rows = await screen.findAllByTestId('trash-item');
    expect(rows).toHaveLength(2);
    expect(rows[0].textContent).toContain('notes.md');
    expect(rows[0].textContent).toContain('by Bob');
    expect(rows[1].textContent).toContain('(3 inside)');
    // Editors restore but cannot delete forever.
    expect(screen.queryByRole('button', { name: 'Delete forever' })).toBeNull();

    fireEvent.click(within(rows[0]).getByRole('button', { name: 'Restore' }));
    await waitFor(() => expect(screen.getAllByTestId('trash-item')).toHaveLength(1));
    const call = calls.find((c) => c.method === 'POST');
    expect(call.url).toBe('/api/files/f1/restore');
    expect(call.headers['Content-Type']).toBe('application/json');
    expect(JSON.parse(call.body)).toEqual({});
    expect(screen.getByTestId('trash-notice').textContent).toContain('Restored as "notes.md (restored)"');
  });

  it('lets the owner delete forever only after confirming', async () => {
    const calls = mockFetch({
      'GET /api/workspaces/w1/trash': { items },
      'DELETE /api/files/d1/purge': { purged: ['d1'], historyRows: 3 },
    });
    render(<TrashDialog open onClose={() => {}} workspace={{ id: 'w1', role: 'owner' }} />);
    const rows = await screen.findAllByTestId('trash-item');
    fireEvent.click(within(rows[1]).getByRole('button', { name: 'Delete forever' }));
    expect(screen.getByText(/cannot be undone/)).toBeTruthy();
    expect(screen.getByText(/folder and its 3 items/)).toBeTruthy();
    expect(calls.some((c) => c.method === 'DELETE')).toBe(false);
    fireEvent.click(screen.getByRole('button', { name: 'Delete forever' }));
    await waitFor(() => expect(calls.some((c) => c.method === 'DELETE' && c.url === '/api/files/d1/purge')).toBe(true));
    await waitFor(() => expect(screen.getByTestId('trash-notice').textContent).toContain('Deleted "src" forever'));
    expect(screen.getAllByTestId('trash-item')).toHaveLength(1);
  });

  it('shows an empty state', async () => {
    mockFetch({ 'GET /api/workspaces/w1/trash': { items: [] } });
    render(<TrashDialog open onClose={() => {}} workspace={{ id: 'w1', role: 'owner' }} />);
    expect(await screen.findByText('The trash is empty.')).toBeTruthy();
  });
});
