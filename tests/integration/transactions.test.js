import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { registerUser, request, startMongo, startServer } from '../helpers/harness.js';
import { withTransaction } from '../../server/lib/transactions.js';

// M2-T13: transactions as defence in depth (architecture §2.4), on a real
// replica set. Fault injection proves workspace creation is all-or-nothing.

let mongod;
let server;
let alice;

beforeAll(async () => {
  mongod = await startMongo();
  server = await startServer(mongod.getUri(), { dbName: 'transactions-test' });
  alice = await registerUser(server.baseUrl, 'Alice');
});

afterAll(async () => {
  await server?.stop();
  await mongod?.stop();
});

async function counts() {
  const db = server.db;
  return {
    workspaces: await db.workspaces.countDocuments({}),
    memberships: await db.memberships.countDocuments({}),
    files: await db.files.countDocuments({}),
    docUpdates: await db.docUpdates.countDocuments({}),
  };
}

describe('workspace creation is atomic (M2-T13)', () => {
  it('a failure after the workspace, membership and README record were written leaves no partial records', async () => {
    const before = await counts();
    server.workspaces.testHooks.beforeSeed = async () => {
      throw new Error('injected fault before the seed update');
    };
    try {
      const res = await request(server.baseUrl, '/api/workspaces', { method: 'POST', cookie: alice.cookie, body: { name: 'Doomed' } });
      expect(res.status).toBe(500);
    } finally {
      delete server.workspaces.testHooks.beforeSeed;
    }
    expect(await counts()).toEqual(before);
    expect(await server.db.workspaces.findOne({ name: 'Doomed' })).toBeNull();
    const list = await request(server.baseUrl, '/api/workspaces', { cookie: alice.cookie });
    expect(list.json.workspaces.map((w) => w.name)).not.toContain('Doomed');
  });

  it('without a fault, all four records are written together', async () => {
    const before = await counts();
    const res = await request(server.baseUrl, '/api/workspaces', { method: 'POST', cookie: alice.cookie, body: { name: 'Fine' } });
    expect(res.status).toBe(201);
    expect(await counts()).toEqual({
      workspaces: before.workspaces + 1,
      memberships: before.memberships + 1,
      files: before.files + 1,
      docUpdates: before.docUpdates + 1,
    });
  });

  it('withTransaction rolls back every write of a failed callback and returns the result of a committed one', async () => {
    const coll = server.db.client.db('transactions-test').collection('tx_probe');
    await coll.insertOne({ _id: 'seed' });
    await expect(
      withTransaction(server.db, async (session) => {
        await coll.insertOne({ _id: 'a' }, { session });
        await coll.updateOne({ _id: 'seed' }, { $set: { touched: true } }, { session });
        throw new Error('abort');
      }),
    ).rejects.toThrow('abort');
    expect(await coll.find({}).toArray()).toEqual([{ _id: 'seed' }]);
    const result = await withTransaction(server.db, async (session) => {
      await coll.insertOne({ _id: 'b' }, { session });
      return 'committed';
    });
    expect(result).toBe('committed');
    expect(await coll.countDocuments({})).toBe(2);
  });
});
