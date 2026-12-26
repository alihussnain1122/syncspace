// Starts an isolated SyncSpace instance for Playwright: an in-memory MongoDB
// plus the real server (Next.js + API + WebSocket) on port 3100.
// Uses the production build when E2E_PROD=1 (run `npm run build` first).
import { MongoMemoryReplSet } from 'mongodb-memory-server';

// Playwright may start a second instance (playwright.config.js, production E2E
// only) with registration closed (M4-T6). Each instance keeps its state files
// (mongo.json, delivered mail) in its own directory.
const STATE_DIR = process.env.E2E_STATE_DIR || 'node_modules/.cache/e2e';

// E2E_MONGODB_URI points at an existing server (e.g. docker compose); otherwise in-memory.
// A single-node replica set, as Phase 2 requires (D2-1).
const mongod = process.env.E2E_MONGODB_URI ? null : await MongoMemoryReplSet.create({ replSet: { count: 1, storageEngine: 'wiredTiger' } });
process.env.MONGODB_URI = mongod
  ? mongod.getUri('syncspace-e2e')
  : (() => {
      const u = new URL(process.env.E2E_MONGODB_URI);
      u.pathname = `/syncspace-e2e-${process.env.E2E_PORT || '3100'}-${Date.now()}`;
      return u.toString();
    })();
// Specs that check what MongoDB stored (roles.spec.js: frozen edits never
// stored) read the in-memory server's address from this gitignored file. Only
// the throwaway in-memory server is written; an external E2E_MONGODB_URI may
// hold credentials, so the specs build that one from the environment instead.
{
  const { mkdirSync, writeFileSync } = await import('node:fs');
  mkdirSync(STATE_DIR, { recursive: true });
  writeFileSync(`${STATE_DIR}/mongo.json`, JSON.stringify(mongod ? { uri: process.env.MONGODB_URI } : { dbName: new URL(process.env.MONGODB_URI).pathname.slice(1) }));
}
// Mail (M4): the real SMTP transport (nodemailer) delivers to a hand-written
// SMTP sink in this process. Each message is written as JSON to
// <state dir>/mail/, where specs read verification and invitation links
// (tests/e2e/mail.js). A loopback SMTP server needs no STARTTLS, even in production.
{
  const { mkdirSync, rmSync, writeFileSync } = await import('node:fs');
  const { startSmtpSink } = await import('../helpers/smtp-sink.js');
  const mailDir = `${STATE_DIR}/mail`;
  rmSync(mailDir, { recursive: true, force: true });
  mkdirSync(mailDir, { recursive: true });
  let n = 0;
  const sink = await startSmtpSink({
    onMessage: ({ to, subject, text }) => {
      n += 1;
      writeFileSync(`${mailDir}/${String(n).padStart(5, '0')}.json`, JSON.stringify({ to, subject, text }));
    },
  });
  process.env.MAIL_TRANSPORT = 'smtp';
  process.env.SMTP_URL = sink.url;
  process.env.MAIL_FROM = 'SyncSpace E2E <no-reply@example.test>';
}
process.env.PORT = process.env.E2E_PORT || '3100';
process.env.APP_ORIGIN = `http://localhost:${process.env.PORT}`;
process.env.HOST = 'localhost';
// The E2E registers its users, so this isolated test server opts in explicitly
// (production defaults to registration disabled). The second instance keeps
// it closed (E2E_ALLOW_REGISTRATION=false) to test registration by invitation.
process.env.ALLOW_REGISTRATION = process.env.E2E_ALLOW_REGISTRATION === 'false' ? 'false' : 'true';
if (process.env.E2E_PROD === '1') {
  process.argv.push('--production');
  // Chromium accepts Secure cookies on http://localhost, so production cookie settings work here.
}

const stop = async () => {
  await mongod?.stop().catch(() => {});
};
process.on('exit', () => {
  mongod?.stop().catch(() => {});
});
process.on('SIGTERM', stop);
process.on('SIGINT', stop);

// CSP spike / gate (M1-T7, M7-T1): with E2E_CSP_REPORT set, the server's
// sanitized `csp.report` log lines (which include violations raised inside
// workers) are appended to the same file as the browser-side collector's.
if (process.env.E2E_CSP_REPORT) {
  const { appendFileSync } = await import('node:fs');
  process.env.LOG_LEVEL = 'debug';
  const write = process.stdout.write.bind(process.stdout);
  process.stdout.write = (chunk, ...rest) => {
    for (const line of String(chunk).split('\n')) {
      if (line.includes('"event":"csp.report"')) appendFileSync(process.env.E2E_CSP_REPORT, `${JSON.stringify({ via: 'server', ...JSON.parse(line) })}\n`);
    }
    return write(chunk, ...rest);
  };
}

await import('../../server.js');
