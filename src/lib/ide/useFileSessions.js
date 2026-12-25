'use client';

import { useCallback, useEffect, useReducer, useRef } from 'react';
import { FileSession } from '../collab/FileSession';

/** One FileSession (Y.Doc + provider) per open tab; destroyed when its tab closes or on unmount. */
export function useFileSessions({ tabs, user, activeId }) {
  const sessionsRef = useRef(new Map());
  const [, bump] = useReducer((x) => x + 1, 0);

  useEffect(() => {
    if (!user) return;
    const map = sessionsRef.current;
    let changed = false;
    for (const id of tabs) {
      if (!map.has(id)) {
        map.set(id, new FileSession({ fileId: id, user }));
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
  }, [tabs, user]);
  useEffect(() => {
    const map = sessionsRef.current;
    return () => {
      for (const s of map.values()) s.destroy();
      map.clear();
    };
  }, []);

  const getSession = useCallback((id) => sessionsRef.current.get(id) || null, []);
  // Sessions live in a ref and `bump` re-renders when the map changes. Phase 1 behaviour moved unchanged in M1-T8; the React Compiler lint rules skipped it inside the old 593-line IdeApp.
  // eslint-disable-next-line react-hooks/refs
  const activeSession = activeId ? getSession(activeId) : null;
  return { getSession, activeSession };
}
