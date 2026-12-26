import http from 'node:http';
import { COLLAB_PATH } from '../src/shared/protocol.js';
import { createCollabServer } from './collab/server.js';
import { createApiApp } from './http/app.js';
import { readBuildId } from './build-info.js';
import { CSP_HEADER, createCspReportStore, pagePolicy } from './http/csp.js';
import { trackHttpRequest, trackUpgrade } from './http/request-log.js';
import { defaultLogger } from './lib/logger.js';
import { createAppMetrics, upgradeResult } from './lib/metrics.js';
import { createAuthService } from './services/auth.js';
import { createWorkspaceService } from './services/workspaces.js';
import { createVerificationService } from './services/verification.js';
import { createInvitationService } from './services/invitations.js';
import { createMailer } from './mail/index.js';
import { createSearchIndexer } from './search/indexer.js';
import { startSearchVerifier } from './search/rebuild.js';

/**
 * Composes the backend: REST API (/api), collaboration WebSocket (/collab)
 * and, when provided, the Next.js request handler for every other path.
 * Tests call this without Next to exercise the real API and realtime server.
 */
export function createSyncSpaceServer({ config, db, nextHandler, nextUpgradeHandler, logger = defaultLogger, buildId = readBuildId({ production: config.production }), startSweeper = true, mailer = createMailer({ config, logger }) }) {
  // Realtime hooks are wired after the collab server exists (services need them).
  const realtimeRef = {};
  const realtime = {
    memberRemoved: (...a) => realtimeRef.current?.memberRemoved(...a),
    roleChanged: (...a) => realtimeRef.current?.roleChanged(...a),
    // Deletion lifecycle (M2-T7..T9). No collab server (never in practice): nothing to fence or drain.
    fence: (...a) => realtimeRef.current?.fence(...a),
    unfence: (...a) => realtimeRef.current?.unfence(...a),
    drainFiles: async (...a) => realtimeRef.current?.drainFiles(...a),
    // Workspace lifecycle (M4-T8).
    fenceWorkspace: (...a) => realtimeRef.current?.fenceWorkspace(...a),
    unfenceWorkspace: (...a) => realtimeRef.current?.unfenceWorkspace(...a),
    drainWorkspace: async (...a) => realtimeRef.current?.drainWorkspace(...a),
    treeChanged: (...a) => realtimeRef.current?.treeChanged(...a),
    sessionEnded: (...a) => realtimeRef.current?.sessionEnded(...a),
  };
  let collab;
  const metrics = createAppMetrics({ rooms: () => collab?.rooms.values() ?? [] });
  const auth = createAuthService({ db, config, realtime });
  const workspaces = createWorkspaceService({ db, realtime, logger, metrics, reportDir: config.backupDir, indexSearch: config.searchIndex !== false });
  // Search (M5): live indexer fed by rooms after each flush, and a repairing
  // verifier every 30 minutes for files without a live room (architecture §4).
  const indexer = createSearchIndexer({
    db,
    logger,
    metrics,
    enabled: config.searchIndex !== false,
    // Tests shorten these; production uses the defaults.
    ...(config.searchIndexDelayMs ? { delayMs: config.searchIndexDelayMs } : {}),
    ...(config.searchIndexRetryMs ? { retryMinMs: config.searchIndexRetryMs } : {}),
  });
  collab = createCollabServer({ db, auth, config, logger, metrics, indexer });
  realtimeRef.current = collab.realtime;
  // Lifecycle sweeper (M2-T11/T12): startup recovery now, then every 10 minutes.
  const sweeper = startSweeper ? workspaces.lifecycle.startSweeper() : null;
  const searchVerifier =
    startSweeper && config.searchIndex !== false
      ? startSearchVerifier(db, { isLive: (fileId) => collab.rooms.has(`file:${fileId}`), intervalMs: config.searchVerifyIntervalMs, logger, metrics })
      : null;

  const cspReports = createCspReportStore();
  const verification = createVerificationService({ db, config, mailer, logger });
  const invitations = createInvitationService({ db, config, mailer, metrics, logger });
  auth.setInvitations(invitations);
  const api = createApiApp({ db, config, auth, workspaces, verification, invitations, logger, metrics, cspReports, buildId });
  const pageCsp = pagePolicy({ production: config.production });

  const tracking = { logger, trustProxy: config.trustProxy === true };

  const server = http.createServer((req, res) => {
    trackHttpRequest(req, res, tracking);
    if (req.url === '/api' || req.url.startsWith('/api/')) return api(req, res);
    res.setHeader(CSP_HEADER, pageCsp);
    if (nextHandler) return nextHandler(req, res);
    res.statusCode = 404;
    res.end('Not found');
  });

  server.on('upgrade', (req, socket, head) => {
    const finish = trackUpgrade(req, tracking);
    const { pathname } = new URL(req.url, 'http://localhost');
    if (pathname === COLLAB_PATH || pathname.startsWith(`${COLLAB_PATH}/`)) {
      const done = (status) => {
        metrics.wsUpgrades.inc({ result: upgradeResult(status) });
        finish(status);
      };
      collab.handleUpgrade(req, socket, head).then(done, () => done(500));
    } else if (nextUpgradeHandler) {
      // Next.js dev server uses a websocket for hot reloading (status not observable: logged as 101).
      finish(101);
      nextUpgradeHandler(req, socket, head);
    } else {
      // Reject cleanly rather than dropping the connection.
      socket.end(`HTTP/1.1 404 Not Found\r\nConnection: close\r\nContent-Length: 0\r\nX-Request-Id: ${req.id}\r\n\r\n`);
      finish(404);
    }
  });

  return {
    server,
    collab,
    metrics,
    cspReports,
    auth,
    workspaces,
    verification,
    invitations,
    mailer,
    sweeper,
    indexer,
    searchVerifier,
    async close() {
      await sweeper?.stop();
      await searchVerifier?.stop();
      await collab.close();
      await new Promise((resolve) => server.close(() => resolve()));
      mailer.close();
    },
  };
}
