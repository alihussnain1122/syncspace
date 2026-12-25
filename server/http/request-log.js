import { randomUUID } from 'node:crypto';

// Request ids and access logging (Phase 2 M1-T3, architecture §8).
//
// Access lines never contain raw paths or query strings: invitation and
// verification tokens travel in URLs (e.g. GET /api/invitations/:token). API
// requests log Express's matched route pattern; everything else logs a
// normalized path in which ObjectIds become `:id` and any segment that is long
// or contains unusual characters becomes `:param`.

const INCOMING_ID = /^[A-Za-z0-9._:-]{1,128}$/;
const HEX_ID = /^[0-9a-f]{24}$/i;
const SAFE_SEGMENT = /^[A-Za-z0-9._-]{1,32}$/;

/** Uses the proxy's X-Request-Id only when TRUST_PROXY is set and the value is well formed. */
export function requestIdFor(req, trustProxy) {
  const incoming = req.headers['x-request-id'];
  if (trustProxy && typeof incoming === 'string' && INCOMING_ID.test(incoming)) return incoming;
  return randomUUID();
}

export function normalizePath(url = '/') {
  const pathname = String(url).split(/[?#]/, 1)[0] || '/';
  return pathname
    .split('/')
    .map((s) => (s === '' ? s : HEX_ID.test(s) ? ':id' : SAFE_SEGMENT.test(s) ? s : ':param'))
    .join('/');
}

/**
 * Route for an HTTP request once handled: the Express pattern if one matched,
 * otherwise the normalized URL as it arrived (Express rewrites req.url inside
 * mounted middleware, so the caller passes the original).
 */
export function routeFor(req, rawUrl = req.url) {
  const pattern = req.route?.path;
  return typeof pattern === 'string' ? `${req.baseUrl || ''}${pattern}` : normalizePath(rawUrl);
}

/** Next.js assets and hot-reload traffic are logged at debug level to keep production logs useful. */
export function isAssetPath(url = '') {
  return url.startsWith('/_next/') || url.startsWith('/__nextjs') || url === '/favicon.ico';
}

export function levelForStatus(status, url) {
  if (status >= 500) return 'error';
  return isAssetPath(url) ? 'debug' : 'info';
}

// Injected loggers may be partial (the test harness's quietLogger has no child()).
function childLogger(logger, reqId) {
  return typeof logger.child === 'function' ? logger.child({ reqId }) : logger;
}

export function elapsedMs(start) {
  return Math.round(Number(process.hrtime.bigint() - start) / 1e5) / 10;
}

/**
 * Assigns a request id, echoes it in X-Request-Id, attaches `req.log` (a child
 * logger carrying reqId) and writes exactly one access line when the response
 * finishes or the connection closes first.
 */
export function trackHttpRequest(req, res, { logger, trustProxy }) {
  const start = process.hrtime.bigint();
  const rawUrl = req.url;
  const reqId = requestIdFor(req, trustProxy);
  req.id = reqId;
  req.log = childLogger(logger, reqId);
  res.setHeader('X-Request-Id', reqId);
  let logged = false;
  const done = () => {
    if (logged) return;
    logged = true;
    const status = res.statusCode;
    const fields = { method: req.method, route: routeFor(req, rawUrl), status, durationMs: elapsedMs(start) };
    if (!res.writableFinished) fields.aborted = true;
    req.log[levelForStatus(status, rawUrl)]?.('http.request', 'HTTP request', fields);
  };
  res.once('finish', done);
  res.once('close', done);
}

/** Same for a WebSocket upgrade; call the returned function once with the final status (101 on success). */
export function trackUpgrade(req, { logger, trustProxy }) {
  const start = process.hrtime.bigint();
  const reqId = requestIdFor(req, trustProxy);
  req.id = reqId;
  req.log = childLogger(logger, reqId);
  let logged = false;
  return (status) => {
    if (logged) return;
    logged = true;
    const fields = { method: 'GET', route: normalizePath(req.url), status, durationMs: elapsedMs(start), upgrade: true };
    req.log[levelForStatus(status, req.url)]?.('ws.upgrade', 'WebSocket upgrade', fields);
  };
}
