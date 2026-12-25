import { WebSocketServer } from 'ws';
import {
  CLOSE_ACCESS_REVOKED,
  CLOSE_FILE_DELETED,
  CLOSE_SESSION_ENDED,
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
export function createCollabServer({ db, auth, config, logger = defaultLogger, metrics }) {
  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_PAYLOAD });
  const rooms = new Map();
  const limits = { maxFileTextChars: config.maxFileTextChars, maxFileStateBytes: config.maxFileStateBytes };
  // Echo the request id (M1-T3) in the 101 response; ids are validated or generated, so header-safe.
  wss.on('headers', (headers, req) => {
    if (req.id) headers.push(`X-Request-Id: ${req.id}`);
  });

  function getRoom(key, init) {
    let room = rooms.get(key);
    if (!room) {
      // Inserted synchronously, so concurrent joins share one load (no
      // double-initialisation race).
      room = new Room({ key, ...init, db, logger, metrics, limits });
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
      const file = await db.files.findOne({ _id: id }, { projection: { workspaceId: 1, type: 1 } });
      if (!file || file.type !== 'file') return { status: 403, text: 'Forbidden' };
      workspaceId = file.workspaceId;
    } else {
      workspaceId = id;
    }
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

    let room = getRoom(result.key, result.init);
    try {
      await room.load();
    } catch (err) {
      log.error?.('collab.load_failed', 'Failed to load room', { room: result.key, err });
      return reject(socket, 503, 'Service Unavailable', req.id);
    }
    if (room.destroyed) {
      room = getRoom(result.key, result.init);
      try {
        await room.load();
      } catch {
        return reject(socket, 503, 'Service Unavailable', req.id);
      }
    }
    if (room.conns.size >= MAX_CONNECTIONS_PER_ROOM) return reject(socket, 503, 'Service Unavailable', req.id);
    if (socket.destroyed) return 499;

    wss.handleUpgrade(req, socket, head, (ws) => {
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
    async filesDeleted(fileIds) {
      const closing = [];
      for (const id of fileIds) {
        const room = rooms.get(`file:${id}`);
        if (!room) continue;
        rooms.delete(room.key);
        room.closeConnections(() => true, CLOSE_FILE_DELETED, 'File deleted');
        closing.push(room.destroy({ discard: true }));
      }
      await Promise.all(closing);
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
          await room.destroy();
        }),
      );
      rooms.clear();
      wss.close();
    },
  };
}
