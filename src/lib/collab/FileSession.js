import * as Y from 'yjs';
import * as decoding from 'lib0/decoding';
import { WebsocketProvider } from 'y-websocket';
import { Awareness } from 'y-protocols/awareness';
import {
  CLOSE_ACCESS_REVOKED,
  CLOSE_FILE_DELETED,
  CLOSE_WORKSPACE_DELETED,
  CLOSE_FILE_TOO_LARGE,
  CLOSE_ROLE_CHANGED,
  CLOSE_SESSION_ENDED,
  COLLAB_PATH,
  MESSAGE_PERSISTED,
  MESSAGE_PERSIST_STATUS,
  MESSAGE_SIZE_STATUS,
  MESSAGE_TREE_CHANGED,
  SIZE_NEAR,
  SIZE_OK,
  SIZE_OVER,
} from '../../shared/protocol.js';
import { isSnapshotCovered } from '../../shared/snapshot.js';
import { deriveStatus } from './status.js';
import { SessionUndo } from './undo.js';

export const TEXT_FIELD = 'content';

const FATAL = {
  session: { code: 'session_expired', label: 'Signed out', message: 'Your session has ended. Sign in again to keep editing.' },
  access: { code: 'access_denied', label: 'No access', message: 'You no longer have access to this file.' },
  deleted: { code: 'file_deleted', label: 'File deleted', message: 'This file was deleted by a collaborator.' },
  workspaceDeleted: {
    code: 'workspace_deleted',
    label: 'Workspace deleted',
    message: 'The owner deleted this workspace. They can restore it within 30 days.',
  },
};

export function defaultServerUrl() {
  const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${proto}//${window.location.host}${COLLAB_PATH}`;
}

/**
 * Base class: one Y.Doc + one WebsocketProvider for one room, plus honest
 * connection-state tracking. Subclasses add file- or workspace-specific bits.
 */
class RoomSession {
  constructor({ room, user, diagnosePath, serverUrl, WebSocketPolyfill, fetchImpl, onRoleChanged }) {
    this.user = user;
    this.onRoleChanged = onRoleChanged;
    this.diagnosePath = diagnosePath;
    this.fetchImpl = fetchImpl || ((...a) => fetch(...a));
    this.listeners = new Set();
    this.doc = new Y.Doc();
    this.awareness = new Awareness(this.doc);
    this.awareness.setLocalStateField('user', { id: user.id, name: user.name, color: user.color });
    this.state = {
      online: typeof navigator === 'undefined' ? true : navigator.onLine !== false,
      connected: false,
      everConnected: false,
      synced: false,
      everSynced: false,
      unsaved: false,
      persistError: false,
      serviceIssue: null,
      fatal: null,
      // File rooms only (M2-T3): 'ok' | 'near' | 'over', and whether the server refused an edit.
      sizeStatus: SIZE_OK,
      tooLarge: false,
      // M4 roles: the user is a viewer here; or a role change was announced (4405)
      // and the new role is not known yet. Both make the editor read-only.
      viewer: false,
      awaitingRole: false,
      // Why the tab's local text can no longer be saved ('role' | 'too-large'), or null.
      // A frozen session never syncs again, is read-only and never shows Saved.
      frozen: null,
    };
    this.destroyed = false;
    this.lastDiagnose = 0;

    this.provider = new WebsocketProvider(serverUrl || defaultServerUrl(), room, this.doc, {
      awareness: this.awareness,
      disableBc: true, // all sync goes through the authenticated server
      maxBackoffTime: 5000,
      // y-websocket treats every 44xx close as permanent; a role change (4405) is
      // not: reconnect so the server applies the new role. A frozen session has
      // already disconnected, which no server close can undo.
      shouldReconnect: (event) => event.code === CLOSE_ROLE_CHANGED || !(event.code >= 4400 && event.code < 4500),
      ...(WebSocketPolyfill ? { WebSocketPolyfill } : {}),
    });

    this.provider.on('status', ({ status }) => {
      const connected = status === 'connected';
      const reconnected = connected && this.state.everConnected;
      this.update({
        connected,
        everConnected: this.state.everConnected || connected,
        // A fresh connection starts healthy; the server re-sends an error status if one persists.
        ...(connected ? { serviceIssue: null, persistError: false } : { synced: false }),
      });
      if (reconnected) this.onReconnected();
    });
    this.provider.on('sync', (synced) => {
      this.update({ synced, everSynced: this.state.everSynced || synced });
      this.onSynced?.(synced);
    });
    this.provider.on('connection-close', (event) => this.handleClose(event));

    if (typeof window !== 'undefined') {
      this.onOnline = () => this.update({ online: true });
      this.onOffline = () => this.update({ online: false });
      window.addEventListener('online', this.onOnline);
      window.addEventListener('offline', this.onOffline);
    }
  }

  setMessageHandler(type, handler) {
    this.provider.messageHandlers[type] = (encoder, decoder) => handler(decoder);
  }

  handleClose(event) {
    // event is null when we closed the socket ourselves (disconnect/watchdog).
    if (this.destroyed || this.state.fatal || !event) return;
    const code = event.code;
    if (code === CLOSE_SESSION_ENDED) return this.setFatal(FATAL.session);
    if (code === CLOSE_ACCESS_REVOKED) return this.setFatal(FATAL.access);
    if (code === CLOSE_FILE_DELETED) return this.setFatal(FATAL.deleted);
    if (code === CLOSE_WORKSPACE_DELETED) return this.setFatal(FATAL.workspaceDeleted);
    if (code === CLOSE_FILE_TOO_LARGE) return this.setTooLarge();
    if (code === CLOSE_ROLE_CHANGED) return this.handleRoleChanged();
    // The browser hides HTTP status codes of rejected upgrades, so ask the
    // REST API why we could not connect (expired session, removed access,
    // database outage) instead of retrying blindly forever.
    this.diagnose();
  }

  async diagnose() {
    const now = Date.now();
    if (now - this.lastDiagnose < 4000) return;
    this.lastDiagnose = now;
    let res;
    try {
      res = await this.fetchImpl(this.diagnosePath, { credentials: 'same-origin' });
    } catch {
      // Server unreachable (restart, network blip): "Reconnecting…" is the honest state.
      if (!this.destroyed) this.update({ serviceIssue: null });
      return;
    }
    if (this.destroyed || this.state.connected) return;
    if (res.status === 401) this.setFatal(FATAL.session);
    else if (res.status === 404 || res.status === 403) this.setFatal(this.notFoundFatal());
    else if (res.status === 503) this.update({ serviceIssue: 'The database is unavailable.' });
    else if (res.status >= 500) this.update({ serviceIssue: 'The server reported an error.' });
    else this.update({ serviceIssue: null });
  }

  notFoundFatal() {
    return FATAL.access;
  }

  /**
   * The server refused an edit that would take the file past its size limit.
   * Stop syncing (reconnecting would only resend the refused edit) and become
   * read-only; the refused edits stay in this tab and are never shown as saved.
   */
  setTooLarge() {
    this.freeze('too-large', { tooLarge: true });
  }

  /**
   * Keeps the local text exactly as it is and stops collaborating (architecture
   * §3.2): no further remote updates merge in, nothing more is sent, the editor is
   * read-only, and the status never becomes Saved. The user can copy the text,
   * then discard the session.
   */
  freeze(reason, patch = {}) {
    this.provider.disconnect();
    this.update({ ...patch, frozen: reason, connected: false, unsaved: true });
  }

  /**
   * 4405 (M4-T4): the user's role changed. The provider reconnects by itself (the
   * server then applies the new role); until the app has loaded the new role the
   * room is treated as read-only.
   */
  handleRoleChanged() {
    this.update({ awaitingRole: true });
    this.onRoleChanged?.();
  }

  /** The user's role in this workspace, from the REST API. */
  setRole(role) {
    this.role = role;
    this.update({ viewer: role === 'viewer', awaitingRole: false });
  }

  /** Whether the last known role allowed editing. */
  canWrite() {
    return this.role === 'owner' || this.role === 'editor';
  }

  onReconnected() {}

  setFatal(fatal) {
    this.provider.disconnect();
    this.update({ fatal, connected: false });
  }

  update(patch) {
    if (this.destroyed) return;
    this.state = { ...this.state, ...patch };
    this.status = deriveStatus(this.state);
    for (const l of this.listeners) l(this.status, this.state);
  }

  subscribe(listener) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  getStatus() {
    return this.status || (this.status = deriveStatus(this.state));
  }

  /** Retry after a fatal error (e.g. after signing in again). */
  retry() {
    this.update({ fatal: null, serviceIssue: null });
    this.provider.connect();
  }

  destroy() {
    if (this.destroyed) return;
    this.destroyed = true;
    if (typeof window !== 'undefined') {
      window.removeEventListener('online', this.onOnline);
      window.removeEventListener('offline', this.onOffline);
    }
    this.listeners.clear();
    this.provider.destroy(); // also removes our awareness state on the server
    this.awareness.destroy();
    this.doc.destroy();
  }
}

/** A collaborative file: shared Y.Text + persistence-aware save status. */
export class FileSession extends RoomSession {
  constructor({ fileId, ...rest }) {
    super({ ...rest, room: `file/${fileId}`, diagnosePath: `/api/files/${fileId}` });
    this.fileId = fileId;
    this.ytext = this.doc.getText(TEXT_FIELD);
    this.persistedSnapshot = null;
    this.checkTimer = null;
    // Collaboration-aware undo (M3): tracks nothing until an editor binding attaches.
    this.undo = new SessionUndo(this.ytext, { isReadOnly: () => this.isReadOnly() });

    this.setMessageHandler(MESSAGE_PERSISTED, (decoder) => {
      try {
        this.persistedSnapshot = Y.decodeSnapshot(decoding.readVarUint8Array(decoder));
      } catch {
        return;
      }
      this.checkSaved();
    });
    this.setMessageHandler(MESSAGE_PERSIST_STATUS, (decoder) => {
      this.update({ persistError: decoding.readVarString(decoder) === 'error' });
    });
    this.setMessageHandler(MESSAGE_SIZE_STATUS, (decoder) => {
      const value = decoding.readVarString(decoder);
      if (value === SIZE_OK || value === SIZE_NEAR || value === SIZE_OVER) this.update({ sizeStatus: value });
    });
    this.doc.on('update', () => this.scheduleCheck());
    this.onSynced = () => this.checkSaved();
  }

  notFoundFatal() {
    return { ...FATAL.access, message: 'This file no longer exists or you no longer have access to it.' };
  }

  /**
   * 4405 with edits the server has not confirmed: freeze them (decision Q9), so a
   * downgraded editor's text is neither lost nor merged with later remote edits.
   * Otherwise reconnect (as a viewer, if that is the new role).
   */
  handleRoleChanged() {
    // Only a user who could edit has edits of their own to protect; a viewer's
    // uncovered snapshot is other people's changes still being persisted.
    if (this.canWrite() && !this.state.frozen && this.hasUnsavedEdits()) {
      this.freeze('role');
      this.onRoleChanged?.();
      return;
    }
    super.handleRoleChanged();
  }

  /**
   * Downgraded while offline: no 4405 ever arrives, and the server now drops this
   * tab's edits. Freeze when the reloaded role says viewer and edits made as an
   * editor are still unconfirmed.
   */
  setRole(role) {
    if (role === 'viewer' && this.canWrite() && !this.state.frozen && this.hasUnsavedEdits()) {
      this.role = role;
      this.freeze('role', { viewer: true, awaitingRole: false });
      return;
    }
    super.setRole(role);
  }

  /** After a reconnect with unconfirmed edits, reload the role (see setRole). */
  onReconnected() {
    if (this.canWrite() && !this.state.frozen && this.hasUnsavedEdits()) this.onRoleChanged?.();
  }

  hasUnsavedEdits() {
    return this.state.everSynced && !isSnapshotCovered(Y.snapshot(this.doc), this.persistedSnapshot);
  }

  /**
   * The editor's read-only rule: not synced yet, a fatal error, frozen (too large,
   * or downgraded with unsaved edits), a viewer, or a role change still loading.
   * Undo and redo follow it too (M3).
   */
  isReadOnly() {
    const s = this.state;
    return !s.everSynced || !!s.fatal || !!s.tooLarge || !!s.frozen || s.viewer || s.awaitingRole;
  }

  /** The tab's own text, for "Copy unsaved text" (it may differ from the server's). */
  localText() {
    return this.ytext.toString();
  }

  scheduleCheck() {
    // Mark dirty immediately on every change, even while a check is already
    // pending (e.g. one scheduled by the initial sync): otherwise an edit made
    // inside that window would keep showing "Saved" until the timer fires.
    if (!this.state.unsaved) this.update({ unsaved: true });
    if (this.checkTimer) return;
    // Confirm against the server snapshot shortly after.
    this.checkTimer = setTimeout(() => {
      this.checkTimer = null;
      this.checkSaved();
    }, 120);
  }

  checkSaved() {
    if (this.destroyed || this.state.tooLarge || this.state.frozen) return;
    const unsaved = !isSnapshotCovered(Y.snapshot(this.doc), this.persistedSnapshot);
    if (unsaved !== this.state.unsaved) this.update({ unsaved });
  }

  destroy() {
    if (this.checkTimer) clearTimeout(this.checkTimer);
    this.undo.destroy();
    super.destroy();
  }
}

/** Workspace-wide presence (who is online, which file they have open) and tree change notifications. */
export class WorkspaceSession extends RoomSession {
  constructor({ workspaceId, onTreeChanged, ...rest }) {
    super({ ...rest, room: `workspace/${workspaceId}`, diagnosePath: `/api/workspaces/${workspaceId}` });
    this.setMessageHandler(MESSAGE_TREE_CHANGED, () => onTreeChanged?.());
  }

  notFoundFatal() {
    return { ...FATAL.access, message: 'You no longer have access to this workspace.' };
  }

  setActiveFile(fileId) {
    this.awareness.setLocalStateField('fileId', fileId || null);
  }
}
