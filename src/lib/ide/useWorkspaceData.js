'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import { api } from '../api';

/**
 * Workspace metadata and its file tree: loading (once the session is ready),
 * quiet refreshes, and create / rename / delete calls that update the local
 * tree with the server's response.
 *
 * @param {object} p
 * @param {string} p.workspaceId
 * @param {boolean} p.ready the user session has loaded
 * @param {(err: unknown) => boolean} p.handleAuthError redirects on 401; returns true if handled
 * @param {(text: string) => void} p.onRefreshError called when a quiet refresh fails
 */
export function useWorkspaceData({ workspaceId, ready, handleAuthError, onRefreshError }) {
  const [workspace, setWorkspace] = useState({ status: 'loading', data: null, error: null });
  const [tree, setTree] = useState({ status: 'loading', nodes: [], error: null });

  const loadWorkspace = useCallback(async () => {
    setWorkspace((w) => ({ ...w, status: 'loading', error: null }));
    try {
      const { workspace: data } = await api(`/api/workspaces/${workspaceId}`);
      setWorkspace({ status: 'ready', data, error: null });
    } catch (err) {
      if (handleAuthError(err)) return;
      setWorkspace({ status: err.status === 404 ? 'notfound' : 'error', data: null, error: err.message });
    }
  }, [workspaceId, handleAuthError]);

  /** Reloads the workspace (e.g. the user's role after a 4405) without a loading state. Returns it, or null. */
  const refreshWorkspace = useCallback(async () => {
    try {
      const { workspace: data } = await api(`/api/workspaces/${workspaceId}`);
      setWorkspace({ status: 'ready', data, error: null });
      return data;
    } catch (err) {
      if (handleAuthError(err)) return null;
      if (err.status === 404) setWorkspace({ status: 'notfound', data: null, error: err.message });
      else onRefreshError(`Could not reload the workspace: ${err.message}`);
      return null;
    }
  }, [workspaceId, handleAuthError, onRefreshError]);

  const loadTree = useCallback(
    async ({ quiet } = {}) => {
      if (!quiet) setTree((t) => ({ ...t, status: t.nodes.length ? t.status : 'loading', error: null }));
      try {
        const { nodes } = await api(`/api/workspaces/${workspaceId}/files`);
        setTree({ status: 'ready', nodes, error: null });
      } catch (err) {
        if (handleAuthError(err)) return;
        setTree((t) => ({ ...t, status: t.nodes.length ? 'ready' : 'error', error: err.message }));
        if (quiet) onRefreshError(`Could not refresh files: ${err.message}`);
      }
    },
    [workspaceId, handleAuthError, onRefreshError],
  );

  useEffect(() => {
    if (!ready) return;

    loadWorkspace();
    loadTree();
  }, [ready, loadWorkspace, loadTree]);

  const nodesById = useMemo(() => new Map(tree.nodes.map((n) => [n.id, n])), [tree.nodes]);

  const createNode = useCallback(
    async ({ name, type, parentId }) => {
      try {
        const { node } = await api(`/api/workspaces/${workspaceId}/files`, { method: 'POST', body: { name, type, parentId } });
        setTree((t) => ({ ...t, nodes: [...t.nodes.filter((n) => n.id !== node.id), node] }));
        return node;
      } catch (err) {
        if (handleAuthError(err)) return null;
        throw err;
      }
    },
    [workspaceId, handleAuthError],
  );

  const renameNode = useCallback(
    async (node, name) => {
      try {
        const { node: updated } = await api(`/api/files/${node.id}`, { method: 'PATCH', body: { name } });
        setTree((t) => ({ ...t, nodes: t.nodes.map((n) => (n.id === updated.id ? updated : n)) }));
      } catch (err) {
        if (handleAuthError(err)) return;
        throw err;
      }
    },
    [handleAuthError],
  );

  /** Moves a node into a folder, or to the root with null (M5-T3). Throws on failure (the caller shows it). */
  const moveNode = useCallback(
    async (node, parentId) => {
      try {
        const { node: updated } = await api(`/api/files/${node.id}`, { method: 'PATCH', body: { parentId } });
        setTree((t) => ({ ...t, nodes: t.nodes.map((n) => (n.id === updated.id ? updated : n)) }));
        return updated;
      } catch (err) {
        if (handleAuthError(err)) return null;
        throw err;
      }
    },
    [handleAuthError],
  );

  /** Deletes a node (and, for folders, its descendants); resolves with the set of removed ids. Throws on failure. */
  const deleteNode = useCallback(async (node) => {
    const { deleted } = await api(`/api/files/${node.id}`, { method: 'DELETE' });
    const gone = new Set(deleted);
    setTree((t) => ({ ...t, nodes: t.nodes.filter((n) => !gone.has(n.id)) }));
    return gone;
  }, []);

  return { workspace, setWorkspace, tree, nodesById, loadWorkspace, refreshWorkspace, loadTree, createNode, renameNode, moveNode, deleteNode };
}

/** Number of nodes below a folder (0 for files or no node). */
export function countDescendants(node, nodes) {
  if (!node || node.type !== 'folder') return 0;
  let count = 0;
  const stack = [node.id];
  while (stack.length) {
    const id = stack.pop();
    for (const n of nodes) {
      if (n.parentId === id) {
        count += 1;
        stack.push(n.id);
      }
    }
  }
  return count;
}
