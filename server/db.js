import { MongoClient } from 'mongodb';
import { defaultLogger } from './lib/logger.js';

// Owns the MongoDB connection and collection handles.
//
// The official driver closes its topology after a failed (auto-)connect and
// never recovers on its own (subsequent calls throw MongoTopologyClosedError).
// To survive "MongoDB was down at startup / restarted", collection handles are
// thin proxies onto the *current* client, and a health monitor replaces the
// client after a failed ping. While the database is unreachable operations
// fail fast and are surfaced to clients as 503.

const COLLECTIONS = {
  users: 'users',
  sessions: 'sessions',
  workspaces: 'workspaces',
  memberships: 'memberships',
  files: 'files',
  docUpdates: 'doc_updates',
  schemaMigrations: 'schema_migrations',
};

export async function connectDatabase(uri, { logger = defaultLogger, healthIntervalMs = 3000 } = {}) {
  const options = { serverSelectionTimeoutMS: 3000, connectTimeoutMS: 3000, maxPoolSize: 20 };
  let client = new MongoClient(uri, options);
  let closed = false;
  let healthy = false;
  let warned = false;

  function replaceClient() {
    const old = client;
    client = new MongoClient(uri, options);
    old.close().catch(() => {});
  }

  const handleFor = (name) =>
    new Proxy(
      {},
      {
        get(_target, prop) {
          const collection = client.db().collection(name);
          const value = collection[prop];
          return typeof value === 'function' ? value.bind(collection) : value;
        },
      },
    );
  const collections = Object.fromEntries(Object.entries(COLLECTIONS).map(([key, name]) => [key, handleFor(name)]));

  async function ping() {
    try {
      await client.db().command({ ping: 1 });
      return true;
    } catch {
      return false;
    }
  }

  async function ensureIndexes() {
    await Promise.all([
      collections.users.createIndex({ email: 1 }, { unique: true }),
      collections.sessions.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 }),
      collections.sessions.createIndex({ userId: 1 }),
      collections.memberships.createIndex({ workspaceId: 1, userId: 1 }, { unique: true }),
      collections.memberships.createIndex({ userId: 1 }),
      collections.files.createIndex({ workspaceId: 1, parentId: 1, name: 1 }, { unique: true }),
      collections.docUpdates.createIndex({ fileId: 1, _id: 1 }),
    ]);
  }

  let resolveIndexed;
  const indexed = new Promise((r) => {
    resolveIndexed = r;
  });
  let indexesDone = false;

  async function check() {
    if (closed) return;
    const ok = await ping();
    if (closed) return;
    if (ok) {
      if (!healthy) logger.info?.('db.connected', 'Connected to MongoDB');
      healthy = true;
      warned = false;
      if (!indexesDone) {
        try {
          await ensureIndexes();
          indexesDone = true;
          resolveIndexed();
        } catch (err) {
          logger.warn?.('db.index_failed', 'Index creation failed', { err });
        }
      }
    } else {
      if (!warned) logger.warn?.('db.unreachable', 'MongoDB unreachable; retrying every few seconds');
      warned = true;
      healthy = false;
      replaceClient();
    }
  }

  await check();
  const monitor = setInterval(check, healthIntervalMs);
  monitor.unref?.();

  return {
    ...collections,
    get client() {
      return client;
    },
    isHealthy: () => healthy,
    whenIndexed: () => indexed,
    ping,
    async close(force = false) {
      closed = true;
      clearInterval(monitor);
      await client.close(force);
    },
  };
}

export function isDatabaseUnavailable(err) {
  if (!err) return false;
  const name = err.name || '';
  return (
    name === 'MongoServerSelectionError' ||
    name === 'MongoNetworkError' ||
    name === 'MongoNetworkTimeoutError' ||
    name === 'MongoNotConnectedError' ||
    name === 'MongoTopologyClosedError' ||
    name === 'PoolClearedError'
  );
}
