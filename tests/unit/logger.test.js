import { describe, expect, it } from 'vitest';
import { createLogger, REDACTED, scrubString } from '../../server/lib/logger.js';

// M1-T2 acceptance: a cookie, token, password, document text or awareness
// payload passed in log fields never appears in the output.

const SECRETS = {
  cookie: 'ss_session=COOKIE-SECRET-1',
  token: 'TOKEN-SECRET-2',
  password: 'PASSWORD-SECRET-3',
  text: 'DOCUMENT-TEXT-SECRET-4',
  awareness: 'AWARENESS-SECRET-5',
};

function capture(opts = {}) {
  const lines = [];
  const logger = createLogger({ stream: { write: (l) => lines.push(l) }, now: () => new Date('2026-01-02T03:04:05.000Z'), ...opts });
  const records = () => lines.map((l) => JSON.parse(l));
  return { logger, lines, records, output: () => lines.join('') };
}

function expectNoSecrets(output) {
  for (const secret of Object.values(SECRETS)) expect(output).not.toContain(secret);
}

describe('logger record format', () => {
  it('writes one JSON object per line with time, level, msg and event', () => {
    const { logger, lines, records } = capture();
    logger.warn('db.unreachable', 'MongoDB unreachable', { attempt: 2 });
    expect(lines).toHaveLength(1);
    expect(lines[0].endsWith('\n')).toBe(true);
    expect(lines[0].trimEnd()).not.toContain('\n');
    expect(records()[0]).toEqual({ time: '2026-01-02T03:04:05.000Z', level: 'warn', msg: 'MongoDB unreachable', event: 'db.unreachable', attempt: 2 });
  });

  it('accepts the console-style (message, error) form used by the existing interface', () => {
    const { logger, records } = capture();
    const err = new Error('boom');
    logger.error('Something failed', err);
    const [r] = records();
    expect(r).toMatchObject({ level: 'error', msg: 'Something failed', err: { name: 'Error', message: 'boom' } });
    expect(r.err.stack).toContain('boom');
    expect(r.event).toBeUndefined();
  });

  it('filters by level; log is an alias for info', () => {
    const { logger, records } = capture({ level: 'warn' });
    logger.debug('a.b', 'debug');
    logger.info('a.b', 'info');
    logger.log('a.b', 'log');
    logger.warn('a.b', 'warn');
    logger.error('a.b', 'error');
    expect(records().map((r) => r.level)).toEqual(['warn', 'error']);
    const all = capture({ level: 'debug' });
    all.logger.log('a.b', 'via log');
    expect(all.records()[0].level).toBe('info');
  });

  it('adds child context to every record, and call fields win over context', () => {
    const { logger, records } = capture();
    const child = logger.child({ reqId: 'r-1', room: 'file:abc' }).child({ userId: 'u-1' });
    child.info('x.y', 'hello', { room: 'file:def' });
    expect(records()[0]).toMatchObject({ reqId: 'r-1', userId: 'u-1', room: 'file:def', event: 'x.y' });
  });

  it('never lets fields or context overwrite time, level, msg or event', () => {
    const { logger, records } = capture();
    logger.child({ level: 'debug', event: 'spoofed.context' }).error('real.event', 'real message', {
      time: 'spoofed-time',
      level: 'info',
      msg: 'spoofed message',
      event: 'spoofed.event',
    });
    const [r] = records();
    expect(r).toMatchObject({ time: '2026-01-02T03:04:05.000Z', level: 'error', msg: 'real message', event: 'real.event' });
    expect(r).toMatchObject({ _time: 'spoofed-time', _level: 'info', _msg: 'spoofed message', _event: 'spoofed.event' });
  });

  it('rejects malformed event names instead of writing them', () => {
    const { logger, records } = capture();
    logger.info('Not An Event\nforged line', 'message');
    expect(records()[0].event).toBe('log.invalid_event_name');
  });

  it('serializes ObjectIds, dates, binary data, maps and bigints safely', async () => {
    const { ObjectId } = await import('mongodb');
    const { logger, records } = capture();
    const id = new ObjectId();
    logger.info('a.b', 'm', { fileId: id, at: new Date('2026-01-01T00:00:00Z'), blob: Buffer.from('abc'), m: new Map([[1, 2]]), n: 10n, f: () => 1 });
    expect(records()[0]).toMatchObject({ fileId: id.toHexString(), at: '2026-01-01T00:00:00.000Z', blob: '[binary 3 bytes]', m: '[Map size=1]', n: '10', f: '[Function]' });
  });
});

describe('logger redaction (M1-T2 acceptance)', () => {
  it('never writes a cookie, token, password, document text or awareness payload passed as fields', () => {
    const { logger, output, records } = capture();
    logger.error('t.test', 'flat', { ...SECRETS });
    logger.error('t.test', 'nested', {
      req: { headers: { Cookie: SECRETS.cookie, 'Set-Cookie': [SECRETS.cookie], Authorization: `Bearer ${SECRETS.token}`, 'x-csrf-token': SECRETS.token } },
      user: { passwordHash: SECRETS.password, newPassword: SECRETS.password },
      invitation: { inviteToken: SECRETS.token, verification_token: SECRETS.token, sessionId: SECRETS.token },
      doc: SECRETS.text,
      file: { content: SECRETS.text, update: SECRETS.text },
      peers: [{ awarenessState: SECRETS.awareness }, { awareness: { cursor: SECRETS.awareness } }],
      body: { password: SECRETS.password },
    });
    expectNoSecrets(output());
    const [flat] = records();
    expect(flat).toMatchObject({ cookie: REDACTED, token: REDACTED, password: REDACTED, text: REDACTED, awareness: REDACTED });
  });

  it('redacts the final record, including child context and console-style fields', () => {
    const { logger, output } = capture();
    logger.child({ session: SECRETS.cookie, ctx: { token: SECRETS.token } }).warn('Legacy message', { password: SECRETS.password, text: SECRETS.text, awareness: SECRETS.awareness });
    expectNoSecrets(output());
  });

  it('redacts keys regardless of case and separators', () => {
    const { logger, output } = capture();
    logger.info('t.test', 'm', { PASSWORD: SECRETS.password, Access_Token: SECRETS.token, 'API-KEY': SECRETS.token, ClientSecret: SECRETS.token, userEmail: 'person@example.com' });
    expectNoSecrets(output());
    expect(output()).not.toContain('person@example.com');
  });

  it('keeps only name, message, code and stack from errors', () => {
    const { logger, records, output } = capture();
    const err = new Error('Document failed validation');
    err.code = 121;
    err.errInfo = { details: { failingDocument: { text: 'x', name: SECRETS.text } } };
    err.command = { insert: 'files', documents: [{ name: SECRETS.text }] };
    logger.error('api.unhandled_error', 'Unhandled API error', { err });
    expectNoSecrets(output());
    const r = records()[0];
    expect(Object.keys(r.err).sort()).toEqual(['code', 'message', 'name', 'stack']);
    expect(r.err.code).toBe(121);
  });

  it('never serializes an error cause, whether a sensitive object or a nested error', () => {
    const { logger, records, output } = capture();
    const sensitiveDoc = {
      name: 'DOC-NAME-SECRET-8',
      content: SECRETS.text,
      owner: { label: 'OWNER-SECRET-9' },
      note: 'CAUSE-FREE-TEXT-SECRET-10',
    };
    const plain = new Error('outer', { cause: sensitiveDoc });
    const nested = new Error('outer nested', { cause: Object.assign(new Error('INNER-MESSAGE-SECRET-11'), { doc: sensitiveDoc }) });
    logger.error('t.test', 'plain cause', { err: plain });
    logger.error('Console-style nested cause', nested);
    logger.error('t.test', 'cause inside context', { wrapper: { err: plain } });
    const out = output();
    expectNoSecrets(out);
    for (const secret of ['DOC-NAME-SECRET-8', 'OWNER-SECRET-9', 'CAUSE-FREE-TEXT-SECRET-10', 'INNER-MESSAGE-SECRET-11']) expect(out).not.toContain(secret);
    expect(out).not.toContain('"cause"');
    const [a, b, c] = records();
    expect(Object.keys(a.err).sort()).toEqual(['message', 'name', 'stack']);
    expect(Object.keys(b.err).sort()).toEqual(['message', 'name', 'stack']);
    expect(Object.keys(c.wrapper.err).sort()).toEqual(['message', 'name', 'stack']);
  });

  it('masks URI credentials and email addresses in messages, error messages and stacks', () => {
    const { logger, output } = capture();
    const uri = 'mongodb://admin:URI-PASSWORD-6@db.internal:27017/syncspace';
    const err = new Error(`connect failed for ${uri}; E11000 dup key: { email: "someone@example.com" }`);
    logger.error(`Failed to reach ${uri}`, err);
    logger.error('db.failed', 'failed', { detail: `see ${uri}`, list: [uri] });
    const out = output();
    expect(out).not.toContain('URI-PASSWORD-6');
    expect(out).not.toContain('admin:');
    expect(out).not.toContain('someone@example.com');
    expect(out).toContain('mongodb://[REDACTED]@db.internal:27017/syncspace');
  });

  it('cannot leak half a credential when a long string is truncated', () => {
    const prefix = 'x'.repeat(1990);
    const s = scrubString(`${prefix} mongodb://user:LONG-SECRET-7@host/db ${'y'.repeat(5000)}`);
    expect(s).not.toContain('LONG-SECRET');
    expect(s).not.toContain('user:');
    expect(s.length).toBeLessThan(2100);
    expect(s).toMatch(/\[truncated \d+ chars\]$/);
  });
});

describe('logger robustness', () => {
  it('handles circular references', () => {
    const { logger, records } = capture();
    const a = { name: 'a' };
    a.self = a;
    a.list = [a];
    logger.info('t.test', 'circular', { a });
    expect(records()[0].a).toEqual({ name: 'a', self: '[Circular]', list: ['[Circular]'] });
  });

  it('survives throwing getters, hostile proxies, deep nesting and huge arrays', () => {
    const { logger, records } = capture();
    const getter = Object.defineProperty({}, 'boom', {
      enumerable: true,
      get() {
        throw new Error('getter');
      },
    });
    const proxy = new Proxy({}, {
      ownKeys() {
        throw new Error('ownKeys');
      },
    });
    let deep = { leaf: true };
    for (let i = 0; i < 20; i += 1) deep = { deep };
    expect(() => logger.info('t.test', 'odd', { getter, proxy, deep, big: Array.from({ length: 1000 }, (_, i) => i) })).not.toThrow();
    const r = records()[0];
    expect(r.getter).toEqual({ boom: '[Unserializable]' });
    expect(r.proxy).toBe('[Unserializable]');
    expect(JSON.stringify(r.deep)).toContain('[Truncated]');
    expect(r.big).toHaveLength(21);
  });

  it('writes a valid JSON fallback record when the message itself cannot be serialized', () => {
    const { logger, lines, records } = capture();
    const hostile = {
      toString() {
        throw new Error('no');
      },
    };
    expect(() => logger.error(hostile)).not.toThrow();
    expect(lines).toHaveLength(1);
    expect(records()[0]).toMatchObject({ level: 'error', event: 'log.serialization_failed' });
  });

  it('does not throw when the output stream fails', () => {
    const logger = createLogger({
      stream: {
        write() {
          throw new Error('EPIPE');
        },
      },
    });
    expect(() => logger.error('t.test', 'message')).not.toThrow();
  });

  it('stays compatible with optional-chained calls on partial loggers (test harness quietLogger)', () => {
    const quietLogger = { warn() {}, error() {}, log() {} };
    expect(() => {
      quietLogger.info?.('db.connected', 'Connected to MongoDB');
      quietLogger.warn?.('db.unreachable', 'MongoDB unreachable');
      quietLogger.error?.('collab.load_failed', 'Failed to load room', { err: new Error('x') });
    }).not.toThrow();
  });
});
