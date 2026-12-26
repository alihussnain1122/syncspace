import { execFile } from 'node:child_process';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { EMAIL_UNVERIFIED_MESSAGE } from '../../server/services/workspaces.js';
import { addMember, createWorkspace, registerUser, request, startMongo, startServer, verifyEmail } from '../helpers/harness.js';
import { linkIn, startSmtpSink } from '../helpers/smtp-sink.js';

// M4-T12 (operator attestation) and M4-T14 (verified identity for every new
// membership granted by someone else, decision Q13), plus the M4-T16 negative
// test: adding an account that has not verified its email fails.

const run = promisify(execFile);
let mongod;
let sink;
let server;
let owner;
let ws;

beforeAll(async () => {
  mongod = await startMongo();
  sink = await startSmtpSink();
  server = await startServer(mongod.getUri(), {
    dbName: 'identity-test',
    configOverrides: { mailTransport: 'smtp', smtpUrl: sink.url, mailFrom: 'no-reply@example.test', verifyRequestRateLimit: 1000 },
  });
  owner = await registerUser(server.baseUrl, 'Owner');
  ws = await createWorkspace(server.baseUrl, owner, 'Identity');
});

afterAll(async () => {
  await server?.stop();
  await sink?.close();
  await mongod?.stop();
});

const cli = async (script, args) => {
  const env = { ...process.env, NODE_ENV: 'development', MONGODB_URI: server.config.mongoUri, LOG_LEVEL: 'info', MAIL_TRANSPORT: 'none' };
  try {
    const { stdout, stderr } = await run(process.execPath, [script, ...args], { env });
    return { code: 0, stdout, stderr };
  } catch (err) {
    return { code: err.code, stdout: err.stdout, stderr: err.stderr };
  }
};
const memberships = async (u) => server.db.memberships.countDocuments({ userId: (await server.db.users.findOne({ email: u.email }))._id });
const audits = (u) => server.db.auditEvents.find({ email: u.email }).toArray();

describe('verified identity for new memberships (M4-T14, T16)', () => {
  it('adding an unverified account is refused with 409 email_unverified and creates no membership', async () => {
    const u = await registerUser(server.baseUrl, 'Unverified');
    const res = await addMember(server.baseUrl, owner, ws.id, u.email);
    expect(res.status).toBe(409);
    expect(res.json.error).toEqual({ code: 'email_unverified', message: EMAIL_UNVERIFIED_MESSAGE });
    expect(res.json.error.message).toMatch(/ask an administrator to verify it/i);
    expect(await memberships(u)).toBe(0);
    // Viewer role too.
    expect((await request(server.baseUrl, `/api/workspaces/${ws.id}/members`, { method: 'POST', cookie: owner.cookie, body: { email: u.email, role: 'viewer' } })).status).toBe(409);
    expect(await memberships(u)).toBe(0);
  });

  it('after verification by mail, the same add succeeds', async () => {
    const u = await registerUser(server.baseUrl, 'ByMail');
    expect((await addMember(server.baseUrl, owner, ws.id, u.email)).status).toBe(409);
    expect((await request(server.baseUrl, '/api/auth/verify-email/request', { method: 'POST', cookie: u.cookie, body: {} })).status).toBe(202);
    const token = new URL(linkIn(sink.messages.at(-1))).hash.slice('#token='.length);
    expect((await request(server.baseUrl, '/api/auth/verify-email/confirm', { method: 'POST', cookie: u.cookie, body: { token } })).status).toBe(200);
    const res = await addMember(server.baseUrl, owner, ws.id, u.email);
    expect(res.status).toBe(201);
    expect(res.json.member).toMatchObject({ role: 'editor', emailVerified: true });
  });

  it('after operator verification (scripts/verify-email.js), the same add succeeds', async () => {
    const u = await registerUser(server.baseUrl, 'ByOperator');
    expect((await addMember(server.baseUrl, owner, ws.id, u.email)).status).toBe(409);
    const r = await cli('scripts/verify-email.js', ['--email', u.email.toUpperCase(), '--reason', 'Confirmed by phone call', '--operator', 'ops-alice']);
    expect(r.code).toBe(0);
    expect((await addMember(server.baseUrl, owner, ws.id, u.email)).status).toBe(201);
  });

  it('the member list shows each member\'s verification status; the creator\'s own workspace needs none', async () => {
    const list = await request(server.baseUrl, `/api/workspaces/${ws.id}/members`, { cookie: owner.cookie });
    const own = list.json.members.find((m) => m.id === owner.id);
    expect(own).toMatchObject({ role: 'owner', emailVerified: false });
    expect(list.json.members.filter((m) => m.role !== 'owner').every((m) => m.emailVerified === true)).toBe(true);
  });

  it('role changes of existing members need no verification (out of scope of the rule)', async () => {
    const u = await registerUser(server.baseUrl, 'Existing');
    await verifyEmail(server, u);
    await addMember(server.baseUrl, owner, ws.id, u.email);
    await server.db.users.updateOne({ email: u.email }, { $unset: { emailVerifiedAt: '' } }); // as if never verified
    expect((await request(server.baseUrl, `/api/workspaces/${ws.id}/members/${u.id}`, { method: 'PATCH', cookie: owner.cookie, body: { role: 'viewer' } })).status).toBe(200);
  });

  it('scripts/add-member.js uses the same rule', async () => {
    const u = await registerUser(server.baseUrl, 'Script');
    const refused = await cli('scripts/add-member.js', ['--email', u.email, '--workspace', ws.id]);
    expect(refused.code).toBe(1);
    expect(refused.stderr).toContain(EMAIL_UNVERIFIED_MESSAGE);
    expect(await memberships(u)).toBe(0);
    await verifyEmail(server, u);
    const ok = await cli('scripts/add-member.js', ['--email', u.email, '--workspace', ws.id]);
    expect(ok.code).toBe(0);
    expect(await memberships(u)).toBe(1);
  });

  it('memberships are inserted only by grantMembership and workspace creation (code search)', () => {
    const files = [];
    const walk = (dir) => {
      for (const name of readdirSync(dir)) {
        const p = path.join(dir, name);
        if (statSync(p).isDirectory()) walk(p);
        else if (/\.(m?js|jsx)$/.test(name)) files.push(p);
      }
    };
    for (const dir of ['server', 'scripts', 'src']) walk(dir);
    const inserts = [];
    const upserts = [];
    for (const f of files) {
      const src = readFileSync(f, 'utf8');
      for (const m of src.matchAll(/memberships\.(insertOne|insertMany|bulkWrite|replaceOne)\(/g)) {
        // The enclosing function: the nearest preceding `function name(` or `async name(` method.
        const before = src.slice(0, m.index);
        const fn = [...before.matchAll(/(?:function\s+(\w+)\s*\(|^\s*async\s+(\w+)\s*\()/gm)].at(-1);
        inserts.push(`${f.replace(/\\/g, '/')}:${fn?.[1] ?? fn?.[2]}:${m[1]}`);
      }
      for (const m of src.matchAll(/memberships\.(updateOne|updateMany|findOneAndUpdate)\(([\s\S]*?)\);/g)) {
        if (/upsert/.test(m[2])) upserts.push(f);
      }
    }
    expect(inserts.sort()).toEqual(['server/services/workspaces.js:create:insertOne', 'server/services/workspaces.js:grantMembership:insertOne']);
    expect(upserts).toEqual([]);
  });
});

describe('operator attestation (M4-T12)', () => {
  it('verifies an existing account with exactly one audit record and a structured log line without the address', async () => {
    const u = await registerUser(server.baseUrl, 'Attested');
    const r = await cli('scripts/verify-email.js', ['--email', u.email, '--reason', 'Checked ID at the front desk', '--operator', 'ops-bob']);
    expect(r.code).toBe(0);
    const user = await server.db.users.findOne({ email: u.email });
    expect(user).toMatchObject({ emailVerifiedMethod: 'operator', emailVerifiedBy: 'ops-bob', emailVerifiedReason: 'Checked ID at the front desk' });
    const records = await audits(u);
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({ type: 'email_verified', method: 'operator', actor: 'ops-bob', reason: 'Checked ID at the front desk' });
    expect(Object.keys(records[0]).sort()).toEqual(['_id', 'actor', 'createdAt', 'email', 'method', 'reason', 'type', 'userId']);
    const lines = r.stdout.trim().split('\n').map((l) => JSON.parse(l));
    const line = lines.find((l) => l.event === 'audit.email_verified');
    expect(line).toMatchObject({ method: 'operator', actor: 'ops-bob', userId: user._id.toHexString(), auditId: records[0]._id.toHexString() });
    expect(r.stdout).not.toContain(u.email);

    // Running it again changes nothing and writes no second record.
    const again = await cli('scripts/verify-email.js', ['--email', u.email, '--reason', 'again', '--operator', 'ops-bob']);
    expect(again.code).toBe(0);
    expect(again.stderr).toMatch(/already verified/);
    expect(await audits(u)).toHaveLength(1);

    // scripts/audit.js reads the record.
    const a = await cli('scripts/audit.js', ['--user', u.email]);
    expect(a.code).toBe(0);
    const out = a.stdout.trim().split('\n').map((l) => JSON.parse(l));
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ type: 'email_verified', method: 'operator', actor: 'ops-bob', email: u.email, _id: records[0]._id.toHexString() });
  });

  it('marks only an existing account, and refuses without --reason or --operator', async () => {
    const before = await server.db.auditEvents.countDocuments({});
    const unknown = await cli('scripts/verify-email.js', ['--email', 'nobody-here@example.test', '--reason', 'r', '--operator', 'o']);
    expect(unknown.code).toBe(1);
    expect(unknown.stderr).toMatch(/No account uses that email address/);
    const u = await registerUser(server.baseUrl, 'Incomplete');
    for (const args of [
      ['--email', u.email, '--operator', 'ops'],
      ['--email', u.email, '--reason', 'checked'],
      ['--email', u.email, '--reason', '   ', '--operator', 'ops'],
      ['--reason', 'checked', '--operator', 'ops'],
    ]) {
      const r = await cli('scripts/verify-email.js', args);
      expect(r.code).toBe(1);
      expect(r.stderr).toMatch(/Missing --|Usage/);
    }
    expect((await server.db.users.findOne({ email: u.email })).emailVerifiedAt).toBeUndefined();
    expect(await server.db.auditEvents.countDocuments({})).toBe(before);
  });

  it('is not reachable over HTTP: no route verifies an address for someone else or reads audit records', async () => {
    const { createApiApp } = await import('../../server/http/app.js');
    const probe = createApiApp({ db: server.db, config: server.config, auth: server.auth, workspaces: server.workspaces, verification: server.verification });
    const routes = [];
    const visit = (stack) => {
      for (const layer of stack) {
        if (layer.route) for (const m of Object.keys(layer.route.methods)) routes.push(`${m.toUpperCase()} ${layer.route.path}`);
        else if (layer.handle?.stack) visit(layer.handle.stack);
      }
    };
    visit(probe.router.stack);
    // The only verification routes act on the signed-in account itself.
    expect(routes.filter((r) => /verif|audit|operator|admin|attest/i.test(r)).sort()).toEqual([
      'POST /api/auth/verify-email/confirm',
      'POST /api/auth/verify-email/request',
    ]);
    const u = await registerUser(server.baseUrl, 'Prober');
    for (const [method, p] of [['GET', '/api/audit'], ['GET', `/api/audit?user=${encodeURIComponent(u.email)}`], ['POST', '/api/admin/verify-email'], ['POST', '/api/auth/verify-email'], ['GET', '/api/auth/verify-email/confirm']]) {
      const res = await request(server.baseUrl, p, { method, cookie: u.cookie, ...(method === 'POST' ? { body: { email: u.email, reason: 'x', operator: 'y' } } : {}) });
      expect(res.status, `${method} ${p}`).toBe(404);
    }
    expect((await server.db.users.findOne({ email: u.email })).emailVerifiedAt).toBeUndefined();
  });
});
