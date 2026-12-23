// Starts an isolated SyncSpace instance for Playwright: an in-memory MongoDB
// plus the real server (Next.js + API + WebSocket) on port 3100.
// Uses the production build when E2E_PROD=1 (run `npm run build` first).
import { MongoMemoryServer } from 'mongodb-memory-server';

const mongod = await MongoMemoryServer.create();
process.env.MONGODB_URI = mongod.getUri('syncspace-e2e');
process.env.PORT = process.env.E2E_PORT || '3100';
process.env.APP_ORIGIN = `http://localhost:${process.env.PORT}`;
process.env.HOST = 'localhost';
if (process.env.E2E_PROD === '1') {
  process.argv.push('--production');
  // Chromium accepts Secure cookies on http://localhost, so production cookie settings work here.
}

const stop = async () => {
  await mongod.stop().catch(() => {});
};
process.on('exit', () => {
  mongod.stop().catch(() => {});
});
process.on('SIGTERM', stop);
process.on('SIGINT', stop);

await import('../../server.js');
