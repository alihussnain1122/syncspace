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

// Phase 2 requires a replica set (D2-1, architecture §9.3): transactions need one.
export const REPLICA_SET_REMEDIATION = [
  'MongoDB is running as a standalone server, but SyncSpace requires a single-node replica set (rs0) for transactions.',
  'Docker: run `npm run db:up` (the compose file starts mongod with --replSet rs0 and initiates it) and use',
  '  MONGODB_URI=mongodb://127.0.0.1:27017/syncspace?replicaSet=rs0',
  'Local mongod: set `replication.replSetName: rs0` in mongod.conf (or start it with --replSet rs0), restart it,',
  '  run `mongosh --eval "rs.initiate()"` once, and add ?replicaSet=rs0 to MONGODB_URI.',
  'See README.md, "Prerequisites".',
].join('\n');

export class ReplicaSetRequiredError extends Error {
  constructor() {
    super(REPLICA_SET_REMEDIATION);
    this.name = 'ReplicaSetRequiredError';
    this.code = 'REPLICA_SET_REQUIRED';
  }
}

// File names are unique among ACTIVE siblings only (architecture §7, M-002): a
// trashed node may share its name with an active one. Phase 1's full unique index
// (LEGACY_FILE_NAME_INDEX) is dropped by migration M-002 after this one exists.
export const FILE_NAME_INDEX = {
  key: { workspaceId: 1, parentId: 1, name: 1 },
  options: { name: 'files_active_name', unique: true, partialFilterExpression: { state: 'active' } },
};
export const LEGACY_FILE_NAME_INDEX = 'workspaceId_1_parentId_1_name_1';

const COLLECTIONS = {
  users: 'users',
  sessions: 'sessions',
  workspaces: 'workspaces',
  memberships: 'memberships',
  files: 'files',
  docUpdates: 'doc_updates',
  schemaMigrations: 'schema_migrations',
  // Created by M5 (search); purge already removes a purged file's entries (M2-T11).
  searchIndex: 'search_index',
  // Backup markers (M2-T14) and migration reports (M-006, orphan purges).
  backups: 'backups',
  migrationReports: 'migration_reports',
  // Verified identity (M4, architecture §5.4/§5.5). Indexes: migration M-004.
  emailVerifications: 'email_verifications',
  auditEvents: 'audit_events',
  // Email-bound invitations (M4-T5, later batch); M-004 creates their indexes.
  invitations: 'invitations',
};

/**
 * @param {string} uri
 * @param {object} [opts]
 * @param {boolean} [opts.requireReplicaSet] refuse a standalone server: connectDatabase rejects with
 *   ReplicaSetRequiredError if the first connection finds one; if MongoDB only becomes reachable later,
 *   `onReplicaSetRequired(err)` is called instead (the server exits).
 */
export async function connectDatabase(uri, { logger = defaultLogger, healthIntervalMs = 3000, requireReplicaSet = false, onReplicaSetRequired = () => {} } = {}) {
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
      collections.files.createIndex(FILE_NAME_INDEX.key, FILE_NAME_INDEX.options),
      // Lifecycle (architecture §7): trash listing and restore by deletion, and the sweeper.
      collections.files.createIndex({ workspaceId: 1, state: 1, trashRootId: 1 }),
      collections.files.createIndex({ deletionId: 1 }, { sparse: true }),
      collections.files.createIndex({ state: 1, trashedAt: 1 }),
      collections.docUpdates.createIndex({ fileId: 1, _id: 1 }),
      // Orphan quarantine markers (architecture §9.6): only marked rows are indexed.
      collections.docUpdates.createIndex({ 'orphan.runId': 1 }, { partialFilterExpression: { 'orphan.runId': { $exists: true } } }),
      collections.backups.createIndex({ createdAt: -1 }),
    ]);
  }

  let resolveIndexed;
  const indexed = new Promise((r) => {
    resolveIndexed = r;
  });
  let indexesDone = false;
  let topologyChecked = !requireReplicaSet;
  let topologyError = null;
  let initialCheckDone = false;

  async function checkTopology() {
    try {
      const hello = await client.db().admin().command({ hello: 1 });
      topologyChecked = true;
      if (!hello.setName) {
        topologyError = new ReplicaSetRequiredError();
        if (initialCheckDone) onReplicaSetRequired(topologyError);
      }
    } catch {
      /* transient: checked again on the next successful ping */
    }
  }

  async function check() {
    if (closed) return;
    const ok = await ping();
    if (closed) return;
    if (ok) {
      if (!healthy) logger.info?.('db.connected', 'Connected to MongoDB');
      healthy = true;
      warned = false;
      if (!topologyChecked) await checkTopology();
      if (topologyError) return;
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
  initialCheckDone = true;
  if (topologyError) {
    closed = true;
    await client.close().catch(() => {});
    throw topologyError;
  }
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
