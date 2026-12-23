'use client';

import { languageForFile, languageLabel } from '../../shared/languages.js';
import { IconKeyboard } from '../ui/icons';
import { StatusIndicator } from './StatusIndicator';

export default function StatusBar({ activeFile, status, cursor, filePeers, onShowShortcuts }) {
  const others = filePeers.filter((p) => !p.isLocal);
  return (
    <footer className="flex h-6 shrink-0 items-center gap-4 border-t border-border bg-panel px-3 text-[11px] text-muted">
      {activeFile ? <StatusIndicator status={status} showDetail /> : <span>No file open</span>}
      {activeFile && (
        <span data-testid="file-peers">
          {others.length === 0
            ? 'Only you in this file'
            : `${others.map((p) => p.name).join(', ')} ${others.length === 1 ? 'is' : 'are'} also here`}
        </span>
      )}
      <div className="ml-auto flex items-center gap-4">
        {activeFile && cursor && (
          <span aria-label="Cursor position">
            Ln {cursor.line}, Col {cursor.column}
            {cursor.selected > 0 ? ` (${cursor.selected} selected)` : ''}
          </span>
        )}
        {activeFile && <span>{languageLabel(languageForFile(activeFile.name))}</span>}
        {activeFile && <span>UTF-8 · LF</span>}
        <button type="button" onClick={onShowShortcuts} className="flex items-center gap-1 hover:text-fg" aria-label="Keyboard shortcuts">
          <IconKeyboard width={13} height={13} />
          Shortcuts
        </button>
      </div>
    </footer>
  );
}
