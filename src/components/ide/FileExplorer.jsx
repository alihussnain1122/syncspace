'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import { validateNodeName } from '../../shared/names.js';
import { cx, ErrorBanner, IconButton, Spinner } from '../ui/primitives';
import {
  IconChevron,
  IconCollapseAll,
  IconFile,
  IconFilePlus,
  IconFolder,
  IconFolderPlus,
  IconMove,
  IconPencil,
  IconSidebar,
  IconTrash,
} from '../ui/icons';

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });

export function buildTree(nodes) {
  const children = new Map();
  for (const n of nodes) {
    const key = n.parentId || 'root';
    if (!children.has(key)) children.set(key, []);
    children.get(key).push(n);
  }
  for (const list of children.values()) {
    list.sort((a, b) => (a.type === b.type ? collator.compare(a.name, b.name) : a.type === 'folder' ? -1 : 1));
  }
  return children;
}

export function pathOf(node, byId) {
  const parts = [];
  let cur = node;
  let guard = 0;
  while (cur && guard++ < 100) {
    parts.unshift(cur.name);
    cur = cur.parentId ? byId.get(cur.parentId) : null;
  }
  return parts.join('/');
}

function InlineNameInput({ initial = '', depth, type, onSubmit, onCancel }) {
  const [value, setValue] = useState(initial);
  const [error, setError] = useState(null);
  const [busy, setBusy] = useState(false);
  const ref = useRef(null);
  const done = useRef(false);

  useEffect(() => {
    const el = ref.current;
    el?.focus();
    if (el && initial) {
      const dot = initial.lastIndexOf('.');
      el.setSelectionRange(0, type === 'file' && dot > 0 ? dot : initial.length);
    }
  }, [initial, type]);

  async function commit() {
    if (done.current || busy) return;
    if (!value.trim() || value.trim() === initial) {
      done.current = true;
      return onCancel();
    }
    const v = validateNodeName(value);
    if (!v.ok) return setError(v.error);
    setBusy(true);
    try {
      await onSubmit(v.value);
      done.current = true;
    } catch (err) {
      setError(err.message);
      setBusy(false);
      ref.current?.focus();
    }
  }

  return (
    <div style={{ paddingLeft: 8 + depth * 12 }} className="py-0.5 pr-2">
      <div className="flex items-center gap-1.5">
        {type === 'folder' ? <IconFolder className="shrink-0 text-muted" /> : <IconFile className="shrink-0 text-muted" />}
        <input
          ref={ref}
          value={value}
          disabled={busy}
          aria-label={type === 'folder' ? 'Folder name' : 'File name'}
          aria-invalid={error ? true : undefined}
          onChange={(e) => {
            setValue(e.target.value);
            setError(null);
          }}
          onKeyDown={(e) => {
            e.stopPropagation();
            if (e.key === 'Enter') commit();
            if (e.key === 'Escape') {
              done.current = true;
              onCancel();
            }
          }}
          onBlur={() => {
            if (!error) commit();
          }}
          className={cx(
            'h-6 min-w-0 flex-1 rounded-sm border bg-bg px-1.5 text-[13px] text-fg focus:outline-none',
            error ? 'border-danger' : 'border-accent/70',
          )}
        />
        {busy && <Spinner className="h-3 w-3 text-muted" />}
      </div>
      {error && (
        <p role="alert" className="mt-1 rounded-sm bg-danger/15 px-1.5 py-1 text-xs text-danger">
          {error}
        </p>
      )}
    </div>
  );
}

export default function FileExplorer({
  workspaceName,
  nodes,
  status,
  error,
  onRetry,
  activeFileId,
  presenceByFile,
  onOpenFile,
  onCreate,
  onRename,
  onRequestDelete,
  onRequestMove,
  onCollapseSidebar,
  // A one-off request from the command palette (M5-T2): { kind: 'newFile' | 'newFolder' | 'rename', id?, nonce }.
  request,
  onRequestHandled,
  // Viewers (M4-T9) get no create, rename or delete affordances; the server refuses them anyway.
  canEdit = true,
}) {
  const byId = useMemo(() => new Map(nodes.map((n) => [n.id, n])), [nodes]);
  const tree = useMemo(() => buildTree(nodes), [nodes]);
  const [expanded, setExpanded] = useState(() => new Set());
  const [focusedId, setFocusedId] = useState(null);
  const [editing, setEditing] = useState(null); // {mode:'create', parentId, type} | {mode:'rename', id}
  const rowRefs = useRef(new Map());
  const treeRef = useRef(null);

  // Reveal the active file: expand its ancestor folders.
  useEffect(() => {
    const node = activeFileId && byId.get(activeFileId);
    if (!node) return;
    const ancestors = [];
    let cur = node.parentId ? byId.get(node.parentId) : null;
    while (cur) {
      ancestors.push(cur.id);
      cur = cur.parentId ? byId.get(cur.parentId) : null;
    }
    if (ancestors.some((id) => !expanded.has(id))) {
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setExpanded((prev) => new Set([...prev, ...ancestors]));
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeFileId, byId]);

  const visible = useMemo(() => {
    const out = [];
    const walk = (parentKey, depth) => {
      for (const n of tree.get(parentKey) || []) {
        out.push({ node: n, depth });
        if (n.type === 'folder' && expanded.has(n.id)) walk(n.id, depth + 1);
      }
    };
    walk('root', 0);
    return out;
  }, [tree, expanded]);

  const effectiveFocus = focusedId && byId.has(focusedId) ? focusedId : visible[0]?.node.id;

  function focusRow(id) {
    setFocusedId(id);
    requestAnimationFrame(() => rowRefs.current.get(id)?.focus());
  }

  function toggle(id, force) {
    setExpanded((prev) => {
      const next = new Set(prev);
      const open = force ?? !next.has(id);
      if (open) next.add(id);
      else next.delete(id);
      return next;
    });
  }

  /** New items go into the focused folder, or next to the focused file. */
  function targetParentId() {
    // Only an explicitly focused/selected row counts; otherwise create at the root.
    const n = focusedId && byId.get(focusedId);
    if (!n) return null;
    return n.type === 'folder' ? n.id : n.parentId;
  }

  function startCreate(type, parentId = targetParentId()) {
    if (parentId) toggle(parentId, true);
    setEditing({ mode: 'create', parentId, type });
  }

  // Command palette requests: start the same inline create / rename as the buttons and F2.
  useEffect(() => {
    if (!request || status !== 'ready') return;
    onRequestHandled?.(request.nonce);
    if (request.kind === 'rename' && byId.has(request.id)) {
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setEditing({ mode: 'rename', id: request.id });
    } else if (request.kind === 'newFile' || request.kind === 'newFolder') {
      startCreate(request.kind === 'newFile' ? 'file' : 'folder');
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [request, status]);

  function onTreeKeyDown(e) {
    if (editing) return;
    const idx = visible.findIndex((r) => r.node.id === effectiveFocus);
    const row = visible[idx];
    if (!row) return;
    const { node } = row;
    switch (e.key) {
      case 'ArrowDown':
        e.preventDefault();
        if (idx < visible.length - 1) focusRow(visible[idx + 1].node.id);
        break;
      case 'ArrowUp':
        e.preventDefault();
        if (idx > 0) focusRow(visible[idx - 1].node.id);
        break;
      case 'ArrowRight':
        e.preventDefault();
        if (node.type === 'folder') {
          if (!expanded.has(node.id)) toggle(node.id, true);
          else if (visible[idx + 1]?.depth > row.depth) focusRow(visible[idx + 1].node.id);
        }
        break;
      case 'ArrowLeft':
        e.preventDefault();
        if (node.type === 'folder' && expanded.has(node.id)) toggle(node.id, false);
        else if (node.parentId) focusRow(node.parentId);
        break;
      case 'Home':
        e.preventDefault();
        focusRow(visible[0].node.id);
        break;
      case 'End':
        e.preventDefault();
        focusRow(visible[visible.length - 1].node.id);
        break;
      case 'Enter':
      case ' ':
        e.preventDefault();
        if (node.type === 'folder') toggle(node.id);
        else onOpenFile(node);
        break;
      case 'F2':
        e.preventDefault();
        if (canEdit) setEditing({ mode: 'rename', id: node.id });
        break;
      case 'Delete':
        e.preventDefault();
        if (canEdit) onRequestDelete(node);
        break;
      default:
        break;
    }
  }

  function renderCreateRow(parentId, depth) {
    if (!editing || editing.mode !== 'create' || (editing.parentId || null) !== (parentId || null)) return null;
    return (
      <li role="none" key={`create-${parentId || 'root'}`}>
        <InlineNameInput
          depth={depth}
          type={editing.type}
          onCancel={() => setEditing(null)}
          onSubmit={async (name) => {
            const node = await onCreate({ name, type: editing.type, parentId: editing.parentId });
            setEditing(null);
            if (node) {
              setFocusedId(node.id);
              if (node.type === 'file') onOpenFile(node);
            }
          }}
        />
      </li>
    );
  }

  function renderLevel(parentKey, depth) {
    const items = tree.get(parentKey) || [];
    const parentId = parentKey === 'root' ? null : parentKey;
    const createFolderFirst = editing?.mode === 'create' && editing.type === 'folder';
    return (
      <>
        {createFolderFirst && renderCreateRow(parentId, depth)}
        {items.map((n) => {
          if (editing?.mode === 'rename' && editing.id === n.id) {
            return (
              <li role="none" key={n.id}>
                <InlineNameInput
                  depth={depth}
                  type={n.type}
                  initial={n.name}
                  onCancel={() => {
                    setEditing(null);
                    focusRow(n.id);
                  }}
                  onSubmit={async (name) => {
                    await onRename(n, name);
                    setEditing(null);
                    focusRow(n.id);
                  }}
                />
              </li>
            );
          }
          const isFolder = n.type === 'folder';
          const isOpen = isFolder && expanded.has(n.id);
          const isActive = n.id === activeFileId;
          const present = presenceByFile?.get(n.id) || [];
          return (
            <li
              key={n.id}
              role="treeitem"
              aria-expanded={isFolder ? isOpen : undefined}
              aria-selected={isActive}
              aria-level={depth + 1}
              aria-label={n.name}
            >
              <div
                ref={(el) => {
                  if (el) rowRefs.current.set(n.id, el);
                  else rowRefs.current.delete(n.id);
                }}
                tabIndex={n.id === effectiveFocus ? 0 : -1}
                onFocus={() => setFocusedId(n.id)}
                onClick={() => {
                  setFocusedId(n.id);
                  if (isFolder) toggle(n.id);
                  else onOpenFile(n);
                }}
                title={pathOf(n, byId)}
                className={cx(
                  'group flex h-6.5 cursor-pointer select-none items-center gap-1.5 pr-1.5 text-[13px] outline-none',
                  isActive ? 'bg-accent/15 text-fg' : 'text-muted hover:bg-hover hover:text-fg',
                  'focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-accent',
                )}
                style={{ paddingLeft: 8 + depth * 12 }}
                data-testid={`tree-${n.type}-${n.name}`}
              >
                <span className={cx('flex w-3 shrink-0 justify-center transition-transform duration-100', isOpen && 'rotate-90', !isFolder && 'invisible')}>
                  <IconChevron />
                </span>
                {isFolder ? <IconFolder open={isOpen} className="shrink-0 text-subtle" /> : <IconFile className="shrink-0 text-subtle" />}
                <span className="min-w-0 flex-1 truncate">{n.name}</span>
                {present.length > 0 && (
                  <span className="flex shrink-0 -space-x-1" aria-label={`Open by ${present.map((u) => u.name).join(', ')}`}>
                    {present.slice(0, 3).map((u) => (
                      <span key={u.id} className="h-2 w-2 rounded-full ring-1 ring-panel" style={{ background: u.color }} title={u.name} />
                    ))}
                  </span>
                )}
                {canEdit && (
                <span className="hidden shrink-0 items-center group-focus-within:flex group-hover:flex">
                  {isFolder && (
                    <>
                      <IconButton
                        label={`New file in ${n.name}`}
                        className="h-5 w-5"
                        tabIndex={-1}
                        onClick={(e) => {
                          e.stopPropagation();
                          startCreate('file', n.id);
                        }}
                      >
                        <IconFilePlus width={13} height={13} />
                      </IconButton>
                      <IconButton
                        label={`New folder in ${n.name}`}
                        className="h-5 w-5"
                        tabIndex={-1}
                        onClick={(e) => {
                          e.stopPropagation();
                          startCreate('folder', n.id);
                        }}
                      >
                        <IconFolderPlus width={13} height={13} />
                      </IconButton>
                    </>
                  )}
                  <IconButton
                    label={`Move ${n.name}…`}
                    className="h-5 w-5"
                    tabIndex={-1}
                    onClick={(e) => {
                      e.stopPropagation();
                      onRequestMove?.(n);
                    }}
                  >
                    <IconMove width={13} height={13} />
                  </IconButton>
                  <IconButton
                    label={`Rename ${n.name} (F2)`}
                    className="h-5 w-5"
                    tabIndex={-1}
                    onClick={(e) => {
                      e.stopPropagation();
                      setEditing({ mode: 'rename', id: n.id });
                    }}
                  >
                    <IconPencil width={13} height={13} />
                  </IconButton>
                  <IconButton
                    label={`Delete ${n.name} (Delete)`}
                    className="h-5 w-5 hover:text-danger"
                    tabIndex={-1}
                    onClick={(e) => {
                      e.stopPropagation();
                      onRequestDelete(n);
                    }}
                  >
                    <IconTrash width={13} height={13} />
                  </IconButton>
                </span>
                )}
              </div>
              {isFolder && isOpen && (
                <ul role="group">
                  {renderLevel(n.id, depth + 1)}
                </ul>
              )}
            </li>
          );
        })}
        {!createFolderFirst && renderCreateRow(parentId, depth)}
      </>
    );
  }

  return (
    <nav className="flex h-full flex-col" aria-label="File explorer">
      <div className="flex h-9 shrink-0 items-center justify-between pl-3 pr-1.5">
        <h2 className="truncate text-[11px] font-semibold uppercase tracking-wider text-subtle" title={workspaceName}>
          Explorer
        </h2>
        <div className="flex items-center">
          {canEdit && (
            <>
              <IconButton label="New file" onClick={() => startCreate('file')} disabled={status !== 'ready'}>
                <IconFilePlus />
              </IconButton>
              <IconButton label="New folder" onClick={() => startCreate('folder')} disabled={status !== 'ready'}>
                <IconFolderPlus />
              </IconButton>
            </>
          )}
          <IconButton label="Collapse all folders" onClick={() => setExpanded(new Set())} disabled={status !== 'ready'}>
            <IconCollapseAll />
          </IconButton>
          <IconButton label="Hide sidebar (Ctrl+B)" onClick={onCollapseSidebar}>
            <IconSidebar />
          </IconButton>
        </div>
      </div>
      <div className="scroll-thin min-h-0 flex-1 overflow-y-auto pb-4">
        {status === 'loading' && (
          <div className="flex items-center gap-2 px-3 py-2 text-xs text-muted" role="status">
            <Spinner className="h-3 w-3" /> Loading files…
          </div>
        )}
        {status === 'error' && (
          <div className="px-2 py-1">
            <ErrorBanner onRetry={onRetry} className="text-xs">
              {error}
            </ErrorBanner>
          </div>
        )}
        {status === 'ready' && (
          <ul role="tree" aria-label="Workspace files" ref={treeRef} onKeyDown={onTreeKeyDown}>
            {renderLevel('root', 0)}
          </ul>
        )}
        {status === 'ready' && nodes.length === 0 && !editing && (
          <div className="px-4 py-6 text-center text-xs leading-relaxed text-muted">
            <p>This workspace is empty.</p>
            {canEdit && (
            <div className="mt-3 flex flex-col gap-1.5">
              <button type="button" className="rounded border border-border px-2 py-1.5 text-fg hover:bg-hover" onClick={() => startCreate('file', null)}>
                Create a file
              </button>
              <button type="button" className="rounded border border-border px-2 py-1.5 text-fg hover:bg-hover" onClick={() => startCreate('folder', null)}>
                Create a folder
              </button>
            </div>
            )}
          </div>
        )}
      </div>
    </nav>
  );
}
