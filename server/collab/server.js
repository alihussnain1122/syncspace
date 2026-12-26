import { WebSocketServer } from 'ws';
import {
  CLOSE_ACCESS_REVOKED,
  CLOSE_ROLE_CHANGED,
  CLOSE_FILE_DELETED,
  CLOSE_SESSION_ENDED,
  CLOSE_WORKSPACE_DELETED,
  COLLAB_PATH,
} from '../../src/shared/protocol.js';
import { colorForUser } from '../../src/shared/colors.js';
import { defaultLogger } from '../lib/logger.js';
import { isDatabaseUnavailable } from '../db.js';
import { parseCookies, toObjectId } from '../lib/http-utils.js';
import { MAX_CONNECTIONS_PER_ROOM, Room } from './room.js';

const MAX_PAYLOAD = 4 * 1024 * 1024;
const HEARTBEAT_MS = 30_000;

/**
 * The single realtime transport. Every connection is authenticated from the
 * session cookie and authorized against MongoDB membership during the HTTP
 * upgrade — the room name in the URL is only a lookup key, never a credential.
 *
 * URL scheme (y-websocket appends the room name to the server URL):
 *   /collab/file/<fileId>            shared Y.Doc for one file
 *   /collab/workspace/<workspaceId>  workspace presence + tree notifications
 */
export function createCollabServer({ db, auth, config, logger = defaultLogger, metrics, indexer = null }) {
  const testHooks = {};
  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_PAYLOAD });
  const rooms = new Map();
  // G2 fence registry (M2-T7): fileId hex -> deletionId. A fenced file gets no new
  // room and no new connection in this process.
  const fences = new Map();
  // The same fence at workspace level (M4-T8): workspaceId hex -> deletionId. A
  // fenced workspace gets no new room (file or workspace) and no new connection.
  const workspaceFences = new Map();
  const isFenced = (key, workspaceId) => (key.startsWith('file:') && fences.has(key.slice(5))) || (workspaceId !== undefined && workspaceFences.has(workspaceId));
  const limits = { maxFileTextChars: config.maxFileTextChars, maxFileStateBytes: config.maxFileStateBytes };
  // Echo the request id (M1-T3) in the 101 response; ids are validated or generated, so header-safe.
  wss.on('headers', (headers, req) => {
    if (req.id) headers.push(`X-Request-Id: ${req.id}`);
  });

  /** Returns the room, or null if the file is fenced for deletion. */
  function getRoom(key, init) {
    if (isFenced(key, init.workspaceId)) return null;
    let room = rooms.get(key);
    if (!room) {
      // Inserted synchronously, so concurrent joins share one load (no
      // double-initialisation race).
      room = new Room({ key, ...init, db, logger, metrics, limits, indexer });
      rooms.set(key, room);
      room.load().catch(() => {
        if (rooms.get(key) === room) rooms.delete(key);
      });
    }
    return room;
  }

  async function closeRoom(room) {
    if (room.destroyed || room.conns.size) return;
    if (room.persistence?.hasPending) {
      await room.persistence.flush().catch(() => {});
      if (room.conns.size || room.destroyed) return;
      if (room.persistence.hasPending) {
        // MongoDB is failing: keep the doc in memory and retry, never drop edits.
        setTimeout(() => closeRoom(room), 5000).unref?.();
        return;
      }
    }
    if (rooms.get(room.key) === room) rooms.delete(room.key);
    // Everything is saved: bring the search entry up to date before the room goes
    // (a failure is logged; the verifier catches the entry up later).
    if (room.kind === 'file') await indexer?.indexNow(room).catch(() => {});
    await room.destroy();
  }

  // Returns the status for the access log; 499 when the client already went away.
  function reject(socket, status, text, reqId) {
    if (socket.destroyed) return 499;
    const idHeader = reqId ? `X-Request-Id: ${reqId}\r\n` : '';
    socket.write(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\nContent-Type: text/plain\r\nContent-Length: 0\r\n${idHeader}\r\n`);
    socket.destroy();
    return status;
  }

  async function authorize(req) {
    const origin = req.headers.origin;
    if (origin && !config.allowedOrigins.includes(origin)) return { status: 403, text: 'Forbidden' };

    const url = new URL(req.url, 'http://localhost');
    const parts = url.pathname.slice(COLLAB_PATH.length).split('/').filter(Boolean);
    if (parts.length !== 2 || (parts[0] !== 'file' && parts[0] !== 'workspace')) return { status: 404, text: 'Not Found' };
    const [kind, rawId] = parts;
    const id = toObjectId(rawId);
    if (!id) return { status: 404, text: 'Not Found' };

    const token = parseCookies(req.headers.cookie)[config.cookieName];
    const session = await auth.resolveSession(token);
    if (!session) return { status: 401, text: 'Unauthorized' };
    const userId = session.user._id;

    let workspaceId;
    if (kind === 'file') {
      const file = await db.files.findOne({ _id: id }, { projection: { workspaceId: 1, type: 1, state: 1 } });
      if (!file || file.type !== 'file') return { status: 403, text: 'Forbidden' };
      // G1 durable state: only active files can be opened (deleting, trashed, purging are refused).
      if (file.state !== 'active') return { status: 404, text: 'Not Found' };
      workspaceId = file.workspaceId;
    } else {
      workspaceId = id;
    }
    // G1 at workspace level (M4-T8): a workspace being deleted, in the trash or
    // being purged is refused like a missing one.
    const workspace = await db.workspaces.findOne({ _id: workspaceId }, { projection: { state: 1 } });
    if (!workspace || workspace.state !== 'active') return { status: 404, text: 'Not Found' };
    const membership = await db.memberships.findOne({ workspaceId, userId });
    if (!membership) return { status: 403, text: 'Forbidden' };

    const userHex = userId.toHexString();
    return {
      ok: true,
      key: `${kind}:${id.toHexString()}`,
      init: { kind, id, workspaceId: workspaceId.toHexString() },
      conn: {
        userId: userHex,
        sessionId: session.sessionId,
        sessionExpiresAt: session.expiresAt,
        workspaceId: workspaceId.toHexString(),
        // Role at connect time; a role change closes the socket (4405), so it never goes stale.
        role: membership.role,
        identity: { id: userHex, name: session.user.name, color: colorForUser(userHex) },
      },
    };
  }

  /** Resolves with the final HTTP status (101 on success) for the access log. */
  async function handleUpgrade(req, socket, head) {
    socket.on('error', () => socket.destroy());
    const log = req.log ?? logger;
    let result;
    try {
      result = await authorize(req);
    } catch (err) {
      if (!isDatabaseUnavailable(err)) log.error?.('collab.upgrade_failed', 'WebSocket upgrade failed', { err });
      return reject(socket, 503, 'Service Unavailable', req.id);
    }
    if (!result.ok) return reject(socket, result.status, result.text, req.id);
    // G2, re-checked after every await (M2-T7): a deletion may have fenced the file meanwhile.
    const fenced = () => isFenced(result.key, result.init.workspaceId);
    await testHooks.afterAuthorize?.(result.key);
    if (fenced()) return reject(socket, 404, 'Not Found', req.id);

    let room = getRoom(result.key, result.init);
    try {
      await room.load();
    } catch (err) {
      log.error?.('collab.load_failed', 'Failed to load room', { room: result.key, err });
      return reject(socket, 503, 'Service Unavailable', req.id);
    }
    await testHooks.afterLoad?.(result.key);
    if (fenced()) return reject(socket, 404, 'Not Found', req.id);
    if (room.destroyed) {
      room = getRoom(result.key, result.init);
      if (!room) return reject(socket, 404, 'Not Found', req.id);
      try {
        await room.load();
      } catch {
        return reject(socket, 503, 'Service Unavailable', req.id);
      }
      if (fenced() || room.destroyed) return reject(socket, 404, 'Not Found', req.id);
    }
    if (room.conns.size >= MAX_CONNECTIONS_PER_ROOM) return reject(socket, 503, 'Service Unavailable', req.id);
    if (socket.destroyed) return 499;
    // Last check, immediately before the upgrade; the callback checks again in the
    // same synchronous step that adds the connection.
    if (fenced()) return reject(socket, 404, 'Not Found', req.id);

    wss.handleUpgrade(req, socket, head, (ws) => {
      if (fenced() || room.destroyed) {
        ws.close(CLOSE_FILE_DELETED, 'File deleted');
        return;
      }
      const conn = { ws, ...result.conn, controlledIds: new Set(), alive: true };
      ws.binaryType = 'arraybuffer';
      ws.on('pong', () => {
        conn.alive = true;
      });
      ws.on('message', (data) => {
        try {
          room.handleMessage(conn, new Uint8Array(data));
        } catch (err) {
          logger.warn?.('collab.bad_message', 'Malformed collaboration message', { room: room.key, err });
          ws.close(1003, 'Malformed message');
        }
      });
      ws.on('close', () => room.removeConnection(conn, closeRoom));
      ws.on('error', () => ws.terminate());
      room.addConnection(conn);
    });
    return 101;
  }

  const heartbeat = setInterval(() => {
    const now = new Date();
    for (const room of rooms.values()) {
      for (const conn of room.conns) {
        if (conn.sessionExpiresAt && conn.sessionExpiresAt <= now) {
          conn.ws.close(CLOSE_SESSION_ENDED, 'Session expired');
          continue;
        }
        if (!conn.alive) {
          conn.ws.terminate();
          continue;
        }
        conn.alive = false;
        conn.ws.ping();
      }
    }
  }, HEARTBEAT_MS);
  heartbeat.unref?.();

  // Hooks used by the REST services so changes take effect on live sockets.
  const realtime = {
    async memberRemoved(workspaceId, userId) {
      for (const room of rooms.values()) {
        if (room.workspaceId === workspaceId) {
          room.closeConnections((c) => c.userId === userId, CLOSE_ACCESS_REVOKED, 'Access revoked');
        }
      }
    },
    /** M4-T4: close the user's sockets in the workspace; they reconnect with the new role. */
    async roleChanged(workspaceId, userId) {
      for (const room of rooms.values()) {
        if (room.workspaceId === workspaceId) {
          room.closeConnections((c) => c.userId === userId, CLOSE_ROLE_CHANGED, 'Role changed');
        }
      }
    },
    /** G2: from now on no room is created and no connection joins for these files. */
    fence(fileIds, deletionId) {
      for (const id of fileIds) fences.set(id, deletionId);
    },
    /** Releases fences held by this deletion only. */
    unfence(fileIds, deletionId) {
      for (const id of fileIds) if (fences.get(id) === deletionId) fences.delete(id);
    },
    isFenced: (fileId) => fences.has(fileId),
    /** M4-T8: fence a whole workspace (every file room and the workspace room). */
    fenceWorkspace(workspaceId, deletionId) {
      workspaceFences.set(workspaceId, deletionId);
    },
    unfenceWorkspace(workspaceId, deletionId) {
      if (workspaceFences.get(workspaceId) === deletionId) workspaceFences.delete(workspaceId);
    },
    isWorkspaceFenced: (workspaceId) => workspaceFences.has(workspaceId),
    /**
     * Workspace deletion drain (M4-T8), the same steps as drainFiles for every room
     * of the workspace: write stop, final flush, close with 4410, disable
     * persistence, destroy. A failed flush keeps that room fenced and read-only in
     * memory and rejects (the caller answers 503; the sweeper finishes later).
     */
    async drainWorkspace(workspaceId) {
      const targets = [...rooms.values()].filter((room) => room.workspaceId === workspaceId);
      const results = await Promise.allSettled(
        targets.map(async (room) => {
          await room.load().catch(() => {});
          await room.stopWritesAndFlush();
          // Final search index write with everything flushed (awaited, so it lands
          // before the file is trashed and can be purged). A failure is logged; the
          // verifier catches the entry up.
          if (room.kind === 'file') await indexer?.indexNow(room).catch(() => {});
          if (rooms.get(room.key) === room) rooms.delete(room.key);
          room.closeConnections(() => true, CLOSE_WORKSPACE_DELETED, 'Workspace deleted');
          await room.destroy();
        }),
      );
      const failed = results.find((r) => r.status === 'rejected');
      if (failed) throw failed.reason;
    },
    /**
     * Deletion drain (architecture §2.3 step 5) for fenced files: write stop (G3),
     * final flush (edits accepted before the stop are kept), close with 4404,
     * disable persistence (G4) and destroy the room. If a flush fails the room is
     * kept in memory, fenced and read-only, and this rejects (the caller answers 503).
     */
    async drainFiles(fileIds) {
      const results = await Promise.allSettled(
        fileIds.map(async (id) => {
          const room = rooms.get(`file:${id}`);
          if (!room) return;
          await room.load().catch(() => {});
          await room.stopWritesAndFlush();
          // Final search index write with everything flushed (awaited, so it lands
          // before the file is trashed and can be purged). A failure is logged; the
          // verifier catches the entry up.
          if (room.kind === 'file') await indexer?.indexNow(room).catch(() => {});
          if (rooms.get(room.key) === room) rooms.delete(room.key);
          room.closeConnections(() => true, CLOSE_FILE_DELETED, 'File deleted');
          await room.destroy();
        }),
      );
      const failed = results.find((r) => r.status === 'rejected');
      if (failed) throw failed.reason;
    },
    treeChanged(workspaceId) {
      rooms.get(`workspace:${workspaceId}`)?.notifyTreeChanged();
    },
    sessionEnded(sessionId) {
      for (const room of rooms.values()) {
        room.closeConnections((c) => c.sessionId === sessionId, CLOSE_SESSION_ENDED, 'Signed out');
      }
    },
  };

  return {
    handleUpgrade,
    realtime,
    rooms,
    /** Test-only pause points inside handleUpgrade; empty in production. */
    testHooks,
    /** Gracefully flushes every room (used on shutdown and in tests). */
    async close() {
      clearInterval(heartbeat);
      for (const room of rooms.values()) {
        for (const c of room.conns) c.ws.terminate();
        room.conns.clear();
      }
      await Promise.all(
        [...rooms.values()].map(async (room) => {
          if (room.persistence?.hasPending) await room.persistence.flush().catch(() => {});
          if (room.kind === 'file' && !room.persistence?.hasPending) await indexer?.indexNow(room).catch(() => {});
          await room.destroy();
        }),
      );
      rooms.clear();
      wss.close();
    },
  };
}
