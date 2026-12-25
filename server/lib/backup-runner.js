import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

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
  } finally {
    cfg.cleanup();
  }
  const { size } = statSync(archive);
  if (!size) throw new Error('mongodump wrote an empty archive');
  return { path: archive, sizeBytes: size };
}

/**
 * `mongorestore --drop --archive=<file> --gzip`. With `fromDb`/`toDb` the dump
 * is restored under another database name (used to verify a dump without
 * touching the live database).
 */
export async function restoreDump({ uri, archive, fromDb, toDb, mongorestorePath = process.env.MONGORESTORE_PATH || 'mongorestore' }) {
  const cfg = writeUriConfig(uri);
  const ns = fromDb && toDb ? [`--nsFrom=${fromDb}.*`, `--nsTo=${toDb}.*`] : [];
  try {
    await run(mongorestorePath, [`--config=${cfg.file}`, `--archive=${archive}`, '--gzip', '--drop', '--quiet', ...ns]);
  } finally {
    cfg.cleanup();
  }
}
