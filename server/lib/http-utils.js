import { ObjectId } from 'mongodb';
import { badRequest } from './errors.js';

export function parseCookies(header) {
  const out = {};
  if (!header) return out;
  for (const part of String(header).split(';')) {
    const idx = part.indexOf('=');
    if (idx < 0) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (!key || key in out) continue;
    try {
      out[key] = decodeURIComponent(val);
    } catch {
      out[key] = val;
    }
  }
  return out;
}

export function serializeCookie(name, value, { maxAgeMs, secure, httpOnly = true, sameSite = 'Lax', path = '/' } = {}) {
  let c = `${name}=${encodeURIComponent(value)}; Path=${path}; SameSite=${sameSite}`;
  if (httpOnly) c += '; HttpOnly';
  if (secure) c += '; Secure';
  if (maxAgeMs !== undefined) {
    const seconds = Math.max(0, Math.floor(maxAgeMs / 1000));
    c += `; Max-Age=${seconds}`;
    if (seconds === 0) c += '; Expires=Thu, 01 Jan 1970 00:00:00 GMT';
  }
  return c;
}

const OBJECT_ID_RE = /^[a-f0-9]{24}$/;

export function isObjectIdString(value) {
  return typeof value === 'string' && OBJECT_ID_RE.test(value);
}

/** Parses an id from the URL. Malformed ids are treated as "not found" by callers. */
export function toObjectId(value) {
  return isObjectIdString(value) ? new ObjectId(value) : null;
}

export function requireObjectId(value, label = 'id') {
  const id = toObjectId(value);
  if (!id) throw badRequest(`Invalid ${label}.`);
  return id;
}

/** Fixed-window in-memory rate limiter (single-process deployment, see DECISIONS.md). */
export function createRateLimiter({ windowMs, max }) {
  const hits = new Map();
  const sweep = setInterval(() => {
    const now = Date.now();
    for (const [key, entry] of hits) if (entry.resetAt <= now) hits.delete(key);
  }, windowMs);
  sweep.unref?.();
  return {
    hit(key) {
      const now = Date.now();
      let entry = hits.get(key);
      if (!entry || entry.resetAt <= now) {
        entry = { count: 0, resetAt: now + windowMs };
        hits.set(key, entry);
      }
      entry.count += 1;
      return { allowed: entry.count <= max, retryAfterMs: entry.resetAt - now };
    },
    reset() {
      hits.clear();
    },
  };
}
