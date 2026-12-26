// Rebuilds the workspace search index from document history (M5-T5).
//   node scripts/rebuild-search-index.js [--workspace <id>] [--force]
// Safe while the server runs: the live index is never dropped or truncated, and
// every write is conditional (an entry is never replaced by an older one). Only
// `search_index` is written; `doc_updates` and `files` are read. If interrupted,
// run it again: entries already current are skipped. --force recomputes those
// too. Afterwards entries whose file is gone (or purging) are removed.
// Progress and errors are logged with ids and counts only, never file text.
// Exit code 0 when every file was indexed, 1 when any failed (ids in the log).
import { loadConfig } from '../server/config.js';
import { connectDatabase } from '../server/db.js';
import { createLogger } from '../server/lib/logger.js';
import { parseWorkspaceId, rebuildSearchIndex } from '../server/search/rebuild.js';
import { SEARCH_INDEX_INDEXES } from '../server/migrations/m007-search-index.js';

const args = process.argv.slice(2);
let logger = createLogger();
let db;
try {
  const wsIndex = args.indexOf('--workspace');
  const unknown = args.filter((a, i) => !['--workspace', '--force'].includes(a) && !(wsIndex >= 0 && i === wsIndex + 1));
  if (unknown.length) throw new Error(`Unknown argument(s): ${unknown.join(' ')}. Usage: node scripts/rebuild-search-index.js [--workspace <id>] [--force]`);
  const workspaceId = wsIndex >= 0 ? parseWorkspaceId(args[wsIndex + 1]) : undefined;
  const force = args.includes('--force');
  const config = loadConfig();
  logger = createLogger({ level: config.logLevel });
  db = await connectDatabase(config.mongoUri, { logger, requireReplicaSet: true });
  for (const [key, options] of SEARCH_INDEX_INDEXES) await db.searchIndex.createIndex(key, options);
  const started = Date.now();
  logger.info('search.rebuild_start', 'Rebuilding search index', { workspaceId: workspaceId ?? 'all', force });
  const { errorList: _errorList, ...stats } = await rebuildSearchIndex(db, {
    workspaceId,
    force,
    logger,
    onProgress: (p) => !p.done && logger.info('search.rebuild_progress', 'Search index rebuild progress', p),
  });
  logger.info('search.rebuild_done', 'Search index rebuild finished', { ...stats, durationMs: Date.now() - started });
  process.exitCode = stats.errors ? 1 : 0;
} catch (err) {
  logger.error('search.rebuild_failed', 'Search index rebuild failed', { message: err?.message, errName: err?.name, errCode: err?.code ?? null });
  process.exitCode = 1;
} finally {
  await db?.close().catch(() => {});
}
