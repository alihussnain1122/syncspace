// Starts an isolated SyncSpace instance for Playwright: an in-memory MongoDB
// plus the real server (Next.js + API + WebSocket) on port 3100.
// Uses the production build when E2E_PROD=1 (run `npm run build` first).
import { MongoMemoryServer } from 'mongodb-memory-server';

// E2E_MONGODB_URI points at an existing server (e.g. docker compose); otherwise in-memory.
const mongod = process.env.E2E_MONGODB_URI ? null : await MongoMemoryServer.create();
process.env.MONGODB_URI = mongod
  ? mongod.getUri('syncspace-e2e')
  : (() => {
      const u = new URL(process.env.E2E_MONGODB_URI);
      u.pathname = `/syncspace-e2e-${Date.now()}`;
      return u.toString();
    })();
process.env.PORT = process.env.E2E_PORT || '3100';
process.env.APP_ORIGIN = `http://localhost:${process.env.PORT}`;
process.env.HOST = 'localhost';
// The E2E registers its users, so this isolated test server opts in explicitly
// (production defaults to registration disabled).
process.env.ALLOW_REGISTRATION = 'true';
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

await import('../../server.js');
