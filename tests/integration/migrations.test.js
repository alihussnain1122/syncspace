import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { connectDatabase } from '../../server/db.js';
import { createLogger } from '../../server/lib/logger.js';
import { MIGRATIONS } from '../../server/migrations/index.js';
import { MigrationError, runMigrations } from '../../server/migrations/runner.js';
import { startMongo, testDbName, withDatabase } from '../helpers/harness.js';

// M1-T4: migration runner and schema_migrations.

const run = promisify(execFile);
const quiet = { warn() {}, error() {}, log() {} };

function capture() {
  const lines = [];
  const logger = createLogger({ stream: { write: (l) => lines.push(l) } });
  return { logger, records: () => lines.map((l) => JSON.parse(l)) };
}

let mongod;
let n = 0;
async function freshDb() {
  n += 1;
  const uri = withDatabase(mongod.getUri(), testDbName(`migrations-${process.pid}-${n}`));
  return { uri, db: await connectDatabase(uri, { logger: quiet }) };
}

const markers = (db) => db.client.db().collection('test_markers');

function counting(id, calls, { fail = false, verify = true } = {}) {
  return {
    id,
    description: `test ${id}`,
    async up(db) {
      calls.push(id);
      if (fail) throw new Error(`boom in ${id}`);
      await markers(db).updateOne({ _id: `marker-${id}` }, { $set: { done: true } }, { upsert: true });
    },
    async verify(db) {
      return verify && Boolean(await markers(db).findOne({ _id: `marker-${id}` }));
    },
  };
}

beforeAll(async () => {
  mongod = await startMongo();
});
afterAll(async () => {
  await mongod?.stop();
});

describe('migration runner (M1-T4)', () => {
  it('ships well-formed migrations: unique architecture ids, each with up and verify', () => {
    const ids = MIGRATIONS.map((m) => m.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const m of MIGRATIONS) {
      expect(m.id).toMatch(/^M-\d{3}-[a-z0-9-]+$/);
      expect(typeof m.up).toBe('function');
      expect(typeof m.verify).toBe('function');
    }
    expect(ids).toContain('M-005-file-size-audit');
  });

  it('applies pending migrations in order and records them; running twice is a no-op', async () => {
    const { db } = await freshDb();
    try {
      const calls = [];
      const list = [counting('M-T01', calls), counting('M-T02', calls)];
      expect(await runMigrations(db, { migrations: list, logger: quiet })).toEqual({ applied: ['M-T01', 'M-T02'], pending: [] });
      const rows = await db.schemaMigrations.find({}).sort({ _id: 1 }).toArray();
      expect(rows.map((r) => r._id)).toEqual(['M-T01', 'M-T02']);
      expect(rows[0]).toMatchObject({ description: 'test M-T01' });
      expect(rows[0].appliedAt).toBeInstanceOf(Date);

      expect(await runMigrations(db, { migrations: list, logger: quiet })).toEqual({ applied: [], pending: [] });
      expect(calls).toEqual(['M-T01', 'M-T02']);
      expect(await db.schemaMigrations.countDocuments()).toBe(2);
    } finally {
      await db.close();
    }
  });

  it('a failing migration throws, logs the error, records nothing and stops later migrations', async () => {
    const { db } = await freshDb();
    try {
      const calls = [];
      const log = capture();
      const list = [counting('M-T01', calls), counting('M-T02', calls, { fail: true }), counting('M-T03', calls)];
      const err = await runMigrations(db, { migrations: list, logger: log.logger }).catch((e) => e);
      expect(err).toBeInstanceOf(MigrationError);
      expect(err).toMatchObject({ migration: 'M-T02', logged: true });
      expect(calls).toEqual(['M-T01', 'M-T02']);
      expect((await db.schemaMigrations.find({}).toArray()).map((r) => r._id)).toEqual(['M-T01']);
      const failure = log.records().find((r) => r.event === 'migration.failed');
      expect(failure).toMatchObject({ level: 'error', migration: 'M-T02', err: { message: 'boom in M-T02' } });

      // After a fix, the next run resumes with the failed migration.
      const fixed = [counting('M-T01', calls), counting('M-T02', calls), counting('M-T03', calls)];
      expect((await runMigrations(db, { migrations: fixed, logger: quiet })).applied).toEqual(['M-T02', 'M-T03']);
    } finally {
      await db.close();
    }
  });

  it('treats a failed verification as a failure', async () => {
    const { db } = await freshDb();
    try {
      const err = await runMigrations(db, { migrations: [counting('M-T01', [], { verify: false })], logger: quiet }).catch((e) => e);
      expect(err).toBeInstanceOf(MigrationError);
      expect(await db.schemaMigrations.countDocuments()).toBe(0);
    } finally {
      await db.close();
    }
  });

  it('a dry run reports pending migrations and applies nothing', async () => {
    const { db } = await freshDb();
    try {
      const calls = [];
      expect(await runMigrations(db, { migrations: [counting('M-T01', calls)], logger: quiet, dryRun: true })).toEqual({ applied: [], pending: ['M-T01'] });
      expect(calls).toEqual([]);
      expect(await db.schemaMigrations.countDocuments()).toBe(0);
    } finally {
      await db.close();
    }
  });

  it('with no migrations it does not touch or wait for the database', async () => {
    const unreachable = { ping: () => { throw new Error('must not be called'); }, schemaMigrations: new Proxy({}, { get() { throw new Error('must not be called'); } }) };
    expect(await runMigrations(unreachable, { migrations: [], logger: quiet })).toEqual({ applied: [], pending: [] });
  });

  it('rejects duplicate migration ids', async () => {
    await expect(runMigrations({}, { migrations: [counting('M-T01', []), counting('M-T01', [])], logger: quiet })).rejects.toThrow(/Duplicate migration ids/);
  });

  it('fails with a clear error when MongoDB stays unreachable', async () => {
    const down = { ping: async () => false };
    await expect(runMigrations(down, { migrations: [counting('M-T01', [])], logger: quiet, dbTimeoutMs: 600 })).rejects.toThrow(/MongoDB unreachable/);
  });

  it('the CLI exits 0 twice in a row against a real database', async () => {
    const { uri, db } = await freshDb();
    await db.close();
    const env = { ...process.env, NODE_ENV: 'development', MONGODB_URI: uri, LOG_LEVEL: 'info' };
    const runCli = async () => (await run(process.execPath, ['scripts/migrate.js'], { env })).stdout.trim().split('\n').map((l) => JSON.parse(l));
    const first = await runCli();
    const applied = first.filter((r) => r.event === 'migration.applied').map((r) => r.migration);
    expect(applied).toEqual(MIGRATIONS.map((m) => m.id));
    const second = await runCli();
    expect(second.some((r) => r.event === 'migration.applied')).toBe(false);
    expect(second.find((r) => r.event === 'migration.status')?.pending).toEqual([]);
  });
});
