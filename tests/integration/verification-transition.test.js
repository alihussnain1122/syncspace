import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { ObjectId } from 'mongodb';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { M004_INDEXES, m004M4Indexes } from '../../server/migrations/m004-m4-indexes.js';
import { M008_ID, membershipsFingerprint } from '../../server/migrations/m008-verification-report.js';
import { MIGRATIONS } from '../../server/migrations/index.js';
import { runMigrations } from '../../server/migrations/runner.js';
import { addMember, createFile, createWorkspace, openFile, registerUser, request, startMongo, startServer, verifyEmail, waitFor } from '../helpers/harness.js';

// M4-T15 / migrations M-004 and M-008 on a database with Phase 1 data:
// unverified accounts that already hold memberships keep every membership and
// role, the report counts them correctly, and they can still open and edit
// their files. Also: M-004 creates the M4 indexes, idempotently.

const quiet = { info() {}, warn() {}, error() {}, log() {} };
let mongod;
let server;
let dir;
const people = {};
const spaces = {};

beforeAll(async () => {
  mongod = await startMongo();
  server = await startServer(mongod.getUri(), { dbName: 'verification-transition-test' });
  dir = await mkdtemp(path.join(tmpdir(), 'ss-m008-'));
  for (const name of ['alice', 'bob', 'carol', 'dave', 'vera']) people[name] = await registerUser(server.baseUrl, name);
  spaces.one = await createWorkspace(server.baseUrl, people.alice, 'Alice space');
  spaces.two = await createWorkspace(server.baseUrl, people.carol, 'Carol space');
  spaces.file = await createFile(server.baseUrl, people.alice, spaces.one.id, 'shared.js');
  // Phase 1 memberships: granted before verification existed, so Bob is unverified
  // and holds memberships in two workspaces (editor in one, viewer in the other).
  const oid = (id) => new ObjectId(id);
  await server.db.memberships.insertMany([
    { workspaceId: oid(spaces.one.id), userId: oid(people.bob.id), role: 'editor', createdAt: new Date() },
    { workspaceId: oid(spaces.two.id), userId: oid(people.bob.id), role: 'viewer', createdAt: new Date() },
  ]);
  // A Phase 2 member, verified before being added.
  await verifyEmail(server, people.vera);
  expect((await addMember(server.baseUrl, people.alice, spaces.one.id, people.vera.email)).status).toBe(201);
});

afterAll(async () => {
  await server?.stop();
  await mongod?.stop();
  if (dir) await rm(dir, { recursive: true, force: true });
});

async function backupFile() {
  const p = path.join(dir, `dump-${Date.now()}.archive`);
  await writeFile(p, 'stand-in for a mongodump archive taken just before migrating');
  return p;
}

describe('verified-identity transition (M-004, M-008, M4-T15)', () => {
  it('runs every migration without changing any membership, and reports the unverified members', async () => {
    const memberRows = async () =>
      (await server.db.memberships.find({}, { projection: { _id: 0, workspaceId: 1, userId: 1, role: 1 } }).toArray())
        .map((m) => `${m.workspaceId}:${m.userId}:${m.role}`)
        .sort();
    const rowsBefore = await memberRows();
    const before = await membershipsFingerprint(server.db);
    expect(before.count).toBe(5);

    const { applied } = await runMigrations(server.db, { logger: quiet, backupPath: await backupFile() });
    expect(applied).toEqual(MIGRATIONS.map((m) => m.id));
    expect(await memberRows()).toEqual(rowsBefore);
    expect(await membershipsFingerprint(server.db)).toEqual(before);

    const reports = await server.db.migrationReports.find({ migration: M008_ID }).toArray();
    expect(reports).toHaveLength(1);
    expect(reports[0].summary).toEqual({
      accounts: 5,
      unverifiedAccounts: 4, // alice, bob, carol, dave
      unverifiedAccountsWithMemberships: 3, // alice, bob, carol
      membershipsHeldByUnverified: 4, // alice 1, carol 1, bob 2
      unverifiedAccountsOwningWorkspaces: 2, // alice, carol
    });
    expect(reports[0].details.memberships).toEqual(before);
    // Counts and a fingerprint only: no addresses or names.
    const json = JSON.stringify(reports[0]);
    for (const p of Object.values(people)) {
      expect(json).not.toContain(p.email);
      expect(json).not.toContain(p.id);
    }

    // Re-running is a no-op: nothing applied, still one report, memberships unchanged.
    expect((await runMigrations(server.db, { logger: quiet })).applied).toEqual([]);
    expect(await server.db.migrationReports.countDocuments({ migration: M008_ID })).toBe(1);
    expect(await membershipsFingerprint(server.db)).toEqual(before);
  });

  it('M-004 created the M4 indexes (and no M5/M6 ones), and re-running it is harmless', async () => {
    for (const [collection, key, options] of M004_INDEXES) {
      const idx = (await server.db[collection].listIndexes().toArray()).find((i) => i.name === options.name);
      expect(idx, options.name).toBeTruthy();
      expect(idx.key).toEqual(key);
      if (options.unique) expect(idx.unique).toBe(true);
      if (options.expireAfterSeconds !== undefined) expect(idx.expireAfterSeconds).toBe(options.expireAfterSeconds);
      if (options.partialFilterExpression) expect(idx.partialFilterExpression).toEqual(options.partialFilterExpression);
    }
    const names = (await server.db.client.db().listCollections({}, { nameOnly: true }).toArray()).map((c) => c.name);
    expect(names).not.toContain('activity');
    await m004M4Indexes.up(server.db, { logger: quiet });
    expect(await m004M4Indexes.verify(server.db)).toBe(true);
    // The pending-invitation index allows one pending invitation per workspace and address.
    const inv = { workspaceId: new ObjectId(), email: 'x@example.test', status: 'pending' };
    await server.db.invitations.insertOne({ ...inv, tokenHash: 'h1', expiresAt: new Date() });
    await expect(server.db.invitations.insertOne({ ...inv, tokenHash: 'h2', expiresAt: new Date() })).rejects.toMatchObject({ code: 11000 });
    await server.db.invitations.insertOne({ ...inv, status: 'revoked', tokenHash: 'h3', expiresAt: new Date() });
    await server.db.invitations.deleteMany({ email: 'x@example.test' });
  });

  it('an unverified Phase 1 member still opens and edits files, with the same role', async () => {
    const bob = people.bob;
    expect((await request(server.baseUrl, '/api/auth/me', { cookie: bob.cookie })).json.user.emailVerified).toBe(false);
    expect((await request(server.baseUrl, `/api/workspaces/${spaces.one.id}`, { cookie: bob.cookie })).json.workspace.role).toBe('editor');
    expect((await request(server.baseUrl, `/api/workspaces/${spaces.two.id}`, { cookie: bob.cookie })).json.workspace.role).toBe('viewer');
    const s = openFile(server, bob, spaces.file.id);
    try {
      await waitFor(() => s.state.synced, { message: 'bob synced' });
      s.ytext.insert(0, 'edited by an unverified Phase 1 member\n');
      await waitFor(() => s.status.kind === 'saved', { message: 'saved' });
    } finally {
      s.destroy();
    }
    const fresh = openFile(server, people.alice, spaces.file.id);
    try {
      await waitFor(() => fresh.state.synced, { message: 'alice synced' });
      expect(fresh.ytext.toString()).toBe('edited by an unverified Phase 1 member\n');
    } finally {
      fresh.destroy();
    }
  });
});
