'use client';

import { useCallback, useSyncExternalStore } from 'react';

const NO_STATUS = { kind: 'idle', label: '', detail: '' };

export function useRoomStatus(session) {
  return useSyncExternalStore(
    (cb) => (session ? session.subscribe(cb) : () => {}),
    () => (session ? session.getStatus() : NO_STATUS),
    () => NO_STATUS,
  );
}

export function useRoomState(session) {
  useRoomStatus(session); // re-render on change
  return session ? session.state : null;
}

const SAFE_COLOR = /^#[0-9a-fA-F]{6}$/;

const EMPTY = [];
const peerCache = new WeakMap();

function computePeers(awareness) {
  const list = [];
  awareness.getStates().forEach((state, clientId) => {
    const u = state?.user;
    if (!u || typeof u.id !== 'string') return;
    list.push({
      clientId,
      isLocal: clientId === awareness.clientID,
      user: { id: u.id, name: String(u.name || 'Anonymous'), color: SAFE_COLOR.test(u.color) ? u.color : '#a1a4ad' },
      fileId: typeof state.fileId === 'string' ? state.fileId : null,
      hasCursor: !!state.selection,
    });
  });
  return list;
}

/** Cached, immutable peer list per Awareness instance; invalidated on every change. */
function getPeers(awareness) {
  let entry = peerCache.get(awareness);
  if (!entry) {
    entry = { list: null };
    peerCache.set(awareness, entry);
    awareness.on('change', () => {
      entry.list = null;
    });
  }
  entry.list ??= computePeers(awareness);
  return entry.list;
}

/**
 * Participants in a room from Yjs Awareness. Ephemeral by design: derived
 * from live awareness states only, never stored.
 */
export function useAwarenessPeers(awareness) {
  const subscribe = useCallback(
    (onChange) => {
      if (!awareness) return () => {};
      awareness.on('change', onChange);
      return () => awareness.off('change', onChange);
    },
    [awareness],
  );
  return useSyncExternalStore(
    subscribe,
    () => (awareness ? getPeers(awareness) : EMPTY),
    () => EMPTY,
  );
}

/** One entry per user (a user may have several tabs/devices connected). */
export function uniqueUsers(peers) {
  const byId = new Map();
  for (const p of peers) {
    const existing = byId.get(p.user.id);
    if (!existing) byId.set(p.user.id, { ...p.user, isLocal: p.isLocal, connections: 1, fileIds: p.fileId ? [p.fileId] : [] });
    else {
      existing.isLocal ||= p.isLocal;
      existing.connections += 1;
      if (p.fileId && !existing.fileIds.includes(p.fileId)) existing.fileIds.push(p.fileId);
    }
  }
  return [...byId.values()].sort((a, b) => (a.isLocal === b.isLocal ? a.name.localeCompare(b.name) : a.isLocal ? -1 : 1));
}

/** CSS for y-monaco remote cursor decorations (color + name label per client). */
export function remoteCursorCss(peers) {
  return peers
    .filter((p) => !p.isLocal)
    .map((p) => {
      const id = Number(p.clientId);
      if (!Number.isInteger(id)) return '';
      const label = JSON.stringify(p.user.name.slice(0, 40)).replace(/</g, '\\3c ');
      return (
        `.yRemoteSelection-${id}{background-color:${p.user.color};}` +
        `.yRemoteSelectionHead-${id}{border-color:${p.user.color};}` +
        `.yRemoteSelectionHead-${id}::after{content:${label};background:${p.user.color};}`
      );
    })
    .join('\n');
}
