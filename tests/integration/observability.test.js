import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { createLogger } from '../../server/lib/logger.js';
import { ORIGIN, createFile, createWorkspace, registerUser, request, startMongo, startServer } from '../helpers/harness.js';

// M1-T3: request ids and one access-log line per HTTP request / WebSocket upgrade.

function captureLogger() {
  const lines = [];
  const logger = createLogger({ level: 'debug', stream: { write: (l) => lines.push(l) } });
  const records = () => lines.map((l) => JSON.parse(l));
  return { logger, lines, records };
}

// The access line is written on the response's `finish`/`close`, which can land
// just after the client has read the response; poll briefly for it.
async function linesFor(records, reqId, event) {
  for (let i = 0; i < 50; i += 1) {
    const found = records().filter((r) => r.reqId === reqId && (!event || r.event === event));
    if (found.length) {
      await new Promise((r) => setTimeout(r, 20)); // catch an erroneous second line
      return records().filter((r) => r.reqId === reqId && (!event || r.event === event));
    }
    await new Promise((r) => setTimeout(r, 20));
  }
  return [];
}

function upgrade(url, headers = {}) {
  return new Promise((resolve) => {
    const ws = new WebSocket(url, { headers: { origin: ORIGIN, ...headers } });
    ws.on('upgrade', (res) => {
      resolve({ status: 101, reqId: res.headers['x-request-id'], ws });
    });
    ws.on('unexpected-response', (_req, res) => {
      resolve({ status: res.statusCode, reqId: res.headers['x-request-id'] });
      res.resume();
    });
    ws.on('error', () => {});
  });
}

let mongod;
let server;
let log;

beforeAll(async () => {
  mongod = await startMongo();
  log = captureLogger();
  server = await startServer(mongod.getUri(), { dbName: 'observability-test', logger: log.logger });
});

afterAll(async () => {
  await server?.stop();
  await mongod?.stop();
});

describe('HTTP request ids and access log (M1-T3)', () => {
  it('writes exactly one line with id, route, status and duration, and echoes the id in X-Request-Id', async () => {
    const res = await request(server.baseUrl, '/api/health');
    expect(res.status).toBe(200);
    const reqId = res.headers.get('x-request-id');
    expect(reqId).toMatch(/^[0-9a-f-]{36}$/);
    const lines = await linesFor(log.records, reqId, 'http.request');
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ level: 'info', reqId, method: 'GET', route: '/api/health', status: 200 });
    expect(typeof lines[0].durationMs).toBe('number');
    expect(lines[0].durationMs).toBeGreaterThanOrEqual(0);
  });

  it('gives every request its own id', async () => {
    const a = await request(server.baseUrl, '/api/health');
    const b = await request(server.baseUrl, '/api/health');
    expect(a.headers.get('x-request-id')).not.toBe(b.headers.get('x-request-id'));
  });

  it('logs the Express route pattern, never the raw id', async () => {
    const id = 'a'.repeat(24);
    const res = await request(server.baseUrl, `/api/workspaces/${id}`);
    expect(res.status).toBe(401);
    const [line] = await linesFor(log.records, res.headers.get('x-request-id'), 'http.request');
    expect(line).toMatchObject({ route: '/api/workspaces/:workspaceId', status: 401 });
    expect(JSON.stringify(line)).not.toContain(id);
  });

  it('never logs tokens in paths or query strings of unmatched routes', async () => {
    const token = 'tOkEn_' + 'x'.repeat(40);
    const res = await request(server.baseUrl, `/api/invitations/${token}?verify=${token}&email=a@b.example`);
    expect(res.status).toBe(404);
    const lines = await linesFor(log.records, res.headers.get('x-request-id'), 'http.request');
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ route: '/api/invitations/:param', status: 404 });
    const text = JSON.stringify(lines[0]);
    expect(text).not.toContain('tOkEn_');
    expect(text).not.toContain('verify');
  });

  it('ignores an incoming X-Request-Id unless TRUST_PROXY is set', async () => {
    const res = await request(server.baseUrl, '/api/health', { headers: { 'x-request-id': 'proxy-id-1' } });
    expect(res.headers.get('x-request-id')).not.toBe('proxy-id-1');
  });

  it('uses a well-formed proxy id when TRUST_PROXY is set, and replaces a malformed one', async () => {
    const proxied = captureLogger();
    const s = await startServer(mongod.getUri(), { dbName: 'observability-proxy', logger: proxied.logger, configOverrides: { trustProxy: true } });
    try {
      const ok = await request(s.baseUrl, '/api/health', { headers: { 'x-request-id': 'proxy-id-2' } });
      expect(ok.headers.get('x-request-id')).toBe('proxy-id-2');
      expect(await linesFor(proxied.records, 'proxy-id-2', 'http.request')).toHaveLength(1);
      const bad = await request(s.baseUrl, '/api/health', { headers: { 'x-request-id': 'bad id with spaces' } });
      expect(bad.headers.get('x-request-id')).toMatch(/^[0-9a-f-]{36}$/);
    } finally {
      await s.stop();
    }
  });
});

describe('WebSocket upgrade ids and access log (M1-T3)', () => {
  it('logs one line for a rejected upgrade and echoes the id', async () => {
    const res = await upgrade(`${server.wsUrl}/file/${'b'.repeat(24)}`);
    expect(res.status).toBe(401);
    expect(res.reqId).toMatch(/^[0-9a-f-]{36}$/);
    const lines = await linesFor(log.records, res.reqId, 'ws.upgrade');
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ reqId: res.reqId, route: '/collab/file/:id', status: 401, upgrade: true });
    expect(typeof lines[0].durationMs).toBe('number');
  });

  it('logs one line for an accepted upgrade and echoes the id in the 101 response', async () => {
    const user = await registerUser(server.baseUrl, 'Obs');
    const ws = await createWorkspace(server.baseUrl, user);
    const file = await createFile(server.baseUrl, user, ws.id);
    const res = await upgrade(`${server.wsUrl}/file/${file.id}`, { cookie: user.cookie });
    try {
      expect(res.status).toBe(101);
      expect(res.reqId).toMatch(/^[0-9a-f-]{36}$/);
      const lines = await linesFor(log.records, res.reqId, 'ws.upgrade');
      expect(lines).toHaveLength(1);
      expect(lines[0]).toMatchObject({ route: '/collab/file/:id', status: 101 });
      expect(JSON.stringify(lines[0])).not.toContain(user.cookie.split('=')[1]);
    } finally {
      res.ws?.close();
    }
  });
});
