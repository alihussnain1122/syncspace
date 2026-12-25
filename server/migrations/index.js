// Ordered list of schema migrations (Phase 2, architecture §9). Each entry:
//   { id: 'M-001-short-name', description, up(db, { logger }), verify(db) }
// `up` must be idempotent (safe to re-run after a crash); `verify` returns
// true when the database is in the migrated state. Never reorder or remove
// entries once released; add new ones at the end.
export const MIGRATIONS = [];
