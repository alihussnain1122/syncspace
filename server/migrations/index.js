// Ordered list of schema migrations (Phase 2, architecture §9). Each entry:
//   { id: 'M-001-short-name', description, up(db, { logger }), verify(db) }
// `up` must be idempotent (safe to re-run after a crash); `verify` returns
// true when the database is in the migrated state. Never reorder or remove
// entries once released; add new ones at the end.
import { m001FileState, m002ActiveNameIndex } from './m001-file-state.js';
import { m005FileSizeAudit } from './m005-file-size-audit.js';
import { m006OrphanHistory } from './m006-orphan-history.js';
import { m004M4Indexes } from './m004-m4-indexes.js';
import { m008VerificationReport } from './m008-verification-report.js';
import { m003WorkspaceState } from './m003-workspace-state.js';
import { m007SearchIndex } from './m007-search-index.js';

// Ids carry the architecture numbers (§9.2); the list order is the apply order.
// M-005 shipped first (M2-T5); M-001/M-002 follow it (M2-T6). They are independent.
// M-004 and M-008 ship with M4 (Batch 2): indexes, then the verification report.
// M-003 ships with M4 Batch 4 (workspace lifecycle); appended, never reordered.
// M-007 ships with M5 Batch 2 (search index).
export const MIGRATIONS = [m005FileSizeAudit, m001FileState, m002ActiveNameIndex, m006OrphanHistory, m004M4Indexes, m008VerificationReport, m003WorkspaceState, m007SearchIndex];
