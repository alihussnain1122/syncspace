'use client';

import { useMemo, useState } from 'react';
import { filePaths } from '../../lib/ide/fuzzy';
import Picker from './Picker';

/** Quick open (M5-T1): every file of the client's tree, open tabs first when the query is empty. */
export function QuickOpen({ nodes, openTabs, onOpen, onClose }) {
  const items = useMemo(() => {
    const rank = new Map(openTabs.map((id, i) => [id, i]));
    return filePaths(nodes)
      .map(({ node, path, nameStart }) => ({ id: node.id, text: path, nameStart, node, detail: rank.has(node.id) ? 'open' : undefined }))
      .sort((a, b) => (rank.get(a.id) ?? Infinity) - (rank.get(b.id) ?? Infinity) || a.text.localeCompare(b.text));
  }, [nodes, openTabs]);
  return (
    <Picker
      open
      onClose={onClose}
      title="Go to file"
      placeholder="Type a file name or path"
      items={items}
      emptyText={items.length ? 'No file matches.' : 'This workspace has no files yet.'}
      onPick={(item) => {
        onClose();
        onOpen(item.node);
      }}
    />
  );
}

/** Command palette (M5-T2): the available commands from src/lib/ide/commands.js. */
export function CommandPalette({ commands, onRun, onClose }) {
  const items = useMemo(() => commands.map((c) => ({ id: c.id, text: c.title, detail: c.keys })), [commands]);
  return (
    <Picker
      open
      onClose={onClose}
      title="Command palette"
      placeholder="Type a command"
      items={items}
      emptyText="No command matches."
      onPick={(item) => {
        onClose();
        onRun(item.id);
      }}
    />
  );
}

/**
 * Move dialog (M5-T3): pick the destination folder. The node itself and its
 * subfolders are not offered (the server refuses them anyway); the current
 * folder is shown but cannot be picked. Server errors (409 name taken, target
 * deleted meanwhile) are shown in place and the dialog stays open.
 */
export function MoveDialog({ node, nodes, onMove, onClose }) {
  const [error, setError] = useState(null);
  const items = useMemo(() => {
    const byId = new Map(nodes.map((n) => [n.id, n]));
    const pathFor = (n) => {
      const parts = [];
      for (let cur = n, i = 0; cur && i < 200; i++, cur = cur.parentId ? byId.get(cur.parentId) : null) parts.unshift(cur.name);
      return parts.join('/');
    };
    const inside = (folder) => {
      for (let cur = folder, i = 0; cur && i < 200; i++, cur = cur.parentId ? byId.get(cur.parentId) : null) if (cur.id === node.id) return true;
      return false;
    };
    const current = node.parentId ?? null;
    const folders = nodes
      .filter((n) => n.type === 'folder' && !inside(n))
      .map((n) => {
        const path = pathFor(n);
        return { id: n.id, text: path, nameStart: path.length - n.name.length, disabled: n.id === current, detail: n.id === current ? 'current folder' : undefined };
      })
      .sort((a, b) => a.text.localeCompare(b.text));
    return [{ id: 'root', text: '/', label: 'Workspace root', disabled: current === null, detail: current === null ? 'current folder' : undefined }, ...folders];
  }, [node, nodes]);
  return (
    <Picker
      open
      onClose={onClose}
      title={`Move "${node.name}" to…`}
      placeholder="Type a folder name"
      items={items}
      error={error}
      emptyText="No folder matches."
      footer={`Moving "${node.name}"${node.type === 'folder' ? ' and everything in it' : ''}. Enter moves it to the selected folder.`}
      onPick={async (item) => {
        setError(null);
        try {
          await onMove(node, item.id === 'root' ? null : item.id);
          onClose();
        } catch (err) {
          setError(err.message);
        }
      }}
    />
  );
}
