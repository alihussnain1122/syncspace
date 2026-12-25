// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { EditorOverlay } from '../../src/components/ide/EditorOverlay';
import { deriveStatus, FROZEN_ROLE_LABEL, FROZEN_ROLE_MESSAGE, SIZE_WARNINGS, TOO_LARGE_MESSAGE } from '../../src/lib/collab/status';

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

  it('frozen after a downgrade is an error that is never "Saved" and carries no size warning (M4-T4)', () => {
    for (const patch of [{}, { connected: true, synced: true }, { online: false }, { unsaved: false }, { sizeStatus: 'near' }]) {
      const s = deriveStatus({ ...base, ...patch, frozen: 'role' });
      expect(s.kind).toBe('error');
      expect(s.label).toBe(FROZEN_ROLE_LABEL);
      expect(s.detail).toBe(FROZEN_ROLE_MESSAGE);
      expect(s.warning).toBeUndefined();
    }
  });

  it('a fatal error takes precedence and carries no size warning', () => {
    const s = deriveStatus({ ...base, sizeStatus: 'near', fatal: { label: 'File deleted', message: 'gone' } });
    expect(s.label).toBe('File deleted');
    expect(s.warning).toBeUndefined();
  });
});

function fakeSession(state, text = 'local text') {
  const listeners = new Set();
  return {
    state,
    localText: () => text,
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

    // What FileSession.setTooLarge() does (M4-T4 moved 4413 onto the shared frozen panel).
    act(() => session.set({ tooLarge: true, frozen: 'too-large', connected: false }));
    expect(screen.queryByTestId('size-banner')).toBeNull();
    const panel = screen.getByTestId('frozen-panel');
    expect(panel.dataset.reason).toBe('too-large');
    expect(panel.getAttribute('role')).toBe('alert');
    expect(panel.textContent).toContain(TOO_LARGE_MESSAGE);
    expect(panel.textContent).toContain('read-only');
    expect(panel.textContent).not.toMatch(/\bSaved\b/);
    // A strip across the top, not the blocking overlay: the document stays visible.
    expect(panel.className).toContain('top-0');
    expect(panel.className).not.toContain('inset-0');
    expect(screen.getByRole('button', { name: 'Copy unsaved text' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Discard unsaved changes' })).toBeTruthy();
  });
});

describe('EditorOverlay frozen panel (M4-T4)', () => {
  const frozen = { ...base, connected: false, unsaved: true, frozen: 'role' };

  it('shows the downgrade wording, and Discard calls back', () => {
    const onDiscard = vi.fn();
    render(<EditorOverlay session={fakeSession(frozen)} onCloseTab={() => {}} onDiscard={onDiscard} />);
    const panel = screen.getByTestId('frozen-panel');
    expect(panel.dataset.reason).toBe('role');
    expect(panel.textContent).toContain(FROZEN_ROLE_LABEL);
    expect(panel.textContent).toContain(FROZEN_ROLE_MESSAGE);
    fireEvent.click(screen.getByRole('button', { name: 'Discard and continue as viewer' }));
    expect(onDiscard).toHaveBeenCalledTimes(1);
  });

  it('Copy writes the exact local text with the Clipboard API', async () => {
    const text = 'line 1\n  line 2 é 🚀\n';
    const writeText = vi.fn(async () => {});
    vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText } });
    try {
      render(<EditorOverlay session={fakeSession(frozen, text)} onCloseTab={() => {}} onDiscard={() => {}} />);
      fireEvent.click(screen.getByRole('button', { name: 'Copy unsaved text' }));
      await screen.findByText('Copied to the clipboard.');
      expect(writeText).toHaveBeenCalledWith(text);
      expect(screen.queryByTestId('frozen-copy-text')).toBeNull();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('without the Clipboard API (plain HTTP), shows the text selected in a read-only text area and tries execCommand', async () => {
    const text = 'unsaved\nwork';
    vi.stubGlobal('navigator', { ...navigator, clipboard: undefined });
    const exec = vi.fn(() => false);
    document.execCommand = exec;
    try {
      render(<EditorOverlay session={fakeSession(frozen, text)} onCloseTab={() => {}} onDiscard={() => {}} />);
      fireEvent.click(screen.getByRole('button', { name: 'Copy unsaved text' }));
      const ta = await screen.findByTestId('frozen-copy-text');
      expect(ta.value).toBe(text);
      expect(ta.readOnly).toBe(true);
      expect(document.activeElement).toBe(ta);
      expect([ta.selectionStart, ta.selectionEnd]).toEqual([0, text.length]);
      expect(exec).toHaveBeenCalledWith('copy');
      // execCommand refused: the instructions stay, no false "Copied".
      expect(screen.getByText(/Press Ctrl\+C/)).toBeTruthy();
      expect(screen.queryByText('Copied to the clipboard.')).toBeNull();
      exec.mockReturnValue(true);
      fireEvent.click(screen.getByRole('button', { name: 'Copy unsaved text' }));
      await waitFor(() => expect(screen.getByText('Copied to the clipboard.')).toBeTruthy());
    } finally {
      vi.unstubAllGlobals();
      delete document.execCommand;
    }
  });
});
