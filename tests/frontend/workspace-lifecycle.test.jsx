// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import DeletedWorkspaces from '../../src/components/DeletedWorkspaces';
import MembersDialog from '../../src/components/ide/MembersDialog';

// M4-T7 / M4-T8 client side: "Make owner" and "Delete workspace" in the members
// dialog, and the owner's Deleted workspaces list. The server enforces every
// rule (tests/integration/ownership-transfer.test.js, workspace-lifecycle.test.js);
// these tests check what the UI sends and shows.

vi.mock('next/navigation', () => ({ useRouter: () => ({ replace: vi.fn(), push: vi.fn() }), useSearchParams: () => new URLSearchParams() }));

const reply = (status, body) => ({ status, ok: status < 400, headers: { get: () => null }, json: async () => body });
let calls;
function mockFetch(routes) {
  calls = [];
  global.fetch = vi.fn(async (url, init = {}) => {
    const call = { url: String(url), method: init.method || 'GET', body: init.body ? JSON.parse(init.body) : undefined };
    calls.push(call);
    const handler = routes[`${call.method} ${url}`];
    return handler ? handler(call) : reply(404, { error: { code: 'not_found', message: 'Not found.' } });
  });
}

const workspace = { id: 'w1', name: 'Apollo', role: 'owner' };
const owner = { id: 'o1', name: 'Olive', email: 'olive@example.test', role: 'owner', color: '#888', emailVerified: true };
const ed = { id: 'e1', name: 'Eddie', email: 'eddie@example.test', role: 'editor', color: '#888', emailVerified: true };
const unverified = { id: 'u1', name: 'Una', email: 'una@example.test', role: 'viewer', color: '#888', emailVerified: false };
const baseRoutes = (members) => ({
  'GET /api/workspaces/w1/members': () => reply(200, { members }),
  'GET /api/workspaces/w1/invitations': () => reply(200, { invitations: [], mail: { available: true } }),
});
function renderDialog(role = 'owner', props = {}) {
  return render(
    <MembersDialog open onClose={() => {}} workspace={{ ...workspace, role }} currentUser={{ id: role === 'owner' ? 'o1' : 'e1' }} onlineUserIds={new Set()} onLeft={() => {}} {...props} />,
  );
}

beforeEach(() => {
  calls = [];
});
afterEach(cleanup);

describe('ownership transfer in the members dialog (M4-T7)', () => {
  it('the owner can make a verified member the owner after confirming; the request names only the member', async () => {
    const onTransferred = vi.fn();
    let members = [owner, ed, unverified];
    mockFetch({
      ...baseRoutes(null),
      'GET /api/workspaces/w1/members': () => reply(200, { members }),
      'POST /api/workspaces/w1/transfer': () => {
        members = [{ ...owner, role: 'editor' }, { ...ed, role: 'owner' }, unverified];
        return reply(200, { workspace: { id: 'w1', role: 'editor' } });
      },
    });
    renderDialog('owner', { onTransferred });
    const makeEddie = await screen.findByRole('button', { name: 'Make Eddie owner' });
    // Unverified members cannot receive ownership; the owner row has no button.
    expect(screen.getByRole('button', { name: 'Make Una owner' }).disabled).toBe(true);
    expect(screen.queryByRole('button', { name: 'Make Olive owner' })).toBeNull();

    await act(async () => fireEvent.click(makeEddie));
    expect(await screen.findByText('Make Eddie the owner?')).toBeTruthy();
    expect(calls.some((c) => c.url.endsWith('/transfer'))).toBe(false); // nothing sent before confirming
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Make owner' })));
    const sent = calls.find((c) => c.url === '/api/workspaces/w1/transfer');
    expect(sent).toEqual({ url: '/api/workspaces/w1/transfer', method: 'POST', body: { memberId: 'e1' } });
    expect(onTransferred).toHaveBeenCalledTimes(1);
  });

  it('shows the server refusal (ownership limit) and keeps the dialog open', async () => {
    mockFetch({
      ...baseRoutes([owner, ed]),
      'POST /api/workspaces/w1/transfer': () =>
        reply(409, { error: { code: 'ownership_limit', message: 'Eddie already owns the maximum number of workspaces (100).' } }),
    });
    const onTransferred = vi.fn();
    renderDialog('owner', { onTransferred });
    fireEvent.click(await screen.findByRole('button', { name: 'Make Eddie owner' }));
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Make owner' })));
    expect((await screen.findByRole('alert')).textContent).toContain('maximum number of workspaces');
    expect(screen.getByText('Make Eddie the owner?')).toBeTruthy();
    expect(onTransferred).not.toHaveBeenCalled();
  });

  it('editors and viewers see neither "Make owner" nor "Delete workspace"', async () => {
    mockFetch(baseRoutes([owner, ed]));
    renderDialog('editor');
    await screen.findByText('Eddie');
    expect(screen.queryByRole('button', { name: /Make .* owner/ })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Delete workspace…' })).toBeNull();
  });
});

describe('deleting a workspace (M4-T8)', () => {
  it('needs the workspace name typed before Delete is enabled, then calls the API and onDeleted', async () => {
    const onDeleted = vi.fn();
    mockFetch({ ...baseRoutes([owner, ed]), 'DELETE /api/workspaces/w1': () => reply(200, { ok: true }) });
    renderDialog('owner', { onDeleted });
    fireEvent.click(await screen.findByRole('button', { name: 'Delete workspace…' }));
    const confirm = screen.getByRole('button', { name: 'Delete workspace' });
    expect(confirm.disabled).toBe(true);
    fireEvent.change(screen.getByLabelText('Type "Apollo" to confirm'), { target: { value: 'Apoll' } });
    expect(confirm.disabled).toBe(true);
    fireEvent.change(screen.getByLabelText('Type "Apollo" to confirm'), { target: { value: 'Apollo' } });
    expect(confirm.disabled).toBe(false);
    await act(async () => fireEvent.click(confirm));
    expect(calls.filter((c) => c.method === 'DELETE')).toEqual([{ url: '/api/workspaces/w1', method: 'DELETE', body: undefined }]);
    expect(onDeleted).toHaveBeenCalledTimes(1);
  });

  it('a failed delete shows the error and does not leave the page', async () => {
    const onDeleted = vi.fn();
    mockFetch({
      ...baseRoutes([owner]),
      'DELETE /api/workspaces/w1': () => reply(503, { error: { code: 'deletion_in_progress', message: 'Deletion is still finishing. Try again shortly.' } }),
    });
    renderDialog('owner', { onDeleted });
    fireEvent.click(await screen.findByRole('button', { name: 'Delete workspace…' }));
    fireEvent.change(screen.getByLabelText('Type "Apollo" to confirm'), { target: { value: 'Apollo' } });
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Delete workspace' })));
    expect((await screen.findByRole('alert')).textContent).toContain('still finishing');
    expect(onDeleted).not.toHaveBeenCalled();
  });
});

describe('the Deleted workspaces list (M4-T8)', () => {
  const trashed = { id: 'w7', name: 'Old project', state: 'trashed', restoreUntil: '2027-01-20T00:00:00.000Z' };
  const deleting = { id: 'w8', name: 'Going away', state: 'deleting', restoreUntil: null };

  it('renders nothing when there is nothing to restore', async () => {
    mockFetch({ 'GET /api/workspaces/deleted': () => reply(200, { workspaces: [] }) });
    const { container } = render(<DeletedWorkspaces />);
    await waitFor(() => expect(calls.length).toBe(1));
    expect(container.textContent).toBe('');
  });

  it('lists deleted workspaces with their restore deadline; Restore calls the API and onRestored', async () => {
    const onRestored = vi.fn();
    mockFetch({
      'GET /api/workspaces/deleted': () => reply(200, { workspaces: [trashed, deleting] }),
      'POST /api/workspaces/w7/restore': () => reply(200, { workspace: { id: 'w7', role: 'owner' } }),
    });
    render(<DeletedWorkspaces onRestored={onRestored} />);
    const rows = await screen.findAllByTestId('deleted-workspace');
    expect(rows).toHaveLength(2);
    expect(rows[0].textContent).toContain('Can be restored until');
    expect(rows[1].textContent).toContain('Being deleted');
    expect(rows[1].querySelector('button').disabled).toBe(true);
    await act(async () => fireEvent.click(rows[0].querySelector('button')));
    expect(calls.find((c) => c.method === 'POST')).toEqual({ url: '/api/workspaces/w7/restore', method: 'POST', body: {} });
    expect(onRestored).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(screen.getAllByTestId('deleted-workspace')).toHaveLength(1));
  });

  it('shows the server refusal for an expired restore and reloads the list', async () => {
    let list = [trashed];
    mockFetch({
      'GET /api/workspaces/deleted': () => reply(200, { workspaces: list }),
      'POST /api/workspaces/w7/restore': () => {
        list = [];
        return reply(409, { error: { code: 'restore_expired', message: 'This workspace can no longer be restored.' } });
      },
    });
    render(<DeletedWorkspaces />);
    const row = await screen.findByTestId('deleted-workspace');
    await act(async () => fireEvent.click(row.querySelector('button')));
    expect((await screen.findByRole('alert')).textContent).toContain('no longer be restored');
    expect(screen.queryByTestId('deleted-workspace')).toBeNull();
  });
});
