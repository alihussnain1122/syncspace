// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import UpdateBanner from '../../src/components/UpdateBanner';
import { api } from '../../src/lib/api';
import { isUpdateAvailable, noteServerBuild, resetUpdateState } from '../../src/lib/build';

// M1-T10: the "reload to update" banner appears only when the server's
// X-SyncSpace-Build differs from the build the page was loaded with.

function response(build, body = { ok: true }) {
  return { status: 200, ok: true, headers: new Headers(build ? { 'x-syncspace-build': build } : {}), json: async () => body };
}

beforeEach(() => resetUpdateState());
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('build mismatch detection', () => {
  it('ignores a matching build, a missing header and an unknown client build', () => {
    noteServerBuild('b1', 'b1');
    noteServerBuild(null, 'b1');
    noteServerBuild('', 'b1');
    noteServerBuild('b2', '');
    expect(isUpdateAvailable()).toBe(false);
  });

  it('flags an update when the builds differ', () => {
    noteServerBuild('b2', 'b1');
    expect(isUpdateAvailable()).toBe(true);
  });
});

describe('UpdateBanner', () => {
  it('is hidden while the builds match', () => {
    render(<UpdateBanner />);
    act(() => noteServerBuild('same', 'same'));
    expect(screen.queryByTestId('update-banner')).toBeNull();
  });

  it('appears when a response reports a different build, and reloads on request', () => {
    render(<UpdateBanner />);
    expect(screen.queryByTestId('update-banner')).toBeNull();
    act(() => noteServerBuild('new-build', 'old-build'));
    const banner = screen.getByTestId('update-banner');
    expect(banner.getAttribute('role')).toBe('status');
    expect(banner.textContent).toContain('SyncSpace has been updated');
    const reload = vi.fn();
    vi.stubGlobal('location', { ...window.location, reload });
    fireEvent.click(screen.getByRole('button', { name: 'Reload' }));
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it('is driven by the X-SyncSpace-Build header on real api() calls', async () => {
    // CLIENT_BUILD is inlined at build time; load fresh modules with a known value.
    vi.stubEnv('NEXT_PUBLIC_SYNCSPACE_BUILD', 'build-A');
    vi.resetModules();
    const { default: Banner } = await import('../../src/components/UpdateBanner');
    const { api: freshApi } = await import('../../src/lib/api');
    try {
      render(<Banner />);
      vi.stubGlobal('fetch', vi.fn(async () => response('build-A')));
      await act(() => freshApi('/api/health'));
      expect(screen.queryByTestId('update-banner')).toBeNull();
      vi.stubGlobal('fetch', vi.fn(async () => response('build-B')));
      await act(() => freshApi('/api/health'));
      expect(screen.getByTestId('update-banner')).toBeTruthy();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('tolerates responses without headers', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({ status: 200, ok: true, json: async () => ({}) })));
    await expect(api('/api/x')).resolves.toEqual({});
    expect(isUpdateAvailable()).toBe(false);
  });
});
