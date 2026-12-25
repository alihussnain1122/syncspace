import { statSync } from 'node:fs';
import path from 'node:path';

// Backup markers (architecture §2.5, §9.6; roadmap M2-T14). A marker records the
// path and time of a dump taken with the §2.5 procedure (`scripts/backup.js`, or
// an operator's own `mongodump` passed as `--backup <path>`). Migrations that
// change stored data require one newer than 24 hours.

export const BACKUP_MAX_AGE_MS = 24 * 60 * 60 * 1000;

export class BackupRequiredError extends Error {
  constructor(migrationId) {
    super(
      `Migration ${migrationId} changes stored data and needs a backup taken in the last 24 hours. ` +
        'Run `npm run db:backup` (mongodump), or take a dump yourself and run `node scripts/migrate.js --backup <path-to-dump>`. See README.md, "Backup and restore".',
    );
    this.name = 'BackupRequiredError';
    this.code = 'BACKUP_REQUIRED';
  }
}

/** Records a backup marker. Only the path, size and time are stored. */
export async function recordBackup(db, { path: filePath, sizeBytes, tool, createdAt = new Date() }) {
  const doc = { path: path.resolve(filePath), sizeBytes, tool, createdAt };
  const { insertedId } = await db.backups.insertOne(doc);
  return { _id: insertedId, ...doc };
}

export async function latestBackup(db) {
  return db.backups.find({}).sort({ createdAt: -1 }).limit(1).next();
}

export async function hasRecentBackup(db, { now = new Date(), maxAgeMs = BACKUP_MAX_AGE_MS } = {}) {
  const latest = await latestBackup(db);
  return Boolean(latest && now.getTime() - latest.createdAt.getTime() <= maxAgeMs);
}

/**
 * Validates a dump an operator made themselves (`--backup <path>`): it must be a
 * non-empty file written in the last 24 hours. Records and returns the marker.
 */
export async function recordExternalBackup(db, filePath, { now = new Date() } = {}) {
  let st;
  try {
    st = statSync(filePath);
  } catch {
    throw new Error(`Backup file not found: ${filePath}`);
  }
  if (!st.isFile() || st.size === 0) throw new Error(`Backup file is empty or not a file: ${filePath}`);
  if (now.getTime() - st.mtimeMs > BACKUP_MAX_AGE_MS) throw new Error(`Backup file is older than 24 hours: ${filePath}`);
  return recordBackup(db, { path: filePath, sizeBytes: st.size, tool: 'external', createdAt: new Date(st.mtimeMs) });
}

/** A database with no users and no files has nothing to back up (fresh install). */
export async function hasData(db) {
  return (await db.users.estimatedDocumentCount()) > 0 || (await db.files.estimatedDocumentCount()) > 0;
}
