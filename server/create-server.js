import http from 'node:http';
import { COLLAB_PATH } from '../src/shared/protocol.js';
import { createCollabServer } from './collab/server.js';
import { createApiApp } from './http/app.js';
import { defaultLogger } from './lib/logger.js';
import { createAuthService } from './services/auth.js';
import { createWorkspaceService } from './services/workspaces.js';

/**
 * Composes the backend: REST API (/api), collaboration WebSocket (/collab)
 * and, when provided, the Next.js request handler for every other path.
 * Tests call this without Next to exercise the real API and realtime server.
 */
export function createSyncSpaceServer({ config, db, nextHandler, nextUpgradeHandler, logger = defaultLogger }) {
  // Realtime hooks are wired after the collab server exists (services need them).
  const realtimeRef = {};
  const realtime = {
    memberRemoved: (...a) => realtimeRef.current?.memberRemoved(...a),
    filesDeleted: (...a) => realtimeRef.current?.filesDeleted(...a),
    treeChanged: (...a) => realtimeRef.current?.treeChanged(...a),
    sessionEnded: (...a) => realtimeRef.current?.sessionEnded(...a),
  };
  const auth = createAuthService({ db, config, realtime });
  const workspaces = createWorkspaceService({ db, realtime });
  const collab = createCollabServer({ db, auth, config, logger });
  realtimeRef.current = collab.realtime;

  const api = createApiApp({ db, config, auth, workspaces, logger });

  const server = http.createServer((req, res) => {
    if (req.url === '/api' || req.url.startsWith('/api/')) return api(req, res);
    if (nextHandler) return nextHandler(req, res);
    res.statusCode = 404;
    res.end('Not found');
  });

  server.on('upgrade', (req, socket, head) => {
    const { pathname } = new URL(req.url, 'http://localhost');
    if (pathname === COLLAB_PATH || pathname.startsWith(`${COLLAB_PATH}/`)) {
      collab.handleUpgrade(req, socket, head);
    } else if (nextUpgradeHandler) {
      // Next.js dev server uses a websocket for hot reloading.
      nextUpgradeHandler(req, socket, head);
    } else {
      // Reject cleanly rather than dropping the connection.
      socket.end('HTTP/1.1 404 Not Found\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
    }
  });

  return {
    server,
    collab,
    auth,
    workspaces,
    async close() {
      await collab.close();
      await new Promise((resolve) => server.close(() => resolve()));
    },
  };
}
