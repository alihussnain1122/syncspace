import WebSocket from 'ws';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import { loadConfig } from '../../server/config.js';
import { connectDatabase } from '../../server/db.js';
import { createSyncSpaceServer } from '../../server/create-server.js';
import { verifyEmailByOperator } from '../../server/services/verification.js';
import { FileSession, WorkspaceSession } from '../../src/lib/collab/FileSession.js';

export const ORIGIN = 'http://localhost:3000';
const quietLogger = { warn() {}, error() {}, log() {} };

// Tests use an in-memory single-node replica set by default (Phase 2 D2-1:
// transactions need one). Set TEST_MONGODB_URI (e.g. the docker compose
// replica set, mongodb://127.0.0.1:27017/?replicaSet=rs0) to use an existing
// server instead; every run then gets its own uniquely named databases.
const RUN_ID = `${Date.now().toString(36)}${process.pid}`;
export async function startMongo() {
  const external = process.env.TEST_MONGODB_URI;
  if (external) return { getUri: () => external, stop: async () => {}, external: true };
  return MongoMemoryReplSet.create({ replSet: { count: 1, storageEngine: 'wiredTiger' } });
}

/**
 * Database name for a test. Against an external server (TEST_MONGODB_URI) every
 * run gets its own prefix, so fixed names never collide with a previous run's
 * leftovers; the in-memory server is fresh per test file, so names stay as given.
 */
export function testDbName(name) {
  if (!process.env.TEST_MONGODB_URI || name.startsWith(`t-${RUN_ID}-`)) return name;
  return `t-${RUN_ID}-${name}`;
}

/** Returns the connection string with its database path replaced by `name`. */
export function withDatabase(uri, name) {
  const u = new URL(uri);
  u.pathname = `/${name}`;
  return u.toString();
}

export function testConfig(mongoUri, overrides = {}) {
  return {
    ...loadConfig(
      { NODE_ENV: 'test', MONGODB_URI: mongoUri, PORT: '3000', APP_ORIGIN: ORIGIN, ALLOW_REGISTRATION: 'true' },
      { loadDotEnv: false },
    ),
    ...overrides,
  };
}

/** Starts the real API + collaboration server (without Next.js) on a random port. */
export async function startServer(mongoUri, { dbName = 'syncspace-test', configOverrides, waitForIndexes = true, port: fixedPort = 0, logger = quietLogger } = {}) {
  const uri = withDatabase(mongoUri, testDbName(dbName));
  const config = testConfig(uri, configOverrides);
  const db = await connectDatabase(uri, { logger: quietLogger, requireReplicaSet: true });
  if (waitForIndexes) await db.whenIndexed();
  const app = createSyncSpaceServer({ config, db, logger });
  await new Promise((resolve) => app.server.listen(fixedPort, '127.0.0.1', resolve));
  const { port } = app.server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  return {
    ...app,
    db,
    config,
    baseUrl,
    wsUrl: `ws://127.0.0.1:${port}/collab`,
    /** Graceful stop: flushes rooms. */
    async stop() {
      await app.close();
      await db.close();
    },
    /** Simulated crash: drop every socket and the process state WITHOUT flushing. */
    async crash() {
      for (const room of app.collab.rooms.values()) {
        if (room.persistence) room.persistence.disabled = true;
        for (const c of room.conns) c.ws.terminate();
      }
      app.server.closeAllConnections?.();
      await new Promise((resolve) => app.server.close(() => resolve()));
      await db.close(true);
    },
  };
}

export async function request(baseUrl, path, { method = 'GET', cookie, body, origin = ORIGIN, headers = {} } = {}) {
  const res = await fetch(baseUrl + path, {
    method,
    headers: {
      ...(cookie ? { cookie } : {}),
      ...(origin ? { origin } : {}),
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...headers,
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  return { status: res.status, json, text, headers: res.headers };
}

let counter = 0;
export async function registerUser(baseUrl, name = 'User') {
  counter += 1;
  const email = `${name.toLowerCase().replace(/\W/g, '')}${counter}-${Date.now()}@example.test`;
  const res = await request(baseUrl, '/api/auth/register', { method: 'POST', body: { email, password: 'correct horse battery', name } });
  if (res.status !== 201) throw new Error(`register failed: ${res.status} ${JSON.stringify(res.json)}`);
  const setCookie = res.headers.get('set-cookie');
  const cookie = setCookie.split(';')[0];
  return { ...res.json.user, email, cookie };
}

/**
 * Verifies an account's email the way an operator does (scripts/verify-email.js
 * calls the same service), so it can be added to workspaces (Q13, M4-T16).
 * Test setup only: the assertions under test are unchanged.
 */
export async function verifyEmail(server, user) {
  const result = await verifyEmailByOperator(
    server.db,
    { email: user.email, reason: 'Test setup: account verified by the test harness', operator: 'test-harness' },
    { logger: quietLogger },
  );
  return result;
}

export async function createWorkspace(baseUrl, user, name = 'Test workspace') {
  const res = await request(baseUrl, '/api/workspaces', { method: 'POST', cookie: user.cookie, body: { name } });
  if (res.status !== 201) throw new Error(`create workspace failed: ${res.status}`);
  return res.json.workspace;
}

export async function createFile(baseUrl, user, workspaceId, name = 'main.js', parentId = null, type = 'file') {
  const res = await request(baseUrl, `/api/workspaces/${workspaceId}/files`, {
    method: 'POST',
    cookie: user.cookie,
    body: { name, type, parentId },
  });
  if (res.status !== 201) throw new Error(`create file failed: ${res.status} ${JSON.stringify(res.json)}`);
  return res.json.node;
}

export async function addMember(baseUrl, owner, workspaceId, email) {
  return request(baseUrl, `/api/workspaces/${workspaceId}/members`, { method: 'POST', cookie: owner.cookie, body: { email } });
}

export function socketClass(cookie, origin = ORIGIN) {
  return class AuthedWebSocket extends WebSocket {
    constructor(url, protocols) {
      super(url, protocols, { headers: { ...(cookie ? { cookie } : {}), ...(origin ? { origin } : {}) } });
    }
  };
}

function fetchWithCookie(baseUrl, cookie) {
  return (path, init = {}) => fetch(baseUrl + path, { ...init, headers: { ...(init.headers || {}), cookie } });
}

/** Opens the real browser-side FileSession against the test server. */
export function openFile(server, user, fileId, { onRoleChanged } = {}) {
  return new FileSession({
    fileId,
    user,
    onRoleChanged,
    serverUrl: server.wsUrl,
    WebSocketPolyfill: socketClass(user.cookie),
    fetchImpl: fetchWithCookie(server.baseUrl, user.cookie),
  });
}

export function openWorkspace(server, user, workspaceId, onTreeChanged) {
  return new WorkspaceSession({
    workspaceId,
    user,
    onTreeChanged,
    serverUrl: server.wsUrl,
    WebSocketPolyfill: socketClass(user.cookie),
    fetchImpl: fetchWithCookie(server.baseUrl, user.cookie),
  });
}

export async function waitFor(predicate, { timeout = 5000, interval = 20, message = 'condition' } = {}) {
  const start = Date.now();
  for (;;) {
    let value;
    try {
      value = await predicate();
    } catch {
      value = false;
    }
    if (value) return value;
    if (Date.now() - start > timeout) throw new Error(`Timed out waiting for ${message}`);
    await new Promise((r) => setTimeout(r, interval));
  }
}

/** Attempts a raw WebSocket upgrade and resolves with the HTTP status or 101. */
export function tryUpgrade(url, { cookie, origin = ORIGIN } = {}) {
  return new Promise((resolve) => {
    const ws = new WebSocket(url, { headers: { ...(cookie ? { cookie } : {}), ...(origin ? { origin } : {}) } });
    ws.on('open', () => {
      ws.close();
      resolve(101);
    });
    ws.on('unexpected-response', (req, res) => {
      resolve(res.statusCode);
      req.destroy();
    });
    ws.on('error', () => resolve(-1));
  });
}
