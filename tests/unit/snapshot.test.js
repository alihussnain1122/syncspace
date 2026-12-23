import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { isSnapshotCovered } from '../../src/shared/snapshot.js';

const snap = (doc) => Y.decodeSnapshot(Y.encodeSnapshot(Y.snapshot(doc)));

function pair() {
  const server = new Y.Doc();
  const client = new Y.Doc();
  return { server, client };
}

describe('isSnapshotCovered (honest "Saved" indicator)', () => {
  it('is false when nothing has been persisted', () => {
    const doc = new Y.Doc();
    doc.getText('content').insert(0, 'x');
    expect(isSnapshotCovered(snap(doc), null)).toBe(false);
  });

  it('is true when the persisted state contains all local inserts', () => {
    const { server, client } = pair();
    client.getText('content').insert(0, 'hello');
    Y.applyUpdate(server, Y.encodeStateAsUpdate(client));
    expect(isSnapshotCovered(snap(client), snap(server))).toBe(true);
  });

  it('is false while a local insert is not yet persisted', () => {
    const { server, client } = pair();
    client.getText('content').insert(0, 'hello');
    Y.applyUpdate(server, Y.encodeStateAsUpdate(client));
    client.getText('content').insert(5, ' world');
    expect(isSnapshotCovered(snap(client), snap(server))).toBe(false);
  });

  it('detects an unpersisted pure deletion (state vector unchanged)', () => {
    const { server, client } = pair();
    client.getText('content').insert(0, 'hello');
    Y.applyUpdate(server, Y.encodeStateAsUpdate(client));
    const svBefore = Y.encodeStateVector(client);
    client.getText('content').delete(0, 2);
    expect(Y.encodeStateVector(client)).toEqual(svBefore);
    expect(isSnapshotCovered(snap(client), snap(server))).toBe(false);
    Y.applyUpdate(server, Y.encodeStateAsUpdate(client));
    expect(isSnapshotCovered(snap(client), snap(server))).toBe(true);
  });

  it('is true when the server has persisted more than the client knows', () => {
    const { server, client } = pair();
    client.getText('content').insert(0, 'a');
    Y.applyUpdate(server, Y.encodeStateAsUpdate(client));
    server.getText('content').insert(0, 'other user');
    expect(isSnapshotCovered(snap(client), snap(server))).toBe(true);
  });
});
