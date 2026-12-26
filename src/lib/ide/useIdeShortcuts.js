'use client';

import { useEffect } from 'react';

/**
 * Global IDE shortcuts: Ctrl/Cmd+B toggles the Explorer, Ctrl/Cmd+S explains
 * autosave, Alt+W closes the active tab and Alt+1..9 switches tabs; Ctrl/Cmd+P
 * opens quick open and Ctrl/Cmd+Shift+P the command palette (M5-T1, T2);
 * Ctrl/Cmd+Shift+F opens Search (M5-T7).
 * While the editor has focus, MonacoHost binds the same keys.
 */
export function useIdeShortcuts({ commands, tabs, setActiveId }) {
  useEffect(() => {
    function onKey(e) {
      const mod = e.ctrlKey || e.metaKey;
      if (mod && !e.altKey && e.key.toLowerCase() === 'p') {
        e.preventDefault(); // also stops the browser's print dialog
        if (e.shiftKey) commands.commandPalette();
        else commands.quickOpen();
      } else if (mod && e.shiftKey && !e.altKey && e.key.toLowerCase() === 'f') {
        e.preventDefault();
        commands.searchFiles();
      } else if (mod && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'b') {
        e.preventDefault();
        commands.toggleSidebar();
      } else if (mod && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 's') {
        e.preventDefault();
        commands.save();
      } else if (e.altKey && !mod && e.code === 'KeyW') {
        e.preventDefault();
        commands.closeTab();
      } else if (e.altKey && !mod && /^Digit[1-9]$/.test(e.code)) {
        const id = tabs[Number(e.code.slice(5)) - 1];
        if (id) {
          e.preventDefault();
          setActiveId(id);
        }
      }
    }
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [commands, tabs, setActiveId]);
}
