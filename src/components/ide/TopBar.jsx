'use client';

import Link from 'next/link';
import { useEffect, useRef, useState } from 'react';
import { Avatar, cx, Logo } from '../ui/primitives';
import { IconSidebar, IconTrash, IconUsers } from '../ui/icons';
import { StatusIndicator } from './StatusIndicator';

// Up to 5 avatars (3 on small screens) plus a "+n" count. The label always
// lists everyone, so no collaborator is hidden from assistive technology.
const MAX_AVATARS = 5;
const MAX_AVATARS_SMALL = 3;

function PresenceStack({ users }) {
  if (!users.length) return null;
  const shown = users.slice(0, MAX_AVATARS);
  const extra = users.length - shown.length;
  const extraSmall = users.length - Math.min(users.length, MAX_AVATARS_SMALL);
  return (
    <div
      className="flex shrink-0 items-center"
      role="group"
      aria-label={`Online: ${users.map((u) => (u.isLocal ? `${u.name} (you)` : u.name)).join(', ')}`}
      data-testid="presence"
    >
      <div className="flex -space-x-1.5">
        {shown.map((u, i) => (
          <span key={u.id} className={i >= MAX_AVATARS_SMALL ? 'hidden sm:inline-flex' : 'inline-flex'}>
            <Avatar name={u.name} color={u.color} size={24} ring title={u.isLocal ? `${u.name} (you)` : `${u.name} — online`} />
          </span>
        ))}
      </div>
      {extraSmall > 0 && (
        <span className="ml-1.5 text-xs text-muted sm:hidden" aria-hidden="true">
          +{extraSmall}
        </span>
      )}
      {extra > 0 && (
        <span className="ml-1.5 hidden text-xs text-muted sm:inline" aria-hidden="true">
          +{extra}
        </span>
      )}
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
    <div className="relative shrink-0" ref={ref}>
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

export const ROLE_LABELS = { owner: 'Owner', editor: 'Editor', viewer: 'View only' };

export default function TopBar({ workspace, user, onlineUsers, status, sidebarOpen, onToggleSidebar, onOpenMembers, onOpenTrash, onLogout }) {
  return (
    <header className="flex h-11 shrink-0 items-center gap-2 border-b border-border bg-panel px-2 sm:gap-3 sm:px-3">
      <button
        type="button"
        onClick={onToggleSidebar}
        aria-label={sidebarOpen ? 'Hide sidebar (Ctrl+B)' : 'Show sidebar (Ctrl+B)'}
        aria-pressed={sidebarOpen}
        title={sidebarOpen ? 'Hide sidebar (Ctrl+B)' : 'Show sidebar (Ctrl+B)'}
        className={cx('flex h-7 w-7 shrink-0 items-center justify-center rounded hover:bg-hover', sidebarOpen ? 'text-fg' : 'text-muted')}
      >
        <IconSidebar />
      </button>
      <Link href="/" className="shrink-0 rounded px-1 hover:opacity-90" aria-label="SyncSpace — all workspaces">
        <Logo wordmarkClassName="hidden sm:inline" />
      </Link>
      <span className="hidden text-border-strong sm:inline" aria-hidden="true">
        /
      </span>
      <h1 className="min-w-0 truncate text-sm font-medium text-fg" data-testid="workspace-name">
        {workspace?.name || '…'}
      </h1>
      {workspace?.role && (
        <span
          data-testid="role-badge"
          data-role={workspace.role}
          title={workspace.role === 'viewer' ? 'You can read files and see collaborators, but not edit.' : undefined}
          className={cx(
            'shrink-0 rounded border px-1.5 py-0.5 text-[11px] font-medium',
            workspace.role === 'viewer' ? 'border-warn/40 text-warn' : 'border-border text-subtle',
          )}
        >
          {ROLE_LABELS[workspace.role] ?? workspace.role}
        </span>
      )}
      <div className="ml-auto flex shrink-0 items-center gap-2 sm:gap-3">
        <StatusIndicator status={status} compact />
        <span className="hidden h-4 w-px bg-border sm:block" aria-hidden="true" />
        <PresenceStack users={onlineUsers} />
        {onOpenTrash && (
          <button
            type="button"
            onClick={onOpenTrash}
            title="Trash"
            className="flex h-7 shrink-0 items-center gap-1.5 rounded px-1.5 text-xs font-medium text-muted hover:bg-hover hover:text-fg sm:px-2"
          >
            <IconTrash width={14} height={14} aria-hidden="true" />
            <span className="sr-only sm:not-sr-only">Trash</span>
          </button>
        )}
        <button
          type="button"
          onClick={onOpenMembers}
          title="Members"
          className="flex h-7 shrink-0 items-center gap-1.5 rounded px-1.5 text-xs font-medium text-muted hover:bg-hover hover:text-fg sm:px-2"
        >
          <IconUsers aria-hidden="true" />
          <span className="sr-only sm:not-sr-only">Members</span>
        </button>
        <UserMenu user={user} onLogout={onLogout} />
      </div>
    </header>
  );
}
