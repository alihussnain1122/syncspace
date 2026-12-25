// Thin fetch wrapper for the SyncSpace REST API. Normalises every failure
// (network, 4xx/5xx, bad JSON) into an ApiError with a user-safe message.

import { noteServerBuild } from './build';

export class ApiError extends Error {
  constructor(status, code, message, details) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

const FALLBACK_MESSAGES = {
  0: 'Cannot reach the SyncSpace server. Check your connection.',
  401: 'Your session has expired. Please sign in again.',
  403: 'You do not have access to this resource.',
  404: 'Not found.',
  429: 'Too many requests. Please wait and try again.',
  503: 'The service is temporarily unavailable. Please try again shortly.',
};

export async function api(path, { method = 'GET', body, signal } = {}) {
  let res;
  try {
    res = await fetch(path, {
      method,
      signal,
      credentials: 'same-origin',
      headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
  } catch (err) {
    if (err?.name === 'AbortError') throw err;
    throw new ApiError(0, 'network_error', FALLBACK_MESSAGES[0]);
  }
  noteServerBuild(res.headers?.get?.('x-syncspace-build'));
  if (res.status === 204) return null;
  let data = null;
  try {
    data = await res.json();
  } catch {
    data = null;
  }
  if (!res.ok) {
    const e = data?.error;
    throw new ApiError(
      res.status,
      e?.code || 'http_error',
      e?.message || FALLBACK_MESSAGES[res.status] || 'Something went wrong. Please try again.',
      e?.details,
    );
  }
  return data;
}

export function loginUrl(nextPath) {
  if (!nextPath || nextPath === '/') return '/login';
  return `/login?next=${encodeURIComponent(nextPath)}`;
}

/** Only allow same-site relative redirects after sign-in (no open redirect). */
export function safeNextPath(raw) {
  if (typeof raw !== 'string' || !raw.startsWith('/') || raw.startsWith('//') || raw.startsWith('/\\')) return '/';
  return raw;
}
