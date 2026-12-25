// Structured JSON logger (Phase 2 D2-3). One JSON object per line on stdout:
//   { time, level, msg, event?, ...context, ...fields }
//
// Call forms (both work through the optional `logger.x?.()` interface that
// server modules and the test harness already use):
//   logger.warn('db.unreachable', 'MongoDB unreachable', { attempt })  // event, message, fields
//   logger.error('Something failed', err)                              // console-style: message, Error or fields
//
// `time`, `level`, `msg` and `event` are logger-controlled: fields and child
// context can never set them (colliding keys are renamed with a `_` prefix).
// Redaction runs on the final assembled record (context + fields) and is
// key-based (cookies, tokens, passwords, sessions, document text, awareness,
// Yjs updates, emails), plus value-based masking of credentials in URIs and of
// email addresses in every string, including error messages and stacks.
// Errors keep only name, message, code and stack (no cause, no extra
// properties). Logging never throws.

export const LOG_LEVELS = ['debug', 'info', 'warn', 'error'];
const SEVERITY = { debug: 10, info: 20, warn: 30, error: 40 };
const CONTROLLED = new Set(['time', 'level', 'msg', 'event']);
const EVENT_NAME = /^[a-z][a-z0-9_]*(\.[a-z0-9_]+)+$/;

// Keys are compared lower-cased with everything but letters and digits removed,
// so `Set-Cookie`, `x_csrf_token` and `passwordHash` all match.
const SECRET_PARTS = ['password', 'passwd', 'secret', 'token', 'cookie', 'authorization', 'credential', 'apikey', 'privatekey', 'session', 'awareness', 'email'];
const SECRET_KEYS = new Set(['auth', 'text', 'content', 'contents', 'body', 'update', 'updates', 'doc', 'document', 'state', 'states']);

const MAX_DEPTH = 6;
const MAX_KEYS = 50;
const MAX_ARRAY = 20;
const MAX_STRING = 2000;
export const REDACTED = '[REDACTED]';

export function isSensitiveKey(key) {
  const k = String(key).toLowerCase().replace(/[^a-z0-9]/g, '');
  return SECRET_KEYS.has(k) || SECRET_PARTS.some((part) => k.includes(part));
}

/** Masks `scheme://user:pass@` credentials and email addresses in a string. */
export function scrubString(value) {
  // Truncate first so the regexes run on bounded input, and drop the token cut
  // at the boundary so a half credential ("user:pa") can never slip through.
  const truncated = value.length > MAX_STRING;
  const s = truncated ? value.slice(0, MAX_STRING).replace(/\S*$/, '') : value;
  const scrubbed = s
    .replace(/([a-z][a-z0-9+.-]*:\/\/)[^\s/@]*@/gi, '$1[REDACTED]@')
    .replace(/[A-Za-z0-9._%+-]+@([A-Za-z0-9-]+\.)+[A-Za-z]{2,}/g, '[EMAIL]');
  return truncated ? `${scrubbed}...[truncated ${value.length - s.length} chars]` : scrubbed;
}

function sanitize(value, depth, ancestors) {
  if (value === null || value === undefined) return value;
  switch (typeof value) {
    case 'string':
      return scrubString(value);
    case 'number':
      return Number.isFinite(value) ? value : String(value);
    case 'boolean':
      return value;
    case 'bigint':
      return value.toString();
    case 'function':
      return '[Function]';
    case 'symbol':
      return '[Symbol]';
  }
  if (ancestors.has(value)) return '[Circular]';
  if (depth >= MAX_DEPTH) return '[Truncated]';
  try {
    if (value instanceof Date) return Number.isNaN(value.getTime()) ? 'Invalid Date' : value.toISOString();
    if (ArrayBuffer.isView(value) || value instanceof ArrayBuffer) return `[binary ${value.byteLength} bytes]`;
    if (value?._bsontype === 'ObjectId' && typeof value.toHexString === 'function') return value.toHexString();
    if (value instanceof Map || value instanceof Set) return `[${value instanceof Map ? 'Map' : 'Set'} size=${value.size}]`;
    ancestors.add(value);
    try {
      if (value instanceof Error) {
        // Allow-list only (architecture §5): driver errors can carry the rejected
        // document or command, and `cause` can hold arbitrary data, so neither is kept.
        const out = { name: value.name, message: value.message };
        if (typeof value.code === 'string' || typeof value.code === 'number') out.code = value.code;
        if (value.stack) out.stack = value.stack;
        return sanitizeEntries(out, depth, ancestors);
      }
      if (Array.isArray(value)) {
        const items = value.slice(0, MAX_ARRAY).map((v) => sanitize(v, depth + 1, ancestors));
        if (value.length > MAX_ARRAY) items.push(`[${value.length - MAX_ARRAY} more items]`);
        return items;
      }
      return sanitizeEntries(value, depth, ancestors);
    } finally {
      ancestors.delete(value);
    }
  } catch {
    return '[Unserializable]';
  }
}

function sanitizeEntries(obj, depth, ancestors) {
  const out = {};
  const keys = Object.keys(obj);
  for (const key of keys.slice(0, MAX_KEYS)) {
    if (isSensitiveKey(key)) {
      out[key] = REDACTED;
      continue;
    }
    let v;
    try {
      v = obj[key];
    } catch {
      v = '[Unserializable]';
    }
    if (v !== undefined) out[key] = sanitize(v, depth + 1, ancestors);
  }
  if (keys.length > MAX_KEYS) out._truncatedKeys = keys.length - MAX_KEYS;
  return out;
}

function addFields(record, fields) {
  if (!fields) return;
  for (const key of Object.keys(fields)) {
    const target = CONTROLLED.has(key) ? `_${key}` : key;
    record[target] = fields[key];
  }
}

function toFields(extra) {
  if (extra === undefined || extra === null) return undefined;
  if (extra instanceof Error) return { err: extra };
  if (typeof extra === 'object') return extra;
  return { detail: extra };
}

/**
 * @param {object} [opts]
 * @param {'debug'|'info'|'warn'|'error'} [opts.level='info'] minimum level written
 * @param {{ write(line: string): unknown }} [opts.stream=process.stdout]
 * @param {object} [opts.bindings] context added to every record (e.g. { room })
 * @param {() => Date} [opts.now]
 */
export function createLogger({ level = 'info', stream = process.stdout, bindings = {}, now = () => new Date() } = {}) {
  const min = SEVERITY[level] ?? SEVERITY.info;

  function write(lvl, args) {
    if (SEVERITY[lvl] < min) return;
    let line;
    try {
      let event;
      let msg;
      let extra;
      if (typeof args[0] === 'string' && typeof args[1] === 'string') [event, msg, extra] = args;
      else [msg, extra] = args;
      const record = { time: now().toISOString(), level: lvl, msg: typeof msg === 'string' ? msg : String(msg ?? '') };
      if (event !== undefined) record.event = EVENT_NAME.test(event) ? event : 'log.invalid_event_name';
      addFields(record, bindings);
      addFields(record, toFields(extra));
      line = JSON.stringify(sanitize(record, -1, new WeakSet()));
    } catch {
      // Built only from literals, so it is always valid JSON.
      line = JSON.stringify({ time: new Date().toISOString(), level: lvl, msg: 'log record could not be serialized', event: 'log.serialization_failed' });
    }
    try {
      stream.write(`${line}\n`);
    } catch {
      /* a broken log stream must not take the server down */
    }
  }

  return {
    level: Object.keys(SEVERITY).find((k) => SEVERITY[k] === min),
    debug: (...args) => write('debug', args),
    info: (...args) => write('info', args),
    log: (...args) => write('info', args),
    warn: (...args) => write('warn', args),
    error: (...args) => write('error', args),
    child: (more) => createLogger({ level, stream, bindings: { ...bindings, ...more }, now }),
  };
}

/** Default for modules constructed without an injected logger. */
export const defaultLogger = createLogger();
