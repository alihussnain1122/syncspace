import express from 'express';
import { createRateLimiter } from '../lib/http-utils.js';
import { normalizePath } from './request-log.js';

// Content Security Policy, phase A: report-only (Phase 2 M1-T6, architecture
// §5.1, D2-10). Deliberately strict so that M1-T7 can list every violation
// before anything is enforced. 'unsafe-eval' is added for the development
// server's hot reload only.

export const CSP_REPORT_PATH = '/api/csp-report';
export const CSP_HEADER = 'Content-Security-Policy-Report-Only';

export function pagePolicy({ production }) {
  return [
    "default-src 'self'",
    `script-src 'self'${production ? '' : " 'unsafe-eval'"}`,
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data:",
    "font-src 'self' data:",
    "worker-src 'self'",
    "connect-src 'self'",
    "frame-ancestors 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "object-src 'none'",
    `report-uri ${CSP_REPORT_PATH}`,
  ].join('; ');
}

export const API_POLICY = `default-src 'none'; frame-ancestors 'none'; report-uri ${CSP_REPORT_PATH}`;

export const DIRECTIVES = [
  'default-src', 'script-src', 'script-src-elem', 'script-src-attr', 'style-src', 'style-src-elem', 'style-src-attr',
  'img-src', 'font-src', 'worker-src', 'connect-src', 'frame-ancestors', 'base-uri', 'form-action', 'object-src', 'manifest-src', 'media-src',
];

const MAX_BODY = '8kb';
const KEYWORDS = new Set(['inline', 'eval', 'self', 'data', 'blob', 'wasm-eval', 'trusted-types-policy', 'trusted-types-sink']);

/** Keeps only scheme and host of a URL (paths and query strings can carry tokens), or a CSP keyword. */
function sourceOf(value) {
  if (typeof value !== 'string' || !value) return undefined;
  if (KEYWORDS.has(value)) return value;
  try {
    const u = new URL(value);
    if (u.protocol === 'data:' || u.protocol === 'blob:') return u.protocol.slice(0, -1);
    return u.origin === 'null' ? u.protocol.slice(0, -1) : u.origin;
  } catch {
    return 'unparseable';
  }
}

function pathOf(value) {
  try {
    return normalizePath(new URL(value).pathname);
  } catch {
    return undefined;
  }
}

function directiveOf(body) {
  const raw = String(body.effectiveDirective ?? body['effective-directive'] ?? body.violatedDirective ?? body['violated-directive'] ?? '').split(' ')[0];
  return DIRECTIVES.includes(raw) ? raw : 'other';
}

/** Ring buffer of sanitized reports; never stores script samples or full URLs. */
export function createCspReportStore({ capacity = 500 } = {}) {
  const entries = [];
  return {
    capacity,
    add(entry) {
      entries.push(entry);
      if (entries.length > capacity) entries.splice(0, entries.length - capacity);
    },
    list: () => entries.slice(),
    clear: () => {
      entries.length = 0;
    },
  };
}

/** Normalizes both the legacy report-uri format and the Reporting API format. */
function extractReports(body) {
  if (Array.isArray(body)) return body.filter((r) => r && r.type === 'csp-violation' && r.body && typeof r.body === 'object').map((r) => r.body);
  if (body && typeof body === 'object' && body['csp-report'] && typeof body['csp-report'] === 'object') return [body['csp-report']];
  return [];
}

/**
 * Express router for POST /api/csp-report. Mounted before the API's JSON-only
 * CSRF middleware because browsers send `application/csp-report`; it applies
 * its own same-origin, size and rate checks.
 */
export function createCspReportRouter({ config, store, metrics, logger, aggregateMs = 60_000 }) {
  const router = express.Router();
  const limiter = createRateLimiter({ windowMs: 60_000, max: config.cspReportRateLimit ?? 60 });
  const counts = new Map();
  const flush = () => {
    if (!counts.size) return;
    logger.info?.('csp.reports', 'CSP report-only violations received', { counts: Object.fromEntries(counts) });
    counts.clear();
  };
  const timer = setInterval(flush, aggregateMs);
  timer.unref?.();

  router.post(
    CSP_REPORT_PATH,
    (req, res, next) => {
      const origin = req.headers.origin;
      if (origin && origin !== 'null' && !config.allowedOrigins.includes(origin)) return res.status(403).end();
      const r = limiter.hit(req.socket.remoteAddress || 'unknown');
      if (!r.allowed) {
        res.set('Retry-After', String(Math.ceil(r.retryAfterMs / 1000)));
        return res.status(429).end();
      }
      next();
    },
    express.json({ type: ['application/csp-report', 'application/reports+json', 'application/json'], limit: MAX_BODY, strict: false }),
    (req, res) => {
      const reports = extractReports(req.body);
      if (!reports.length) return res.status(400).end();
      let stored = 0;
      for (const body of reports.slice(0, 20)) {
        // Same-origin only: the violating document must be one of ours.
        const documentUrl = body.documentURL ?? body['document-uri'];
        if (!documentUrl || !config.allowedOrigins.includes(sourceOf(documentUrl))) continue;
        const directive = directiveOf(body);
        const entry = {
          receivedAt: new Date().toISOString(),
          directive,
          blocked: sourceOf(body.blockedURL ?? body['blocked-uri']) ?? 'unknown',
          documentPath: pathOf(documentUrl),
          source: sourceOf(body.sourceFile ?? body['source-file']),
          sourcePath: pathOf(body.sourceFile ?? body['source-file']),
          line: Number.isInteger(body.lineNumber ?? body['line-number']) ? (body.lineNumber ?? body['line-number']) : undefined,
          disposition: body.disposition === 'enforce' ? 'enforce' : 'report',
        };
        store.add(entry);
        logger.debug?.('csp.report', 'CSP report-only violation', entry);
        metrics?.cspReports.inc({ directive });
        counts.set(directive, (counts.get(directive) ?? 0) + 1);
        stored += 1;
      }
      if (!stored) return res.status(400).end();
      res.status(204).end();
    },
  );

  router.close = () => {
    clearInterval(timer);
    flush();
  };
  return router;
}
