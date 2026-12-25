'use client';

import { useCallback, useEffect, useRef, useState } from 'react';

function tabsKey(workspaceId) {
  return `syncspace:tabs:${workspaceId}`;
}

/**
 * Open editor tabs and the active tab. Restores the previous visit's tabs from
 * localStorage once the tree is known (falling back to a root README.md) and
 * persists every change afterwards.
 */
export function useTabs({ workspaceId, tree, nodesById }) {
  const [tabs, setTabs] = useState([]);
  const [activeId, setActiveId] = useState(null);
  const restoredRef = useRef(false);

  // Restore open tabs from the previous visit once the tree is known.
  useEffect(() => {
    if (restoredRef.current || tree.status !== 'ready') return;
    restoredRef.current = true;
    try {
      const saved = JSON.parse(localStorage.getItem(tabsKey(workspaceId)) || 'null');
      if (saved && Array.isArray(saved.tabs)) {
        const valid = saved.tabs.filter((id) => nodesById.get(id)?.type === 'file').slice(0, 20);
        // Phase 1 behaviour moved unchanged in M1-T8; the React Compiler lint rules skipped it inside the old 593-line IdeApp.
        // eslint-disable-next-line react-hooks/set-state-in-effect
        setTabs(valid);
        setActiveId(valid.includes(saved.active) ? saved.active : valid[0] || null);
        return;
      }
    } catch {
      /* ignore corrupt storage */
    }
    const readme = tree.nodes.find((n) => n.type === 'file' && !n.parentId && n.name.toLowerCase() === 'readme.md');
    if (readme) {
      setTabs([readme.id]);
      setActiveId(readme.id);
    }
  }, [tree.status, tree.nodes, nodesById, workspaceId]);

  useEffect(() => {
    if (!restoredRef.current) return;
    try {
      localStorage.setItem(tabsKey(workspaceId), JSON.stringify({ tabs, active: activeId }));
    } catch {
      /* storage full or disabled */
    }
  }, [tabs, activeId, workspaceId]);

  const openFile = useCallback((node) => {
    if (node.type !== 'file') return;
    setTabs((t) => (t.includes(node.id) ? t : [...t, node.id]));
    setActiveId(node.id);
  }, []);

  const closeTab = useCallback(
    (id) => {
      setTabs((t) => {
        const idx = t.indexOf(id);
        if (idx < 0) return t;
        const next = t.filter((x) => x !== id);
        if (id === activeId) setActiveId(next[idx] || next[idx - 1] || null);
        return next;
      });
    },
    [activeId],
  );

  /** Closes every tab whose id is in `gone` (files deleted locally or remotely). */
  const removeTabs = useCallback(
    (gone) => {
      setTabs((t) => {
        const next = t.filter((id) => !gone.has(id));
        if (gone.has(activeId)) setActiveId(next[next.length - 1] || null);
        return next;
      });
    },
    [activeId],
  );

  return { tabs, setTabs, activeId, setActiveId, openFile, closeTab, removeTabs };
}
