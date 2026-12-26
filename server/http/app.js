import { createHash, timingSafeEqual } from 'node:crypto';
import express from 'express';
import { isDatabaseUnavailable } from '../db.js';
import { badRequest, HttpError } from '../lib/errors.js';
import { defaultLogger } from '../lib/logger.js';
import { createRateLimiter, parseCookies, serializeCookie } from '../lib/http-utils.js';
import { publicUser } from '../services/auth.js';
import { API_POLICY, CSP_HEADER, createCspReportRouter, createCspReportStore } from './csp.js';
import { normalizeQuery, searchWorkspace } from '../search/query.js';

/**
 * REST API mounted at /api. All handlers derive the acting user from the
 * session cookie; user/workspace ids in bodies are never trusted for authz.
 */
export function createApiApp({ db, config, auth, workspaces, verification, invitations, logger = defaultLogger, metrics, cspReports = createCspReportStore(), buildId = 'development' }) {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', false);

  const authLimiter = createRateLimiter({ windowMs: 10 * 60 * 1000, max: config.authRateLimit ?? 30 });
  // Email verification (M4-T10): per client address, on top of the service's
  // per-account limit of 5 emails an hour.
  const verifyRequestLimiter = createRateLimiter({ windowMs: 10 * 60 * 1000, max: config.verifyRequestRateLimit ?? 10 });
  const verifyConfirmLimiter = createRateLimiter({ windowMs: 10 * 60 * 1000, max: config.verifyConfirmRateLimit ?? 30 });
  // Invitations (M4-T5): creating/sending (owner), and preview/accept (token holders).
  const inviteManageLimiter = createRateLimiter({ windowMs: 10 * 60 * 1000, max: config.inviteManageRateLimit ?? 60 });
  const invitePreviewLimiter = createRateLimiter({ windowMs: 10 * 60 * 1000, max: config.invitePreviewRateLimit ?? 60 });
  const inviteAcceptLimiter = createRateLimiter({ windowMs: 10 * 60 * 1000, max: config.inviteAcceptRateLimit ?? 30 });
  // Workspace search (M5-T6): per account, so one user cannot load the database.
  const searchLimiter = createRateLimiter({ windowMs: 60 * 1000, max: config.searchRateLimit ?? 60 });

  app.use((req, res, next) => {
    res.set({
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'same-origin',
      'X-Frame-Options': 'DENY',
      [CSP_HEADER]: API_POLICY,
      'X-SyncSpace-Build': buildId,
    });
    next();
  });

  // Before the JSON-only CSRF middleware: browsers post `application/csp-report`.
  app.use(createCspReportRouter({ config, store: cspReports, metrics, logger }));

  // CSRF defence: state-changing requests must come from our own origin and
  // carry JSON (cookies are SameSite=Lax as a second layer).
  app.use((req, res, next) => {
    if (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS') return next();
    const origin = req.headers.origin;
    if (origin && !config.allowedOrigins.includes(origin)) {
      return next(new HttpError(403, 'bad_origin', 'Cross-origin request rejected.'));
    }
    if (req.method !== 'DELETE' && !req.is('application/json')) {
      return next(new HttpError(415, 'unsupported_media_type', 'Expected a JSON request body.'));
    }
    next();
  });
  app.use(express.json({ limit: '32kb', strict: true }));

  const setSessionCookie = (res, token) =>
    res.append('Set-Cookie', serializeCookie(config.cookieName, token, { maxAgeMs: config.sessionTtlMs, secure: config.cookieSecure }));
  const clearSessionCookie = (res) =>
    res.append('Set-Cookie', serializeCookie(config.cookieName, '', { maxAgeMs: 0, secure: config.cookieSecure }));
  const tokenOf = (req) => parseCookies(req.headers.cookie)[config.cookieName];

  const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

  const requireAuth = wrap(async (req, res, next) => {
    const session = await auth.resolveSession(tokenOf(req));
    if (!session) {
      if (tokenOf(req)) clearSessionCookie(res);
      throw new HttpError(401, 'unauthenticated', 'Your session has expired. Please sign in again.');
    }
    req.user = session.user;
    req.sessionId = session.sessionId;
    next();
  });

  const limitWith = (limiter) => (req, res, next) => {
    const r = limiter.hit(req.socket.remoteAddress || 'unknown');
    if (!r.allowed) {
      res.set('Retry-After', String(Math.ceil(r.retryAfterMs / 1000)));
      return next(new HttpError(429, 'rate_limited', 'Too many attempts. Please wait a few minutes and try again.'));
    }
    next();
  };
  const rateLimitAuth = limitWith(authLimiter);

  const body = (req) => (req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {});

  // --- health -------------------------------------------------------------
  app.get('/api/health', wrap(async (req, res) => {
    const dbUp = await db.ping();
    res.status(dbUp ? 200 : 503).json({ ok: dbUp, database: dbUp ? 'up' : 'down' });
  }));

  // --- auth ---------------------------------------------------------------
  app.get('/api/auth/config', (req, res) => res.json({ registrationEnabled: config.allowRegistration }));

  app.post('/api/auth/register', rateLimitAuth, wrap(async (req, res) => {
    const { email, password, name, invitationToken } = body(req);
    const { user, token } = await auth.register({ email, password, name, invitationToken });
    setSessionCookie(res, token);
    res.status(201).json({ user });
  }));

  app.post('/api/auth/login', rateLimitAuth, wrap(async (req, res) => {
    const { email, password } = body(req);
    const { user, token } = await auth.login({ email, password });
    setSessionCookie(res, token);
    res.json({ user });
  }));

  app.post('/api/auth/logout', wrap(async (req, res) => {
    await auth.logout(tokenOf(req));
    clearSessionCookie(res);
    res.status(204).end();
  }));

  // `mail.available`: whether this server can send verification email (M4-T10/T11).
  app.get('/api/auth/me', requireAuth, (req, res) => res.json({ user: publicUser(req.user), mail: { available: verification.mailAvailable() } }));

  // --- email verification (architecture §5.4 method A) ----------------------
  // The token travels in the request body only (the link carries it in the URL
  // fragment, which browsers never send to the server).
  app.post('/api/auth/verify-email/request', requireAuth, limitWith(verifyRequestLimiter), wrap(async (req, res) => {
    const result = await verification.request(req.user);
    res.status(result.sent ? 202 : 200).json(result);
  }));

  app.post('/api/auth/verify-email/confirm', requireAuth, limitWith(verifyConfirmLimiter), wrap(async (req, res) => {
    res.json({ user: await verification.confirm(req.user, body(req).token) });
  }));

  // --- workspaces ---------------------------------------------------------
  app.get('/api/workspaces', requireAuth, wrap(async (req, res) => {
    res.json({ workspaces: await workspaces.listForUser(req.user._id) });
  }));

  app.post('/api/workspaces', requireAuth, wrap(async (req, res) => {
    res.status(201).json({ workspace: await workspaces.create(req.user._id, body(req)) });
  }));

  // The owner's deleted workspaces that can still be restored (M4-T8). Registered
  // before /:workspaceId so "deleted" is never read as an id.
  app.get('/api/workspaces/deleted', requireAuth, wrap(async (req, res) => {
    res.json({ workspaces: await workspaces.listDeleted(req.user._id) });
  }));

  app.get('/api/workspaces/:workspaceId', requireAuth, wrap(async (req, res) => {
    res.json({ workspace: await workspaces.get(req.user._id, req.params.workspaceId) });
  }));

  // --- workspace lifecycle and ownership (M4-T7, M4-T8) ------------------------
  app.delete('/api/workspaces/:workspaceId', requireAuth, wrap(async (req, res) => {
    res.json(await workspaces.deleteWorkspace(req.user._id, req.params.workspaceId));
  }));

  app.post('/api/workspaces/:workspaceId/restore', requireAuth, wrap(async (req, res) => {
    res.json({ workspace: await workspaces.restoreWorkspace(req.user._id, req.params.workspaceId) });
  }));

  app.post('/api/workspaces/:workspaceId/transfer', requireAuth, wrap(async (req, res) => {
    res.json(await workspaces.transferOwnership(req.user._id, req.params.workspaceId, { memberId: body(req).memberId }));
  }));

  app.get('/api/workspaces/:workspaceId/members', requireAuth, wrap(async (req, res) => {
    res.json({ members: await workspaces.listMembers(req.user._id, req.params.workspaceId) });
  }));

  app.post('/api/workspaces/:workspaceId/members', requireAuth, wrap(async (req, res) => {
    res.status(201).json({ member: await workspaces.addMember(req.user._id, req.params.workspaceId, body(req)) });
  }));

  // --- invitations (architecture §5.3) ---------------------------------------
  // Owners manage them; the raw token appears only in a manual invitation's
  // create response. Token holders preview and accept with the token in the
  // body (links carry it in the URL fragment), never in a URL.
  app.get('/api/workspaces/:workspaceId/invitations', requireAuth, wrap(async (req, res) => {
    res.json({ invitations: await invitations.list(req.user._id, req.params.workspaceId), mail: { available: verification.mailAvailable() } });
  }));

  app.post('/api/workspaces/:workspaceId/invitations', requireAuth, limitWith(inviteManageLimiter), wrap(async (req, res) => {
    const { email, role, delivery } = body(req);
    res.status(201).json(await invitations.create(req.user._id, req.params.workspaceId, { email, role, delivery }));
  }));

  app.delete('/api/workspaces/:workspaceId/invitations/:invitationId', requireAuth, wrap(async (req, res) => {
    res.json({ invitation: await invitations.revoke(req.user._id, req.params.workspaceId, req.params.invitationId) });
  }));

  app.post('/api/workspaces/:workspaceId/invitations/:invitationId/send', requireAuth, limitWith(inviteManageLimiter), wrap(async (req, res) => {
    res.json({ invitation: await invitations.send(req.user._id, req.params.workspaceId, req.params.invitationId) });
  }));

  app.post('/api/invitations/preview', limitWith(invitePreviewLimiter), wrap(async (req, res) => {
    res.json({ invitation: await invitations.preview(body(req).token) });
  }));

  app.post('/api/invitations/accept', requireAuth, limitWith(inviteAcceptLimiter), wrap(async (req, res) => {
    res.json(await invitations.accept(req.user, body(req).token));
  }));

  app.patch('/api/workspaces/:workspaceId/members/:memberId', requireAuth, wrap(async (req, res) => {
    res.json({ member: await workspaces.changeRole(req.user._id, req.params.workspaceId, req.params.memberId, { role: body(req).role }) });
  }));

  app.delete('/api/workspaces/:workspaceId/members/:memberId', requireAuth, wrap(async (req, res) => {
    await workspaces.removeMember(req.user._id, req.params.workspaceId, req.params.memberId);
    res.status(204).end();
  }));

  // --- files --------------------------------------------------------------
  app.get('/api/workspaces/:workspaceId/files', requireAuth, wrap(async (req, res) => {
    res.json({ nodes: await workspaces.listNodes(req.user._id, req.params.workspaceId) });
  }));

  // --- search (M5-T6) ----------------------------------------------------
  // Order: rate limit, membership (404 for outsiders, whatever the query), then
  // the query itself. Only ids, paths, positions and short line previews return.
  app.get('/api/workspaces/:workspaceId/search', requireAuth, wrap(async (req, res) => {
    const limit = searchLimiter.hit(req.user._id.toHexString());
    if (!limit.allowed) {
      metrics?.searchQueries.inc({ result: 'limited' });
      res.set('Retry-After', String(Math.ceil(limit.retryAfterMs / 1000)));
      throw new HttpError(429, 'rate_limited', 'Too many searches. Please wait a moment and try again.');
    }
    const workspace = await workspaces.requireReadAccess(req.user._id, req.params.workspaceId);
    let q;
    try {
      q = normalizeQuery(req.query.q);
    } catch (err) {
      metrics?.searchQueries.inc({ result: 'invalid' });
      throw err;
    }
    if (config.searchIndex === false) {
      metrics?.searchQueries.inc({ result: 'unavailable' });
      return res.json({ status: 'unavailable', query: q, results: [], truncated: false });
    }
    try {
      const result = await searchWorkspace(db, workspace._id, q);
      metrics?.searchQueries.inc({ result: 'ok' });
      res.json(result);
    } catch (err) {
      if (err?.code === 'search_timeout') metrics?.searchQueries.inc({ result: 'timeout' });
      throw err;
    }
  }));

  app.post('/api/workspaces/:workspaceId/files', requireAuth, wrap(async (req, res) => {
    const { name, type, parentId } = body(req);
    res.status(201).json({ node: await workspaces.createNode(req.user._id, req.params.workspaceId, { name, type, parentId }) });
  }));

  app.get('/api/files/:fileId', requireAuth, wrap(async (req, res) => {
    res.json({ node: await workspaces.getNode(req.user._id, req.params.fileId) });
  }));

  app.patch('/api/files/:fileId', requireAuth, wrap(async (req, res) => {
    const b = body(req);
    // M5-T3: a body with `parentId` moves the node (rename and move are separate requests).
    if (Object.hasOwn(b, 'parentId')) {
      if (Object.hasOwn(b, 'name')) throw badRequest('Rename and move in separate requests.');
      if (b.parentId !== null && typeof b.parentId !== 'string') throw badRequest('Folder not found.', { field: 'parentId' });
      res.json({ node: await workspaces.moveNode(req.user._id, req.params.fileId, { parentId: b.parentId }) });
      return;
    }
    res.json({ node: await workspaces.renameNode(req.user._id, req.params.fileId, { name: b.name }) });
  }));

  app.delete('/api/files/:fileId', requireAuth, wrap(async (req, res) => {
    res.json(await workspaces.deleteNode(req.user._id, req.params.fileId));
  }));

  // --- trash (M2-T10, M2-T11) ----------------------------------------------
  app.get('/api/workspaces/:workspaceId/trash', requireAuth, wrap(async (req, res) => {
    res.json({ items: await workspaces.listTrash(req.user._id, req.params.workspaceId) });
  }));

  app.post('/api/files/:fileId/restore', requireAuth, wrap(async (req, res) => {
    res.json(await workspaces.restoreNode(req.user._id, req.params.fileId));
  }));

  app.delete('/api/files/:fileId/purge', requireAuth, wrap(async (req, res) => {
    res.json(await workspaces.purgeNode(req.user._id, req.params.fileId));
  }));

  // Opt-in Prometheus metrics (M1-T5). Without METRICS_TOKEN, or with a wrong
  // or missing bearer token, the route is indistinguishable from an unknown one.
  const metricsDigest = config.metricsToken ? createHash('sha256').update(config.metricsToken).digest() : null;
  app.get('/api/metrics', (req, res, next) => {
    const match = /^Bearer (.+)$/.exec(req.headers.authorization || '');
    const ok = metricsDigest && metrics && match && timingSafeEqual(createHash('sha256').update(match[1]).digest(), metricsDigest);
    if (!ok) return next();
    res.type('text/plain; version=0.0.4; charset=utf-8').send(metrics.registry.render());
  });

  app.use('/api', (req, res) => res.status(404).json({ error: { code: 'not_found', message: 'Unknown API route.' } }));

  // --- errors -------------------------------------------------------------
  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => {
    if (err instanceof HttpError) {
      return res.status(err.status).json({ error: { code: err.code, message: err.message, ...(err.details ? { details: err.details } : {}) } });
    }
    if (err?.type === 'entity.parse.failed') {
      return res.status(400).json({ error: { code: 'invalid_json', message: 'Request body is not valid JSON.' } });
    }
    if (err?.type === 'entity.too.large') {
      return res.status(413).json({ error: { code: 'payload_too_large', message: 'Request body is too large.' } });
    }
    if (isDatabaseUnavailable(err)) {
      return res.status(503).json({ error: { code: 'database_unavailable', message: 'The database is unavailable. Please try again shortly.' } });
    }
    // Route pattern only (no raw path or query string), and the error through the logger's allow-list.
    (req.log ?? logger).error?.('api.unhandled_error', 'Unhandled API error', { method: req.method, route: req.route?.path, err });
    res.status(500).json({ error: { code: 'internal_error', message: 'Something went wrong on the server.' } });
  });

  return app;
}
