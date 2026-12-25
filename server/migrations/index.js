// Ordered list of schema migrations (Phase 2, architecture §9). Each entry:
//   { id: 'M-001-short-name', description, up(db, { logger }), verify(db) }
// `up` must be idempotent (safe to re-run after a crash); `verify` returns
// true when the database is in the migrated state. Never reorder or remove
// entries once released; add new ones at the end.
import { m005FileSizeAudit } from './m005-file-size-audit.js';

// M-001 to M-004 (file and workspace state, indexes) arrive with M2-T6 and later
// tasks; ids carry the architecture numbers, the list order is the apply order.
export const MIGRATIONS = [m005FileSizeAudit];
