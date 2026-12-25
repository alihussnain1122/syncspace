import { spawn } from 'node:child_process';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { REPLICA_SET_REMEDIATION, ReplicaSetRequiredError, connectDatabase } from '../../server/db.js';
import { startMongo, testDbName, withDatabase } from '../helpers/harness.js';

// Phase 2 M2-T2 (D2-1): the test database is a real single-node replica set,
// transactions work against it (no mocks), and the server refuses to start
// against a standalone mongod with remediation instructions.

const quiet = { warn() {}, error() {}, log() {} };
let replSet;
let standalone;

beforeAll(async () => {
  replSet = await startMongo();
  standalone = await MongoMemoryServer.create();
});
afterAll(async () => {
  await replSet?.stop();
  await standalone?.stop();
});

describe('replica set (M2-T2)', () => {
  it('the harness database is a replica set with a primary', async () => {
    const db = await connectDatabase(withDatabase(replSet.getUri(), testDbName('rs-hello')), { logger: quiet, requireReplicaSet: true });
    try {
      const hello = await db.client.db().admin().command({ hello: 1 });
      expect(hello.setName).toBeTruthy();
      expect(hello.isWritablePrimary).toBe(true);
    } finally {
      await db.close();
    }
  });

  it('commits a multi-collection transaction atomically, invisible to other readers until commit', async () => {
    const db = await connectDatabase(withDatabase(replSet.getUri(), testDbName('rs-commit')), { logger: quiet });
    const raw = db.client.db();
    try {
      await raw.collection('a').insertOne({ _id: 'seed' }); // collections exist before the transaction
      await raw.collection('b').insertOne({ _id: 'seed' });
      const session = db.client.startSession();
      try {
        await session.withTransaction(async () => {
          await raw.collection('a').insertOne({ _id: 'tx' }, { session });
          await raw.collection('b').insertOne({ _id: 'tx' }, { session });
          // Snapshot isolation: a reader outside the transaction does not see the writes yet.
          expect(await raw.collection('a').findOne({ _id: 'tx' })).toBeNull();
        });
      } finally {
        await session.endSession();
      }
      expect(await raw.collection('a').findOne({ _id: 'tx' })).toEqual({ _id: 'tx' });
      expect(await raw.collection('b').findOne({ _id: 'tx' })).toEqual({ _id: 'tx' });
    } finally {
      await db.close();
    }
  });

  it('rolls back every write when the transaction aborts', async () => {
    const db = await connectDatabase(withDatabase(replSet.getUri(), testDbName('rs-abort')), { logger: quiet });
    const raw = db.client.db();
    try {
      await raw.collection('a').insertOne({ _id: 'seed' });
      await raw.collection('b').insertOne({ _id: 'seed' });
      const session = db.client.startSession();
      const err = await session
        .withTransaction(async () => {
          await raw.collection('a').insertOne({ _id: 'partial' }, { session });
          await raw.collection('b').insertOne({ _id: 'partial' }, { session });
          throw new Error('fault injected after two writes');
        })
        .catch((e) => e)
        .finally(() => session.endSession());
      expect(err.message).toBe('fault injected after two writes');
      expect(await raw.collection('a').findOne({ _id: 'partial' })).toBeNull();
      expect(await raw.collection('b').findOne({ _id: 'partial' })).toBeNull();
    } finally {
      await db.close();
    }
  });

  it('aborts a transaction that conflicts with a concurrent write to the same document', async () => {
    const db = await connectDatabase(withDatabase(replSet.getUri(), testDbName('rs-conflict')), { logger: quiet });
    const raw = db.client.db();
    try {
      await raw.collection('c').insertOne({ _id: 'doc', n: 0 });
      const session = db.client.startSession();
      try {
        session.startTransaction();
        await raw.collection('c').updateOne({ _id: 'doc' }, { $inc: { n: 1 } }, { session });
        // A write outside the transaction to the same document hits the transaction's write lock.
        const outside = await raw.collection('c').updateOne({ _id: 'doc' }, { $inc: { n: 10 } }, { maxTimeMS: 300 }).catch((e) => e);
        expect(outside).toBeInstanceOf(Error);
        await session.commitTransaction();
      } finally {
        await session.endSession();
      }
      expect((await raw.collection('c').findOne({ _id: 'doc' })).n).toBe(1);
    } finally {
      await db.close();
    }
  });
});

describe('standalone server is refused (M2-T2)', () => {
  it('connectDatabase rejects with the remediation message when a replica set is required', async () => {
    const err = await connectDatabase(withDatabase(standalone.getUri(), 'standalone'), { logger: quiet, requireReplicaSet: true }).catch((e) => e);
    expect(err).toBeInstanceOf(ReplicaSetRequiredError);
    expect(err.message).toBe(REPLICA_SET_REMEDIATION);
    expect(err.message).toContain('replicaSet=rs0');
  });

  it('connectDatabase still accepts a standalone server when not required (scripts, Phase 1 tests)', async () => {
    const db = await connectDatabase(withDatabase(standalone.getUri(), 'standalone-ok'), { logger: quiet });
    await db.close();
  });

  it('server.js exits with code 1 and prints the remediation before starting Next.js', async () => {
    const env = { ...process.env, NODE_ENV: 'development', MONGODB_URI: withDatabase(standalone.getUri(), 'standalone-app'), PORT: '3996', APP_ORIGIN: 'http://localhost:3996', LOG_LEVEL: 'info' };
    const child = spawn(process.execPath, ['server.js'], { env });
    let out = '';
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (out += d));
    const code = await new Promise((resolve) => child.on('exit', resolve));
    expect(code).toBe(1);
    const line = out.split('\n').find((l) => l.includes('"event":"db.replica_set_required"'));
    expect(line).toBeTruthy();
    const record = JSON.parse(line);
    expect(record.level).toBe('error');
    expect(record.remediation).toBe(REPLICA_SET_REMEDIATION);
    expect(out).not.toContain('"event":"server.ready"');
  });
});
