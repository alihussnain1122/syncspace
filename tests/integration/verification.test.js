import { ObjectId } from 'mongodb';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createWorkspace, ORIGIN, registerUser, request, startMongo, startServer } from '../helpers/harness.js';
import { linkIn, startSmtpSink } from '../helpers/smtp-sink.js';

// M4-T10 (with T11's SMTP transport): email verification by a mailed link
// (architecture §5.4 method A). The server sends through nodemailer to a
// hand-written SMTP sink; the test reads the link from the delivered message.

let mongod;
let sink;
let server;
const logged = [];
const rec = (level) => (...args) => logged.push({ level, args });
const logger = { info: rec('info'), warn: rec('warn'), error: rec('error'), log: rec('log') };

beforeAll(async () => {
  mongod = await startMongo();
  sink = await startSmtpSink();
  server = await startServer(mongod.getUri(), {
    dbName: 'verification-test',
    logger,
    // The per-address limit is tested separately below.
    configOverrides: { mailTransport: 'smtp', smtpUrl: sink.url, mailFrom: 'SyncSpace <no-reply@example.test>', verifyRequestRateLimit: 1000 },
  });
});

afterAll(async () => {
  await server?.stop();
  await sink?.close();
  await mongod?.stop();
});

const me = async (u) => (await request(server.baseUrl, '/api/auth/me', { cookie: u.cookie })).json;
const requestLink = (u) => request(server.baseUrl, '/api/auth/verify-email/request', { method: 'POST', cookie: u.cookie, body: {} });
const confirm = (u, token) => request(server.baseUrl, '/api/auth/verify-email/confirm', { method: 'POST', cookie: u.cookie, body: { token } });
const auditCount = (u) => server.db.auditEvents.countDocuments({ type: 'email_verified', email: u.email });

/** Asks for a link and returns the token from the delivered message. */
async function mailedToken(u) {
  const before = sink.messages.length;
  const res = await requestLink(u);
  expect(res.status).toBe(202);
  expect(res.json).toEqual({ sent: true });
  expect(sink.messages.length).toBe(before + 1);
  const msg = sink.messages.at(-1);
  expect(msg.to).toEqual([u.email]);
  const link = linkIn(msg);
  expect(link.startsWith(`${ORIGIN}/verify-email#token=`)).toBe(true);
  return new URL(link).hash.slice('#token='.length);
}

describe('email verification by mail (M4-T10)', () => {
  it('accounts start unverified, and an unverified account still signs in and uses its memberships (Phase 1 behavior)', async () => {
    const u = await registerUser(server.baseUrl, 'Fresh');
    const body = await me(u);
    expect(body.user.emailVerified).toBe(false);
    expect(body.mail).toEqual({ available: true });
    const login = await request(server.baseUrl, '/api/auth/login', { method: 'POST', body: { email: u.email, password: 'correct horse battery' } });
    expect(login.status).toBe(200);
    expect(login.json.user.emailVerified).toBe(false);
    const ws = await createWorkspace(server.baseUrl, u, 'Unverified is fine');
    expect((await request(server.baseUrl, `/api/workspaces/${ws.id}`, { cookie: u.cookie })).status).toBe(200);
    // A membership that existed before verification was required (as after the Phase 2 upgrade).
    const other = await registerUser(server.baseUrl, 'OtherOwner');
    const theirs = await createWorkspace(server.baseUrl, other, 'Phase 1 shared');
    await server.db.memberships.insertOne({ workspaceId: new ObjectId(theirs.id), userId: new ObjectId(u.id), role: 'editor', createdAt: new Date() });
    expect((await request(server.baseUrl, `/api/workspaces/${theirs.id}/files`, { method: 'POST', cookie: u.cookie, body: { name: 'mine.js', type: 'file', parentId: null } })).status).toBe(201);
  });

  it('a mailed link verifies the signed-in account once, with exactly one audit record and no token stored or recorded', async () => {
    const u = await registerUser(server.baseUrl, 'Mailed');
    const token = await mailedToken(u);
    const record = await server.db.emailVerifications.findOne({ email: u.email });
    expect(record.tokenHash).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.stringify(record)).not.toContain(token);
    expect(record.expiresAt - record.createdAt).toBe(24 * 60 * 60 * 1000);

    const res = await confirm(u, token);
    expect(res.status).toBe(200);
    expect(res.json.user.emailVerified).toBe(true);
    expect((await me(u)).user.emailVerified).toBe(true);

    const user = await server.db.users.findOne({ email: u.email });
    expect(user.emailVerifiedAt).toBeInstanceOf(Date);
    expect(user.emailVerifiedMethod).toBe('mail');
    const audits = await server.db.auditEvents.find({ userId: user._id }).toArray();
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({ type: 'email_verified', email: u.email, method: 'mail', actor: 'self' });
    expect(audits[0].verificationId.equals(record._id)).toBe(true);
    const auditJson = JSON.stringify(audits[0]);
    expect(auditJson).not.toContain(token);
    expect(auditJson).not.toContain(record.tokenHash);
    expect(Object.keys(audits[0]).sort()).toEqual(['_id', 'actor', 'createdAt', 'email', 'method', 'type', 'userId', 'verificationId']);

    // Single use; and a verified account gets no more mail.
    const again = await confirm(u, token);
    expect(again.status).toBe(400);
    expect(again.json.error.code).toBe('invalid_verification_link');
    const before = sink.messages.length;
    const more = await requestLink(u);
    expect(more.status).toBe(200);
    expect(more.json).toEqual({ alreadyVerified: true });
    expect(sink.messages.length).toBe(before);
    expect(await auditCount(u)).toBe(1);
  });

  it('only the account the link was sent to can use it; another account does not use it up', async () => {
    const carol = await registerUser(server.baseUrl, 'Carol');
    const dave = await registerUser(server.baseUrl, 'Dave');
    const token = await mailedToken(carol);
    const stolen = await confirm(dave, token);
    expect(stolen.status).toBe(400);
    expect(stolen.json.error.code).toBe('invalid_verification_link');
    expect((await me(dave)).user.emailVerified).toBe(false);
    expect((await server.db.emailVerifications.findOne({ email: carol.email })).usedAt).toBeNull();
    expect((await confirm(carol, token)).status).toBe(200);
    expect(await auditCount(dave)).toBe(0);
  });

  it('expired, superseded, malformed and unknown links fail with one uniform error; signed-out requests get 401', async () => {
    const u = await registerUser(server.baseUrl, 'Edge');
    const expired = await mailedToken(u);
    await server.db.emailVerifications.updateOne({ email: u.email, usedAt: null, revokedAt: null }, { $set: { expiresAt: new Date(Date.now() - 1000) } });
    const r1 = await confirm(u, expired);
    expect(r1.status).toBe(400);

    const older = await mailedToken(u);
    const newer = await mailedToken(u);
    const r2 = await confirm(u, older);
    expect(r2.status).toBe(400);
    for (const bad of ['', 'short', 'x'.repeat(43), `${newer.slice(0, 42)}!`, 42, null]) {
      const r = await confirm(u, bad);
      expect(r.status).toBe(400);
      expect(r.json.error).toEqual(r2.json.error);
    }
    expect(r1.json.error).toEqual(r2.json.error);
    expect((await request(server.baseUrl, '/api/auth/verify-email/confirm', { method: 'POST', body: { token: newer } })).status).toBe(401);
    expect((await request(server.baseUrl, '/api/auth/verify-email/request', { method: 'POST', body: {} })).status).toBe(401);
    expect((await confirm(u, newer)).status).toBe(200);
    expect(await auditCount(u)).toBe(1);
  });

  it('two concurrent confirmations of one link: one succeeds, one audit record', async () => {
    const u = await registerUser(server.baseUrl, 'Race');
    const token = await mailedToken(u);
    const statuses = (await Promise.all([confirm(u, token), confirm(u, token), confirm(u, token)])).map((r) => r.status).sort();
    expect(statuses).toEqual([200, 400, 400]);
    expect(await auditCount(u)).toBe(1);
  });

  it('limits each account to 5 emails an hour', async () => {
    const u = await registerUser(server.baseUrl, 'Throttle');
    for (let i = 0; i < 5; i++) expect((await requestLink(u)).status).toBe(202);
    const sixth = await requestLink(u);
    expect(sixth.status).toBe(429);
    expect(sixth.json.error.code).toBe('rate_limited');
  });

  it('a refused message gives mail_failed and leaves no usable link', async () => {
    const u = await registerUser(server.baseUrl, 'Bounce');
    sink.failNext = 550;
    const res = await requestLink(u);
    expect(res.status).toBe(503);
    expect(res.json.error.code).toBe('mail_failed');
    const records = await server.db.emailVerifications.find({ email: u.email }).toArray();
    expect(records).toHaveLength(1);
    expect(records[0].revokedAt).toBeInstanceOf(Date);
  });

  it('never logs a token, a verification link or an email address', async () => {
    const tokens = (await server.db.emailVerifications.find({}).toArray()).length;
    expect(tokens).toBeGreaterThan(5);
    const text = JSON.stringify(logged);
    expect(text).not.toMatch(/token=/);
    expect(text).not.toMatch(/[A-Za-z0-9._%+-]+@example\.test/);
    for (const m of sink.messages) {
      const token = new URL(linkIn(m)).hash.slice('#token='.length);
      expect(text).not.toContain(token);
    }
    const audits = logged.filter((l) => l.args[0] === 'audit.email_verified');
    expect(audits.length).toBe(await server.db.auditEvents.countDocuments({}));
    expect(audits[0].args[2]).toMatchObject({ method: 'mail', actor: 'self' });
  });
});

describe('without a mail transport', () => {
  let plain;
  beforeAll(async () => {
    plain = await startServer(mongod.getUri(), { dbName: 'verification-none-test' });
  });
  afterAll(async () => {
    await plain?.stop();
  });

  it('reports mail unavailable and refuses to send, with the administrator explanation', async () => {
    const u = await registerUser(plain.baseUrl, 'NoMail');
    expect((await request(plain.baseUrl, '/api/auth/me', { cookie: u.cookie })).json.mail).toEqual({ available: false });
    const res = await request(plain.baseUrl, '/api/auth/verify-email/request', { method: 'POST', cookie: u.cookie, body: {} });
    expect(res.status).toBe(503);
    expect(res.json.error.code).toBe('mail_unavailable');
    expect(res.json.error.message).toMatch(/ask an administrator to verify your address/i);
    expect(await plain.db.emailVerifications.countDocuments({})).toBe(0);
  });
});

describe('per-address rate limit', () => {
  let limited;
  beforeAll(async () => {
    limited = await startServer(mongod.getUri(), {
      dbName: 'verification-limit-test',
      configOverrides: { mailTransport: 'smtp', smtpUrl: sink.url, mailFrom: 'no-reply@example.test', verifyRequestRateLimit: 2, verifyConfirmRateLimit: 2 },
    });
  });
  afterAll(async () => {
    await limited?.stop();
  });

  it('limits verification requests and confirmations per client address', async () => {
    const users = [await registerUser(limited.baseUrl, 'L1'), await registerUser(limited.baseUrl, 'L2'), await registerUser(limited.baseUrl, 'L3')];
    const req = (u) => request(limited.baseUrl, '/api/auth/verify-email/request', { method: 'POST', cookie: u.cookie, body: {} });
    expect((await req(users[0])).status).toBe(202);
    expect((await req(users[1])).status).toBe(202);
    expect((await req(users[2])).status).toBe(429);
    const conf = (u) => request(limited.baseUrl, '/api/auth/verify-email/confirm', { method: 'POST', cookie: u.cookie, body: { token: 'x'.repeat(43) } });
    expect((await conf(users[0])).status).toBe(400);
    expect((await conf(users[0])).status).toBe(400);
    expect((await conf(users[0])).status).toBe(429);
  });
});
