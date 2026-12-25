// SyncSpace entry point: one Node process, one port.
//   /api/*     Express REST API
//   /collab/*  Yjs WebSocket collaboration server
//   *          Next.js (App Router) frontend
if (process.argv.includes('--production')) process.env.NODE_ENV = 'production';

const { loadConfig } = await import('./server/config.js');
const { connectDatabase } = await import('./server/db.js');
const { createSyncSpaceServer } = await import('./server/create-server.js');
const { createLogger } = await import('./server/lib/logger.js');
const { runMigrations } = await import('./server/migrations/runner.js');
const { default: next } = await import('next');

let config;
try {
  config = loadConfig();
} catch (err) {
  // The message lists which settings are invalid, never their values.
  createLogger().error('server.config_invalid', err.message);
  process.exit(1);
}
const logger = createLogger({ level: config.logLevel });

const dev = !config.production;

// Phase 2 requires a replica set (D2-1). Checked before Next.js starts so a
// standalone server fails fast with instructions; if MongoDB is unreachable
// now, the check runs when it first becomes reachable.
const replicaSetRequired = (err) => {
  logger.error('db.replica_set_required', 'MongoDB is not a replica set; SyncSpace cannot start', { remediation: err.message });
  process.exit(1);
};
let db;
try {
  db = await connectDatabase(config.mongoUri, { logger, requireReplicaSet: true, onReplicaSetRequired: replicaSetRequired });
} catch (err) {
  if (err?.code === 'REPLICA_SET_REQUIRED') replicaSetRequired(err);
  throw err;
}

const nextApp = next({ dev, hostname: config.host, port: config.port });
await nextApp.prepare();
const nextHandler = nextApp.getRequestHandler();
const nextUpgradeHandler = typeof nextApp.getUpgradeHandler === 'function' ? nextApp.getUpgradeHandler() : undefined;
// Schema migrations run before the server listens; a failure stops startup (M1-T4).
try {
  await runMigrations(db, { logger, config });
} catch (err) {
  if (!err?.logged) logger.error('migration.failed', 'Migrations could not run; startup stopped', { err });
  await db.close().catch(() => {});
  process.exit(1);
}
const app = createSyncSpaceServer({ config, db, nextHandler, nextUpgradeHandler, logger });

app.server.listen(config.port, config.host, () => {
  logger.info('server.ready', 'SyncSpace ready', { origin: config.appOrigin, mode: dev ? 'development' : 'production' });
});

let shuttingDown = false;
async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  logger.info('server.shutdown', 'Shutting down: flushing documents', { signal });
  const force = setTimeout(() => process.exit(1), 10_000);
  try {
    await app.close();
    await db.close();
  } finally {
    clearTimeout(force);
    process.exit(0);
  }
}
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
