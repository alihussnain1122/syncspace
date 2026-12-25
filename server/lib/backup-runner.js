import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { MongoClient } from 'mongodb';

// Backup and restore with the MongoDB Database Tools (architecture §2.5,
// roadmap M2-T14). The connection string (which may hold credentials) is passed
// in a temporary config file readable only by this user, never on the command
// line (visible in process lists) and never in logs.

function writeUriConfig(uri) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'syncspace-tools-'));
  const file = path.join(dir, 'tools.yaml');
  writeFileSync(file, `uri: ${JSON.stringify(uri)}\n`, { mode: 0o600 });
  return { file, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

function run(bin, args) {
  return new Promise((resolve, reject) => {
    let stderr = '';
    let child;
    try {
      child = spawn(bin, args, { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
    } catch (err) {
      reject(err);
      return;
    }
    child.stderr.on('data', (d) => {
      stderr = (stderr + d).slice(-4000);
    });
    child.on('error', (err) => {
      if (err.code === 'ENOENT') err.message = `${path.basename(bin)} not found. Install the MongoDB Database Tools or set ${bin.includes('restore') ? 'MONGORESTORE_PATH' : 'MONGODUMP_PATH'}.`;
      reject(err);
    });
    child.on('close', (code) => {
      if (code === 0) resolve();
      else reject(Object.assign(new Error(`${path.basename(bin)} exited with code ${code}`), { stderr }));
    });
  });
}

/**
 * Fails fast when the database cannot be reached. mongodump itself does not
 * honour serverSelectionTimeoutMS while initialising and can wait for minutes,
 * so the backup command checks first. The error deliberately does not include
 * the driver's message or the connection string.
 */
export async function assertReachable(uri, { timeoutMs = 5000 } = {}) {
  const client = new MongoClient(uri, { serverSelectionTimeoutMS: timeoutMs, connectTimeoutMS: timeoutMs });
  try {
    await client.db().command({ ping: 1 });
  } catch {
    throw Object.assign(new Error(`Cannot reach MongoDB within ${timeoutMs} ms; check MONGODB_URI and that the server is running. No backup was taken.`), { code: 'DB_UNREACHABLE' });
  } finally {
    await client.close().catch(() => {});
  }
}

export function backupFileName(now = new Date()) {
  return `syncspace-${now.toISOString().replace(/[:.]/g, '-')}.gz`;
}

/** `mongodump --archive=<dir>/syncspace-<time>.gz --gzip` → { path, sizeBytes }. */
export async function createDump({ uri, dir, mongodumpPath = process.env.MONGODUMP_PATH || 'mongodump', now = new Date() }) {
  mkdirSync(dir, { recursive: true });
  const archive = path.resolve(dir, backupFileName(now));
  const cfg = writeUriConfig(uri);
  try {
    await run(mongodumpPath, [`--config=${cfg.file}`, `--archive=${archive}`, '--gzip', '--quiet']);
    const { size } = statSync(archive);
    if (!size) throw new Error('mongodump wrote an empty archive');
    return { path: archive, sizeBytes: size };
  } catch (err) {
    // Never leave a partial archive behind that could be mistaken for a backup.
    rmSync(archive, { force: true });
    throw err;
  } finally {
    cfg.cleanup();
  }
}

/**
 * `mongorestore --drop --archive=<file> --gzip`. With `fromDb`/`toDb` the dump
 * is restored under another database name (used to verify a dump without
 * touching the live database). Giving only one of them, or the same name for
 * both, is refused: it would restore over (and `--drop`) the source database.
 */
export async function restoreDump({ uri, archive, fromDb, toDb, mongorestorePath = process.env.MONGORESTORE_PATH || 'mongorestore' }) {
  if (Boolean(fromDb) !== Boolean(toDb)) throw new Error('restoreDump needs both fromDb and toDb, or neither');
  if (fromDb && fromDb === toDb) throw new Error('restoreDump refuses to restore a database onto itself; choose a different toDb');
  const cfg = writeUriConfig(uri);
  const ns = fromDb ? [`--nsFrom=${fromDb}.*`, `--nsTo=${toDb}.*`] : [];
  try {
    await run(mongorestorePath, [`--config=${cfg.file}`, `--archive=${archive}`, '--gzip', '--drop', '--quiet', ...ns]);
  } finally {
    cfg.cleanup();
  }
}
