import * as Y from 'yjs';
import * as encoding from 'lib0/encoding';
import * as decoding from 'lib0/decoding';
import * as syncProtocol from 'y-protocols/sync';
import * as awarenessProtocol from 'y-protocols/awareness';
import {
  CLOSE_FILE_TOO_LARGE,
  MESSAGE_AWARENESS,
  MESSAGE_PERSISTED,
  MESSAGE_PERSIST_STATUS,
  MESSAGE_QUERY_AWARENESS,
  MESSAGE_SIZE_STATUS,
  MESSAGE_SYNC,
  MESSAGE_TREE_CHANGED,
  SIZE_NEAR,
  SIZE_OK,
  SIZE_OVER,
} from '../../src/shared/protocol.js';
import { DEFAULT_MAX_FILE_STATE_BYTES, DEFAULT_MAX_FILE_TEXT_CHARS, SIZE_WARNING_RATIO } from '../../src/shared/limits.js';
import { TEXT_FIELD } from '../services/workspaces.js';
import { loadLog, RoomPersistence } from './persistence.js';
import { sanitizeAwarenessUpdate } from './awareness-sanitize.js';

const WS_OPEN = 1;
export const MAX_CONNECTIONS_PER_ROOM = 50;

/**
 * One live collaboration room.
 *  kind "file":      one Y.Doc per workspace file, persisted to MongoDB.
 *  kind "workspace": presence + file-tree notifications only; its doc is
 *                    never modified or persisted.
 */
export class Room {
  constructor({ key, kind, id, workspaceId, db, logger, metrics, limits = {}, indexer = null }) {
    this.key = key;
    this.kind = kind;
    this.id = id; // ObjectId of file or workspace
    this.workspaceId = workspaceId; // hex string
    this.db = db;
    this.logger = logger;
    this.metrics = metrics;
    // Search indexer (M5-T4): told after each flush; persistence never waits for it.
    this.indexer = indexer;
    this.doc = new Y.Doc({ gc: true });
    this.awareness = new awarenessProtocol.Awareness(this.doc);
    this.awareness.setLocalState(null); // the server has no presence of its own
    this.conns = new Set();
    this.clientOwners = new Map(); // awareness clientID -> conn
    this.persistence = null;
    this.destroyed = false;
    this.emptyTimer = null;
    this.ready = null;
    // Size limits (M2-T3, architecture §2.1), checked BEFORE an update is applied
    // because a CRDT update cannot be rolled back.
    this.maxChars = limits.maxFileTextChars ?? DEFAULT_MAX_FILE_TEXT_CHARS;
    this.maxStateBytes = limits.maxFileStateBytes ?? DEFAULT_MAX_FILE_STATE_BYTES;
    // Upper bound on the encoded state: exact at load and after each compaction,
    // plus the size of every update applied since (merging never grows the state).
    this.stateBytesEstimate = 0;
    this.sizeStatus = SIZE_OK;
    // G3 write stop (M2-T8): once the file is fenced for deletion, edits are dropped.
    this.acceptingUpdates = true;
  }

  load() {
    this.ready ??= this._load();
    return this.ready;
  }

  async _load() {
    if (this.kind === 'file') {
      // Restore durable state BEFORE any connection is attached, so no client
      // can edit (or receive) a document that is missing persisted content.
      const { updates, cursor } = await loadLog(this.db, this.id);
      Y.transact(this.doc, () => {
        for (const u of updates) Y.applyUpdate(this.doc, u, 'persistence');
      });
      this.text = this.doc.getText(TEXT_FIELD);
      this.stateBytesEstimate = Y.encodeStateAsUpdate(this.doc).byteLength;
      this.sizeStatus = this.computeSizeStatus();
      if (this.sizeStatus === SIZE_OVER) {
        this.logger.warn?.('collab.file_over_limit', 'File is above its size limit; growth is refused, deletions are accepted', {
          room: this.key,
          chars: this.text.length,
          stateBytes: this.stateBytesEstimate,
        });
      }
      this.persistence = new RoomPersistence({
        db: this.db,
        fileId: this.id,
        doc: this.doc,
        logger: this.logger,
        metrics: this.metrics,
        onPersisted: (snapshot) => {
          this.broadcast(encodePersisted(snapshot));
          this.indexer?.persisted(this);
        },
        onStatus: (status) => this.broadcast(encodePersistStatus(status)),
        onCompacted: (stateBytes) => {
          this.stateBytesEstimate = stateBytes;
          this.refreshSizeStatus();
        },
      });
      this.persistence.markLoaded(updates.length, cursor);
      this.doc.on('update', (update, origin) => {
        this.persistence.enqueue(update);
        const msg = encodeUpdate(update);
        for (const c of this.conns) if (c !== origin) this.send(c, msg);
      });
    }
    this.awareness.on('update', ({ added, updated, removed }, origin) => {
      const changed = added.concat(updated, removed);
      if (origin && typeof origin === 'object' && origin.controlledIds) {
        for (const id of added.concat(updated)) {
          origin.controlledIds.add(id);
          this.clientOwners.set(id, origin);
        }
        for (const id of removed) {
          origin.controlledIds.delete(id);
          if (this.clientOwners.get(id) === origin) this.clientOwners.delete(id);
        }
      }
      const enc = encoding.createEncoder();
      encoding.writeVarUint(enc, MESSAGE_AWARENESS);
      encoding.writeVarUint8Array(enc, awarenessProtocol.encodeAwarenessUpdate(this.awareness, changed));
      this.broadcast(encoding.toUint8Array(enc));
    });
  }

  addConnection(conn) {
    if (this.emptyTimer) {
      clearTimeout(this.emptyTimer);
      this.emptyTimer = null;
    }
    this.conns.add(conn);
    // Sync step 1: ask the client for anything we are missing (e.g. edits it
    // made while offline). The client answers and sends its own step 1.
    const enc = encoding.createEncoder();
    encoding.writeVarUint(enc, MESSAGE_SYNC);
    syncProtocol.writeSyncStep1(enc, this.doc);
    this.send(conn, encoding.toUint8Array(enc));

    const states = this.awareness.getStates();
    if (states.size > 0) {
      const a = encoding.createEncoder();
      encoding.writeVarUint(a, MESSAGE_AWARENESS);
      encoding.writeVarUint8Array(a, awarenessProtocol.encodeAwarenessUpdate(this.awareness, [...states.keys()]));
      this.send(conn, encoding.toUint8Array(a));
    }
    if (this.persistence) {
      this.send(conn, encodePersisted(this.persistence.persistedSnapshot));
      if (this.persistence.status !== 'ok') this.send(conn, encodePersistStatus(this.persistence.status));
      if (this.sizeStatus !== SIZE_OK) this.send(conn, encodeSizeStatus(this.sizeStatus));
    }
  }

  handleMessage(conn, data) {
    if (this.destroyed) return;
    const decoder = decoding.createDecoder(data);
    const type = decoding.readVarUint(decoder);
    // Viewers (M4-T3, architecture §3.2) go through an allow-list, so message
    // types added later are read-only for them by default.
    if (conn.role === 'viewer') {
      if (type === MESSAGE_SYNC) {
        this.handleViewerSync(conn, decoder);
        return;
      }
      if (type !== MESSAGE_AWARENESS && type !== MESSAGE_QUERY_AWARENESS) return;
    }
    switch (type) {
      case MESSAGE_SYNC: {
        const encoder = encoding.createEncoder();
        encoding.writeVarUint(encoder, MESSAGE_SYNC);
        if (this.kind === 'file') {
          const syncType = decoding.readVarUint(decoder);
          if (syncType === syncProtocol.messageYjsSyncStep1) {
            syncProtocol.readSyncStep1(decoder, encoder, this.doc);
          } else if (syncType === syncProtocol.messageYjsSyncStep2 || syncType === syncProtocol.messageYjsUpdate) {
            if (!this.acceptingUpdates) {
              // The file is being deleted: never apply (or persist) edits sent after the fence.
              this.metrics?.updatesRejected.inc({ reason: 'deleting' });
              return;
            }
            if (!this.applyClientUpdate(conn, decoding.readVarUint8Array(decoder))) return;
          }
        } else {
          // Workspace rooms are read-only: answer step 1, ignore writes.
          const syncType = decoding.readVarUint(decoder);
          if (syncType === syncProtocol.messageYjsSyncStep1) syncProtocol.readSyncStep1(decoder, encoder, this.doc);
        }
        if (encoding.length(encoder) > 1) this.send(conn, encoding.toUint8Array(encoder));
        break;
      }
      case MESSAGE_AWARENESS: {
        const raw = decoding.readVarUint8Array(decoder);
        const clean = sanitizeAwarenessUpdate(raw, {
          identity: conn.identity,
          isForeignClient: (id) => {
            const owner = this.clientOwners.get(id);
            return owner !== undefined && owner !== conn;
          },
        });
        if (clean) awarenessProtocol.applyAwarenessUpdate(this.awareness, clean.update, conn);
        break;
      }
      case MESSAGE_QUERY_AWARENESS: {
        const enc = encoding.createEncoder();
        encoding.writeVarUint(enc, MESSAGE_AWARENESS);
        encoding.writeVarUint8Array(
          enc,
          awarenessProtocol.encodeAwarenessUpdate(this.awareness, [...this.awareness.getStates().keys()]),
        );
        this.send(conn, encoding.toUint8Array(enc));
        break;
      }
      default:
        // Unknown message types (including auth) are ignored.
        break;
    }
  }

  /**
   * Applies a sync step 2 or update payload from a client, unless it could take
   * the file past a limit. Returns false if the connection was closed.
   */
  applyClientUpdate(conn, update) {
    if (!this.fitsLimits(update)) {
      this.metrics?.updatesRejected.inc({ reason: 'too_large' });
      this.logger.warn?.('collab.update_rejected', 'Update refused: the file would exceed its size limit', {
        room: this.key,
        reason: 'too_large',
        updateBytes: update.byteLength,
        chars: this.text.length,
        stateBytes: this.stateBytesEstimate,
      });
      // The rest of the room is unaffected; only this connection is closed.
      conn.ws.close(CLOSE_FILE_TOO_LARGE, 'File too large');
      return false;
    }
    try {
      Y.applyUpdate(this.doc, update, conn);
    } catch (err) {
      // Same as y-protocols: a malformed update is reported and ignored.
      this.logger.warn?.('collab.bad_update', 'Could not apply a document update', { room: this.key, err });
      return true;
    }
    this.stateBytesEstimate += update.byteLength;
    this.refreshSizeStatus();
    return true;
  }

  /**
   * Check 1: the v1 encoding stores inserted strings as UTF-8, and every UTF-16
   * code unit takes at least one byte, so the update size bounds the characters
   * it can add. Check 2: the state estimate plus the update bounds the new state.
   * An update with no new items (deletions only) cannot grow the text, so it is
   * always accepted; that keeps over-limit files editable for deletions.
   */
  fitsLimits(update) {
    const fitsText = this.text.length + update.byteLength <= this.maxChars;
    let fitsState = this.stateBytesEstimate + update.byteLength <= this.maxStateBytes;
    if (fitsText && !fitsState) {
      // The estimate only grows between compactions; refresh it to the exact size
      // before refusing (at most once per refused update, and the sender is closed).
      this.stateBytesEstimate = Y.encodeStateAsUpdate(this.doc).byteLength;
      fitsState = this.stateBytesEstimate + update.byteLength <= this.maxStateBytes;
    }
    if (fitsText && fitsState) return true;
    try {
      return Y.decodeUpdate(update).structs.length === 0;
    } catch {
      return false;
    }
  }

  computeSizeStatus() {
    const ratio = Math.max(this.text.length / this.maxChars, this.stateBytesEstimate / this.maxStateBytes);
    if (ratio > 1) return SIZE_OVER;
    if (ratio >= SIZE_WARNING_RATIO) return SIZE_NEAR;
    return SIZE_OK;
  }

  refreshSizeStatus() {
    const next = this.computeSizeStatus();
    if (next === this.sizeStatus) return;
    this.sizeStatus = next;
    this.broadcast(encodeSizeStatus(next));
  }

  /**
   * Deletion drain, steps G3 and the final flush (architecture §2.3 step 5):
   * stop accepting edits, then make every edit accepted before the stop durable.
   * Rejects if the flush fails (MongoDB down): the room must then stay in memory.
   */
  async stopWritesAndFlush() {
    this.acceptingUpdates = false;
    if (!this.persistence) return;
    await this.persistence.flush();
    if (this.persistence.hasPending) {
      const err = new Error('Pending document updates could not be written');
      err.code = 'FLUSH_INCOMPLETE';
      throw err;
    }
  }

  removeConnection(conn, onEmpty) {
    if (!this.conns.delete(conn)) return;
    if (conn.controlledIds.size) {
      // Presence is ephemeral: drop it as soon as the connection goes away.
      awarenessProtocol.removeAwarenessStates(this.awareness, [...conn.controlledIds], null);
      for (const id of conn.controlledIds) this.clientOwners.delete(id);
      conn.controlledIds.clear();
    }
    if (this.conns.size === 0 && !this.destroyed) {
      this.emptyTimer = setTimeout(() => {
        this.emptyTimer = null;
        if (this.conns.size === 0) onEmpty(this);
      }, 2000);
      this.emptyTimer.unref?.();
    }
  }

  notifyTreeChanged() {
    const enc = encoding.createEncoder();
    encoding.writeVarUint(enc, MESSAGE_TREE_CHANGED);
    this.broadcast(encoding.toUint8Array(enc));
  }

  /** A viewer's sync message: step 1 is answered; document updates are dropped, never applied or persisted. */
  handleViewerSync(conn, decoder) {
    const syncType = decoding.readVarUint(decoder);
    if (syncType === syncProtocol.messageYjsSyncStep1) {
      const encoder = encoding.createEncoder();
      encoding.writeVarUint(encoder, MESSAGE_SYNC);
      syncProtocol.readSyncStep1(decoder, encoder, this.doc);
      this.send(conn, encoding.toUint8Array(encoder));
      return;
    }
    if (this.kind !== 'file') return;
    if (syncType === syncProtocol.messageYjsSyncStep2 || syncType === syncProtocol.messageYjsUpdate) {
      const update = decoding.readVarUint8Array(decoder);
      // The handshake's step 2 from a client with nothing new is an empty update (no
      // structs, no deletions); only real write attempts are counted.
      if (!(update.length === 2 && update[0] === 0 && update[1] === 0)) this.metrics?.updatesRejected.inc({ reason: 'viewer' });
    }
  }

  send(conn, message) {
    if (conn.ws.readyState !== WS_OPEN) return;
    conn.ws.send(message, (err) => {
      if (err) conn.ws.terminate();
    });
  }

  broadcast(message, except) {
    for (const c of this.conns) if (c !== except) this.send(c, message);
  }

  closeConnections(predicate, code, reason) {
    for (const c of [...this.conns]) {
      if (predicate(c)) c.ws.close(code, reason);
    }
  }

  /**
   * Frees the room. Callers flush first; with discard (file deleted) pending
   * writes are dropped. Waits for any in-flight write to settle.
   */
  async destroy({ discard = false } = {}) {
    if (this.destroyed) return;
    this.destroyed = true;
    if (this.emptyTimer) clearTimeout(this.emptyTimer);
    // No index write for this room after destroy (deletion drains rely on this).
    await this.indexer?.release(this);
    if (this.persistence) {
      if (!discard && this.persistence.hasPending) {
        this.logger.error?.('collab.unsaved_on_destroy', 'Room destroyed with unsaved updates', { room: this.key });
      }
      await this.persistence.disable();
    }
    this.awareness.destroy();
    this.doc.destroy();
  }
}

function encodeUpdate(update) {
  const enc = encoding.createEncoder();
  encoding.writeVarUint(enc, MESSAGE_SYNC);
  syncProtocol.writeUpdate(enc, update);
  return encoding.toUint8Array(enc);
}

function encodePersisted(snapshot) {
  const enc = encoding.createEncoder();
  encoding.writeVarUint(enc, MESSAGE_PERSISTED);
  encoding.writeVarUint8Array(enc, snapshot);
  return encoding.toUint8Array(enc);
}

function encodeSizeStatus(status) {
  const enc = encoding.createEncoder();
  encoding.writeVarUint(enc, MESSAGE_SIZE_STATUS);
  encoding.writeVarString(enc, status);
  return encoding.toUint8Array(enc);
}

function encodePersistStatus(status) {
  const enc = encoding.createEncoder();
  encoding.writeVarUint(enc, MESSAGE_PERSIST_STATUS);
  encoding.writeVarString(enc, status);
  return encoding.toUint8Array(enc);
}
