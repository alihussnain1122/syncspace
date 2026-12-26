import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { addMember, createFile, createWorkspace, registerUser, request, startMongo, startServer, verifyEmail } from '../helpers/harness.js';
import { ACTIONS, can } from '../../server/services/permissions.js';

// M4-T1 / M4-T2: route × role → status, against the real API (architecture §5.2).
// The owner and editor columns are the Phase 1 / M2 behaviour and must not change;
// the viewer column is new: reads succeed, writes get 403; a non-member still gets
// 404 for everything, so ids cannot be probed.

let mongod;
let server;
let owner;
let editor;
let viewer;
let outsider;
let ws;
let shared; // a file every role can see
let outbox; // dev-outbox directory (invitation mail)

const call = (method, path, user, body) =>
  request(server.baseUrl, path, { method, cookie: user.cookie, ...(body !== undefined ? { body } : method === 'GET' || method === 'DELETE' ? {} : { body: {} }) });

let n = 0;
const unique = (p) => `${p}-${(n += 1)}`;

async function freshMember(role = 'editor') {
  const u = await registerUser(server.baseUrl, unique('Member'));
  await verifyEmail(server, u); // M4-T16: only verified accounts can be added (Q13)
  const res = await call('POST', `/api/workspaces/${ws.id}/members`, owner, { email: u.email, role });
  expect(res.status).toBe(201);
  return u;
}
/** A new account with a verified email (M4-T16 setup: only those can be added). */
async function verifiedAccount(name) {
  const u = await registerUser(server.baseUrl, name);
  await verifyEmail(server, u);
  return u;
}
async function freshFile() {
  return createFile(server.baseUrl, owner, ws.id, `${unique('f')}.js`);
}
async function freshTrashed() {
  const f = await freshFile();
  expect((await call('DELETE', `/api/files/${f.id}`, owner)).status).toBe(200);
  return f;
}
/** A workspace (owned by `owner`) where `user` has `role`, for routes that end the membership. */
async function workspaceWith(user, role) {
  if (role === 'owner') return createWorkspace(server.baseUrl, user, unique('Own'));
  const w = await createWorkspace(server.baseUrl, owner, unique('Leave'));
  if (role !== 'outsider') {
    const res = await call('POST', `/api/workspaces/${w.id}/members`, owner, { email: user.email, role });
    expect(res.status).toBe(201);
  }
  return w;
}

const W = () => `/api/workspaces/${ws.id}`;
/** The account that owns a workspaceWith(user, role) workspace. */
const ownerOf = (user, role) => (role === 'owner' ? user : owner);
/** A deleted (trashed) workspace in which `user` has `role` (M4-T8). */
async function deletedWorkspaceWith(user, role) {
  const w = await workspaceWith(user, role);
  expect((await call('DELETE', `/api/workspaces/${w.id}`, ownerOf(user, role))).status).toBe(200);
  return w;
}
/** A workspace in which `user` has `role`, plus a verified editor to transfer it to (M4-T7). */
async function transferable(user, role) {
  const w = await workspaceWith(user, role);
  const recipient = await verifiedAccount(unique('Heir'));
  expect((await call('POST', `/api/workspaces/${w.id}/members`, ownerOf(user, role), { email: recipient.email })).status).toBe(201);
  return { w, recipient };
}
/** A pending invitation in the matrix workspace, created by the owner. */
async function freshInvitation() {
  const res = await call('POST', `${W()}/invitations`, owner, { email: `${unique('invitee')}@example.test`, delivery: 'manual' });
  expect(res.status).toBe(201);
  return res.json.invitation;
}

// Each row: the route as registered in server/http/app.js, how to call it as a
// given user (with fresh targets where the call changes state), and the expected
// status per role.
const MATRIX = [
  { route: 'GET /api/workspaces/:workspaceId', run: (u) => call('GET', W(), u), expect: { owner: 200, editor: 200, viewer: 200, outsider: 404 } },
  {
    route: 'DELETE /api/workspaces/:workspaceId',
    run: async (u, role) => call('DELETE', `/api/workspaces/${(await workspaceWith(u, role)).id}`, u),
    expect: { owner: 200, editor: 403, viewer: 403, outsider: 404 },
  },
  {
    route: 'POST /api/workspaces/:workspaceId/restore',
    run: async (u, role) => call('POST', `/api/workspaces/${(await deletedWorkspaceWith(u, role)).id}/restore`, u, {}),
    expect: { owner: 200, editor: 403, viewer: 403, outsider: 404 },
  },
  {
    route: 'POST /api/workspaces/:workspaceId/transfer',
    run: async (u, role) => {
      const { w, recipient } = await transferable(u, role);
      return call('POST', `/api/workspaces/${w.id}/transfer`, u, { memberId: recipient.id });
    },
    expect: { owner: 200, editor: 403, viewer: 403, outsider: 404 },
  },
  { route: 'GET /api/workspaces/:workspaceId/members', run: (u) => call('GET', `${W()}/members`, u), expect: { owner: 200, editor: 200, viewer: 200, outsider: 404 } },
  {
    route: 'POST /api/workspaces/:workspaceId/members',
    run: async (u) => call('POST', `${W()}/members`, u, { email: (await verifiedAccount(unique('Add'))).email }),
    expect: { owner: 201, editor: 403, viewer: 403, outsider: 404 },
  },
  { route: 'GET /api/workspaces/:workspaceId/invitations', run: (u) => call('GET', `${W()}/invitations`, u), expect: { owner: 200, editor: 403, viewer: 403, outsider: 404 } },
  {
    route: 'POST /api/workspaces/:workspaceId/invitations',
    run: (u) => call('POST', `${W()}/invitations`, u, { email: `${unique('new-invitee')}@example.test` }),
    expect: { owner: 201, editor: 403, viewer: 403, outsider: 404 },
  },
  {
    route: 'DELETE /api/workspaces/:workspaceId/invitations/:invitationId',
    run: async (u) => call('DELETE', `${W()}/invitations/${(await freshInvitation()).id}`, u),
    expect: { owner: 200, editor: 403, viewer: 403, outsider: 404 },
  },
  {
    route: 'POST /api/workspaces/:workspaceId/invitations/:invitationId/send',
    run: async (u) => call('POST', `${W()}/invitations/${(await freshInvitation()).id}/send`, u),
    expect: { owner: 200, editor: 403, viewer: 403, outsider: 404 },
  },
  {
    route: 'PATCH /api/workspaces/:workspaceId/members/:memberId',
    run: async (u) => call('PATCH', `${W()}/members/${(await freshMember('editor')).id}`, u, { role: 'viewer' }),
    expect: { owner: 200, editor: 403, viewer: 403, outsider: 404 },
  },
  {
    route: 'DELETE /api/workspaces/:workspaceId/members/:memberId',
    name: 'remove someone else',
    run: async (u) => call('DELETE', `${W()}/members/${(await freshMember('editor')).id}`, u),
    expect: { owner: 204, editor: 403, viewer: 403, outsider: 404 },
  },
  {
    route: 'DELETE /api/workspaces/:workspaceId/members/:memberId',
    name: 'leave (remove yourself)',
    run: async (u, role) => call('DELETE', `/api/workspaces/${(await workspaceWith(u, role)).id}/members/${u.id}`, u),
    expect: { owner: 400, editor: 204, viewer: 204, outsider: 404 },
  },
  { route: 'GET /api/workspaces/:workspaceId/files', run: (u) => call('GET', `${W()}/files`, u), expect: { owner: 200, editor: 200, viewer: 200, outsider: 404 } },
  {
    route: 'POST /api/workspaces/:workspaceId/files',
    run: (u) => call('POST', `${W()}/files`, u, { name: `${unique('new')}.js`, type: 'file', parentId: null }),
    expect: { owner: 201, editor: 201, viewer: 403, outsider: 404 },
  },
  { route: 'GET /api/files/:fileId', run: (u) => call('GET', `/api/files/${shared.id}`, u), expect: { owner: 200, editor: 200, viewer: 200, outsider: 404 } },
  {
    route: 'PATCH /api/files/:fileId',
    run: async (u) => call('PATCH', `/api/files/${(await freshFile()).id}`, u, { name: `${unique('renamed')}.js` }),
    expect: { owner: 200, editor: 200, viewer: 403, outsider: 404 },
  },
  {
    route: 'PATCH /api/files/:fileId',
    name: 'move (M5-T3)',
    run: async (u) => {
      const folder = await createFile(server.baseUrl, owner, ws.id, unique('dir'), null, 'folder');
      return call('PATCH', `/api/files/${(await freshFile()).id}`, u, { parentId: folder.id });
    },
    expect: { owner: 200, editor: 200, viewer: 403, outsider: 404 },
  },
  {
    route: 'DELETE /api/files/:fileId',
    run: async (u) => call('DELETE', `/api/files/${(await freshFile()).id}`, u),
    expect: { owner: 200, editor: 200, viewer: 403, outsider: 404 },
  },
  {
    route: 'GET /api/workspaces/:workspaceId/search',
    name: 'search (M5-T6)',
    run: (u) => call('GET', `${W()}/search?q=Welcome`, u),
    expect: { owner: 200, editor: 200, viewer: 200, outsider: 404 },
  },
  { route: 'GET /api/workspaces/:workspaceId/trash', run: (u) => call('GET', `${W()}/trash`, u), expect: { owner: 200, editor: 200, viewer: 200, outsider: 404 } },
  {
    route: 'POST /api/files/:fileId/restore',
    run: async (u) => call('POST', `/api/files/${(await freshTrashed()).id}/restore`, u),
    expect: { owner: 200, editor: 200, viewer: 403, outsider: 404 },
  },
  {
    route: 'DELETE /api/files/:fileId/purge',
    run: async (u) => call('DELETE', `/api/files/${(await freshTrashed()).id}/purge`, u),
    expect: { owner: 200, editor: 403, viewer: 403, outsider: 404 },
  },
];

const ERROR_CODE = { 400: 'invalid_request', 403: 'forbidden', 404: 'not_found' };

beforeAll(async () => {
  mongod = await startMongo();
  outbox = await mkdtemp(path.join(tmpdir(), 'ss-perm-outbox-'));
  // A mail transport, so invitation routes can be called for real (M4-T5).
  server = await startServer(mongod.getUri(), { dbName: 'permissions-test', configOverrides: { mailTransport: 'dev-outbox', devOutboxDir: outbox, mailFrom: 'no-reply@localhost' } });
  owner = await registerUser(server.baseUrl, 'Owner');
  editor = await registerUser(server.baseUrl, 'Editor');
  await verifyEmail(server, editor); // M4-T16: only verified accounts can be added (Q13)
  viewer = await registerUser(server.baseUrl, 'Viewer');
  await verifyEmail(server, viewer); // M4-T16: only verified accounts can be added (Q13)
  outsider = await registerUser(server.baseUrl, 'Outsider');
  ws = await createWorkspace(server.baseUrl, owner, 'Matrix');
  expect((await addMember(server.baseUrl, owner, ws.id, editor.email)).status).toBe(201);
  expect((await call('POST', `${W()}/members`, owner, { email: viewer.email, role: 'viewer' })).status).toBe(201);
  shared = await freshFile();
});

afterAll(async () => {
  await server?.stop();
  if (outbox) await rm(outbox, { recursive: true, force: true });
  await mongod?.stop();
});

describe('permission matrix (M4-T1, M4-T2)', () => {
  const users = () => ({ owner, editor, viewer, outsider });
  for (const row of MATRIX) {
    for (const role of ['owner', 'editor', 'viewer', 'outsider']) {
      const want = row.expect[role];
      it(`${row.route}${row.name ? ` (${row.name})` : ''} as ${role} → ${want}`, async () => {
        const res = await row.run(users()[role], role);
        expect(res.status, JSON.stringify(res.json)).toBe(want);
        if (ERROR_CODE[want]) expect(res.json?.error?.code ?? res.json?.code).toBe(ERROR_CODE[want]);
      });
    }
  }

  it('every workspace and file route in server/http/app.js is in the matrix', () => {
    const src = readFileSync(new URL('../../server/http/app.js', import.meta.url), 'utf8');
    const routes = [...src.matchAll(/app\.(get|post|patch|put|delete)\('(\/api\/(?:workspaces\/:workspaceId|files\/:fileId)[^']*)'/g)].map(
      ([, m, p]) => `${m.toUpperCase()} ${p}`,
    );
    expect(routes.length).toBeGreaterThan(10);
    const covered = new Set(MATRIX.map((r) => r.route));
    expect(routes.filter((r) => !covered.has(r))).toEqual([]);
  });

  it('the permission table matches architecture §5.2', () => {
    const table = Object.fromEntries(ACTIONS.map((a) => [a, ['owner', 'editor', 'viewer'].filter((r) => can(r, a))]));
    expect(table).toEqual({
      'files.read': ['owner', 'editor', 'viewer'],
      'files.write': ['owner', 'editor'],
      'trash.purge': ['owner'],
      'members.manage': ['owner'],
      'workspace.leave': ['editor', 'viewer'],
      'workspace.transfer': ['owner'],
      'workspace.delete': ['owner'],
    });
    expect(can(undefined, 'files.read')).toBe(false);
    expect(can('viewer', 'no.such.action')).toBe(false);
  });
});

describe('role changes (M4-T4, REST)', () => {
  it('the owner switches a member between editor and viewer; GET reflects it', async () => {
    const m = await freshMember('editor');
    const down = await call('PATCH', `${W()}/members/${m.id}`, owner, { role: 'viewer' });
    expect(down.status).toBe(200);
    expect(down.json.member).toMatchObject({ id: m.id, role: 'viewer' });
    expect((await call('GET', W(), m)).json.workspace.role).toBe('viewer');
    expect((await call('POST', `${W()}/files`, m, { name: `${unique('v')}.js`, type: 'file', parentId: null })).status).toBe(403);
    const up = await call('PATCH', `${W()}/members/${m.id}`, owner, { role: 'editor' });
    expect(up.json.member.role).toBe('editor');
    expect((await call('POST', `${W()}/files`, m, { name: `${unique('e')}.js`, type: 'file', parentId: null })).status).toBe(201);
  });

  it('refuses invalid roles, the owner, and unknown members', async () => {
    const m = await freshMember('editor');
    for (const role of ['owner', 'admin', '', null, 7]) {
      expect((await call('PATCH', `${W()}/members/${m.id}`, owner, { role })).status).toBe(400);
    }
    expect((await call('PATCH', `${W()}/members/${owner.id}`, owner, { role: 'viewer' })).status).toBe(400);
    expect((await call('PATCH', `${W()}/members/${outsider.id}`, owner, { role: 'viewer' })).status).toBe(404);
    expect((await call('PATCH', `${W()}/members/not-an-id`, owner, { role: 'viewer' })).status).toBe(404);
    expect((await call('GET', W(), m)).json.workspace.role).toBe('editor');
  });

  it('adding a member accepts editor or viewer only (default editor)', async () => {
    const a = await verifiedAccount(unique('Default'));
    expect((await call('POST', `${W()}/members`, owner, { email: a.email })).json.member.role).toBe('editor');
    const b = await registerUser(server.baseUrl, unique('Owner?'));
    expect((await call('POST', `${W()}/members`, owner, { email: b.email, role: 'owner' })).status).toBe(400);
    expect((await call('GET', W(), b)).status).toBe(404);
  });
});
