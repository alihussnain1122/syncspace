// M-007 (architecture §4 and §9.2, roadmap M5-T5): the search index.
//
// Creates the (workspaceId) index on `search_index` (moved here from M-004, see
// the M-004 deviation note), then builds the entries from `doc_updates` with the
// same resumable rebuild as scripts/rebuild-search-index.js. Idempotent: the index
// creation is a no-op when it exists, and entries already current are skipped,
// so a run interrupted by a crash simply continues. `doc_updates` and `files`
// are only read. With SEARCH_INDEX=off only the index is created; run the rebuild
// script (or let the verifier catch up) after turning search on.
// Rollback: drop the `search_index` collection (derived data only).
import { rebuildSearchIndex } from '../search/rebuild.js';

export const SEARCH_INDEX_INDEXES = [[{ workspaceId: 1 }, { name: 'search_index_workspace' }]];

export const m007SearchIndex = {
  id: 'M-007-search-index',
  description: 'Create the search_index workspace index and build search entries from document history',
  async up(db, { logger, config = {} }) {
    for (const [key, options] of SEARCH_INDEX_INDEXES) await db.searchIndex.createIndex(key, options);
    if (config.searchIndex === false) {
      logger?.info?.('migration.search_index', 'Search is off (SEARCH_INDEX=off): index created, entries not built');
      return;
    }
    const stats = await rebuildSearchIndex(db, {
      logger,
      onProgress: (p) => logger?.info?.('migration.search_index_progress', 'Building search index', { files: p.files, written: p.written, current: p.current, errors: p.errors }),
    });
    const { errorList: _errorList, ...counts } = stats;
    logger?.info?.('migration.search_index', 'Search index built', counts);
    if (stats.errors) throw new Error(`${stats.errors} file(s) could not be indexed (ids in the log); re-run to retry`);
  },
  async verify(db) {
    const names = new Set((await db.searchIndex.listIndexes().toArray()).map((i) => i.name));
    return SEARCH_INDEX_INDEXES.every(([, o]) => names.has(o.name));
  },
};
