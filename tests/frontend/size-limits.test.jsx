// @vitest-environment jsdom
import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { EditorOverlay } from '../../src/components/ide/EditorOverlay';
import { deriveStatus, SIZE_WARNINGS, TOO_LARGE_MESSAGE } from '../../src/lib/collab/status';

// M2-T3 client side: the status never says "Saved" once an edit was refused,
// the 90% warning is shown, and the banners leave the document visible.

const base = {
  online: true,
  connected: true,
  everConnected: true,
  synced: true,
  everSynced: true,
  unsaved: false,
  persistError: false,
  serviceIssue: null,
  fatal: null,
  sizeStatus: 'ok',
  tooLarge: false,
};

describe('deriveStatus with size limits', () => {
  it('too large is an error that is never "Saved", whatever the connection state', () => {
    for (const patch of [{}, { connected: false }, { online: false }, { unsaved: false }, { sizeStatus: 'near' }]) {
      const s = deriveStatus({ ...base, ...patch, tooLarge: true });
      expect(s.kind).toBe('error');
      expect(s.label).toBe('Too large — not saved');
      expect(s.detail).toBe(TOO_LARGE_MESSAGE);
      expect(s.warning).toBeUndefined();
    }
  });

  it('adds the 90% and over-limit warnings without changing the kind', () => {
    const near = deriveStatus({ ...base, sizeStatus: 'near' });
    expect(near.kind).toBe('saved');
    expect(near.warning).toBe('near');
    expect(near.detail).toContain(SIZE_WARNINGS.near);
    const over = deriveStatus({ ...base, unsaved: true, sizeStatus: 'over' });
    expect(over.kind).toBe('saving');
    expect(over.warning).toBe('over');
    expect(deriveStatus(base).warning).toBeUndefined();
  });

  it('a fatal error takes precedence and carries no size warning', () => {
    const s = deriveStatus({ ...base, sizeStatus: 'near', fatal: { label: 'File deleted', message: 'gone' } });
    expect(s.label).toBe('File deleted');
    expect(s.warning).toBeUndefined();
  });
});

function fakeSession(state) {
  const listeners = new Set();
  return {
    state,
    status: deriveStatus(state),
    subscribe: (l) => (listeners.add(l), () => listeners.delete(l)),
    getStatus() {
      return this.status;
    },
    set(patch) {
      this.state = { ...this.state, ...patch };
      this.status = deriveStatus(this.state);
      listeners.forEach((l) => l());
    },
  };
}

afterEach(cleanup);

describe('EditorOverlay size banners', () => {
  it('shows nothing below 90%, a warning at 90% and above the limit, and a read-only alert when refused', () => {
    const session = fakeSession(base);
    render(<EditorOverlay session={session} onCloseTab={() => {}} />);
    expect(screen.queryByTestId('size-banner')).toBeNull();

    act(() => session.set({ sizeStatus: 'near' }));
    let banner = screen.getByTestId('size-banner');
    expect(banner.dataset.size).toBe('near');
    expect(banner.getAttribute('role')).toBe('status');
    expect(banner.textContent).toBe(SIZE_WARNINGS.near);

    act(() => session.set({ sizeStatus: 'over' }));
    expect(screen.getByTestId('size-banner').textContent).toBe(SIZE_WARNINGS.over);

    act(() => session.set({ tooLarge: true, connected: false }));
    banner = screen.getByTestId('size-banner');
    expect(banner.dataset.size).toBe('too-large');
    expect(banner.getAttribute('role')).toBe('alert');
    expect(banner.textContent).toContain(TOO_LARGE_MESSAGE);
    expect(banner.textContent).toContain('read-only');
    // A banner, not the blocking overlay: the document stays visible.
    expect(banner.className).toContain('pointer-events-none');
    expect(banner.className).not.toContain('inset-0');
  });
});
