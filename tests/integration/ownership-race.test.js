import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { ObjectId } from 'mongodb';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { createWorkspace, registerUser, request, startMongo, startServer, verifyEmail } from '../helpers/harness.js';
import { m004M4Indexes } from '../../server/migrations/m004-m4-indexes.js';

// M4 review of Batch 4: owner-only member and invitation changes racing an
// ownership transfer. A request authorized while its sender was the owner must
// not commit after the transfer; one that commits first must be seen by the
// transfer. The interleavings are forced with test-only pause points:
//   afterOwnerCheck  — after the request's permission check, before its transaction;
//   afterOwnerGuard  — inside its transaction, after the commit-time owner check.

let mongod;
let server;
let outbox;

beforeAll(async () => {
  mongod = await startMongo();
  outbox = await mkdtemp(path.join(tmpdir(), 'ss-race-outbox-'));
  // Many accounts are registered here (the sign-up limit is tested in api.test.js); a
  // mail transport so invitations can be emailed.
  server = await startServer(mongod.getUri(), {
    dbName: 'ownership-race-test',
    configOverrides: { authRateLimit: 1000, inviteManageRateLimit: 1000, mailTransport: 'dev-outbox', devOutboxDir: outbox, mailFrom: 'no-reply@localhost' },
  });
  await m004M4Indexes.up(server.db, {});
});

afterEach(() => {
  for (const hooks of [server.workspaces.testHooks, server.invitations.testHooks]) for (const k of Object.keys(hooks)) delete hooks[k];
});

afterAll(async () => {
  await server?.stop();
  await mongod?.stop();
  if (outbox) await rm(outbox, { recursive: true, force: true });
});

const call = (method, p, user, body) => request(server.baseUrl, p, { method, cookie: user?.cookie, body });
const oid = (hex) => new ObjectId(hex);
let n = 0;
const unique = (p) => `${p}${++n}`;

async function verified(name) {
  const u = await registerUser(server.baseUrl, name);
  await verifyEmail(server, u);
  return u;
}

/** Owner Olive with verified editors Bob (transfer recipient) and Carol (bystander), plus a verified outsider Dan. */
async function setup() {
  const olive = await verified(unique('Olive'));
  const ws = await createWorkspace(server.baseUrl, olive, unique('Race'));
  const bob = await verified(unique('Bob'));
  const carol = await verified(unique('Carol'));
  const dan = await verified(unique('Dan'));
  for (const u of [bob, carol]) expect((await call('POST', `/api/workspaces/${ws.id}/members`, olive, { email: u.email })).status).toBe(201);
  return { olive, bob, carol, dan, ws };
}

/** Pauses the first call whose op matches, until released. */
function gate(op) {
  let release;
  let reached;
  const reachedP = new Promise((r) => (reached = r));
  const releaseP = new Promise((r) => (release = r));
  let used = false;
  const hook = async (name) => {
    if (name !== op || used) return;
    used = true;
    reached();
    await releaseP;
  };
  return { hook, reached: reachedP, release };
}

/** Waits until the request is paused at the gate; fails at once if it finished without getting there. */
function paused(g, pending) {
  return Promise.race([g.reached, pending.then((r) => Promise.reject(new Error(`request finished before the pause point: ${r.status} ${JSON.stringify(r.json)}`)))]);
}

const transfer = (ws, from, to) => call('POST', `/api/workspaces/${ws.id}/transfer`, from, { memberId: to.id });
const roleOf = async (ws, u) => (await server.db.memberships.findOne({ workspaceId: oid(ws.id), userId: oid(u.id) }))?.role ?? null;
async function owners(ws) {
  const rows = await server.db.memberships.find({ workspaceId: oid(ws.id), role: 'owner' }).toArray();
  const doc = await server.db.workspaces.findOne({ _id: oid(ws.id) });
  expect(rows).toHaveLength(1);
  expect(String(doc.ownerId)).toBe(String(rows[0].userId));
  return String(rows[0].userId);
}
const membershipCount = async (ws) => server.db.memberships.countDocuments({ workspaceId: oid(ws.id) });

/** The member operations, each with what it does and how to check it happened. */
const MEMBER_OPS = {
  addMember: {
    run: ({ ws, dan }, as) => call('POST', `/api/workspaces/${ws.id}/members`, as, { email: dan.email, role: 'viewer' }),
    okStatus: 201,
    applied: async (s) => (await roleOf(s.ws, s.dan)) === 'viewer',
    unchanged: async (s) => (await roleOf(s.ws, s.dan)) === null,
  },
  changeRole: {
    run: ({ ws, carol }, as) => call('PATCH', `/api/workspaces/${ws.id}/members/${carol.id}`, as, { role: 'viewer' }),
    okStatus: 200,
    applied: async (s) => (await roleOf(s.ws, s.carol)) === 'viewer',
    unchanged: async (s) => (await roleOf(s.ws, s.carol)) === 'editor',
  },
  removeMember: {
    run: ({ ws, carol }, as) => call('DELETE', `/api/workspaces/${ws.id}/members/${carol.id}`, as),
    okStatus: 204,
    applied: async (s) => (await roleOf(s.ws, s.carol)) === null,
    unchanged: async (s) => (await roleOf(s.ws, s.carol)) === 'editor',
  },
};

describe('owner-only member changes racing an ownership transfer', () => {
  for (const [op, spec] of Object.entries(MEMBER_OPS)) {
    it(`${op}: authorized before the transfer, committed after it → 403 and nothing changes`, async () => {
      const s = await setup();
      const before = await membershipCount(s.ws);
      const g = gate(op);
      server.workspaces.testHooks.afterOwnerCheck = g.hook;
      const pending = spec.run(s, s.olive);
      await paused(g, pending); // Olive's request passed its permission check as the owner...
      const t = await transfer(s.ws, s.olive, s.bob); // ...then she transfers ownership to Bob.
      expect(t.status, JSON.stringify(t.json)).toBe(200);
      g.release();
      const res = await pending;
      expect(res.status, JSON.stringify(res.json)).toBe(403);
      expect(res.json.error.code).toBe('forbidden');
      expect(await spec.unchanged(s)).toBe(true);
      expect(await membershipCount(s.ws)).toBe(before);
      expect(await owners(s.ws)).toBe(s.bob.id);
      expect(await roleOf(s.ws, s.olive)).toBe('editor');
      expect(await roleOf(s.ws, s.bob)).toBe('owner');
      // The new owner can do the same thing normally.
      const again = await spec.run(s, s.bob);
      expect(again.status, JSON.stringify(again.json)).toBe(spec.okStatus);
      expect(await spec.applied(s)).toBe(true);
      expect(await owners(s.ws)).toBe(s.bob.id);
    });

    it(`${op}: committed before the transfer → applied; the transfer waits for it, then succeeds on top`, async () => {
      const s = await setup();
      const g = gate(op);
      server.workspaces.testHooks.afterOwnerGuard = g.hook;
      const pending = spec.run(s, s.olive);
      await paused(g, pending); // Olive's change holds the workspace inside its transaction...
      let transferDone = false;
      const t = transfer(s.ws, s.olive, s.bob).then((r) => {
        transferDone = true;
        return r;
      });
      // ...so the transfer cannot commit in the meantime (it retries on the write conflict).
      await new Promise((r) => setTimeout(r, 400));
      expect(transferDone).toBe(false);
      expect(await owners(s.ws)).toBe(s.olive.id);
      g.release();
      const res = await pending;
      expect(res.status, JSON.stringify(res.json)).toBe(spec.okStatus);
      const tr = await t;
      expect(tr.status, JSON.stringify(tr.json)).toBe(200);
      expect(await spec.applied(s)).toBe(true);
      expect(await owners(s.ws)).toBe(s.bob.id);
      expect(await roleOf(s.ws, s.olive)).toBe('editor');
      // The change landed while Olive was the owner; she cannot repeat it now.
      expect((await spec.run(s, s.olive)).status).toBe(403);
    });
  }

  it('a role change to the recipient committed first is what the transfer audit records', async () => {
    const s = await setup();
    const g = gate('changeRole');
    server.workspaces.testHooks.afterOwnerGuard = g.hook;
    const pending = call('PATCH', `/api/workspaces/${s.ws.id}/members/${s.bob.id}`, s.olive, { role: 'viewer' });
    await paused(g, pending);
    const t = transfer(s.ws, s.olive, s.bob);
    await new Promise((r) => setTimeout(r, 200));
    g.release();
    expect((await pending).status).toBe(200);
    expect((await t).status).toBe(200);
    expect(await owners(s.ws)).toBe(s.bob.id);
    const audit = await server.db.auditEvents.findOne({ type: 'ownership_transferred', workspaceId: oid(s.ws.id) });
    expect(audit.previousRole).toBe('viewer');
  });

  it('removing the recipient first makes the transfer fail with 409; the owner stays the owner', async () => {
    const s = await setup();
    const g = gate('removeMember');
    server.workspaces.testHooks.afterOwnerGuard = g.hook;
    const pending = call('DELETE', `/api/workspaces/${s.ws.id}/members/${s.bob.id}`, s.olive);
    await paused(g, pending);
    const t = transfer(s.ws, s.olive, s.bob);
    await new Promise((r) => setTimeout(r, 200));
    g.release();
    expect((await pending).status).toBe(204);
    const tr = await t;
    expect([404, 409]).toContain(tr.status);
    expect(await owners(s.ws)).toBe(s.olive.id);
    expect(await roleOf(s.ws, s.bob)).toBe(null);
    expect(await server.db.auditEvents.countDocuments({ type: 'ownership_transferred', workspaceId: oid(s.ws.id) })).toBe(0);
  });

  it('a member change authorized before the workspace was deleted gets 404 and changes nothing', async () => {
    const s = await setup();
    const g = gate('addMember');
    server.workspaces.testHooks.afterOwnerCheck = g.hook;
    const pending = MEMBER_OPS.addMember.run(s, s.olive);
    await paused(g, pending);
    expect((await call('DELETE', `/api/workspaces/${s.ws.id}`, s.olive)).status).toBe(200);
    g.release();
    expect((await pending).status).toBe(404);
    expect(await roleOf(s.ws, s.dan)).toBe(null);
  });

  it('leaving is not an owner action: an editor can still leave while a transfer happens', async () => {
    const s = await setup();
    const t = transfer(s.ws, s.olive, s.bob);
    const leave = call('DELETE', `/api/workspaces/${s.ws.id}/members/${s.carol.id}`, s.carol);
    expect((await t).status).toBe(200);
    expect((await leave).status).toBe(204);
    expect(await roleOf(s.ws, s.carol)).toBe(null);
    expect(await owners(s.ws)).toBe(s.bob.id);
  });

  it('editors, viewers and outsiders remain unauthorized; the new owner manages normally', async () => {
    const s = await setup();
    expect((await call('PATCH', `/api/workspaces/${s.ws.id}/members/${s.carol.id}`, s.olive, { role: 'viewer' })).status).toBe(200);
    expect((await transfer(s.ws, s.olive, s.bob)).status).toBe(200);
    // Olive (now editor), Carol (viewer) and Dan (outsider) cannot manage members.
    for (const [who, status] of [
      [s.olive, 403],
      [s.carol, 403],
      [s.dan, 404],
    ]) {
      expect((await call('POST', `/api/workspaces/${s.ws.id}/members`, who, { email: s.dan.email })).status).toBe(status);
      expect((await call('PATCH', `/api/workspaces/${s.ws.id}/members/${s.olive.id}`, who, { role: 'viewer' })).status).toBe(status);
      expect((await call('POST', `/api/workspaces/${s.ws.id}/invitations`, who, { email: `${unique('x')}@example.test`, delivery: 'manual' })).status).toBe(status);
    }
    expect((await call('DELETE', `/api/workspaces/${s.ws.id}/members/${s.olive.id}`, s.carol)).status).toBe(403);
    expect(await roleOf(s.ws, s.olive)).toBe('editor');
    // Bob manages normally.
    expect((await call('PATCH', `/api/workspaces/${s.ws.id}/members/${s.carol.id}`, s.bob, { role: 'editor' })).status).toBe(200);
    expect((await call('POST', `/api/workspaces/${s.ws.id}/members`, s.bob, { email: s.dan.email })).status).toBe(201);
    expect((await call('DELETE', `/api/workspaces/${s.ws.id}/members/${s.dan.id}`, s.bob)).status).toBe(204);
    expect(await owners(s.ws)).toBe(s.bob.id);
  });
});

describe('owner-only invitation changes racing an ownership transfer', () => {
  const invite = (s, as, email, delivery = 'manual') => call('POST', `/api/workspaces/${s.ws.id}/invitations`, as, { email, delivery });

  it('create: authorized before the transfer → 403, no invitation stored', async () => {
    const s = await setup();
    const email = `${unique('late')}@example.test`;
    const g = gate('create');
    server.invitations.testHooks.afterOwnerCheck = g.hook;
    const pending = invite(s, s.olive, email);
    await paused(g, pending);
    expect((await transfer(s.ws, s.olive, s.bob)).status).toBe(200);
    g.release();
    const res = await pending;
    expect(res.status).toBe(403);
    expect(res.json.link).toBeUndefined();
    expect(await server.db.invitations.countDocuments({ workspaceId: oid(s.ws.id), email })).toBe(0);
    expect((await invite(s, s.bob, email)).status).toBe(201);
  });

  it('revoke: authorized before the transfer → 403, the invitation stays pending', async () => {
    const s = await setup();
    const created = await invite(s, s.olive, `${unique('keep')}@example.test`);
    expect(created.status).toBe(201);
    const id = created.json.invitation.id;
    const g = gate('revoke');
    server.invitations.testHooks.afterOwnerCheck = g.hook;
    const pending = call('DELETE', `/api/workspaces/${s.ws.id}/invitations/${id}`, s.olive);
    await paused(g, pending);
    expect((await transfer(s.ws, s.olive, s.bob)).status).toBe(200);
    g.release();
    expect((await pending).status).toBe(403);
    expect((await server.db.invitations.findOne({ _id: oid(id) })).status).toBe('pending');
    expect((await call('DELETE', `/api/workspaces/${s.ws.id}/invitations/${id}`, s.bob)).status).toBe(200);
  });

  it('send: authorized before the transfer → 403, the stored token and expiry are unchanged', async () => {
    const s = await setup();
    const created = await invite(s, s.olive, `${unique('resend')}@example.test`);
    const id = created.json.invitation.id;
    const before = await server.db.invitations.findOne({ _id: oid(id) });
    const g = gate('send');
    server.invitations.testHooks.afterOwnerCheck = g.hook;
    const pending = call('POST', `/api/workspaces/${s.ws.id}/invitations/${id}/send`, s.olive, {});
    await paused(g, pending);
    expect((await transfer(s.ws, s.olive, s.bob)).status).toBe(200);
    g.release();
    expect((await pending).status).toBe(403);
    const after = await server.db.invitations.findOne({ _id: oid(id) });
    expect(after.tokenHash).toBe(before.tokenHash);
    expect(after.expiresAt.getTime()).toBe(before.expiresAt.getTime());
    expect(after.delivery).toBe('manual');
  });
});

describe('owner purge ("Delete forever") racing an ownership transfer or a workspace deletion', () => {
  /** Trashes the workspace's seeded README (it has real edit history) and returns it. */
  async function trashedReadme(s) {
    const { nodes } = (await call('GET', `/api/workspaces/${s.ws.id}/files`, s.olive)).json;
    const readme = nodes.find((x) => x.name === 'README.md');
    expect((await call('DELETE', `/api/files/${readme.id}`, s.olive)).status).toBe(200);
    const history = await server.db.docUpdates.countDocuments({ fileId: oid(readme.id) });
    expect(history).toBeGreaterThan(0);
    return { id: readme.id, history };
  }
  const purge = (file, as) => call('DELETE', `/api/files/${file.id}/purge`, as);
  const fileState = async (file) => (await server.db.files.findOne({ _id: oid(file.id) }))?.state ?? null;
  const historyOf = (file) => server.db.docUpdates.countDocuments({ fileId: oid(file.id) });

  it('authorized before the transfer, committed after it → 403; the file stays in the trash with its history', async () => {
    const s = await setup();
    const file = await trashedReadme(s);
    const other = await setup(); // another workspace's history must not change either
    const otherFile = await trashedReadme(other);
    const g = gate('purgeNode');
    server.workspaces.testHooks.afterOwnerCheck = g.hook;
    const pending = purge(file, s.olive);
    await paused(g, pending);
    expect((await transfer(s.ws, s.olive, s.bob)).status).toBe(200);
    g.release();
    const res = await pending;
    expect(res.status, JSON.stringify(res.json)).toBe(403);
    expect(res.json.error.code).toBe('forbidden');
    expect(await fileState(file)).toBe('trashed');
    expect(await historyOf(file)).toBe(file.history);
    expect(await owners(s.ws)).toBe(s.bob.id);
    // Still listed in the trash, restorable, and the new owner can purge it normally.
    expect((await call('GET', `/api/workspaces/${s.ws.id}/trash`, s.bob)).json.items.map((i) => i.id)).toContain(file.id);
    expect((await purge(file, s.olive)).status).toBe(403);
    const ok = await purge(file, s.bob);
    expect(ok.status, JSON.stringify(ok.json)).toBe(200);
    expect(await fileState(file)).toBe(null);
    expect(await historyOf(file)).toBe(0);
    expect(await historyOf(otherFile)).toBe(otherFile.history);
    expect(await fileState(otherFile)).toBe('trashed');
  });

  it('committed before the transfer → purged; the transfer waits for it, then succeeds', async () => {
    const s = await setup();
    const file = await trashedReadme(s);
    const g = gate('purgeNode');
    server.workspaces.testHooks.afterOwnerGuard = g.hook;
    const pending = purge(file, s.olive);
    await paused(g, pending);
    let transferDone = false;
    const t = transfer(s.ws, s.olive, s.bob).then((r) => {
      transferDone = true;
      return r;
    });
    await new Promise((r) => setTimeout(r, 400));
    expect(transferDone).toBe(false);
    expect(await owners(s.ws)).toBe(s.olive.id);
    g.release();
    const res = await pending;
    expect(res.status, JSON.stringify(res.json)).toBe(200);
    expect(res.json.purged).toContain(file.id);
    expect((await t).status).toBe(200);
    expect(await fileState(file)).toBe(null);
    expect(await historyOf(file)).toBe(0);
    expect(await owners(s.ws)).toBe(s.bob.id);
  });

  it('authorized before the workspace was deleted → 404; after restore the file is still in the trash with its history', async () => {
    const s = await setup();
    const file = await trashedReadme(s);
    const g = gate('purgeNode');
    server.workspaces.testHooks.afterOwnerCheck = g.hook;
    const pending = purge(file, s.olive);
    await paused(g, pending);
    expect((await call('DELETE', `/api/workspaces/${s.ws.id}`, s.olive)).status).toBe(200);
    g.release();
    expect((await pending).status).toBe(404);
    expect(await fileState(file)).toBe('trashed');
    expect(await historyOf(file)).toBe(file.history);
    expect((await call('POST', `/api/workspaces/${s.ws.id}/restore`, s.olive, {})).status).toBe(200);
    expect((await call('GET', `/api/workspaces/${s.ws.id}/trash`, s.olive)).json.items.map((i) => i.id)).toContain(file.id);
    expect(await historyOf(file)).toBe(file.history);
  });

  it('a purge holding the workspace makes a workspace deletion wait, then the deletion succeeds', async () => {
    const s = await setup();
    const file = await trashedReadme(s);
    const g = gate('purgeNode');
    server.workspaces.testHooks.afterOwnerGuard = g.hook;
    const pending = purge(file, s.olive);
    await paused(g, pending);
    const d = call('DELETE', `/api/workspaces/${s.ws.id}`, s.olive);
    await new Promise((r) => setTimeout(r, 300));
    expect((await server.db.workspaces.findOne({ _id: oid(s.ws.id) })).state).toBe('active');
    g.release();
    expect((await pending).status).toBe(200);
    expect((await d).status).toBe(200);
    expect(await fileState(file)).toBe(null);
    expect((await server.db.workspaces.findOne({ _id: oid(s.ws.id) })).state).toBe('trashed');
  });

  it('editors, viewers and outsiders cannot purge; the 30-day sweeper still purges whoever owns the workspace', async () => {
    const s = await setup();
    const file = await trashedReadme(s);
    expect((await call('PATCH', `/api/workspaces/${s.ws.id}/members/${s.carol.id}`, s.olive, { role: 'viewer' })).status).toBe(200);
    expect((await transfer(s.ws, s.olive, s.bob)).status).toBe(200);
    for (const [who, status] of [
      [s.olive, 403], // editor now
      [s.carol, 403], // viewer
      [s.dan, 404], // outsider
    ]) {
      const res = await purge(file, who);
      expect(res.status).toBe(status);
    }
    expect(await fileState(file)).toBe('trashed');
    expect(await historyOf(file)).toBe(file.history);
    // Retention is unchanged: the system sweeper is not an owner action.
    await server.db.files.updateOne({ _id: oid(file.id) }, { $set: { trashedAt: new Date(Date.now() - 31 * 24 * 3600 * 1000) } });
    const summary = await server.workspaces.lifecycle.sweep();
    expect(summary.expired).toBeGreaterThanOrEqual(1);
    expect(await fileState(file)).toBe(null);
    expect(await historyOf(file)).toBe(0);
  });
});
