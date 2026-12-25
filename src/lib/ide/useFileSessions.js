'use client';

import { useCallback, useEffect, useReducer, useRef } from 'react';
import { FileSession } from '../collab/FileSession';

/**
 * One FileSession (Y.Doc + provider) per open tab; destroyed when its tab closes or on unmount.
 *
 * M4: every session gets the user's workspace `role` (viewers are read-only);
 * `onRoleChanged` runs when the server announces a role change (4405) so the app
 * can reload the role; `discardSession` replaces a frozen session with a fresh
 * one from the server's state.
 */
export function useFileSessions({ tabs, user, activeId, role, onRoleChanged }) {
  const sessionsRef = useRef(new Map());
  const [, bump] = useReducer((x) => x + 1, 0);
  const roleRef = useRef(role);
  const onRoleChangedRef = useRef(onRoleChanged);
  useEffect(() => {
    roleRef.current = role;
    onRoleChangedRef.current = onRoleChanged;
  });

  const create = useCallback(
    (id) => {
      const s = new FileSession({ fileId: id, user, onRoleChanged: () => onRoleChangedRef.current?.() });
      // Read-only until the role is known (a viewer must never type into a writable editor).
      if (roleRef.current) s.setRole(roleRef.current);
      else s.update({ awaitingRole: true });
      return s;
    },
    [user],
  );

  useEffect(() => {
    if (!user) return;
    const map = sessionsRef.current;
    let changed = false;
    for (const id of tabs) {
      if (!map.has(id)) {
        map.set(id, create(id));
        changed = true;
      }
    }
    for (const [id, s] of map) {
      if (!tabs.includes(id)) {
        s.destroy();
        map.delete(id);
        changed = true;
      }
    }
    if (changed) bump();
  }, [tabs, user, create]);
  useEffect(() => {
    const map = sessionsRef.current;
    return () => {
      for (const s of map.values()) s.destroy();
      map.clear();
    };
  }, []);

  /** Applies the (re)loaded workspace role to every open session. */
  const applyRole = useCallback((r) => {
    for (const s of sessionsRef.current.values()) s.setRole(r);
  }, []);
  useEffect(() => {
    if (role) applyRole(role);
  }, [role, applyRole]);

  /** Drops a session's local state and opens the file again from the server. */
  const discardSession = useCallback(
    (id) => {
      const map = sessionsRef.current;
      const old = map.get(id);
      if (!old) return;
      old.destroy();
      map.set(id, create(id));
      bump();
    },
    [create],
  );

  const getSession = useCallback((id) => sessionsRef.current.get(id) || null, []);
  const anyFrozen = useCallback(() => [...sessionsRef.current.values()].some((s) => s.state.frozen), []);
  // Sessions live in a ref and `bump` re-renders when the map changes. Phase 1 behaviour moved unchanged in M1-T8; the React Compiler lint rules skipped it inside the old 593-line IdeApp.
  // eslint-disable-next-line react-hooks/refs
  const activeSession = activeId ? getSession(activeId) : null;
  return { getSession, activeSession, applyRole, discardSession, anyFrozen };
}
