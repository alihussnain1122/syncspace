'use client';

import Link from 'next/link';
import { useEffect, useRef, useState } from 'react';
import { Avatar, cx, Logo } from '../ui/primitives';
import { IconSidebar, IconUsers } from '../ui/icons';
import { StatusIndicator } from './StatusIndicator';

function PresenceStack({ users }) {
  if (!users.length) return null;
  const shown = users.slice(0, 5);
  const extra = users.length - shown.length;
  return (
    <div className="flex items-center" aria-label={`Online: ${users.map((u) => (u.isLocal ? `${u.name} (you)` : u.name)).join(', ')}`} data-testid="presence">
      <div className="flex -space-x-1.5">
        {shown.map((u) => (
          <Avatar key={u.id} name={u.name} color={u.color} size={24} ring title={u.isLocal ? `${u.name} (you)` : `${u.name} — online`} />
        ))}
      </div>
      {extra > 0 && <span className="ml-1.5 text-xs text-muted">+{extra}</span>}
    </div>
  );
}

function UserMenu({ user, onLogout }) {
  const [open, setOpen] = useState(false);
  const ref = useRef(null);
  useEffect(() => {
    if (!open) return undefined;
    const onDoc = (e) => {
      if (!ref.current?.contains(e.target)) setOpen(false);
    };
    const onKey = (e) => {
      if (e.key === 'Escape') setOpen(false);
    };
    document.addEventListener('mousedown', onDoc);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDoc);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);
  return (
    <div className="relative" ref={ref}>
      <button
        type="button"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={`Account: ${user.name}`}
        onClick={() => setOpen((o) => !o)}
        className="flex h-7 items-center rounded-full p-0.5 hover:bg-hover"
      >
        <Avatar name={user.name} color={user.color} size={24} title={user.name} />
      </button>
      {open && (
        <div role="menu" className="absolute right-0 top-9 z-50 w-56 rounded-md border border-border bg-elevated py-1 shadow-xl">
          <div className="px-3 py-2">
            <p className="truncate text-sm font-medium">{user.name}</p>
            <p className="truncate text-xs text-muted">{user.email}</p>
          </div>
          <div className="my-1 border-t border-border" />
          <Link role="menuitem" href="/" className="block px-3 py-1.5 text-sm text-muted hover:bg-hover hover:text-fg">
            All workspaces
          </Link>
          <button role="menuitem" type="button" onClick={onLogout} className="block w-full px-3 py-1.5 text-left text-sm text-muted hover:bg-hover hover:text-fg">
            Sign out
          </button>
        </div>
      )}
    </div>
  );
}

export default function TopBar({ workspace, user, onlineUsers, status, sidebarOpen, onToggleSidebar, onOpenMembers, onLogout }) {
  return (
    <header className="flex h-11 shrink-0 items-center gap-3 border-b border-border bg-panel px-3">
      <button
        type="button"
        onClick={onToggleSidebar}
        aria-label={sidebarOpen ? 'Hide sidebar (Ctrl+B)' : 'Show sidebar (Ctrl+B)'}
        aria-pressed={sidebarOpen}
        title={sidebarOpen ? 'Hide sidebar (Ctrl+B)' : 'Show sidebar (Ctrl+B)'}
        className={cx('flex h-7 w-7 items-center justify-center rounded hover:bg-hover', sidebarOpen ? 'text-fg' : 'text-muted')}
      >
        <IconSidebar />
      </button>
      <Link href="/" className="rounded px-1 hover:opacity-90" aria-label="SyncSpace — all workspaces">
        <Logo />
      </Link>
      <span className="text-border-strong" aria-hidden="true">
        /
      </span>
      <h1 className="min-w-0 truncate text-sm font-medium text-fg" data-testid="workspace-name">
        {workspace?.name || '…'}
      </h1>
      <div className="ml-auto flex items-center gap-3">
        <StatusIndicator status={status} />
        <span className="h-4 w-px bg-border" aria-hidden="true" />
        <PresenceStack users={onlineUsers} />
        <button
          type="button"
          onClick={onOpenMembers}
          className="flex h-7 items-center gap-1.5 rounded px-2 text-xs font-medium text-muted hover:bg-hover hover:text-fg"
        >
          <IconUsers />
          Members
        </button>
        <UserMenu user={user} onLogout={onLogout} />
      </div>
    </header>
  );
}
