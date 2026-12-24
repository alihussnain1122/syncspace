'use client';

import { languageForFile, languageLabel } from '../../shared/languages.js';
import { IconKeyboard } from '../ui/icons';
import { StatusIndicator } from './StatusIndicator';

export default function StatusBar({ activeFile, status, cursor, filePeers, onShowShortcuts }) {
  const others = filePeers.filter((p) => !p.isLocal);
  return (
    <footer className="flex h-6 shrink-0 items-center gap-3 overflow-hidden whitespace-nowrap border-t border-border bg-panel px-2 text-[11px] text-muted sm:gap-4 sm:px-3">
      {activeFile ? <StatusIndicator status={status} showDetail /> : <span>No file open</span>}
      {activeFile && (
        <span data-testid="file-peers" className="min-w-0 truncate">
          {others.length === 0
            ? 'Only you in this file'
            : `${others.map((p) => p.name).join(', ')} ${others.length === 1 ? 'is' : 'are'} also here`}
        </span>
      )}
      <div className="ml-auto flex shrink-0 items-center gap-3 sm:gap-4">
        {activeFile && cursor && (
          <span aria-label="Cursor position">
            Ln {cursor.line}, Col {cursor.column}
            {cursor.selected > 0 ? ` (${cursor.selected} selected)` : ''}
          </span>
        )}
        {activeFile && <span className="hidden sm:inline">{languageLabel(languageForFile(activeFile.name))}</span>}
        {activeFile && <span className="hidden md:inline">UTF-8 · LF</span>}
        <button type="button" onClick={onShowShortcuts} className="flex items-center gap-1 hover:text-fg" aria-label="Keyboard shortcuts">
          <IconKeyboard width={13} height={13} aria-hidden="true" />
          <span className="hidden sm:inline">Shortcuts</span>
        </button>
      </div>
    </footer>
  );
}
