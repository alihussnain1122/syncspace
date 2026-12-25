import { FILE_NAME_INDEX, LEGACY_FILE_NAME_INDEX } from '../db.js';

// M-001 (architecture §9.2, roadmap M2-T6): every existing node becomes `active`.
// Phase 1 code ignores the field, so no rollback is needed.
export const m001FileState = {
  id: 'M-001-file-state',
  description: "Set state: 'active' on every file and folder without a state",
  async up(db, { logger }) {
    const res = await db.files.updateMany({ state: { $exists: false } }, { $set: { state: 'active' } });
    logger?.info?.('migration.file_state', 'File states set', { updated: res.modifiedCount });
  },
  async verify(db) {
    return (await db.files.countDocuments({ state: { $exists: false } })) === 0;
  },
};

async function indexNames(db) {
  try {
    return (await db.files.listIndexes().toArray()).map((i) => i.name);
  } catch (err) {
    if (err?.codeName === 'NamespaceNotFound') return [];
    throw err;
  }
}

// M-002: build the partial unique index on active names, THEN drop Phase 1's full
// unique index, so uniqueness among active nodes is enforced at every moment.
// Rollback (§9.2): resolve clashes among non-active nodes, recreate the full index,
// drop the partial one (scripts/prepare-downgrade.js, later in Phase 2).
export const m002ActiveNameIndex = {
  id: 'M-002-active-name-index',
  description: 'Partial unique index on active file names, then drop the full unique index',
  async up(db, { logger }) {
    await db.files.createIndex(FILE_NAME_INDEX.key, FILE_NAME_INDEX.options);
    const names = await indexNames(db);
    if (names.includes(LEGACY_FILE_NAME_INDEX)) await db.files.dropIndex(LEGACY_FILE_NAME_INDEX);
    logger?.info?.('migration.active_name_index', 'Active-name index in place', { droppedLegacy: names.includes(LEGACY_FILE_NAME_INDEX) });
  },
  async verify(db) {
    const indexes = await db.files.listIndexes().toArray();
    const partial = indexes.find((i) => i.name === FILE_NAME_INDEX.options.name);
    return Boolean(
      partial?.unique && partial.partialFilterExpression?.state === 'active' && !indexes.some((i) => i.name === LEGACY_FILE_NAME_INDEX),
    );
  },
};
