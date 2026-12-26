'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import { WorkspaceSession } from '../collab/FileSession';
import { uniqueUsers, useAwarenessPeers, useRoomState } from '../collab/hooks';

/**
 * The workspace presence channel: one WorkspaceSession while the workspace is
 * open. It announces the active file, refreshes the tree on remote changes and
 * after reconnecting, and reports revoked access through `onAccessDenied`.
 */
export function useWorkspaceChannel({ workspaceId, user, workspaceReady, activeId, loadTree, onAccessDenied, onRoleChanged }) {
  const [wsSession, setWsSession] = useState(null);
  const loadTreeRef = useRef(loadTree);
  const onRoleChangedRef = useRef(onRoleChanged);
  useEffect(() => {
    loadTreeRef.current = loadTree;
    onRoleChangedRef.current = onRoleChanged;
  });
  useEffect(() => {
    if (!user || !workspaceReady) return undefined;
    const s = new WorkspaceSession({
      workspaceId,
      user,
      onTreeChanged: () => loadTreeRef.current({ quiet: true }),
      onRoleChanged: () => onRoleChangedRef.current?.(),
    });

    setWsSession(s);
    return () => {
      s.destroy();
      setWsSession(null);
    };
  }, [user, workspaceReady, workspaceId]);
  useEffect(() => {
    wsSession?.setActiveFile(activeId);
  }, [wsSession, activeId]);
  // When the workspace channel reconnects, refresh the tree in case we missed changes.
  const wsState = useRoomState(wsSession);
  const wsSynced = wsState?.synced;
  useEffect(() => {
    if (wsSynced) loadTreeRef.current({ quiet: true });
  }, [wsSynced]);

  // Workspace access revoked or session ended on the presence channel.
  const onAccessDeniedRef = useRef(onAccessDenied);
  useEffect(() => {
    onAccessDeniedRef.current = onAccessDenied;
  });
  useEffect(() => {
    const code = wsState?.fatal?.code;
    // M4-T8: the owner deleted the workspace (4410) — same end for this page as
    // lost access, but the page says what happened.
    if (code === 'access_denied' || code === 'workspace_deleted') onAccessDeniedRef.current(wsState.fatal.message, code);
  }, [wsState?.fatal]);

  return { wsSession, wsState };
}

/** Online users in the workspace and, per file, the remote users who have it open. */
export function useWorkspacePresence(wsSession) {
  const workspacePeers = useAwarenessPeers(wsSession?.awareness);
  const onlineUsers = useMemo(() => uniqueUsers(workspacePeers), [workspacePeers]);
  const onlineUserIds = useMemo(() => new Set(onlineUsers.map((u) => u.id)), [onlineUsers]);
  const presenceByFile = useMemo(() => {
    const map = new Map();
    for (const u of onlineUsers) {
      if (u.isLocal) continue;
      for (const fid of u.fileIds) {
        if (!map.has(fid)) map.set(fid, []);
        map.get(fid).push(u);
      }
    }
    return map;
  }, [onlineUsers]);
  return { onlineUsers, onlineUserIds, presenceByFile };
}
