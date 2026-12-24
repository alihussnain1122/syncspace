// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import AuthForm from '../../src/components/AuthForm';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ replace: vi.fn(), push: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
}));

// The UI only reflects the server's setting; enforcement is covered by
// tests/integration/api.test.js ("registration policy").
function mockConfig(registrationEnabled) {
  global.fetch = vi.fn(async () => ({ status: 200, ok: true, json: async () => ({ registrationEnabled }) }));
}

afterEach(cleanup);

describe('AuthForm and the registration setting', () => {
  it('shows the registration form and the sign-up link when registration is enabled', async () => {
    mockConfig(true);
    render(<AuthForm mode="register" />);
    expect(await screen.findByRole('button', { name: 'Create account' })).toBeTruthy();
    cleanup();

    render(<AuthForm mode="login" />);
    expect(await screen.findByRole('link', { name: 'Create an account' })).toBeTruthy();
  });

  it('replaces the registration form with an explanation when registration is disabled', async () => {
    mockConfig(false);
    render(<AuthForm mode="register" />);
    const notice = await screen.findByTestId('registration-disabled');
    expect(notice.textContent).toMatch(/Registration is disabled on this server/);
    expect(screen.queryByRole('button', { name: 'Create account' })).toBeNull();
    expect(screen.getByRole('link', { name: 'Sign in' })).toBeTruthy();
  });

  it('keeps sign-in working and hides the sign-up link when registration is disabled', async () => {
    mockConfig(false);
    render(<AuthForm mode="login" />);
    await waitFor(() => expect(global.fetch).toHaveBeenCalledWith('/api/auth/config', expect.anything()));
    expect(screen.getByRole('button', { name: 'Sign in' })).toBeTruthy();
    await waitFor(() => expect(screen.queryByRole('link', { name: 'Create an account' })).toBeNull());
  });
});
