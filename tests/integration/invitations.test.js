import { readFile } from 'node:fs/promises';
import { ObjectId } from 'mongodb';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createWorkspace, ORIGIN, registerUser, request, startMongo, startServer, verifyEmail } from '../helpers/harness.js';
import { linkIn, startSmtpSink } from '../helpers/smtp-sink.js';
import { m004M4Indexes } from '../../server/migrations/m004-m4-indexes.js';

// M4-T5 (invitation lifecycle), M4-T6 (registration through an invitation) and
// M4-T13 (no mail): architecture §5.3, decisions Q8/Q13.
//
// Every successful acceptance must go through grantMembership (Q13). The module
// is wrapped (not replaced) so the real function runs and each call is counted.
const grantCalls = vi.hoisted(() => []);
vi.mock('../../server/services/workspaces.js', async (importOriginal) => {
  const mod = await importOriginal();
  return {
    ...mod,
    grantMembership: async (db, args) => {
      grantCalls.push({ workspaceId: String(args.workspaceId), userId: String(args.userId), role: args.role, inTransaction: Boolean(args.session) });
      return mod.grantMembership(db, args);
    },
  };
});

const PASSWORD = 'correct horse battery';
const HIGH_LIMITS = { inviteManageRateLimit: 1000, invitePreviewRateLimit: 1000, inviteAcceptRateLimit: 1000, authRateLimit: 1000 };

let mongod;
let sink;
let server; // registration open, SMTP mail
let closed; // registration closed, SMTP mail
let nomail; // registration closed, MAIL_TRANSPORT=none
const logged = [];
const rec = (level) => (...args) => logged.push({ level, args });
const logger = { info: rec('info'), warn: rec('warn'), error: rec('error'), log: rec('log') };

beforeAll(async () => {
  mongod = await startMongo();
  sink = await startSmtpSink();
  const smtp = { mailTransport: 'smtp', smtpUrl: sink.url, mailFrom: 'SyncSpace <no-reply@example.test>' };
  server = await startServer(mongod.getUri(), { dbName: 'invitations-test', logger, configOverrides: { ...smtp, ...HIGH_LIMITS } });
  closed = await startServer(mongod.getUri(), { dbName: 'invitations-closed', logger, configOverrides: { ...smtp, ...HIGH_LIMITS, allowRegistration: false } });
  nomail = await startServer(mongod.getUri(), { dbName: 'invitations-nomail', logger, configOverrides: { ...HIGH_LIMITS, allowRegistration: false } });
  // The server runs migrations before it listens (server.js); the harness does not, so M-004's
  // invitation indexes (one pending invitation per address, unique token hash) are built here.
  for (const srv of [server, closed, nomail]) await m004M4Indexes.up(srv.db, {});
}, 120_000);

afterAll(async () => {
  await server?.stop();
  await closed?.stop();
  await nomail?.stop();
  await sink?.close();
  await mongod?.stop();
});

let n = 0;
const fresh = (prefix) => `${prefix}${++n}-${Date.now()}@example.test`;
const call = (srv, method, path, user, body) => request(srv.baseUrl, path, { method, cookie: user?.cookie, body });
const tokenOf = (link) => {
  expect(link.startsWith(`${ORIGIN}/invite#token=`)).toBe(true);
  return new URL(link).hash.slice('#token='.length);
};

async function verifiedOwner(srv, name = 'Owner') {
  const owner = await registerUser(srv.baseUrl, name);
  await verifyEmail(srv, owner);
  const ws = await createWorkspace(srv.baseUrl, owner, `${name} space`);
  return { owner, ws };
}

/** A manual invitation; returns the API record and the raw token from the one-time link. */
async function invite(srv, owner, ws, email, extra = {}) {
  const res = await call(srv, 'POST', `/api/workspaces/${ws.id}/invitations`, owner, { email, delivery: 'manual', ...extra });
  expect(res.status, JSON.stringify(res.json)).toBe(201);
  return { invitation: res.json.invitation, token: tokenOf(res.json.link) };
}

/** Registers an account with a given address on an open-registration server. */
async function account(srv, email, { verified = true, name = 'Invitee' } = {}) {
  const res = await request(srv.baseUrl, '/api/auth/register', { method: 'POST', body: { email, password: PASSWORD, name } });
  expect(res.status, JSON.stringify(res.json)).toBe(201);
  const user = { ...res.json.user, email: email.trim().toLowerCase(), cookie: res.headers.get('set-cookie').split(';')[0] };
  if (verified) await verifyEmail(srv, user);
  return user;
}

const accept = (srv, user, token) => call(srv, 'POST', '/api/invitations/accept', user, { token });
const preview = (srv, token) => call(srv, 'POST', '/api/invitations/preview', null, { token });
const membershipsOf = (srv, ws, user) => srv.db.memberships.countDocuments({ workspaceId: new ObjectId(ws.id), userId: new ObjectId(user.id) });
const INVALID = { error: { code: 'invalid_invitation', message: 'This invitation is invalid or has expired.' } };

describe('MongoDB version', () => {
  // CI runs this file a second time with MONGOMS_VERSION=7.0.41 (the oldest
  // supported server); this proves that run really used that version.
  it('runs on the requested server version', async () => {
    const { version } = await server.db.client.db().admin().command({ buildInfo: 1 });
    console.info(`invitations.test: MongoDB ${version}`);
    if (process.env.MONGOMS_VERSION && !process.env.TEST_MONGODB_URI) expect(version).toBe(process.env.MONGOMS_VERSION);
    expect(Number(version.split('.')[0])).toBeGreaterThanOrEqual(7);
  });
});

describe('creating invitations (M4-T5)', () => {
  it('a manual invitation returns its link once; only the hash is stored and the list never shows a token', async () => {
    const { owner, ws } = await verifiedOwner(server);
    const email = fresh('manual');
    const { invitation, token } = await invite(server, owner, ws, `  ${email.toUpperCase()}  `, { role: 'viewer' });
    // Phase 1 normalization (Q16): trim, then lowercase.
    expect(invitation).toMatchObject({ email, role: 'viewer', delivery: 'manual', status: 'pending', usedAt: null, revokedAt: null });
    expect(new Date(invitation.expiresAt) - new Date(invitation.createdAt)).toBe(7 * 24 * 60 * 60 * 1000);

    const doc = await server.db.invitations.findOne({ email });
    expect(doc.tokenHash).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.stringify(doc)).not.toContain(token);

    const list = await call(server, 'GET', `/api/workspaces/${ws.id}/invitations`, owner);
    expect(list.status).toBe(200);
    expect(list.json.mail).toEqual({ available: true });
    expect(list.json.invitations).toHaveLength(1);
    expect(list.text).not.toContain(token);
    expect(list.text).not.toContain(doc.tokenHash);
    expect(Object.keys(list.json.invitations[0]).sort()).toEqual(
      ['createdAt', 'delivery', 'email', 'expiresAt', 'id', 'revokedAt', 'role', 'sentAt', 'status', 'usedAt'].sort(),
    );
  });

  it('a system invitation is emailed to the address and its token is never returned', async () => {
    const { owner, ws } = await verifiedOwner(server);
    const email = fresh('system');
    const before = sink.messages.length;
    const res = await call(server, 'POST', `/api/workspaces/${ws.id}/invitations`, owner, { email, delivery: 'system' });
    expect(res.status).toBe(201);
    expect(res.json.link).toBeUndefined();
    expect(res.json.invitation).toMatchObject({ delivery: 'system', status: 'pending' });
    expect(res.json.invitation.sentAt).not.toBeNull();
    expect(sink.messages.length).toBe(before + 1);
    const msg = sink.messages.at(-1);
    expect(msg.to).toEqual([email]);
    const token = tokenOf(linkIn(msg));
    expect(res.text).not.toContain(token);
    expect((await preview(server, token)).status).toBe(200);
  });

  it('rejects bad input, and inviting someone who is already a member', async () => {
    const { owner, ws } = await verifiedOwner(server);
    const bad = async (body) => (await call(server, 'POST', `/api/workspaces/${ws.id}/invitations`, owner, body)).status;
    expect(await bad({ email: 'not-an-email', delivery: 'manual' })).toBe(400);
    expect(await bad({ email: fresh('r'), role: 'owner', delivery: 'manual' })).toBe(400);
    expect(await bad({ email: fresh('d'), delivery: 'carrier-pigeon' })).toBe(400);
    const res = await call(server, 'POST', `/api/workspaces/${ws.id}/invitations`, owner, { email: owner.email.toUpperCase(), delivery: 'manual' });
    expect(res.status).toBe(409);
    expect(res.json.error.code).toBe('already_member');
    expect(await server.db.invitations.countDocuments({ workspaceId: new ObjectId(ws.id) })).toBe(0);
  });

  it('at most one pending invitation per workspace and address: a new one revokes the previous one', async () => {
    const { owner, ws } = await verifiedOwner(server);
    const email = fresh('dup');
    const first = await invite(server, owner, ws, email);
    const second = await invite(server, owner, ws, email.toUpperCase());
    expect(await server.db.invitations.countDocuments({ email, status: 'pending' })).toBe(1);
    const list = (await call(server, 'GET', `/api/workspaces/${ws.id}/invitations`, owner)).json.invitations;
    expect(list.map((i) => i.status)).toEqual(['pending', 'revoked']);
    expect((await preview(server, first.token)).json).toEqual(INVALID);
    expect((await preview(server, second.token)).status).toBe(200);

    // The database enforces it too (M-004 partial unique index), whatever the code does.
    const doc = await server.db.invitations.findOne({ email, status: 'pending' });
    const { _id, ...copy } = doc;
    await expect(server.db.invitations.insertOne({ ...copy, tokenHash: 'f'.repeat(64) })).rejects.toMatchObject({ code: 11000 });
    expect(_id).toBeDefined();
  });

  it('concurrent creates for one address leave exactly one pending invitation', async () => {
    const { owner, ws } = await verifiedOwner(server);
    const email = fresh('race');
    const results = await Promise.all(
      Array.from({ length: 6 }, () => call(server, 'POST', `/api/workspaces/${ws.id}/invitations`, owner, { email, delivery: 'manual' })),
    );
    for (const r of results) expect([201, 409]).toContain(r.status);
    expect(results.some((r) => r.status === 201)).toBe(true);
    expect(await server.db.invitations.countDocuments({ email, status: 'pending' })).toBe(1);
  });
});

describe('preview (M4-T5)', () => {
  it('shows the workspace, inviter, role and a masked address, and nothing else', async () => {
    const { owner, ws } = await verifiedOwner(server, 'Previewer');
    const email = fresh('bob');
    const { token } = await invite(server, owner, ws, email, { role: 'viewer' });
    const res = await preview(server, token);
    expect(res.status).toBe(200);
    expect(res.json.invitation).toEqual({
      workspaceName: 'Previewer space',
      inviterName: 'Previewer',
      role: 'viewer',
      email: `b•••@example.test`,
      expiresAt: expect.any(String),
      mailAvailable: true,
    });
    expect(res.text).not.toContain(email);
    expect(res.text).not.toContain(ws.id);
  });

  it('unknown, malformed, expired, used and revoked tokens all get the same error', async () => {
    const { owner, ws } = await verifiedOwner(server);
    const expired = await invite(server, owner, ws, fresh('exp'));
    await server.db.invitations.updateOne({ email: expired.invitation.email }, { $set: { expiresAt: new Date(Date.now() - 1000) } });
    const revoked = await invite(server, owner, ws, fresh('rev'));
    expect((await call(server, 'DELETE', `/api/workspaces/${ws.id}/invitations/${revoked.invitation.id}`, owner)).status).toBe(200);
    const usedEmail = fresh('used');
    const used = await invite(server, owner, ws, usedEmail);
    expect((await accept(server, await account(server, usedEmail), used.token)).status).toBe(200);

    const tokens = [expired.token, revoked.token, used.token, 'A'.repeat(43), 'short', '', null, 42, { $ne: null }];
    for (const t of tokens) {
      const res = await preview(server, t);
      expect(res.status, String(t)).toBe(400);
      expect(res.json).toEqual(INVALID);
    }
  });
});

describe('accepting (M4-T5)', () => {
  it('the verified account with the invited address joins with the invited role, once, through grantMembership', async () => {
    const { owner, ws } = await verifiedOwner(server);
    const email = fresh('ok');
    const { invitation, token } = await invite(server, owner, ws, email, { role: 'viewer' });
    const user = await account(server, email);
    const before = grantCalls.length;

    const res = await accept(server, user, token);
    expect(res.status, JSON.stringify(res.json)).toBe(200);
    expect(res.json).toEqual({ workspace: { id: ws.id, name: ws.name }, role: 'viewer' });
    expect(grantCalls.slice(before)).toEqual([{ workspaceId: ws.id, userId: user.id, role: 'viewer', inTransaction: true }]);

    const members = (await call(server, 'GET', `/api/workspaces/${ws.id}/members`, user)).json.members;
    expect(members.find((m) => m.id === user.id)).toMatchObject({ role: 'viewer' });
    const doc = await server.db.invitations.findOne({ email });
    expect(doc).toMatchObject({ status: 'accepted' });
    expect(String(doc.usedBy)).toBe(user.id);
    expect(doc.usedAt).toBeInstanceOf(Date);
    const listed = (await call(server, 'GET', `/api/workspaces/${ws.id}/invitations`, owner)).json.invitations;
    expect(listed.find((i) => i.id === invitation.id).status).toBe('accepted');

    // Single use.
    const again = await accept(server, user, token);
    expect(again.status).toBe(400);
    expect(again.json).toEqual(INVALID);
  });

  it('requires a signed-in account', async () => {
    const { owner, ws } = await verifiedOwner(server);
    const email = fresh('anon');
    const { token } = await invite(server, owner, ws, email);
    expect((await accept(server, null, token)).status).toBe(401);
    expect((await server.db.invitations.findOne({ email })).status).toBe('pending');
  });

  it('a different (even verified) account is refused and does not use the invitation', async () => {
    const { owner, ws } = await verifiedOwner(server);
    const email = fresh('target');
    const { token } = await invite(server, owner, ws, email);
    const other = await account(server, fresh('other'));
    const before = grantCalls.length;
    const res = await accept(server, other, token);
    expect(res.status).toBe(403);
    expect(res.json.error).toEqual({ code: 'invitation_email_mismatch', message: 'This invitation was sent to a different email address. Sign in with that address.' });
    expect(grantCalls.length).toBe(before);
    expect(await membershipsOf(server, ws, other)).toBe(0);
    expect((await server.db.invitations.findOne({ email })).status).toBe('pending');
    // The right person can still use it.
    expect((await accept(server, await account(server, email), token)).status).toBe(200);
  });

  it('an unverified account is refused, does not use the invitation, and can accept once verified', async () => {
    const { owner, ws } = await verifiedOwner(server);
    const email = fresh('unverified');
    const { token } = await invite(server, owner, ws, email);
    const user = await account(server, email, { verified: false });
    const res = await accept(server, user, token);
    expect(res.status).toBe(403);
    expect(res.json.error).toEqual({ code: 'email_unverified', message: 'Verify your email address to accept this invitation.', details: { mailAvailable: true } });
    expect(await membershipsOf(server, ws, user)).toBe(0);
    expect((await server.db.invitations.findOne({ email })).status).toBe('pending');

    // The invitation link itself never verifies the address.
    expect((await request(server.baseUrl, '/api/auth/me', { cookie: user.cookie })).json.user.emailVerified).toBe(false);

    await verifyEmail(server, user);
    expect((await accept(server, user, token)).status).toBe(200);
    expect(await membershipsOf(server, ws, user)).toBe(1);
  });

  it('an existing member gets 409 already_member and the invitation stays usable', async () => {
    const { owner, ws } = await verifiedOwner(server);
    const email = fresh('member');
    const user = await account(server, email);
    const { token } = await invite(server, owner, ws, email);
    // They became a member another way after the invitation was created.
    expect((await call(server, 'POST', `/api/workspaces/${ws.id}/members`, owner, { email, role: 'editor' })).status).toBe(201);
    const res = await accept(server, user, token);
    expect(res.status).toBe(409);
    expect(res.json.error).toMatchObject({ code: 'already_member', details: { workspaceId: ws.id } });
    expect((await server.db.invitations.findOne({ email })).status).toBe('pending');
    expect(await membershipsOf(server, ws, user)).toBe(1);
  });

  it('expired and revoked invitations cannot be accepted, and are not changed by the attempt', async () => {
    const { owner, ws } = await verifiedOwner(server);
    const email1 = fresh('late');
    const late = await invite(server, owner, ws, email1);
    await server.db.invitations.updateOne({ email: email1 }, { $set: { expiresAt: new Date(Date.now() - 1) } });
    const res1 = await accept(server, await account(server, email1), late.token);
    expect(res1.status).toBe(400);
    expect(res1.json).toEqual(INVALID);
    expect((await server.db.invitations.findOne({ email: email1 })).status).toBe('pending');
    const listed = (await call(server, 'GET', `/api/workspaces/${ws.id}/invitations`, owner)).json.invitations;
    expect(listed.find((i) => i.email === email1).status).toBe('expired');

    const email2 = fresh('gone');
    const gone = await invite(server, owner, ws, email2);
    expect((await call(server, 'DELETE', `/api/workspaces/${ws.id}/invitations/${gone.invitation.id}`, owner)).status).toBe(200);
    const res2 = await accept(server, await account(server, email2), gone.token);
    expect(res2.status).toBe(400);
    expect(res2.json).toEqual(INVALID);
    expect((await server.db.invitations.findOne({ email: email2 })).status).toBe('revoked');
  });

  it('concurrent acceptance creates exactly one membership', async () => {
    const { owner, ws } = await verifiedOwner(server);
    const email = fresh('concurrent');
    const { token } = await invite(server, owner, ws, email, { role: 'editor' });
    const user = await account(server, email);
    // A second session for the same account, so the requests do not share a cookie.
    const login = await request(server.baseUrl, '/api/auth/login', { method: 'POST', body: { email, password: PASSWORD } });
    const second = { ...user, cookie: login.headers.get('set-cookie').split(';')[0] };

    const results = await Promise.all(Array.from({ length: 12 }, (_, i) => accept(server, i % 2 ? second : user, token)));
    const statuses = results.map((r) => r.status);
    expect(statuses.filter((s) => s === 200)).toHaveLength(1);
    for (const r of results) if (r.status !== 200) expect(['invalid_invitation', 'already_member']).toContain(r.json.error.code);
    expect(await membershipsOf(server, ws, user)).toBe(1);
    const doc = await server.db.invitations.findOne({ email });
    expect(doc.status).toBe('accepted');
  });

  it('a refused grant inside the transaction rolls the consumption back', async () => {
    const { owner, ws } = await verifiedOwner(server);
    const email = fresh('rollback');
    const { token } = await invite(server, owner, ws, email);
    const user = await account(server, email);
    // Simulate the race the pre-check cannot see: the membership appears between
    // the check and the grant. grantMembership refuses, the transaction aborts.
    const { createInvitationService } = await import('../../server/services/invitations.js');
    const db = server.db;
    let first = true;
    const racingDb = new Proxy(db, {
      get(target, prop) {
        if (prop !== 'memberships') return target[prop];
        const real = target.memberships;
        return new Proxy(real, {
          get(t, p) {
            if (p === 'findOne') {
              return async (...args) => {
                if (first) {
                  first = false;
                  const result = await t.findOne(...args);
                  await t.insertOne({ workspaceId: new ObjectId(ws.id), userId: new ObjectId(user.id), role: 'editor', joinedAt: new Date() });
                  return result;
                }
                return t.findOne(...args);
              };
            }
            const v = t[p];
            return typeof v === 'function' ? v.bind(t) : v;
          },
        });
      },
    });
    const svc = createInvitationService({ db: racingDb, config: server.config, mailer: server.mailer });
    const fullUser = await db.users.findOne({ _id: new ObjectId(user.id) });
    await expect(svc.accept(fullUser, token)).rejects.toMatchObject({ status: 409, code: 'already_member' });
    expect((await db.invitations.findOne({ email })).status).toBe('pending');
    expect(await membershipsOf(server, ws, user)).toBe(1);
  });
});

describe('owner management (M4-T5, T9)', () => {
  it('revoke works once; afterwards the invitation is no longer pending', async () => {
    const { owner, ws } = await verifiedOwner(server);
    const { invitation } = await invite(server, owner, ws, fresh('revoke'));
    const res = await call(server, 'DELETE', `/api/workspaces/${ws.id}/invitations/${invitation.id}`, owner);
    expect(res.status).toBe(200);
    expect(res.json.invitation).toMatchObject({ status: 'revoked', revokedAt: expect.any(String) });
    const again = await call(server, 'DELETE', `/api/workspaces/${ws.id}/invitations/${invitation.id}`, owner);
    expect(again.status).toBe(409);
    expect(again.json.error.code).toBe('not_pending');
  });

  it('send emails a pending invitation with a new token; the old link stops working', async () => {
    const { owner, ws } = await verifiedOwner(server);
    const email = fresh('resend');
    const { invitation, token } = await invite(server, owner, ws, email);
    const before = sink.messages.length;
    const res = await call(server, 'POST', `/api/workspaces/${ws.id}/invitations/${invitation.id}/send`, owner, {});
    expect(res.status).toBe(200);
    expect(res.json.invitation).toMatchObject({ delivery: 'system', status: 'pending', sentAt: expect.any(String) });
    expect(sink.messages.length).toBe(before + 1);
    const newToken = tokenOf(linkIn(sink.messages.at(-1)));
    expect(newToken).not.toBe(token);
    expect(res.text).not.toContain(newToken);
    expect((await preview(server, token)).json).toEqual(INVALID);
    expect((await accept(server, await account(server, email), newToken)).status).toBe(200);
    const notPending = await call(server, 'POST', `/api/workspaces/${ws.id}/invitations/${invitation.id}/send`, owner, {});
    expect(notPending.status).toBe(409);
  });

  it('a failed send leaves the invitation and its link as they were', async () => {
    const { owner, ws } = await verifiedOwner(server);
    const email = fresh('sendfail');
    const { invitation, token } = await invite(server, owner, ws, email);
    sink.failNext = 550;
    const res = await call(server, 'POST', `/api/workspaces/${ws.id}/invitations/${invitation.id}/send`, owner, {});
    expect(res.status).toBe(503);
    expect(res.json.error.code).toBe('mail_failed');
    expect((await preview(server, token)).status).toBe(200);
    expect((await server.db.invitations.findOne({ email })).delivery).toBe('manual');
  });

  it('a failed first email revokes the new invitation', async () => {
    const { owner, ws } = await verifiedOwner(server);
    const email = fresh('createfail');
    sink.failNext = 550;
    const res = await call(server, 'POST', `/api/workspaces/${ws.id}/invitations`, owner, { email, delivery: 'system' });
    expect(res.status).toBe(503);
    expect(await server.db.invitations.countDocuments({ email, status: 'pending' })).toBe(0);
  });

  it("another workspace's invitation ids are not found", async () => {
    const a = await verifiedOwner(server, 'OwnerA');
    const b = await verifiedOwner(server, 'OwnerB');
    const { invitation } = await invite(server, a.owner, a.ws, fresh('cross'));
    expect((await call(server, 'DELETE', `/api/workspaces/${b.ws.id}/invitations/${invitation.id}`, b.owner)).status).toBe(404);
    expect((await call(server, 'POST', `/api/workspaces/${b.ws.id}/invitations/${invitation.id}/send`, b.owner, {})).status).toBe(404);
    expect((await call(server, 'DELETE', `/api/workspaces/${b.ws.id}/invitations/not-an-id`, b.owner)).status).toBe(404);
  });
});

describe('registration through an invitation (M4-T6)', () => {
  const register = (srv, body) => request(srv.baseUrl, '/api/auth/register', { method: 'POST', body: { password: PASSWORD, name: 'Joiner', ...body } });
  const DISABLED = { error: { code: 'registration_disabled', message: 'Registration is disabled.' } };
  const usersWith = (srv, email) => srv.db.users.countDocuments({ email });

  let owner;
  let ws;
  beforeAll(async () => {
    // Registration is closed on `closed`: the owner is seeded directly.
    const email = fresh('closed-owner');
    const { hashPassword } = await import('../../server/lib/passwords.js');
    await closed.db.users.insertOne({ email, name: 'Closed owner', passwordHash: await hashPassword(PASSWORD), createdAt: new Date() });
    const login = await request(closed.baseUrl, '/api/auth/login', { method: 'POST', body: { email, password: PASSWORD } });
    owner = { ...login.json.user, email, cookie: login.headers.get('set-cookie').split(';')[0] };
    await verifyEmail(closed, owner);
    ws = await createWorkspace(closed.baseUrl, owner, 'Closed space');
  });

  it('without an invitation, registration stays closed (Phase 1 behavior)', async () => {
    const email = fresh('noinv');
    const res = await register(closed, { email });
    expect(res.status).toBe(403);
    expect(res.json).toEqual(DISABLED);
    expect(await usersWith(closed, email)).toBe(0);
  });

  it('a valid invitation for the same address allows it; the account is unverified and the invitation unused', async () => {
    const email = fresh('joiner');
    const { token } = await invite(closed, owner, ws, email);
    const res = await register(closed, { email: `  ${email.toUpperCase()} `, invitationToken: token });
    expect(res.status, JSON.stringify(res.json)).toBe(201);
    expect(res.json.user).toMatchObject({ email, emailVerified: false });
    expect((await closed.db.invitations.findOne({ email })).status).toBe('pending');
    const user = { ...res.json.user, cookie: res.headers.get('set-cookie').split(';')[0] };
    // Acceptance still needs verification.
    expect((await accept(closed, user, token)).json.error.code).toBe('email_unverified');
    await verifyEmail(closed, user);
    expect((await accept(closed, user, token)).status).toBe(200);
  });

  it('mismatched, invalid, expired, revoked and used invitations all get registration_disabled and create no account', async () => {
    const target = fresh('reg-target');
    const valid = await invite(closed, owner, ws, target);

    const expiredEmail = fresh('reg-expired');
    const expired = await invite(closed, owner, ws, expiredEmail);
    await closed.db.invitations.updateOne({ email: expiredEmail }, { $set: { expiresAt: new Date(Date.now() - 1) } });

    const revokedEmail = fresh('reg-revoked');
    const revoked = await invite(closed, owner, ws, revokedEmail);
    await call(closed, 'DELETE', `/api/workspaces/${ws.id}/invitations/${revoked.invitation.id}`, owner);

    const usedEmail = fresh('reg-used');
    const used = await invite(closed, owner, ws, usedEmail);
    await closed.db.invitations.updateOne({ email: usedEmail }, { $set: { status: 'accepted', usedAt: new Date() } });

    const cases = [
      ['mismatch', fresh('someone-else'), valid.token],
      ['invalid', fresh('invalid'), 'B'.repeat(43)],
      ['malformed', fresh('malformed'), { $ne: null }],
      ['expired', expiredEmail, expired.token],
      ['revoked', revokedEmail, revoked.token],
      ['used', usedEmail, used.token],
    ];
    for (const [label, email, invitationToken] of cases) {
      const res = await register(closed, { email, invitationToken });
      expect(res.status, label).toBe(403);
      expect(res.json, label).toEqual(DISABLED);
      expect(await usersWith(closed, email), label).toBe(0);
    }
    // None of the attempts used the valid invitation.
    expect((await closed.db.invitations.findOne({ email: target })).status).toBe('pending');
  });

  it('open registration is unchanged: an invitation token is neither needed nor checked', async () => {
    const res = await register(server, { email: fresh('open'), invitationToken: 'whatever' });
    expect(res.status).toBe(201);
    expect(res.json.user.emailVerified).toBe(false);
  });
});

describe('MAIL_TRANSPORT=none (M4-T13)', () => {
  let owner;
  let ws;
  beforeAll(async () => {
    const email = fresh('nomail-owner');
    const { hashPassword } = await import('../../server/lib/passwords.js');
    await nomail.db.users.insertOne({ email, name: 'No-mail owner', passwordHash: await hashPassword(PASSWORD), createdAt: new Date() });
    const login = await request(nomail.baseUrl, '/api/auth/login', { method: 'POST', body: { email, password: PASSWORD } });
    owner = { ...login.json.user, email, cookie: login.headers.get('set-cookie').split(';')[0] };
    await verifyEmail(nomail, owner);
    ws = await createWorkspace(nomail.baseUrl, owner, 'No mail space');
  });

  it('invitations default to a manual link; emailing them is refused with mail_unavailable', async () => {
    const email = fresh('nm');
    const res = await call(nomail, 'POST', `/api/workspaces/${ws.id}/invitations`, owner, { email });
    expect(res.status).toBe(201);
    expect(res.json.invitation.delivery).toBe('manual');
    tokenOf(res.json.link);
    const list = await call(nomail, 'GET', `/api/workspaces/${ws.id}/invitations`, owner);
    expect(list.json.mail).toEqual({ available: false });

    const system = await call(nomail, 'POST', `/api/workspaces/${ws.id}/invitations`, owner, { email: fresh('nm2'), delivery: 'system' });
    expect(system.status).toBe(503);
    expect(system.json.error.code).toBe('mail_unavailable');
    const send = await call(nomail, 'POST', `/api/workspaces/${ws.id}/invitations/${res.json.invitation.id}/send`, owner, {});
    expect(send.status).toBe(503);
    expect(send.json.error.code).toBe('mail_unavailable');
  });

  it('the invitee registers, cannot accept until an operator verifies them, then joins', async () => {
    const email = fresh('nm-invitee');
    const { token } = await invite(nomail, owner, ws, email);
    expect((await preview(nomail, token)).json.invitation.mailAvailable).toBe(false);
    const reg = await request(nomail.baseUrl, '/api/auth/register', { method: 'POST', body: { email, password: PASSWORD, name: 'NM', invitationToken: token } });
    expect(reg.status).toBe(201);
    const user = { ...reg.json.user, cookie: reg.headers.get('set-cookie').split(';')[0] };

    // No way to verify by mail here...
    const req = await call(nomail, 'POST', '/api/auth/verify-email/request', user, {});
    expect(req.status).toBe(503);
    // ...and acceptance stays impossible while unverified.
    const res = await accept(nomail, user, token);
    expect(res.status).toBe(403);
    expect(res.json.error).toMatchObject({ code: 'email_unverified', details: { mailAvailable: false } });
    expect((await nomail.db.invitations.findOne({ email })).status).toBe('pending');

    // Operator-assisted verification (scripts/verify-email.js uses this service).
    await verifyEmail(nomail, user);
    expect((await accept(nomail, user, token)).status).toBe(200);
    expect(await membershipsOf(nomail, ws, user)).toBe(1);
  });
});

describe('secrets and limits', () => {
  it('no log line carries an invitation token, token hash or invitee address', async () => {
    const { owner, ws } = await verifiedOwner(server);
    const email = fresh('logcheck');
    const start = logged.length;
    const { token } = await invite(server, owner, ws, email);
    await preview(server, token);
    await accept(server, await account(server, fresh('wrong')), token);
    await accept(server, await account(server, email), token);
    const hash = (await server.db.invitations.findOne({ email })).tokenHash;
    const text = JSON.stringify(logged.slice(start));
    expect(text).toContain('invitation.accepted');
    for (const secret of [token, hash, email]) expect(text).not.toContain(secret);
    // Nor anything ever logged by any server in this file.
    for (const secret of [token, hash]) expect(JSON.stringify(logged)).not.toContain(secret);
  });

  it('counts outcomes in invitations_total', async () => {
    const text = server.metrics.registry.render();
    for (const result of ['created', 'accepted', 'mismatch', 'unverified', 'invalid', 'already_member', 'revoked']) {
      expect(text).toMatch(new RegExp(`invitations_total\\{result="${result}"\\} [1-9]`));
    }
  });

  it('preview and accept are rate limited', async () => {
    const limited = await startServer(mongod.getUri(), {
      dbName: 'invitations-limits',
      logger,
      configOverrides: { invitePreviewRateLimit: 3, inviteAcceptRateLimit: 2, inviteManageRateLimit: 2 },
    });
    try {
      await m004M4Indexes.up(limited.db, {});
      const statuses = [];
      for (let i = 0; i < 4; i += 1) statuses.push((await preview(limited, 'C'.repeat(43))).status);
      expect(statuses).toEqual([400, 400, 400, 429]);
      const user = await registerUser(limited.baseUrl, 'Limited');
      const acc = [];
      for (let i = 0; i < 3; i += 1) acc.push((await accept(limited, user, 'C'.repeat(43))).status);
      expect(acc).toEqual([400, 400, 429]);
      await verifyEmail(limited, user);
      const lws = await createWorkspace(limited.baseUrl, user, 'Limited space');
      const make = [];
      for (let i = 0; i < 3; i += 1) make.push((await call(limited, 'POST', `/api/workspaces/${lws.id}/invitations`, user, { email: fresh('lim'), delivery: 'manual' })).status);
      expect(make).toEqual([201, 201, 429]);
    } finally {
      await limited.stop();
    }
  });

  it('acceptance goes through grantMembership: the service calls it and inserts no membership itself', async () => {
    const src = await readFile(new URL('../../server/services/invitations.js', import.meta.url), 'utf8');
    expect(src).toMatch(/await grantMembership\(db, \{ workspaceId: workspace\._id, userId: user\._id, role: inv\.role, session \}\)/);
    expect(src).not.toMatch(/memberships\.(insertOne|insertMany|updateOne|updateMany|replaceOne|bulkWrite|findOneAndUpdate)/);
  });
});
