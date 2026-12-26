import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadConfig } from '../../server/config.js';
import { createMailer, smtpOptions } from '../../server/mail/index.js';
import { startSmtpSink } from '../helpers/smtp-sink.js';

// M4-T11: mail transports and their configuration (decision Q14: nodemailer,
// tested against a hand-written SMTP sink, no smtp-server dependency).

const base = { NODE_ENV: 'development', MONGODB_URI: 'mongodb://127.0.0.1:27017/x?replicaSet=rs0' };
const prod = { NODE_ENV: 'production', MONGODB_URI: 'mongodb://db:27017/x?replicaSet=rs0', APP_ORIGIN: 'https://ss.example.com' };
const load = (env) => loadConfig(env, { loadDotEnv: false });
const configError = (env) => {
  try {
    load(env);
  } catch (err) {
    return err.message;
  }
  return null;
};

/** Records every raw argument passed to the logger (before the logger's own scrubbing). */
function captureLogger() {
  const lines = [];
  const rec = (level) => (...args) => lines.push({ level, args });
  return { lines, logger: { info: rec('info'), warn: rec('warn'), error: rec('error') }, text: () => JSON.stringify(lines) };
}

describe('mail configuration (M4-T11)', () => {
  it('defaults to none, in development and production', () => {
    expect(load(base).mailTransport).toBe('none');
    expect(load(prod).mailTransport).toBe('none');
  });

  it('refuses dev-outbox in production, and allows it in development', () => {
    expect(configError({ ...prod, MAIL_TRANSPORT: 'dev-outbox' })).toMatch(/dev-outbox is for development only and is refused in production/);
    const dev = load({ ...base, MAIL_TRANSPORT: 'dev-outbox' });
    expect(dev.mailTransport).toBe('dev-outbox');
    expect(dev.mailFrom).toMatch(/@/);
  });

  it('rejects an unknown transport', () => {
    expect(configError({ ...base, MAIL_TRANSPORT: 'sendmail' })).toMatch(/MAIL_TRANSPORT must be one of: none, smtp, dev-outbox/);
  });

  it('smtp needs a valid smtp:// or smtps:// SMTP_URL and MAIL_FROM, and never echoes the URL', () => {
    expect(configError({ ...base, MAIL_TRANSPORT: 'smtp', MAIL_FROM: 'a@b.c' })).toMatch(/SMTP_URL is required/);
    const msg = configError({ ...base, MAIL_TRANSPORT: 'smtp', MAIL_FROM: 'a@b.c', SMTP_URL: 'http://user:hunter2secret@mail.example.com' });
    expect(msg).toMatch(/SMTP_URL is required/);
    expect(msg).not.toContain('hunter2secret');
    expect(configError({ ...base, MAIL_TRANSPORT: 'smtp', SMTP_URL: 'smtp://mail.example.com:587' })).toMatch(/MAIL_FROM is required/);
    expect(configError({ ...base, MAIL_TRANSPORT: 'smtp', SMTP_URL: 'smtp://h:587', MAIL_FROM: 'x@y.z\r\nBcc: evil@x.y' })).toMatch(/MAIL_FROM must be one email address/);
    const ok = load({ ...prod, MAIL_TRANSPORT: 'smtp', SMTP_URL: 'smtps://u:p@mail.example.com:465', MAIL_FROM: 'SyncSpace <no-reply@example.com>' });
    expect(ok.mailTransport).toBe('smtp');
  });

  it('requires STARTTLS for plain smtp:// to another host in production only', () => {
    expect(smtpOptions('smtp://mail.example.com:587', { production: true }).requireTLS).toBe(true);
    expect(smtpOptions('smtp://127.0.0.1:2525', { production: true }).requireTLS).toBe(false);
    expect(smtpOptions('smtp://localhost:2525', { production: true }).requireTLS).toBe(false);
    expect(smtpOptions('smtps://mail.example.com:465', { production: true }).requireTLS).toBe(false);
    expect(smtpOptions('smtp://mail.example.com:587', { production: false }).requireTLS).toBe(false);
    expect(smtpOptions('smtp://mail.example.com:587', { production: true }).logger).toBe(false);
  });
});

const SECRET_LINK = `https://ss.example.com/verify-email#token=${'Ab9_-'.repeat(8)}xyz`;
const message = { to: 'bob@example.com', subject: 'Verify your email address for SyncSpace', text: `Hi Bob,\n\nOpen this link:\n\n${SECRET_LINK}\n\nThanks é 🚀\n` };

describe('mail transports (M4-T11)', () => {
  let sink;
  let dir;
  beforeAll(async () => {
    sink = await startSmtpSink();
    dir = await mkdtemp(path.join(tmpdir(), 'ss-outbox-'));
  });
  afterAll(async () => {
    await sink?.close();
    await rm(dir, { recursive: true, force: true });
  });

  it('none: not available, and send refuses with mail_unavailable', async () => {
    const mailer = createMailer({ config: { mailTransport: 'none' }, logger: captureLogger().logger });
    expect(mailer.available).toBe(false);
    await expect(mailer.send(message)).rejects.toMatchObject({ status: 503, code: 'mail_unavailable' });
  });

  it('smtp: delivers through nodemailer to an SMTP server; the text arrives exactly; nothing secret is logged', async () => {
    const log = captureLogger();
    const mailer = createMailer({ config: { mailTransport: 'smtp', smtpUrl: sink.url, mailFrom: 'SyncSpace <no-reply@example.test>', production: true }, logger: log.logger });
    expect(mailer.available).toBe(true);
    await mailer.send(message);
    mailer.close();
    const got = sink.messages.at(-1);
    expect(got.to).toEqual(['bob@example.com']);
    expect(got.from).toBe('no-reply@example.test');
    expect(got.subject).toBe(message.subject);
    expect(got.text.trimEnd()).toBe(message.text.trimEnd());
    expect(log.lines.map((l) => l.args[0])).toEqual(['mail.sent']);
    for (const secret of ['bob@example.com', 'token=', SECRET_LINK, message.subject]) expect(log.text()).not.toContain(secret);
  });

  it('smtp: a refused message becomes mail_failed; only the SMTP code is logged', async () => {
    const log = captureLogger();
    const mailer = createMailer({ config: { mailTransport: 'smtp', smtpUrl: sink.url, mailFrom: 'no-reply@example.test', production: false }, logger: log.logger });
    sink.failNext = 550;
    const before = sink.messages.length;
    await expect(mailer.send(message)).rejects.toMatchObject({ status: 503, code: 'mail_failed' });
    mailer.close();
    expect(sink.messages.length).toBe(before);
    expect(log.lines.map((l) => l.args[0])).toEqual(['mail.send_failed']);
    expect(log.lines[0].args[2].responseCode).toBe(550);
    expect(log.text()).not.toContain('bob@example.com');
    expect(log.text()).not.toContain('token=');
  });

  it('dev-outbox: writes the message to a file; the log names only the file', async () => {
    const log = captureLogger();
    const mailer = createMailer({ config: { mailTransport: 'dev-outbox', devOutboxDir: dir, mailFrom: 'SyncSpace <no-reply@localhost>' }, logger: log.logger });
    await mailer.send(message);
    const files = await readdir(dir);
    expect(files).toHaveLength(1);
    const content = await readFile(path.join(dir, files[0]), 'utf8');
    expect(content).toContain('To: bob@example.com');
    expect(content).toContain(SECRET_LINK);
    expect(log.lines.map((l) => l.args[0])).toEqual(['mail.sent']);
    expect(log.lines[0].args[2].file).toBe(files[0]);
    for (const secret of ['bob@example.com', 'token=', SECRET_LINK]) expect(log.text()).not.toContain(secret);
  });
});
