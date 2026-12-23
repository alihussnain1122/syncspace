import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import * as awarenessProtocol from 'y-protocols/awareness';
import { sanitizeAwarenessUpdate } from '../../server/collab/awareness-sanitize.js';

function peer() {
  const doc = new Y.Doc();
  return { doc, awareness: new awarenessProtocol.Awareness(doc) };
}

function relay(from, to) {
  from.awareness.on('update', ({ added, updated, removed }, origin) => {
    if (origin === 'remote') return;
    const update = awarenessProtocol.encodeAwarenessUpdate(from.awareness, added.concat(updated, removed));
    awarenessProtocol.applyAwarenessUpdate(to.awareness, update, 'remote');
  });
}

describe('Yjs awareness', () => {
  it('propagates user identity and cursor selection', () => {
    const alice = peer();
    const bob = peer();
    relay(alice, bob);
    alice.awareness.setLocalStateField('user', { id: 'u1', name: 'Alice', color: '#f87171' });
    alice.awareness.setLocalStateField('selection', { anchor: 3, head: 7 });
    const seen = bob.awareness.getStates().get(alice.awareness.clientID);
    expect(seen.user).toEqual({ id: 'u1', name: 'Alice', color: '#f87171' });
    expect(seen.selection).toEqual({ anchor: 3, head: 7 });
  });

  it('removes presence when a participant leaves', () => {
    const alice = peer();
    const bob = peer();
    relay(alice, bob);
    alice.awareness.setLocalStateField('user', { id: 'u1', name: 'Alice', color: '#f87171' });
    expect(bob.awareness.getStates().has(alice.awareness.clientID)).toBe(true);
    // What the server does when a socket closes:
    awarenessProtocol.removeAwarenessStates(bob.awareness, [alice.awareness.clientID], 'server');
    expect(bob.awareness.getStates().has(alice.awareness.clientID)).toBe(false);
  });

  it('removes presence when the client destroys its awareness (setLocalState(null))', () => {
    const alice = peer();
    const bob = peer();
    relay(alice, bob);
    alice.awareness.setLocalStateField('user', { id: 'u1', name: 'Alice', color: '#f87171' });
    alice.awareness.setLocalState(null);
    expect(bob.awareness.getStates().has(alice.awareness.clientID)).toBe(false);
  });

  it('awareness changes never modify the shared document', () => {
    const alice = peer();
    const updates = [];
    alice.doc.on('update', (u) => updates.push(u));
    alice.awareness.setLocalStateField('selection', { anchor: 1, head: 2 });
    expect(updates).toHaveLength(0);
  });
});

describe('server-side awareness sanitisation', () => {
  const identity = { id: 'real-id', name: 'Real Name', color: '#4ade80' };

  it('replaces a spoofed user identity with the authenticated one', () => {
    const p = peer();
    p.awareness.setLocalStateField('user', { id: 'admin', name: 'Spoofed', color: 'red' });
    p.awareness.setLocalStateField('selection', { anchor: 1, head: 1 });
    const raw = awarenessProtocol.encodeAwarenessUpdate(p.awareness, [p.awareness.clientID]);
    const clean = sanitizeAwarenessUpdate(raw, { identity, isForeignClient: () => false });
    const target = peer();
    awarenessProtocol.applyAwarenessUpdate(target.awareness, clean.update, 'x');
    const state = target.awareness.getStates().get(p.awareness.clientID);
    expect(state.user).toEqual(identity);
    expect(state.selection).toEqual({ anchor: 1, head: 1 });
  });

  it('drops updates for client ids owned by another connection', () => {
    const p = peer();
    p.awareness.setLocalStateField('user', { id: 'x' });
    const raw = awarenessProtocol.encodeAwarenessUpdate(p.awareness, [p.awareness.clientID]);
    expect(sanitizeAwarenessUpdate(raw, { identity, isForeignClient: () => true })).toBeNull();
  });

  it('keeps removal (null state) entries', () => {
    const p = peer();
    p.awareness.setLocalStateField('user', { id: 'x' });
    p.awareness.setLocalState(null);
    const raw = awarenessProtocol.encodeAwarenessUpdate(p.awareness, [p.awareness.clientID]);
    const clean = sanitizeAwarenessUpdate(raw, { identity, isForeignClient: () => false });
    expect(clean.clientIds).toEqual([p.awareness.clientID]);
  });
});
