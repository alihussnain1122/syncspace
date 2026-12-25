import * as Y from 'yjs';
import { loadUpdates } from '../collab/persistence.js';
import { TEXT_FIELD } from '../services/workspaces.js';
import { DEFAULT_MAX_FILE_STATE_BYTES, DEFAULT_MAX_FILE_TEXT_CHARS } from '../../src/shared/limits.js';

// M-005 (architecture §9.2, roadmap M2-T5): audit every file against the size
// limits and flag the ones above them with `overLimit: true`.
//
// Read-only for content: `doc_updates` is never modified, and over-limit files
// are never truncated. They stay readable and accept deletions; the room
// refuses growth (M2-T3). Re-running re-audits: files back within the limits
// lose the flag, so the migration is idempotent.

export function measureFile(updates) {
  const doc = new Y.Doc({ gc: true });
  try {
    Y.transact(doc, () => {
      for (const u of updates) Y.applyUpdate(doc, u, 'audit');
    });
    return { chars: doc.getText(TEXT_FIELD).length, stateBytes: Y.encodeStateAsUpdate(doc).byteLength };
  } finally {
    doc.destroy();
  }
}

export async function auditFileSizes(db, { config = {}, logger } = {}) {
  const maxChars = config.maxFileTextChars ?? DEFAULT_MAX_FILE_TEXT_CHARS;
  const maxStateBytes = config.maxFileStateBytes ?? DEFAULT_MAX_FILE_STATE_BYTES;
  let files = 0;
  const overLimit = [];
  const cursor = db.files.find({ type: 'file' }, { projection: { _id: 1, overLimit: 1 } });
  for await (const file of cursor) {
    files += 1;
    const { chars, stateBytes } = measureFile(await loadUpdates(db, file._id));
    const over = chars > maxChars || stateBytes > maxStateBytes;
    if (over) {
      overLimit.push({ fileId: file._id.toHexString(), chars, stateBytes });
      if (file.overLimit !== true) await db.files.updateOne({ _id: file._id }, { $set: { overLimit: true } });
    } else if (file.overLimit !== undefined) {
      await db.files.updateOne({ _id: file._id }, { $unset: { overLimit: '' } });
    }
  }
  // Ids and sizes only: no names, paths or content.
  logger?.info?.('migration.file_size_audit', 'File size audit complete', {
    files,
    overLimit: overLimit.length,
    maxChars,
    maxStateBytes,
    flagged: overLimit.slice(0, 50),
  });
  return { files, overLimit };
}

export const m005FileSizeAudit = {
  id: 'M-005-file-size-audit',
  description: 'Flag files above the size limits with overLimit: true (content unchanged, never truncated)',
  async up(db, { logger, config }) {
    await auditFileSizes(db, { logger, config });
  },
  // Every flagged file is a real file, and no non-file node carries the flag.
  async verify(db) {
    return (await db.files.countDocuments({ overLimit: true, type: { $ne: 'file' } })) === 0;
  },
};
