import { BackupRequiredError, hasData, hasRecentBackup, recordExternalBackup } from '../lib/backups.js';
import { defaultLogger } from '../lib/logger.js';
import { MIGRATIONS } from './index.js';

// Migration runner (Phase 2 M1-T4, architecture §9.1). Runs at startup before
// the server listens (server.js) and from the CLI (scripts/migrate.js).
// Applied migrations are recorded in `schema_migrations` ({ _id: id, ... }).
// Any failure throws after logging, so startup stops: Phase 2 code never runs
// against a partly migrated database.

/** Thrown after the failure has been logged (callers need not log it again). */
export class MigrationError extends Error {
  constructor(id, cause) {
    super(`Migration ${id} failed: ${cause?.message ?? cause}`);
    this.name = 'MigrationError';
    this.migration = id;
    this.logged = true;
  }
}

async function waitForDatabase(db, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (!(await db.ping())) {
    if (Date.now() > deadline) throw new Error(`MongoDB unreachable for ${Math.round(timeoutMs / 1000)}s; cannot run migrations.`);
    await new Promise((r) => setTimeout(r, 500));
  }
}

/**
 * @param {object} db handle from connectDatabase
 * @param {object} [opts]
 * @param {Array<{ id: string, description?: string, up: Function, verify?: Function }>} [opts.migrations]
 * @param {boolean} [opts.dryRun] report pending migrations without applying them
 * @param {object} [opts.config] application config, passed to each migration (e.g. size limits)
 * @param {string} [opts.backupPath] a dump the operator just took (`--backup <path>`); recorded as the backup marker
 * @param {Date} [opts.now] clock (tests)
 * @returns {Promise<{ applied: string[], pending: string[] }>}
 */
export async function runMigrations(db, { migrations = MIGRATIONS, logger = defaultLogger, dryRun = false, dbTimeoutMs = 60_000, config = {}, backupPath, now = new Date() } = {}) {
  const ids = migrations.map((m) => m.id);
  if (new Set(ids).size !== ids.length) throw new Error('Duplicate migration ids.');
  // Nothing to do: do not touch (or wait for) the database, so startup keeps
  // Phase 1's behaviour of starting while MongoDB is still unreachable.
  if (!migrations.length) {
    logger.info?.('migration.none', 'No migrations defined');
    return { applied: [], pending: [] };
  }

  await waitForDatabase(db, dbTimeoutMs);
  const done = new Set((await db.schemaMigrations.find({}, { projection: { _id: 1 } }).toArray()).map((r) => r._id));
  const pending = migrations.filter((m) => !done.has(m.id));
  if (dryRun || !pending.length) {
    logger.info?.('migration.status', dryRun ? 'Migrations pending (dry run, nothing applied)' : 'Database is up to date', { pending: pending.map((m) => m.id) });
    return { applied: [], pending: pending.map((m) => m.id) };
  }

  // Migrations that change stored data (`requiresBackup`) refuse to run without a
  // backup marker newer than 24 hours (architecture §9.6, M2-T14). A database with
  // no data (fresh install) has nothing to protect and is exempt.
  if (pending.some((m) => m.requiresBackup)) {
    try {
      if (backupPath) await recordExternalBackup(db, backupPath, { now });
      if ((await hasData(db)) && !(await hasRecentBackup(db, { now }))) throw new BackupRequiredError(pending.find((m) => m.requiresBackup).id);
    } catch (err) {
      const id = pending.find((m) => m.requiresBackup).id;
      logger.error?.('migration.backup_required', 'Migration needs a recent backup; startup stopped', { migration: id, err });
      throw new MigrationError(id, err);
    }
  }

  const applied = [];
  for (const m of pending) {
    const started = Date.now();
    logger.info?.('migration.start', 'Applying migration', { migration: m.id });
    try {
      await m.up(db, { logger, config });
      if (m.verify && !(await m.verify(db, { logger, config }))) throw new Error(`Verification failed for ${m.id}`);
      await db.schemaMigrations.insertOne({ _id: m.id, description: m.description ?? '', appliedAt: new Date(), durationMs: Date.now() - started });
    } catch (err) {
      logger.error?.('migration.failed', 'Migration failed; startup stopped', { migration: m.id, err });
      throw new MigrationError(m.id, err);
    }
    applied.push(m.id);
    logger.info?.('migration.applied', 'Migration applied', { migration: m.id, durationMs: Date.now() - started });
  }
  return { applied, pending: [] };
}
