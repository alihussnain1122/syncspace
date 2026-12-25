// Validation for user-supplied names. Used by the API (authoritative) and the
// UI (early feedback). Files are stored as database records keyed by id, never
// as filesystem paths, but names are still constrained so that a future export
// to disk cannot be abused for path traversal.

const MAX_NODE_NAME = 120;
const MAX_WORKSPACE_NAME = 80;

const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
const FORBIDDEN_CHARS = /[\\/:*?"<>|]/;
const WINDOWS_RESERVED = /^(con|prn|aux|nul|com\d|lpt\d)(\..*)?$/i;

export function validateNodeName(raw) {
  if (typeof raw !== 'string') return { ok: false, error: 'Name is required.' };
  const name = raw.trim();
  if (!name) return { ok: false, error: 'Name is required.' };
  if (name.length > MAX_NODE_NAME) return { ok: false, error: `Name must be at most ${MAX_NODE_NAME} characters.` };
  if (name === '.' || name === '..') return { ok: false, error: 'Name cannot be "." or "..".' };
  if (CONTROL_CHARS.test(name)) return { ok: false, error: 'Name contains invalid characters.' };
  if (FORBIDDEN_CHARS.test(name)) return { ok: false, error: 'Name cannot contain \\ / : * ? " < > |' };
  if (name.endsWith('.') || name.endsWith(' ')) return { ok: false, error: 'Name cannot end with a dot or space.' };
  if (WINDOWS_RESERVED.test(name)) return { ok: false, error: 'That name is reserved.' };
  return { ok: true, value: name };
}

/**
 * Name for a restored node that clashes with an active sibling (M2-T10):
 * "name (restored)", then "name (restored 2)", ... The base is shortened if
 * needed so the result is still a valid node name.
 */
export function restoredName(name, attempt) {
  const suffix = attempt <= 1 ? ' (restored)' : ` (restored ${attempt})`;
  const base = name.slice(0, MAX_NODE_NAME - suffix.length).replace(/[. ]+$/, '');
  return `${base}${suffix}`;
}

export function validateWorkspaceName(raw) {
  if (typeof raw !== 'string') return { ok: false, error: 'Workspace name is required.' };
  const name = raw.trim().replace(/\s+/g, ' ');
  if (!name) return { ok: false, error: 'Workspace name is required.' };
  if (name.length > MAX_WORKSPACE_NAME) return { ok: false, error: `Workspace name must be at most ${MAX_WORKSPACE_NAME} characters.` };
  if (CONTROL_CHARS.test(name)) return { ok: false, error: 'Workspace name contains invalid characters.' };
  return { ok: true, value: name };
}

export function validateDisplayName(raw) {
  if (typeof raw !== 'string') return { ok: false, error: 'Name is required.' };
  const name = raw.trim().replace(/\s+/g, ' ');
  if (!name) return { ok: false, error: 'Name is required.' };
  if (name.length > 60) return { ok: false, error: 'Name must be at most 60 characters.' };
  if (CONTROL_CHARS.test(name) || /[<>]/.test(name)) return { ok: false, error: 'Name contains invalid characters.' };
  return { ok: true, value: name };
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export function validateEmail(raw) {
  if (typeof raw !== 'string') return { ok: false, error: 'Email is required.' };
  const email = raw.trim().toLowerCase();
  if (!email || email.length > 254 || !EMAIL_RE.test(email)) return { ok: false, error: 'Enter a valid email address.' };
  return { ok: true, value: email };
}

export function validatePassword(raw) {
  if (typeof raw !== 'string' || raw.length < 8) return { ok: false, error: 'Password must be at least 8 characters.' };
  if (raw.length > 200) return { ok: false, error: 'Password must be at most 200 characters.' };
  return { ok: true, value: raw };
}
