import { randomUUID } from 'node:crypto';
import { HttpError } from '../lib/errors.js';
import { defaultLogger } from '../lib/logger.js';

// File deletion lifecycle (architecture §2.3, roadmap M2-T9):
//
//   active ──delete──► deleting ──rooms drained──► trashed
//
// Every transition is a conditional update on the expected state (and the
// deletionId), so concurrent operations have exactly one winner. Correctness
// does not depend on transactions: the in-memory fence (G2) and write stop (G3)
// stop live rooms, and the durable state (G1) refuses joins after a restart.

export const deletionInProgress = () => new HttpError(409, 'deletion_in_progress', 'This item is being deleted.');
export const alreadyDeleted = () => new HttpError(409, 'already_deleted', 'This item has already been deleted.');
const drainUnavailable = () =>
  new HttpError(503, 'database_unavailable', 'The deletion is waiting for the database; it will finish automatically.');

/** Maps a node that is no longer active to the 409 a losing mutation receives. */
export function inactiveConflict(node) {
  if (node?.state === 'deleting') return deletionInProgress();
  return alreadyDeleted();
}

export function createLifecycle({ db, realtime, logger = defaultLogger, metrics }) {
  /** Marks active nodes in `ids` as deleting for this deletion; returns the ids it marked. */
  async function markDeleting(ids, deletion) {
    if (!ids.length) return [];
    await db.files.updateMany(
      { _id: { $in: ids }, state: 'active' },
      { $set: { state: 'deleting', deletionId: deletion.id, trashRootId: deletion.rootId, deletedBy: deletion.userId, deletingAt: deletion.at } },
    );
    const marked = await db.files.find({ _id: { $in: ids }, deletionId: deletion.id }, { projection: { _id: 1 } }).toArray();
    return marked.map((n) => n._id);
  }

  /** Step 3: walk down from the frontier, marking active children until none are left. */
  async function markSubtree(frontier, deletion) {
    const all = [];
    let current = frontier;
    while (current.length) {
      const children = await db.files.find({ parentId: { $in: current }, state: 'active' }, { projection: { _id: 1 } }).toArray();
      current = await markDeleting(
        children.map((c) => c._id),
        deletion,
      );
      all.push(...current);
    }
    return all;
  }

  /** Steps 4–5 for a set of ids: fence (G2), then drain their rooms (G3, flush, G4). */
  async function fenceAndDrain(ids, deletion) {
    const hex = ids.map((id) => id.toHexString());
    realtime.fence(hex, deletion.id);
    deletion.fenced.push(...hex);
    try {
      await realtime.drainFiles(hex);
    } catch (err) {
      // MongoDB is down (or the flush failed): keep the rooms fenced and read-only and
      // the nodes in `deleting`. The sweeper finishes once MongoDB is back, so no
      // acknowledged edit is lost.
      logger.warn?.('lifecycle.drain_failed', 'Deletion is waiting for pending edits to be written', { deletionId: deletion.id, err });
      throw drainUnavailable();
    }
  }

  /**
   * Steps 6–8: re-sweep children created concurrently under the folders being
   * deleted, then `deleting → trashed`, notify, release the fence.
   */
  async function finishDeletion(deletion) {
    for (;;) {
      const folders = await db.files.find({ deletionId: deletion.id, type: 'folder' }, { projection: { _id: 1 } }).toArray();
      if (!folders.length) break;
      const late = await db.files.find({ parentId: { $in: folders.map((f) => f._id) }, state: 'active' }, { projection: { _id: 1 } }).toArray();
      if (!late.length) break;
      const marked = await markDeleting(
        late.map((n) => n._id),
        deletion,
      );
      const below = await markSubtree(marked, deletion);
      await fenceAndDrain(marked.concat(below), deletion);
    }
    const trashedAt = new Date();
    const res = await db.files.updateMany({ deletionId: deletion.id, state: 'deleting' }, { $set: { state: 'trashed', trashedAt } });
    metrics?.lifecycleTransitions?.inc({ to: 'trashed' }, res.modifiedCount);
    realtime.treeChanged(deletion.workspaceId.toHexString());
    realtime.unfence(deletion.fenced, deletion.id);
    const ids = await db.files.find({ deletionId: deletion.id }, { projection: { _id: 1 } }).toArray();
    return ids.map((n) => n._id.toHexString());
  }

  return {
    /**
     * Moves a node (and its subtree) to the trash. The caller has checked access
     * and loaded `node` in any lifecycle state.
     * @returns {Promise<{ trashed: true, deletionId: string, deleted: string[] }>}
     */
    async deleteNode(userId, node) {
      if (node.state !== 'active') throw inactiveConflict(node);
      const deletion = { id: randomUUID(), rootId: node._id, userId, at: new Date(), workspaceId: node.workspaceId, fenced: [] };
      // Step 2: the root, active → deleting. Exactly one concurrent delete or mutation wins.
      const root = await db.files.findOneAndUpdate(
        { _id: node._id, state: 'active' },
        {
          $set: {
            state: 'deleting',
            deletionId: deletion.id,
            trashRootId: node._id,
            deletedBy: userId,
            deletingAt: deletion.at,
            originalParentId: node.parentId ?? null,
          },
        },
        { returnDocument: 'after' },
      );
      if (!root) {
        const current = await db.files.findOne({ _id: node._id }, { projection: { state: 1 } });
        if (!current || current.state === 'purging') throw new HttpError(404, 'not_found', 'File not found.');
        throw inactiveConflict(current);
      }
      metrics?.lifecycleTransitions?.inc({ to: 'deleting' });
      // Step 3: mark the subtree. Step 4–5: fence and drain everything marked.
      const below = node.type === 'folder' ? await markSubtree([node._id], deletion) : [];
      await fenceAndDrain([node._id, ...below], deletion);
      const deleted = await finishDeletion(deletion);
      logger.info?.('lifecycle.trashed', 'Moved to trash', { deletionId: deletion.id, nodes: deleted.length });
      return { trashed: true, deletionId: deletion.id, deleted };
    },

    /** Used by the sweeper and startup recovery (M2-T12) to finish a stuck deletion. */
    async resumeDeletion(deletionId) {
      const root = await db.files.findOne({ deletionId, trashRootId: { $exists: true }, originalParentId: { $exists: true } });
      if (!root) return [];
      const deletion = { id: deletionId, rootId: root.trashRootId, userId: root.deletedBy, at: root.deletingAt, workspaceId: root.workspaceId, fenced: [] };
      const nodes = await db.files.find({ deletionId, state: 'deleting' }, { projection: { _id: 1 } }).toArray();
      await fenceAndDrain(
        nodes.map((n) => n._id),
        deletion,
      );
      return finishDeletion(deletion);
    },
  };
}
