import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { API_POLICY, CSP_HEADER, pagePolicy } from '../../server/http/csp.js';
import { ORIGIN, startMongo, startServer } from '../helpers/harness.js';

// M1-T6: CSP report-only header on every response and the report endpoint.

let mongod;
let server;

beforeAll(async () => {
  mongod = await startMongo();
  server = await startServer(mongod.getUri(), { dbName: 'csp-test', configOverrides: { cspReportRateLimit: 10_000 } });
});
afterAll(async () => {
  await server?.stop();
  await mongod?.stop();
});

function legacyReport(overrides = {}) {
  return {
    'csp-report': {
      'document-uri': `${ORIGIN}/w/65f0c0ffee0123456789abcd?invite=SECRET-QUERY-TOKEN`,
      'violated-directive': 'script-src-elem',
      'effective-directive': 'script-src-elem',
      'blocked-uri': 'inline',
      'source-file': `${ORIGIN}/login?next=SECRET-NEXT`,
      'line-number': 3,
      'script-sample': 'self.__next_f.push(SECRET-SAMPLE)',
      disposition: 'report',
      ...overrides,
    },
  };
}

function post(base, body, { type = 'application/csp-report', origin, raw } = {}) {
  return fetch(`${base}/api/csp-report`, {
    method: 'POST',
    headers: { 'content-type': type, ...(origin ? { origin } : {}) },
    body: raw ?? JSON.stringify(body),
  });
}

describe('CSP report-only header (M1-T6)', () => {
  it('sends the page policy on non-API responses', async () => {
    const res = await fetch(`${server.baseUrl}/login`);
    expect(res.headers.get(CSP_HEADER)).toBe(pagePolicy({ production: false }));
    expect(res.headers.get('content-security-policy')).toBeNull(); // report-only: nothing enforced yet
  });

  it('sends the API policy on API responses, including errors', async () => {
    for (const path of ['/api/health', '/api/auth/me', '/api/does-not-exist']) {
      const res = await fetch(server.baseUrl + path);
      expect(res.headers.get(CSP_HEADER)).toBe(API_POLICY);
    }
  });

  it('uses the strict policy from architecture §5.1, with unsafe-eval only outside production', () => {
    const prod = pagePolicy({ production: true });
    expect(prod).toContain("script-src 'self';");
    expect(prod).not.toContain('unsafe-eval');
    expect(prod).not.toMatch(/script-src[^;]*unsafe-inline/);
    expect(prod).toContain("frame-ancestors 'none'");
    expect(prod).toContain('report-uri /api/csp-report');
    expect(pagePolicy({ production: false })).toContain("script-src 'self' 'unsafe-eval'");
  });
});

describe('CSP report endpoint (M1-T6)', () => {
  it('stores a sanitized entry: no script sample, query strings or full URLs', async () => {
    server.cspReports.clear();
    const res = await post(server.baseUrl, legacyReport());
    expect(res.status).toBe(204);
    const [entry] = server.cspReports.list();
    expect(entry).toMatchObject({ directive: 'script-src-elem', blocked: 'inline', documentPath: '/w/:id', source: ORIGIN, sourcePath: '/login', line: 3, disposition: 'report' });
    const text = JSON.stringify(entry);
    for (const secret of ['SECRET-QUERY-TOKEN', 'SECRET-NEXT', 'SECRET-SAMPLE', '65f0c0ffee']) expect(text).not.toContain(secret);
  });

  it('accepts the Reporting API format', async () => {
    server.cspReports.clear();
    const body = [{ type: 'csp-violation', body: { documentURL: `${ORIGIN}/`, effectiveDirective: 'worker-src', blockedURL: 'blob:http://localhost:3000/x', disposition: 'report' } }];
    const res = await post(server.baseUrl, body, { type: 'application/reports+json' });
    expect(res.status).toBe(204);
    expect(server.cspReports.list()[0]).toMatchObject({ directive: 'worker-src', blocked: 'blob' });
  });

  it('keeps only the most recent 500 entries', async () => {
    server.cspReports.clear();
    for (let i = 0; i < 520; i += 1) {
      const res = await post(server.baseUrl, legacyReport({ 'line-number': i }));
      expect(res.status).toBe(204);
    }
    const list = server.cspReports.list();
    expect(list).toHaveLength(500);
    expect(list[0].line).toBe(20);
    expect(list[499].line).toBe(519);
  });

  it('rejects bodies over 8 KB', async () => {
    const big = legacyReport({ 'script-sample': 'x'.repeat(9000) });
    const res = await post(server.baseUrl, big);
    expect(res.status).toBe(413);
  });

  it('rejects cross-origin posts and reports about other origins', async () => {
    server.cspReports.clear();
    expect((await post(server.baseUrl, legacyReport(), { origin: 'https://evil.example' })).status).toBe(403);
    expect((await post(server.baseUrl, legacyReport({ 'document-uri': 'https://evil.example/page' }))).status).toBe(400);
    expect(server.cspReports.list()).toHaveLength(0);
  });

  it('rejects malformed and empty reports', async () => {
    expect((await post(server.baseUrl, null, { raw: '{not json' })).status).toBe(400);
    expect((await post(server.baseUrl, { hello: 'world' })).status).toBe(400);
    expect((await post(server.baseUrl, null, { type: 'text/plain', raw: 'hi' })).status).toBe(400);
  });

  it('is rate limited per client', async () => {
    const limited = await startServer(mongod.getUri(), { dbName: 'csp-rate', configOverrides: { cspReportRateLimit: 3 } });
    try {
      const statuses = [];
      for (let i = 0; i < 5; i += 1) statuses.push((await post(limited.baseUrl, legacyReport())).status);
      expect(statuses).toEqual([204, 204, 204, 429, 429]);
      expect(limited.cspReports.list()).toHaveLength(3);
    } finally {
      await limited.stop();
    }
  });
});
