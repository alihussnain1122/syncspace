import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ORIGIN, addMember, createFile, createWorkspace, registerUser, request, startMongo, startServer, verifyEmail } from '../helpers/harness.js';
import { loadConfig } from '../../server/config.js';

let mongod;
let server;

beforeAll(async () => {
  mongod = await startMongo();
  server = await startServer(mongod.getUri(), { dbName: 'api-test' });
});

afterAll(async () => {
  await server?.stop();
  await mongod?.stop();
});

describe('authentication', () => {
  it('registers, reads profile, logs out, and rejects the old session', async () => {
    const alice = await registerUser(server.baseUrl, 'Alice');
    expect(alice.cookie).toMatch(/^ss_session=/);
    const me = await request(server.baseUrl, '/api/auth/me', { cookie: alice.cookie });
    expect(me.status).toBe(200);
    expect(me.json.user).toMatchObject({ name: 'Alice', email: alice.email });
    expect(me.json.user.passwordHash).toBeUndefined();

    const out = await request(server.baseUrl, '/api/auth/logout', { method: 'POST', cookie: alice.cookie, body: {} });
    expect(out.status).toBe(204);
    expect((await request(server.baseUrl, '/api/auth/me', { cookie: alice.cookie })).status).toBe(401);
  });

  it('sets an httpOnly SameSite session cookie and stores only a hashed token', async () => {
    const email = `cookie-${Date.now()}@example.test`;
    const res = await request(server.baseUrl, '/api/auth/register', {
      method: 'POST',
      body: { email, password: 'password123', name: 'Cookie' },
    });
    const header = res.headers.get('set-cookie');
    expect(header).toMatch(/HttpOnly/);
    expect(header).toMatch(/SameSite=Lax/);
    const token = decodeURIComponent(header.split(';')[0].split('=')[1]);
    const stored = await server.db.sessions.findOne({ _id: token });
    expect(stored).toBeNull(); // raw token is never stored
    const user = await server.db.users.findOne({ email });
    expect(user.passwordHash).toMatch(/^scrypt\$/);
    expect(user.passwordHash).not.toContain('password123');
  });

  it('logs in with correct credentials and rejects wrong ones generically', async () => {
    const bob = await registerUser(server.baseUrl, 'Bob');
    const ok = await request(server.baseUrl, '/api/auth/login', { method: 'POST', body: { email: bob.email, password: 'correct horse battery' } });
    expect(ok.status).toBe(200);
    const bad = await request(server.baseUrl, '/api/auth/login', { method: 'POST', body: { email: bob.email, password: 'wrong password' } });
    expect(bad.status).toBe(401);
    const unknown = await request(server.baseUrl, '/api/auth/login', { method: 'POST', body: { email: 'nobody@example.test', password: 'whatever1' } });
    expect(unknown.status).toBe(401);
    expect(unknown.json.error.message).toBe(bad.json.error.message);
  });

  it('rejects duplicate emails and invalid input with field details', async () => {
    const carol = await registerUser(server.baseUrl, 'Carol');
    const dup = await request(server.baseUrl, '/api/auth/register', { method: 'POST', body: { email: carol.email, password: 'password123', name: 'C2' } });
    expect(dup.status).toBe(409);
    const weak = await request(server.baseUrl, '/api/auth/register', { method: 'POST', body: { email: 'x@example.test', password: '123', name: 'X' } });
    expect(weak.status).toBe(400);
    expect(weak.json.error.details.field).toBe('password');
  });

  it('rejects cross-origin writes and non-JSON bodies (CSRF protection)', async () => {
    const evil = await request(server.baseUrl, '/api/auth/login', {
      method: 'POST',
      origin: 'https://evil.example',
      body: { email: 'a@b.co', password: 'x' },
    });
    expect(evil.status).toBe(403);
    const form = await fetch(`${server.baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', origin: 'http://localhost:3000' },
      body: 'email=a&password=b',
    });
    expect(form.status).toBe(415);
  });

  it('does not leak internals for malformed JSON', async () => {
    const res = await fetch(`${server.baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: 'http://localhost:3000' },
      body: '{"email":',
    });
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error.code).toBe('invalid_json');
    expect(JSON.stringify(body)).not.toMatch(/at\s+\w+\s+\(/); // no stack trace
  });
});

describe('workspaces, files and authorization', () => {
  let alice;
  let bob;
  let mallory;
  let ws;

  beforeAll(async () => {
    alice = await registerUser(server.baseUrl, 'Alice');
    bob = await registerUser(server.baseUrl, 'Bob');
    await verifyEmail(server, bob); // M4-T16: only verified accounts can be added (Q13)
    mallory = await registerUser(server.baseUrl, 'Mallory');
    ws = await createWorkspace(server.baseUrl, alice, 'Project X');
  });

  it('creates a workspace with a seeded README and lists it for the owner only', async () => {
    const list = await request(server.baseUrl, '/api/workspaces', { cookie: alice.cookie });
    expect(list.json.workspaces.map((w) => w.id)).toContain(ws.id);
    const files = await request(server.baseUrl, `/api/workspaces/${ws.id}/files`, { cookie: alice.cookie });
    expect(files.json.nodes.map((n) => n.name)).toEqual(['README.md']);
    const other = await request(server.baseUrl, '/api/workspaces', { cookie: mallory.cookie });
    expect(other.json.workspaces).toHaveLength(0);
  });

  it('requires authentication for every workspace endpoint', async () => {
    for (const path of ['/api/workspaces', `/api/workspaces/${ws.id}`, `/api/workspaces/${ws.id}/files`, `/api/workspaces/${ws.id}/members`]) {
      expect((await request(server.baseUrl, path)).status).toBe(401);
    }
  });

  it('hides workspaces and files from non-members (404, no existence leak)', async () => {
    const file = await createFile(server.baseUrl, alice, ws.id, 'secret.js');
    expect((await request(server.baseUrl, `/api/workspaces/${ws.id}`, { cookie: mallory.cookie })).status).toBe(404);
    expect((await request(server.baseUrl, `/api/workspaces/${ws.id}/files`, { cookie: mallory.cookie })).status).toBe(404);
    expect((await request(server.baseUrl, `/api/files/${file.id}`, { cookie: mallory.cookie })).status).toBe(404);
    const rename = await request(server.baseUrl, `/api/files/${file.id}`, { method: 'PATCH', cookie: mallory.cookie, body: { name: 'pwned.js' } });
    expect(rename.status).toBe(404);
    const del = await request(server.baseUrl, `/api/files/${file.id}`, { method: 'DELETE', cookie: mallory.cookie });
    expect(del.status).toBe(404);
    const create = await request(server.baseUrl, `/api/workspaces/${ws.id}/files`, {
      method: 'POST',
      cookie: mallory.cookie,
      body: { name: 'x.js', type: 'file', parentId: null },
    });
    expect(create.status).toBe(404);
    // Unknown and malformed ids are indistinguishable from forbidden ones.
    expect((await request(server.baseUrl, '/api/workspaces/000000000000000000000000', { cookie: mallory.cookie })).status).toBe(404);
    expect((await request(server.baseUrl, '/api/workspaces/not-an-id', { cookie: mallory.cookie })).status).toBe(404);
  });

  it('lets the owner add a member, who then gains access', async () => {
    expect((await request(server.baseUrl, `/api/workspaces/${ws.id}/files`, { cookie: bob.cookie })).status).toBe(404);
    const add = await addMember(server.baseUrl, alice, ws.id, bob.email);
    expect(add.status).toBe(201);
    expect(add.json.member).toMatchObject({ name: 'Bob', role: 'editor' });
    expect((await request(server.baseUrl, `/api/workspaces/${ws.id}/files`, { cookie: bob.cookie })).status).toBe(200);
    expect((await addMember(server.baseUrl, alice, ws.id, bob.email)).status).toBe(409);
    expect((await addMember(server.baseUrl, alice, ws.id, 'unknown@example.test')).status).toBe(404);
  });

  it('only the owner can add or remove members', async () => {
    const res = await addMember(server.baseUrl, bob, ws.id, mallory.email);
    expect(res.status).toBe(403);
    const rm = await request(server.baseUrl, `/api/workspaces/${ws.id}/members/${alice.id}`, { method: 'DELETE', cookie: bob.cookie });
    expect(rm.status).toBe(403);
  });

  it('creates nested folders/files and enforces unique names per folder', async () => {
    const src = await createFile(server.baseUrl, alice, ws.id, 'src', null, 'folder');
    const index = await createFile(server.baseUrl, bob, ws.id, 'index.js', src.id);
    expect(index.parentId).toBe(src.id);
    const dup = await request(server.baseUrl, `/api/workspaces/${ws.id}/files`, {
      method: 'POST',
      cookie: alice.cookie,
      body: { name: 'index.js', type: 'file', parentId: src.id },
    });
    expect(dup.status).toBe(409);
    // A file cannot be used as a parent.
    const bad = await request(server.baseUrl, `/api/workspaces/${ws.id}/files`, {
      method: 'POST',
      cookie: alice.cookie,
      body: { name: 'x.js', type: 'file', parentId: index.id },
    });
    expect(bad.status).toBe(400);
  });

  it('rejects path traversal names and foreign parent ids', async () => {
    for (const name of ['../../etc/passwd', '..', 'a/b.js', 'a\\b.js']) {
      const res = await request(server.baseUrl, `/api/workspaces/${ws.id}/files`, {
        method: 'POST',
        cookie: alice.cookie,
        body: { name, type: 'file', parentId: null },
      });
      expect(res.status, name).toBe(400);
    }
    const otherWs = await createWorkspace(server.baseUrl, mallory, 'Other');
    const otherFolder = await createFile(server.baseUrl, mallory, otherWs.id, 'theirs', null, 'folder');
    const res = await request(server.baseUrl, `/api/workspaces/${ws.id}/files`, {
      method: 'POST',
      cookie: alice.cookie,
      body: { name: 'x.js', type: 'file', parentId: otherFolder.id },
    });
    expect(res.status).toBe(400);
  });

  it('renames and recursively deletes', async () => {
    const folder = await createFile(server.baseUrl, alice, ws.id, 'tmp', null, 'folder');
    const inner = await createFile(server.baseUrl, alice, ws.id, 'deep', folder.id, 'folder');
    const file = await createFile(server.baseUrl, alice, ws.id, 'a.txt', inner.id);
    const ren = await request(server.baseUrl, `/api/files/${file.id}`, { method: 'PATCH', cookie: bob.cookie, body: { name: 'b.txt' } });
    expect(ren.status).toBe(200);
    expect(ren.json.node.name).toBe('b.txt');
    const del = await request(server.baseUrl, `/api/files/${folder.id}`, { method: 'DELETE', cookie: alice.cookie });
    expect(del.status).toBe(200);
    expect(del.json.deleted.sort()).toEqual([folder.id, inner.id, file.id].sort());
    expect((await request(server.baseUrl, `/api/files/${file.id}`, { cookie: alice.cookie })).status).toBe(404);
  });

  it('removing a member revokes access immediately', async () => {
    const dave = await registerUser(server.baseUrl, 'Dave');
    await verifyEmail(server, dave); // M4-T16: only verified accounts can be added (Q13)
    await addMember(server.baseUrl, alice, ws.id, dave.email);
    expect((await request(server.baseUrl, `/api/workspaces/${ws.id}`, { cookie: dave.cookie })).status).toBe(200);
    const rm = await request(server.baseUrl, `/api/workspaces/${ws.id}/members/${dave.id}`, { method: 'DELETE', cookie: alice.cookie });
    expect(rm.status).toBe(204);
    expect((await request(server.baseUrl, `/api/workspaces/${ws.id}`, { cookie: dave.cookie })).status).toBe(404);
  });
});

describe('rate limiting', () => {
  it('limits repeated login attempts per client', async () => {
    const limited = await startServer(mongod.getUri(), { dbName: 'ratelimit-test', configOverrides: { authRateLimit: 3 } });
    try {
      const attempt = () =>
        request(limited.baseUrl, '/api/auth/login', { method: 'POST', body: { email: 'x@example.test', password: 'wrong-pass' } });
      for (let i = 0; i < 3; i++) expect((await attempt()).status).toBe(401);
      const blocked = await attempt();
      expect(blocked.status).toBe(429);
      expect(blocked.headers.get('retry-after')).toBeTruthy();
    } finally {
      await limited.stop();
    }
  });
});

describe('database outage', () => {
  it('reports 503 with a safe message when MongoDB is unreachable', async () => {
    const down = await startServer('mongodb://127.0.0.1:1', { dbName: 'unreachable', waitForIndexes: false });
    try {
      const health = await request(down.baseUrl, '/api/health');
      expect(health.status).toBe(503);
      expect(health.json).toEqual({ ok: false, database: 'down' });
      const login = await request(down.baseUrl, '/api/auth/login', { method: 'POST', body: { email: 'a@example.test', password: 'whatever1' } });
      expect(login.status).toBe(503);
      expect(login.json.error.code).toBe('database_unavailable');
      expect(JSON.stringify(login.json)).not.toMatch(/Mongo|127\.0\.0\.1|ECONNREFUSED/);
    } finally {
      await down.stop();
    }
  }, 20000);
});

describe('registration policy', () => {
  // Servers share one database; allowRegistration comes from loadConfig with
  // the given environment, exactly as server.js resolves it.
  const policy = (env) =>
    loadConfig({ MONGODB_URI: 'mongodb://127.0.0.1:27017/x', APP_ORIGIN: ORIGIN, ...env }, { loadDotEnv: false }).allowRegistration;
  const credentials = (tag) => ({ email: `${tag}-${Date.now()}@example.test`, password: 'correct horse battery', name: tag });

  async function withServer(env, fn) {
    const s = await startServer(mongod.getUri(), { dbName: 'registration-test', configOverrides: { allowRegistration: policy(env) } });
    try {
      await fn(s);
    } finally {
      await s.stop();
    }
  }

  it('development default: registration is open', async () => {
    await withServer({ NODE_ENV: 'development' }, async (s) => {
      expect((await request(s.baseUrl, '/api/auth/config')).json).toEqual({ registrationEnabled: true });
      const res = await request(s.baseUrl, '/api/auth/register', { method: 'POST', body: credentials('devuser') });
      expect(res.status).toBe(201);
    });
  });

  it('production default: the API refuses registration but existing users can still sign in', async () => {
    let existing;
    await withServer({ NODE_ENV: 'development' }, async (s) => {
      existing = credentials('existing');
      expect((await request(s.baseUrl, '/api/auth/register', { method: 'POST', body: existing })).status).toBe(201);
    });

    await withServer({ NODE_ENV: 'production' }, async (s) => {
      expect((await request(s.baseUrl, '/api/auth/config')).json).toEqual({ registrationEnabled: false });

      const blocked = credentials('blocked');
      const res = await request(s.baseUrl, '/api/auth/register', { method: 'POST', body: blocked });
      expect(res.status).toBe(403);
      expect(res.json.error.code).toBe('registration_disabled');
      expect(res.headers.get('set-cookie')).toBeNull();
      expect(await s.db.users.countDocuments({ email: blocked.email })).toBe(0);

      const login = await request(s.baseUrl, '/api/auth/login', { method: 'POST', body: { email: existing.email, password: existing.password } });
      expect(login.status).toBe(200);
      const me = await request(s.baseUrl, '/api/auth/me', { cookie: login.headers.get('set-cookie').split(';')[0] });
      expect(me.json.user.email).toBe(existing.email);
    });
  });

  it('production with ALLOW_REGISTRATION=true: registration is open', async () => {
    await withServer({ NODE_ENV: 'production', ALLOW_REGISTRATION: 'true' }, async (s) => {
      expect((await request(s.baseUrl, '/api/auth/config')).json).toEqual({ registrationEnabled: true });
      const res = await request(s.baseUrl, '/api/auth/register', { method: 'POST', body: credentials('optin') });
      expect(res.status).toBe(201);
    });
  });
});
