'use client';

import { useEffect, useRef } from 'react';

const FOCUSABLE = 'a[href], button:not([disabled]), input:not([disabled]), [tabindex]:not([tabindex="-1"])';

/**
 * The Explorer as a modal drawer for narrow screens (< 768px), so the editor
 * keeps the full width. Focus moves into the drawer, Tab stays inside it,
 * Escape or the backdrop closes it, and focus returns to the element that
 * opened it.
 */
export default function ExplorerDrawer({ onClose, children }) {
  const panelRef = useRef(null);

  useEffect(() => {
    const opener = document.activeElement;
    const panel = panelRef.current;
    (panel.querySelector('[role="treeitem"] > [tabindex="0"]') || panel.querySelector(FOCUSABLE) || panel).focus();

    const onKeyDown = (e) => {
      if (e.key === 'Escape') {
        // Leave Escape to inline inputs (e.g. cancelling a rename).
        if (e.target instanceof HTMLInputElement) return;
        e.preventDefault();
        onClose();
        return;
      }
      if (e.key !== 'Tab') return;
      // Only real Tab stops: buttons with tabIndex -1 (row actions, roving
      // tree items) match FOCUSABLE but are skipped by the browser.
      const items = [...panel.querySelectorAll(FOCUSABLE)].filter((el) => el.tabIndex >= 0 && el.offsetParent !== null);
      if (!items.length) return;
      const first = items[0];
      const last = items[items.length - 1];
      if (e.shiftKey && (document.activeElement === first || !panel.contains(document.activeElement))) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && (document.activeElement === last || !panel.contains(document.activeElement))) {
        e.preventDefault();
        first.focus();
      }
    };
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('keydown', onKeyDown);
      if (opener instanceof HTMLElement && opener.isConnected) opener.focus();
    };
  }, [onClose]);

  return (
    <div className="fixed inset-0 z-40" data-testid="explorer-drawer">
      <div className="absolute inset-0 bg-black/55" onClick={onClose} aria-hidden="true" data-testid="explorer-backdrop" />
      <aside
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-label="Explorer"
        tabIndex={-1}
        className="absolute inset-y-0 left-0 flex w-[min(18rem,85vw)] flex-col border-r border-border bg-panel shadow-2xl outline-none"
        data-testid="sidebar"
      >
        {children}
      </aside>
    </div>
  );
}
