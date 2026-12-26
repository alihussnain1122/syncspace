// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import AcceptInvitation, { INVITE_NO_MAIL_TEXT } from '../../src/components/AcceptInvitation';
import AuthForm from '../../src/components/AuthForm';
import MembersDialog from '../../src/components/ide/MembersDialog';
import { OWNER_NO_MAIL_TEXT } from '../../src/components/ide/InvitationsPanel';
import { INVITE_TOKEN_KEY } from '../../src/lib/invitation-token';

// M4-T5/T6/T9/T13 client side: the /invite page, invitation-aware registration
// while public registration is closed, and the owner's invitation panel.

const nav = vi.hoisted(() => ({ replace: vi.fn(), params: new URLSearchParams() }));
vi.mock('next/navigation', () => ({
  useRouter: () => ({ replace: nav.replace, push: vi.fn() }),
  useSearchParams: () => nav.params,
}));

const TOKEN = 'T'.repeat(43);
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

const PREVIEW = { workspaceName: 'Apollo', inviterName: 'Olive', role: 'editor', email: 'b•••@example.test', expiresAt: '2027-01-02T00:00:00.000Z', mailAvailable: true };
const bob = (emailVerified) => ({ id: 'b1', name: 'Bob', email: 'bob@example.test', emailVerified });
const meRoute = (user, available = true) => () => (user ? reply(200, { user, mail: { available } }) : reply(401, { error: { code: 'unauthorized', message: 'Sign in.' } }));

beforeEach(() => {
  sessionStorage.clear();
  nav.replace.mockReset();
  nav.params = new URLSearchParams();
  window.history.replaceState(null, '', '/');
});
afterEach(cleanup);

describe('the /invite page (M4-T5)', () => {
  it('takes the token from the fragment, hides it, and previews the invitation with a masked address', async () => {
    window.history.replaceState(null, '', `/invite#token=${TOKEN}`);
    mockFetch({ 'POST /api/invitations/preview': () => reply(200, { invitation: PREVIEW }), 'GET /api/auth/me': meRoute(null) });
    render(<AcceptInvitation />);
    await screen.findByText("You're invited to Apollo");
    expect(window.location.hash).toBe('');
    expect(window.location.href).not.toContain(TOKEN);
    expect(sessionStorage.getItem(INVITE_TOKEN_KEY)).toBe(TOKEN);
    expect(screen.getByTestId('invite-email').textContent).toBe('b•••@example.test');
    expect(calls.find((c) => c.url === '/api/invitations/preview')).toEqual({ url: '/api/invitations/preview', method: 'POST', body: { token: TOKEN } });
    // Never in a URL.
    for (const c of calls) expect(c.url).not.toContain(TOKEN);
    // Signed out: sign in or register, both coming back here.
    expect(screen.getByRole('link', { name: 'Sign in' }).getAttribute('href')).toBe('/login?next=%2Finvite');
    expect(screen.getByRole('link', { name: 'Create an account' }).getAttribute('href')).toBe('/register?next=%2Finvite');
    expect(screen.queryByRole('button', { name: 'Accept invitation' })).toBeNull();
  });

  it('a verified account accepts and goes to the workspace; the stored token is cleared', async () => {
    sessionStorage.setItem(INVITE_TOKEN_KEY, TOKEN);
    mockFetch({
      'POST /api/invitations/preview': () => reply(200, { invitation: PREVIEW }),
      'GET /api/auth/me': meRoute(bob(true)),
      'POST /api/invitations/accept': () => reply(200, { workspace: { id: 'w9', name: 'Apollo' }, role: 'editor' }),
    });
    render(<AcceptInvitation />);
    const acceptButton = await screen.findByRole('button', { name: 'Accept invitation' });
    await act(async () => fireEvent.click(acceptButton));
    expect(calls.at(-1)).toEqual({ url: '/api/invitations/accept', method: 'POST', body: { token: TOKEN } });
    expect(nav.replace).toHaveBeenCalledWith('/w/w9');
    expect(sessionStorage.getItem(INVITE_TOKEN_KEY)).toBeNull();
  });

  it('an unverified account sees how to verify instead of an Accept button', async () => {
    sessionStorage.setItem(INVITE_TOKEN_KEY, TOKEN);
    mockFetch({
      'POST /api/invitations/preview': () => reply(200, { invitation: PREVIEW }),
      'GET /api/auth/me': meRoute(bob(false)),
      'POST /api/auth/verify-email/request': () => reply(202, { sent: true }),
    });
    render(<AcceptInvitation />);
    const panel = await screen.findByTestId('invite-verify');
    expect(panel.textContent).toContain('Verify your email address to accept this invitation.');
    expect(screen.queryByRole('button', { name: 'Accept invitation' })).toBeNull();
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Send verification email' })));
    await screen.findByText(/We sent a link to bob@example.test/);
    expect(calls.some((c) => c.url === '/api/invitations/accept')).toBe(false);
    expect(sessionStorage.getItem(INVITE_TOKEN_KEY)).toBe(TOKEN);
  });

  it('without mail (M4-T13), tells the invitee to ask the owner or an administrator', async () => {
    sessionStorage.setItem(INVITE_TOKEN_KEY, TOKEN);
    mockFetch({
      'POST /api/invitations/preview': () => reply(200, { invitation: { ...PREVIEW, mailAvailable: false } }),
      'GET /api/auth/me': meRoute(bob(false), false),
    });
    render(<AcceptInvitation />);
    expect((await screen.findByTestId('invite-no-mail')).textContent).toBe(INVITE_NO_MAIL_TEXT);
    expect(screen.queryByRole('button', { name: 'Send verification email' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Accept invitation' })).toBeNull();
  });

  it('an invalid invitation shows the uniform message and forgets the token', async () => {
    sessionStorage.setItem(INVITE_TOKEN_KEY, TOKEN);
    mockFetch({
      'POST /api/invitations/preview': () => reply(400, { error: { code: 'invalid_invitation', message: 'This invitation is invalid or has expired.' } }),
      'GET /api/auth/me': meRoute(bob(true)),
    });
    render(<AcceptInvitation />);
    await screen.findByText("This invitation can't be used");
    expect(screen.getByText('This invitation is invalid or has expired.')).toBeTruthy();
    expect(sessionStorage.getItem(INVITE_TOKEN_KEY)).toBeNull();
  });

  it('a different account is told to sign in with the invited address; the token is kept', async () => {
    sessionStorage.setItem(INVITE_TOKEN_KEY, TOKEN);
    const message = 'This invitation was sent to a different email address. Sign in with that address.';
    mockFetch({
      'POST /api/invitations/preview': () => reply(200, { invitation: PREVIEW }),
      'GET /api/auth/me': meRoute(bob(true)),
      'POST /api/invitations/accept': () => reply(403, { error: { code: 'invitation_email_mismatch', message } }),
      'POST /api/auth/logout': () => reply(204, null),
    });
    render(<AcceptInvitation />);
    const acceptButton = await screen.findByRole('button', { name: 'Accept invitation' });
    await act(async () => fireEvent.click(acceptButton));
    expect(screen.getByTestId('invite-error').textContent).toContain(message);
    expect(sessionStorage.getItem(INVITE_TOKEN_KEY)).toBe(TOKEN);
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Sign out and use another account' })));
    expect(nav.replace).toHaveBeenCalledWith('/login?next=%2Finvite');
  });

  it('an existing member gets a link to the workspace', async () => {
    sessionStorage.setItem(INVITE_TOKEN_KEY, TOKEN);
    mockFetch({
      'POST /api/invitations/preview': () => reply(200, { invitation: PREVIEW }),
      'GET /api/auth/me': meRoute(bob(true)),
      'POST /api/invitations/accept': () => reply(409, { error: { code: 'already_member', message: 'You are already a member of this workspace.', details: { workspaceId: 'w9' } } }),
    });
    render(<AcceptInvitation />);
    const acceptButton = await screen.findByRole('button', { name: 'Accept invitation' });
    await act(async () => fireEvent.click(acceptButton));
    expect(screen.getByRole('link', { name: 'Open the workspace' }).getAttribute('href')).toBe('/w/w9');
  });
});

describe('registration through an invitation (M4-T6)', () => {
  it('with registration closed and an invitation in this tab, shows the form and sends the token', async () => {
    sessionStorage.setItem(INVITE_TOKEN_KEY, TOKEN);
    nav.params = new URLSearchParams('next=/invite');
    mockFetch({
      'GET /api/auth/config': () => reply(200, { registrationEnabled: false }),
      'POST /api/auth/register': () => reply(201, { user: bob(false) }),
    });
    render(<AuthForm mode="register" />);
    expect((await screen.findByTestId('invite-registration')).textContent).toMatch(/registering with an invitation/);
    expect(screen.queryByTestId('registration-disabled')).toBeNull();
    fireEvent.change(screen.getByLabelText('Display name'), { target: { value: 'Bob' } });
    fireEvent.change(screen.getByLabelText('Email'), { target: { value: 'bob@example.test' } });
    fireEvent.change(screen.getByLabelText('Password'), { target: { value: 'correct horse battery' } });
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Create account' })));
    expect(calls.at(-1)).toEqual({
      url: '/api/auth/register',
      method: 'POST',
      body: { name: 'Bob', email: 'bob@example.test', password: 'correct horse battery', invitationToken: TOKEN },
    });
    expect(nav.replace).toHaveBeenCalledWith('/invite');
  });

  it('explains a refused invitation registration (wrong address)', async () => {
    sessionStorage.setItem(INVITE_TOKEN_KEY, TOKEN);
    nav.params = new URLSearchParams('next=/invite');
    mockFetch({
      'GET /api/auth/config': () => reply(200, { registrationEnabled: false }),
      'POST /api/auth/register': () => reply(403, { error: { code: 'registration_disabled', message: 'Registration is disabled.' } }),
    });
    render(<AuthForm mode="register" />);
    await screen.findByTestId('invite-registration');
    fireEvent.change(screen.getByLabelText('Display name'), { target: { value: 'Eve' } });
    fireEvent.change(screen.getByLabelText('Email'), { target: { value: 'eve@example.test' } });
    fireEvent.change(screen.getByLabelText('Password'), { target: { value: 'correct horse battery' } });
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Create account' })));
    await screen.findByText(/open only to invited addresses/);
    expect(nav.replace).not.toHaveBeenCalled();
  });

  it('without an invitation, closed registration still shows only the notice (Phase 1 behavior)', async () => {
    nav.params = new URLSearchParams('next=/invite');
    mockFetch({ 'GET /api/auth/config': () => reply(200, { registrationEnabled: false }) });
    render(<AuthForm mode="register" />);
    await screen.findByTestId('registration-disabled');
    expect(screen.queryByRole('button', { name: 'Create account' })).toBeNull();
  });

  it('an invitation token stored for another flow is not sent unless the form returns to /invite', async () => {
    sessionStorage.setItem(INVITE_TOKEN_KEY, TOKEN);
    mockFetch({ 'GET /api/auth/config': () => reply(200, { registrationEnabled: false }) });
    render(<AuthForm mode="register" />);
    await screen.findByTestId('registration-disabled');
  });
});

describe('the owner invitation panel (M4-T9, T13)', () => {
  const workspace = { id: 'w1', name: 'W', role: 'owner' };
  const owner = { id: 'o1', name: 'Olive', email: 'olive@example.test', role: 'owner', color: '#888', emailVerified: true };
  const pending = { id: 'i1', email: 'pat@example.test', role: 'editor', delivery: 'system', status: 'pending', createdAt: '2026-12-20T00:00:00Z', sentAt: '2026-12-20T00:00:00Z', expiresAt: '2026-12-27T00:00:00Z', usedAt: null, revokedAt: null };
  const expired = { ...pending, id: 'i2', email: 'old@example.test', status: 'expired', delivery: 'manual' };
  const accepted = { ...pending, id: 'i3', email: 'joined@example.test', status: 'accepted', usedAt: '2026-12-21T00:00:00Z' };
  const renderDialog = (role = 'owner') =>
    render(<MembersDialog open onClose={() => {}} workspace={{ ...workspace, role }} currentUser={{ id: 'o1' }} onlineUserIds={new Set()} onLeft={() => {}} />);

  it('lists invitations with their status; pending ones can be revoked or emailed again', async () => {
    let list = [pending, expired, accepted];
    mockFetch({
      'GET /api/workspaces/w1/members': () => reply(200, { members: [owner] }),
      'GET /api/workspaces/w1/invitations': () => reply(200, { invitations: list, mail: { available: true } }),
      'DELETE /api/workspaces/w1/invitations/i1': () => {
        list = [{ ...pending, status: 'revoked', revokedAt: '2026-12-22T00:00:00Z' }, expired, accepted];
        return reply(200, { invitation: list[0] });
      },
    });
    renderDialog();
    const rows = await screen.findAllByTestId('invitation-row');
    expect(rows.map((r) => r.getAttribute('data-status'))).toEqual(['pending', 'expired', 'accepted']);
    expect(rows.map((r) => r.querySelector('[data-testid="invitation-status"]').textContent)).toEqual(['Pending', 'Expired', 'Accepted']);
    expect(rows[0].textContent).toContain('Resend');
    expect(rows[1].textContent).toContain('Invite again');
    expect(rows[2].querySelector('button')).toBeNull();
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Revoke' })));
    await waitFor(() => expect(screen.getAllByTestId('invitation-row')[0].getAttribute('data-status')).toBe('revoked'));
    expect(calls.some((c) => c.method === 'DELETE' && c.url === '/api/workspaces/w1/invitations/i1')).toBe(true);
  });

  it('with mail, invitations are emailed by default and no link is shown', async () => {
    mockFetch({
      'GET /api/workspaces/w1/members': () => reply(200, { members: [owner] }),
      'GET /api/workspaces/w1/invitations': () => reply(200, { invitations: [], mail: { available: true } }),
      'POST /api/workspaces/w1/invitations': () => reply(201, { invitation: { ...pending, email: 'new@example.test' } }),
    });
    renderDialog();
    fireEvent.click(await screen.findByRole('button', { name: 'Invite by email' }));
    fireEvent.change(screen.getByLabelText('Email address to invite'), { target: { value: 'new@example.test' } });
    fireEvent.change(screen.getByLabelText('Role for the invitation'), { target: { value: 'viewer' } });
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Send invitation' })));
    expect(calls.find((c) => c.method === 'POST')).toEqual({
      url: '/api/workspaces/w1/invitations',
      method: 'POST',
      body: { email: 'new@example.test', role: 'viewer', delivery: 'system' },
    });
    expect((await screen.findByTestId('invite-created')).textContent).toContain('Invitation emailed to new@example.test');
    expect(screen.queryByTestId('invite-link')).toBeNull();
  });

  it('without mail (M4-T13), explains operator verification and shows the link once', async () => {
    const link = `http://localhost:3000/invite#token=${TOKEN}`;
    mockFetch({
      'GET /api/workspaces/w1/members': () => reply(200, { members: [owner] }),
      'GET /api/workspaces/w1/invitations': () => reply(200, { invitations: [], mail: { available: false } }),
      'POST /api/workspaces/w1/invitations': () => reply(201, { invitation: { ...pending, delivery: 'manual', email: 'nm@example.test' }, link }),
    });
    renderDialog();
    fireEvent.click(await screen.findByRole('button', { name: 'Invite by email' }));
    expect(screen.getByTestId('invite-no-mail-owner').textContent).toBe(OWNER_NO_MAIL_TEXT);
    expect(screen.queryByRole('radio')).toBeNull();
    fireEvent.change(screen.getByLabelText('Email address to invite'), { target: { value: 'nm@example.test' } });
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Create invitation link' })));
    expect(calls.find((c) => c.method === 'POST').body).toEqual({ email: 'nm@example.test', role: 'editor', delivery: 'manual' });
    expect((await screen.findByTestId('invite-link')).value).toBe(link);
    expect(screen.getByTestId('invite-created').textContent).toMatch(/shown only once/);
    expect(screen.getByTestId('invite-created').textContent).toMatch(/administrator then verifies their address/);
  });

  it('adding an unknown address offers to invite it instead', async () => {
    mockFetch({
      'GET /api/workspaces/w1/members': () => reply(200, { members: [owner] }),
      'GET /api/workspaces/w1/invitations': () => reply(200, { invitations: [], mail: { available: true } }),
      'POST /api/workspaces/w1/members': () => reply(404, { error: { code: 'user_not_found', message: 'No SyncSpace account uses that email. Ask them to register first.' } }),
    });
    renderDialog();
    await screen.findByRole('list', { name: 'Members' });
    fireEvent.change(screen.getByLabelText('Email of an existing SyncSpace user'), { target: { value: 'stranger@example.test' } });
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Add' })));
    fireEvent.click(await screen.findByRole('button', { name: 'Invite stranger@example.test by email instead' }));
    expect(screen.getByLabelText('Email address to invite').value).toBe('stranger@example.test');
  });

  it('editors and viewers see no invitation controls and load no invitations', async () => {
    for (const role of ['editor', 'viewer']) {
      mockFetch({ 'GET /api/workspaces/w1/members': () => reply(200, { members: [owner] }) });
      renderDialog(role);
      await screen.findByRole('list', { name: 'Members' });
      expect(screen.queryByRole('button', { name: 'Invite by email' })).toBeNull();
      expect(calls.some((c) => c.url.includes('/invitations'))).toBe(false);
      cleanup();
    }
  });
});
