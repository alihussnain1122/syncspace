import { readFile } from 'node:fs/promises';
import { ObjectId } from 'mongodb';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createFile, createWorkspace, openFile, registerUser, request, startMongo, startServer, verifyEmail, waitFor } from '../helpers/harness.js';
import { MAX_WORKSPACES_PER_USER } from '../../server/services/workspaces.js';

// M4-T7: ownership transfer (architecture §2.4, §5.5; approved default 6).

let mongod;
let server;
const sessions = [];

beforeAll(async () => {
  mongod = await startMongo();
  // Many accounts are registered here; the sign-up limit itself is tested in api.test.js.
  server = await startServer(mongod.getUri(), { dbName: 'transfer-test', configOverrides: { authRateLimit: 1000 } });
});

afterAll(async () => {
  for (const s of sessions) s.destroy();
  await server?.stop();
  await mongod?.stop();
});

const call = (method, path, user, body) => request(server.baseUrl, path, { method, cookie: user?.cookie, body });
const oid = (hex) => new ObjectId(hex);
let n = 0;
const unique = (p) => `${p}${++n}`;

async function verified(name) {
  const u = await registerUser(server.baseUrl, name);
  await verifyEmail(server, u);
  return u;
}

/** A workspace owned by `owner` with the given members (role per member). */
async function setup(members = {}) {
  const owner = await verified(unique('Owner'));
  const ws = await createWorkspace(server.baseUrl, owner, unique('Space'));
  const people = {};
  for (const [key, { role = 'editor', verify = true } = {}] of Object.entries(members)) {
    const u = verify ? await verified(unique(key)) : await registerUser(server.baseUrl, unique(key));
    if (!verify) await verifyEmail(server, u); // added while verified...
    expect((await call('POST', `/api/workspaces/${ws.id}/members`, owner, { email: u.email, role })).status).toBe(201);
    if (!verify) await server.db.users.updateOne({ _id: oid(u.id) }, { $unset: { emailVerifiedAt: '', emailVerifiedMethod: '' } }); // ...then unverified
    people[key] = u;
  }
  return { owner, ws, ...people };
}

const transfer = (ws, from, to) => call('POST', `/api/workspaces/${ws.id}/transfer`, from, { memberId: typeof to === 'string' ? to : to.id });

/** The invariant: exactly one owner membership, and workspaces.ownerId names it. */
async function owners(ws) {
  const rows = await server.db.memberships.find({ workspaceId: oid(ws.id), role: 'owner' }).toArray();
  const doc = await server.db.workspaces.findOne({ _id: oid(ws.id) });
  expect(rows).toHaveLength(1);
  expect(String(doc.ownerId)).toBe(String(rows[0].userId));
  return String(rows[0].userId);
}
const roleOf = async (ws, u) => (await server.db.memberships.findOne({ workspaceId: oid(ws.id), userId: oid(u.id) }))?.role ?? null;

describe('ownership transfer (M4-T7)', () => {
  it('the owner makes a verified editor the owner and becomes an editor; one owner, audited', async () => {
    const { owner, ws, bob } = await setup({ bob: { role: 'editor' } });
    const res = await transfer(ws, owner, bob);
    expect(res.status, JSON.stringify(res.json)).toBe(200);
    expect(res.json.workspace).toMatchObject({ id: ws.id, role: 'editor' });
    expect(res.json.owner).toMatchObject({ id: bob.id, role: 'owner' });
    expect(await owners(ws)).toBe(bob.id);
    expect(await roleOf(ws, owner)).toBe('editor');
    expect(await roleOf(ws, bob)).toBe('owner');
    expect((await call('GET', `/api/workspaces/${ws.id}`, bob)).json.workspace.role).toBe('owner');
    expect((await call('GET', `/api/workspaces/${ws.id}`, owner)).json.workspace.role).toBe('editor');

    const audit = await server.db.auditEvents.find({ type: 'ownership_transferred', workspaceId: oid(ws.id) }).toArray();
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ actor: owner.id, previousRole: 'editor' });
    expect(String(audit[0].userId)).toBe(bob.id);
    expect(String(audit[0].fromUserId)).toBe(owner.id);
    expect(Object.keys(audit[0]).sort()).toEqual(['_id', 'actor', 'createdAt', 'fromUserId', 'previousRole', 'type', 'userId', 'workspaceId']);

    // The new owner manages the workspace; the previous owner no longer can.
    const carol = await verified(unique('Carol'));
    expect((await call('POST', `/api/workspaces/${ws.id}/members`, owner, { email: carol.email })).status).toBe(403);
    expect((await call('POST', `/api/workspaces/${ws.id}/members`, bob, { email: carol.email })).status).toBe(201);
    expect((await transfer(ws, owner, carol)).status).toBe(403);
    expect((await call('DELETE', `/api/workspaces/${ws.id}`, owner)).status).toBe(403);
    // The previous owner can now leave like any editor.
    expect((await call('DELETE', `/api/workspaces/${ws.id}/members/${owner.id}`, owner)).status).toBe(204);
    expect(await owners(ws)).toBe(bob.id);
  });

  it('a viewer can receive ownership too', async () => {
    const { owner, ws, vic } = await setup({ vic: { role: 'viewer' } });
    expect((await transfer(ws, owner, vic)).status).toBe(200);
    expect(await owners(ws)).toBe(vic.id);
    expect(await roleOf(ws, owner)).toBe('editor');
  });

  it('open sockets of both people are closed with 4405 and reconnect with the new roles', async () => {
    const { owner, ws, bob } = await setup({ bob: { role: 'viewer' } });
    const file = await createFile(server.baseUrl, owner, ws.id, 'shared.js');
    const open = (u) => {
      const closes = [];
      const s = openFile(server, u, file.id, { onRoleChanged: () => {} });
      s.provider.on('connection-close', (e) => e && closes.push(e.code));
      sessions.push(s);
      return { s, closes };
    };
    const a = open(owner);
    const b = open(bob);
    await waitFor(() => a.s.state.synced && b.s.state.synced, { message: 'both synced' });
    expect((await transfer(ws, owner, bob)).status).toBe(200);
    await waitFor(() => a.closes.includes(4405) && b.closes.includes(4405), { message: '4405 on both' });
    await waitFor(() => a.s.state.synced && b.s.state.synced, { message: 'both reconnected' });
  });

  it('an unverified member is refused (409 email_unverified); nothing changes', async () => {
    const { owner, ws, una } = await setup({ una: { verify: false } });
    const res = await transfer(ws, owner, una);
    expect(res.status).toBe(409);
    expect(res.json.error.code).toBe('email_unverified');
    expect(res.json.error.message).toMatch(/Ownership can only go to a verified account/);
    expect(await owners(ws)).toBe(owner.id);
    expect(await roleOf(ws, una)).toBe('editor');
    expect(await server.db.auditEvents.countDocuments({ type: 'ownership_transferred', workspaceId: oid(ws.id) })).toBe(0);
    // Verified afterwards, the same transfer works.
    await verifyEmail(server, una);
    expect((await transfer(ws, owner, una)).status).toBe(200);
  });

  it('non-members, unknown ids, malformed ids and yourself are refused; nothing changes', async () => {
    const { owner, ws } = await setup();
    const stranger = await verified(unique('Stranger'));
    expect((await transfer(ws, owner, stranger)).status).toBe(404);
    expect((await transfer(ws, owner, new ObjectId().toHexString())).status).toBe(404);
    expect((await transfer(ws, owner, 'not-an-id')).status).toBe(400);
    expect((await call('POST', `/api/workspaces/${ws.id}/transfer`, owner, {})).status).toBe(400);
    expect((await call('POST', `/api/workspaces/${ws.id}/transfer`, owner, { memberId: { $ne: null } })).status).toBe(400);
    expect((await transfer(ws, owner, owner)).status).toBe(400);
    expect(await owners(ws)).toBe(owner.id);
  });

  it('a recipient at the ownership limit gets 409 ownership_limit; nothing changes', async () => {
    const { owner, ws, bob } = await setup({ bob: {} });
    // Bob already owns the maximum (fixture rows, as if created earlier; deleted ones count too).
    const fake = Array.from({ length: MAX_WORKSPACES_PER_USER }, () => ({ workspaceId: new ObjectId(), userId: oid(bob.id), role: 'owner', createdAt: new Date() }));
    await server.db.memberships.insertMany(fake);
    try {
      const res = await transfer(ws, owner, bob);
      expect(res.status).toBe(409);
      expect(res.json.error.code).toBe('ownership_limit');
      expect(res.json.error.message).toMatch(new RegExp(`already owns ${MAX_WORKSPACES_PER_USER} workspaces`));
      expect(await owners(ws)).toBe(owner.id);
      expect(await roleOf(ws, bob)).toBe('editor');
    } finally {
      await server.db.memberships.deleteMany({ _id: { $in: fake.map((f) => f._id) } });
    }
  });

  it('two owners racing to give their workspaces to someone with one slot left: exactly one succeeds', async () => {
    const heir = await verified(unique('Heir'));
    const a = await setup();
    const b = await setup();
    for (const s of [a, b]) expect((await call('POST', `/api/workspaces/${s.ws.id}/members`, s.owner, { email: heir.email })).status).toBe(201);
    const fake = Array.from({ length: MAX_WORKSPACES_PER_USER - 1 }, () => ({ workspaceId: new ObjectId(), userId: oid(heir.id), role: 'owner', createdAt: new Date() }));
    await server.db.memberships.insertMany(fake);
    try {
      const results = await Promise.all([transfer(a.ws, a.owner, heir), transfer(b.ws, b.owner, heir)]);
      expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
      expect(results.find((r) => r.status === 409).json.error.code).toBe('ownership_limit');
      expect(await server.db.memberships.countDocuments({ userId: oid(heir.id), role: 'owner' })).toBe(MAX_WORKSPACES_PER_USER);
      await owners(a.ws);
      await owners(b.ws);
    } finally {
      await server.db.memberships.deleteMany({ _id: { $in: fake.map((f) => f._id) } });
    }
  });

  it('concurrent transfers of one workspace to different members: exactly one owner afterwards', async () => {
    const members = Object.fromEntries(Array.from({ length: 6 }, (_, i) => [`m${i}`, { role: i % 2 ? 'viewer' : 'editor' }]));
    const s = await setup(members);
    const recipients = Object.keys(members).map((k) => s[k]);
    const results = await Promise.all(recipients.map((r) => transfer(s.ws, s.owner, r)));
    const ok = results.filter((r) => r.status === 200);
    expect(ok).toHaveLength(1);
    for (const r of results) if (r.status !== 200) expect([409, 403, 404]).toContain(r.status);
    const winner = await owners(s.ws);
    expect(ok[0].json.owner.id).toBe(winner);
    expect(await roleOf(s.ws, s.owner)).toBe('editor');
    // Every other member kept their original role.
    for (const [i, r] of recipients.entries()) if (r.id !== winner) expect(await roleOf(s.ws, r)).toBe(i % 2 ? 'viewer' : 'editor');
    expect(await server.db.auditEvents.countDocuments({ type: 'ownership_transferred', workspaceId: oid(s.ws.id) })).toBe(1);
  });

  it('a transfer racing the removal of its recipient, a role change and a deletion stays consistent', async () => {
    for (let round = 0; round < 3; round += 1) {
      const s = await setup({ bob: {}, carol: {} });
      const [t, remove, role, del] = await Promise.all([
        transfer(s.ws, s.owner, s.bob),
        call('DELETE', `/api/workspaces/${s.ws.id}/members/${s.bob.id}`, s.owner),
        call('PATCH', `/api/workspaces/${s.ws.id}/members/${s.bob.id}`, s.owner, { role: 'viewer' }),
        call('DELETE', `/api/workspaces/${s.ws.id}`, s.owner),
      ]);
      for (const r of [t, remove, role, del]) expect(r.status).toBeLessThan(500);
      const doc = await server.db.workspaces.findOne({ _id: oid(s.ws.id) });
      const ownerRows = await server.db.memberships.find({ workspaceId: oid(s.ws.id), role: 'owner' }).toArray();
      expect(ownerRows).toHaveLength(1);
      expect(String(doc.ownerId)).toBe(String(ownerRows[0].userId));
      if (t.status === 200) {
        expect(String(doc.ownerId)).toBe(s.bob.id);
        expect(await roleOf(s.ws, s.owner)).toBe('editor');
        // The new owner cannot have been removed, nor downgraded.
        expect(await roleOf(s.ws, s.bob)).toBe('owner');
      } else {
        expect(String(doc.ownerId)).toBe(s.owner.id);
      }
      // A deletion only succeeds for whoever was the owner at that moment.
      if (del.status === 200) expect(doc.state).toBe('trashed');
    }
  });

  it('roles cannot be manipulated into a second owner through the API', async () => {
    const { owner, ws, bob, vic } = await setup({ bob: {}, vic: { role: 'viewer' } });
    for (const role of ['owner', 'OWNER', 'admin']) {
      expect((await call('PATCH', `/api/workspaces/${ws.id}/members/${bob.id}`, owner, { role })).status).toBe(400);
    }
    expect((await call('POST', `/api/workspaces/${ws.id}/members`, owner, { email: (await verified(unique('X'))).email, role: 'owner' })).status).toBe(400);
    // Editors and viewers cannot transfer, even to themselves.
    expect((await transfer(ws, bob, bob)).status).toBe(403);
    expect((await transfer(ws, vic, vic)).status).toBe(403);
    // The owner's own role cannot be changed except by transfer, nor the owner removed.
    expect((await call('PATCH', `/api/workspaces/${ws.id}/members/${owner.id}`, owner, { role: 'editor' })).status).toBe(400);
    expect((await call('DELETE', `/api/workspaces/${ws.id}/members/${owner.id}`, owner)).status).toBe(400);
    // Outsiders get 404.
    const outsider = await verified(unique('Out'));
    expect((await transfer(ws, outsider, outsider)).status).toBe(404);
    expect(await owners(ws)).toBe(owner.id);
  });

  it('applies the same verification check as grantMembership and inserts no membership', async () => {
    const src = await readFile(new URL('../../server/services/workspaces.js', import.meta.url), 'utf8');
    const body = src.slice(src.indexOf('async transferOwnership('), src.indexOf('async deleteWorkspace('));
    expect(body).toContain('requireVerifiedRecipient(fresh, TRANSFER_UNVERIFIED_MESSAGE)');
    expect(body).not.toMatch(/memberships\.(insertOne|insertMany|replaceOne|bulkWrite|deleteOne|deleteMany)/);
    expect(body).toContain('withTransaction(db');
    const grant = src.slice(src.indexOf('export async function grantMembership('), src.indexOf('const WELCOME'));
    expect(grant).toContain('requireVerifiedRecipient(user)');
  });
});
