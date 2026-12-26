// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import VerifyEmailBanner, { NO_MAIL_TEXT, VERIFY_BANNER_TEXT } from '../../src/components/VerifyEmailBanner';
import VerifyEmail from '../../src/components/VerifyEmail';
import MembersDialog from '../../src/components/ide/MembersDialog';

// M4-T10/T14/T15 client side: the "verify your email" banner, the page that
// opens a verification link, and the members dialog's Unverified badge and
// inline refusal.

const reply = (status, body) => ({ status, ok: status < 400, headers: { get: () => null }, json: async () => body });
let calls;
function mockFetch(routes) {
  calls = [];
  global.fetch = vi.fn(async (url, init = {}) => {
    calls.push({ url: String(url), method: init.method || 'GET', body: init.body ? JSON.parse(init.body) : undefined });
    const handler = routes[`${init.method || 'GET'} ${url}`];
    return handler ? handler(init) : reply(404, { error: { code: 'not_found', message: 'Not found.' } });
  });
}

beforeEach(() => {
  sessionStorage.clear();
  window.history.replaceState(null, '', '/');
});
afterEach(cleanup);

const unverified = { id: 'u1', name: 'Una', email: 'una@example.test', emailVerified: false };

describe('VerifyEmailBanner', () => {
  it('is hidden for verified users', () => {
    const { container } = render(<VerifyEmailBanner user={{ ...unverified, emailVerified: true }} mail={{ available: true }} />);
    expect(container.innerHTML).toBe('');
  });

  it('sends a verification email when the server can send mail', async () => {
    mockFetch({ 'POST /api/auth/verify-email/request': () => reply(202, { sent: true }) });
    render(<VerifyEmailBanner user={unverified} mail={{ available: true }} />);
    expect(screen.getByTestId('verify-email-banner').textContent).toContain(VERIFY_BANNER_TEXT);
    fireEvent.click(screen.getByRole('button', { name: 'Send verification email' }));
    await screen.findByText(/We sent a link to una@example.test/);
    expect(calls).toEqual([{ url: '/api/auth/verify-email/request', method: 'POST', body: {} }]);
    expect(screen.getByRole('button', { name: 'Email sent' }).disabled).toBe(true);
  });

  it('shows the server error (e.g. the hourly limit)', async () => {
    mockFetch({ 'POST /api/auth/verify-email/request': () => reply(429, { error: { code: 'rate_limited', message: 'Several verification emails were sent recently.' } }) });
    render(<VerifyEmailBanner user={unverified} mail={{ available: true }} />);
    fireEvent.click(screen.getByRole('button', { name: 'Send verification email' }));
    await screen.findByText('Several verification emails were sent recently.');
  });

  it('without mail, explains that an administrator must verify the address', () => {
    render(<VerifyEmailBanner user={unverified} mail={{ available: false }} />);
    expect(screen.getByText(NO_MAIL_TEXT)).toBeTruthy();
    expect(screen.queryByRole('button')).toBeNull();
  });
});

describe('verify-email page', () => {
  const TOKEN = 'A'.repeat(43);

  it('takes the token from the fragment, removes it from the address bar, and sends it in a POST body', async () => {
    window.history.replaceState(null, '', `/verify-email#token=${TOKEN}`);
    mockFetch({ 'POST /api/auth/verify-email/confirm': () => reply(200, { user: { ...unverified, emailVerified: true } }) });
    render(<VerifyEmail />);
    await screen.findByText('Email address verified');
    expect(window.location.hash).toBe('');
    expect(window.location.pathname).toBe('/verify-email');
    expect(calls).toEqual([{ url: '/api/auth/verify-email/confirm', method: 'POST', body: { token: TOKEN } }]);
    expect(sessionStorage.length).toBe(0);
  });

  it('signed out: asks to sign in and keeps the token for after sign-in (this tab only)', async () => {
    window.history.replaceState(null, '', `/verify-email#token=${TOKEN}`);
    mockFetch({ 'POST /api/auth/verify-email/confirm': () => reply(401, { error: { code: 'unauthenticated', message: 'Sign in.' } }) });
    render(<VerifyEmail />);
    await screen.findByText('Sign in to finish');
    expect(screen.getByRole('link', { name: 'Sign in' }).getAttribute('href')).toBe('/login?next=%2Fverify-email');
    expect(window.location.hash).toBe('');
    cleanup();

    // Back after signing in, without the fragment.
    window.history.replaceState(null, '', '/verify-email');
    mockFetch({ 'POST /api/auth/verify-email/confirm': () => reply(200, { user: { ...unverified, emailVerified: true } }) });
    render(<VerifyEmail />);
    await screen.findByText('Email address verified');
    expect(calls[0].body).toEqual({ token: TOKEN });
    expect(sessionStorage.length).toBe(0);
  });

  it('an invalid link shows the server message and forgets the token', async () => {
    window.history.replaceState(null, '', `/verify-email#token=${TOKEN}`);
    mockFetch({ 'POST /api/auth/verify-email/confirm': () => reply(400, { error: { code: 'invalid_verification_link', message: 'This verification link is invalid, expired or already used.' } }) });
    render(<VerifyEmail />);
    await screen.findByText('This verification link is invalid, expired or already used.');
    expect(sessionStorage.length).toBe(0);
  });

  it('without a token, says the link is incomplete and calls nothing', async () => {
    window.history.replaceState(null, '', '/verify-email');
    mockFetch({});
    render(<VerifyEmail />);
    await screen.findByText(/This link is incomplete/);
    expect(calls).toEqual([]);
  });
});

describe('MembersDialog verification status (M4-T14)', () => {
  const workspace = { id: 'w1', name: 'W', role: 'owner' };
  const owner = { id: 'o1', name: 'Olive', email: 'olive@example.test', role: 'owner', color: '#888', emailVerified: false };
  const vic = { id: 'v1', name: 'Vic', email: 'vic@example.test', role: 'editor', color: '#888', emailVerified: true };

  it('marks unverified members, and shows the refusal for an unverified account inline', async () => {
    mockFetch({
      'GET /api/workspaces/w1/members': () => reply(200, { members: [owner, vic] }),
      'POST /api/workspaces/w1/members': () =>
        reply(409, { error: { code: 'email_unverified', message: "This account hasn't verified its email address yet. Ask them to verify it (or ask an administrator to verify it), then add them again." } }),
    });
    render(<MembersDialog open onClose={() => {}} workspace={workspace} currentUser={{ id: 'o1' }} onlineUserIds={new Set()} onLeft={() => {}} />);
    const list = await screen.findByRole('list', { name: 'Members' });
    const rows = list.querySelectorAll('li');
    expect(rows[0].querySelector('[data-testid="unverified-badge"]')?.textContent).toBe('Unverified');
    expect(rows[1].querySelector('[data-testid="unverified-badge"]')).toBeNull();
    // Batch 3 reworded the hint to point at invitations; it still states the verification requirement.
    expect(screen.getByText('Adds an existing SyncSpace account with a verified email address. For anyone else, invite them by email below.')).toBeTruthy();

    fireEvent.change(screen.getByLabelText('Email of an existing SyncSpace user'), { target: { value: 'new@example.test' } });
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Add' })));
    await waitFor(() => expect(screen.getByText(/hasn't verified its email address yet/)).toBeTruthy());
    expect(list.querySelectorAll('li')).toHaveLength(2);
  });
});
