import { randomUUID } from 'node:crypto';
import { restoredName } from '../../src/shared/names.js';
import { HttpError } from '../lib/errors.js';
import { defaultLogger } from '../lib/logger.js';
import { withTransaction } from '../lib/transactions.js';
import { countMarkedOrphanRows, detectAndMarkOrphans } from './orphans.js';
import { createWorkspaceLifecycle } from './workspace-lifecycle.js';

// File deletion lifecycle (architecture §2.3, roadmap M2-T9):
//
//   active ──delete──► deleting ──rooms drained──► trashed
//
//   trashed ──restore──► active          trashed ──purge──► purging ──► removed
//
// Every transition is a conditional update on the expected state (and the
// deletionId), so concurrent operations have exactly one winner. Correctness
// does not depend on transactions: the in-memory fence (G2) and write stop (G3)
// stop live rooms, and the durable state (G1) refuses joins after a restart.

export const deletionInProgress = () => new HttpError(409, 'deletion_in_progress', 'This item is being deleted.');
export const alreadyDeleted = () => new HttpError(409, 'already_deleted', 'This item has already been deleted.');
export const notInTrash = () => new HttpError(409, 'not_in_trash', 'This item is not in the trash.');
export const notTrashRoot = () => new HttpError(409, 'not_trash_root', 'Restore or delete the folder this item was deleted with.');
export const TRASH_RETENTION_MS = 30 * 24 * 60 * 60_000; // D2-7
export const STUCK_DELETING_MS = 2 * 60_000;
export const SWEEP_INTERVAL_MS = 10 * 60_000;
// Fields set by the deletion and removed again by restore.
const DELETION_FIELDS = { deletionId: '', trashRootId: '', deletedBy: '', deletingAt: '', trashedAt: '', originalParentId: '' };
const isRoot = (node) => Boolean(node.trashRootId && node.trashRootId.equals(node._id));

const drainUnavailable = () =>
  new HttpError(503, 'database_unavailable', 'The deletion is waiting for the database; it will finish automatically.');

/** Maps a node that is no longer active to the 409 a losing mutation receives. */
export function inactiveConflict(node) {
  if (node?.state === 'deleting') return deletionInProgress();
  return alreadyDeleted();
}

export function createLifecycle({ db, realtime, logger = defaultLogger, metrics, reportDir = 'backups' }) {
  // Deletions running in this process; the sweeper leaves them alone.
  const inProgress = new Set();
  // Workspace-level lifecycle (M4-T8): same fence/drain/CAS rules; swept below.
  const workspaces = createWorkspaceLifecycle({ db, realtime, logger, metrics });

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
    // One transaction for the transition (M6 adds the activity entry inside it).
    const res = await withTransaction(db, (session) =>
      db.files.updateMany({ deletionId: deletion.id, state: 'deleting' }, { $set: { state: 'trashed', trashedAt } }, { session }),
    );
    metrics?.lifecycleTransitions?.inc({ to: 'trashed' }, res.modifiedCount);
    realtime.treeChanged(deletion.workspaceId.toHexString());
    realtime.unfence(deletion.fenced, deletion.id);
    const ids = await db.files.find({ deletionId: deletion.id }, { projection: { _id: 1 } }).toArray();
    return ids.map((n) => n._id.toHexString());
  }

  const api = {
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
      inProgress.add(deletion.id);
      try {
        // Step 3: mark the subtree. Step 4–5: fence and drain everything marked.
        const below = node.type === 'folder' ? await markSubtree([node._id], deletion) : [];
        await fenceAndDrain([node._id, ...below], deletion);
        const deleted = await finishDeletion(deletion);
        logger.info?.('lifecycle.trashed', 'Moved to trash', { deletionId: deletion.id, nodes: deleted.length });
        return { trashed: true, deletionId: deletion.id, deleted };
      } finally {
        inProgress.delete(deletion.id);
      }
    },

    /** Used by the sweeper and startup recovery (M2-T12) to finish a stuck deletion. */
    async resumeDeletion(deletionId) {
      if (inProgress.has(deletionId)) return null;
      const any = await db.files.findOne({ deletionId });
      if (!any) return [];
      const deletion = { id: deletionId, rootId: any.trashRootId, userId: any.deletedBy, at: any.deletingAt, workspaceId: any.workspaceId, fenced: [] };
      inProgress.add(deletionId);
      try {
        const nodes = await db.files.find({ deletionId, state: 'deleting' }, { projection: { _id: 1 } }).toArray();
        await fenceAndDrain(
          nodes.map((n) => n._id),
          deletion,
        );
        return await finishDeletion(deletion);
      } finally {
        inProgress.delete(deletionId);
      }
    },

    /** Trashed roots of a workspace, newest first (M2-T10). */
    async listTrash(workspaceId) {
      const roots = await db.files
        .find({ workspaceId, state: 'trashed', $expr: { $eq: ['$_id', '$trashRootId'] } })
        .sort({ trashedAt: -1 })
        .limit(500)
        .toArray();
      if (!roots.length) return [];
      const counts = await db.files
        .aggregate([{ $match: { deletionId: { $in: roots.map((r) => r.deletionId) }, state: 'trashed' } }, { $group: { _id: '$deletionId', n: { $sum: 1 } } }])
        .toArray();
      const countBy = new Map(counts.map((c) => [c._id, c.n]));
      const users = await db.users.find({ _id: { $in: roots.map((r) => r.deletedBy).filter(Boolean) } }, { projection: { name: 1 } }).toArray();
      const nameBy = new Map(users.map((u) => [u._id.toHexString(), u.name]));
      return roots.map((r) => ({
        id: r._id.toHexString(),
        name: r.name,
        type: r.type,
        trashedAt: r.trashedAt,
        purgeAfter: new Date(r.trashedAt.getTime() + TRASH_RETENTION_MS),
        items: countBy.get(r.deletionId) ?? 1,
        deletedBy: r.deletedBy ? { id: r.deletedBy.toHexString(), name: nameBy.get(r.deletedBy.toHexString()) ?? null } : null,
      }));
    },

    /**
     * trashed → active for every node of the root's deletion, in one transaction
     * (no in-memory side effects, D2-1). Back to the original parent if it is still
     * active, otherwise the workspace root; a name clash with an active sibling
     * becomes "name (restored)", "name (restored 2)", ...
     */
    async restore(node) {
      if (node.state === 'deleting') throw deletionInProgress();
      if (node.state !== 'trashed') throw notInTrash();
      if (!isRoot(node)) throw notTrashRoot();
      let parentId = node.originalParentId ?? null;
      if (parentId && !(await db.files.findOne({ _id: parentId, state: 'active' }, { projection: { _id: 1 } }))) parentId = null;
      {
        for (let attempt = 0; attempt < 100; attempt++) {
          const name = attempt === 0 ? node.name : restoredName(node.name, attempt);
          if (await db.files.findOne({ workspaceId: node.workspaceId, parentId, name, state: 'active' }, { projection: { _id: 1 } })) continue;
          let restored = 0;
          try {
            await withTransaction(db, async (session) => {
              const root = await db.files.updateOne(
                { _id: node._id, state: 'trashed', deletionId: node.deletionId },
                { $set: { state: 'active', parentId, name, updatedAt: new Date() }, $unset: DELETION_FIELDS },
                { session },
              );
              if (!root.matchedCount) throw notInTrash();
              const rest = await db.files.updateMany({ deletionId: node.deletionId, state: 'trashed' }, { $set: { state: 'active' }, $unset: DELETION_FIELDS }, { session });
              restored = 1 + rest.modifiedCount;
            });
          } catch (err) {
            if (err?.code === 11000) continue; // a sibling with this name appeared meanwhile: next suffix
            throw err;
          }
          metrics?.lifecycleTransitions?.inc({ to: 'active' }, restored);
          realtime.treeChanged(node.workspaceId.toHexString());
          logger.info?.('lifecycle.restored', 'Restored from trash', { deletionId: node.deletionId, nodes: restored, renamed: attempt > 0 });
          return { restored, name, parentId: parentId ? parentId.toHexString() : null };
        }
        throw new HttpError(409, 'conflict', 'Could not find a free name to restore this item.');
      }
    },

    /**
     * Owner's "delete forever" for a trashed root (M2-T11). `guard(session)` runs
     * first inside the trashed → purging transaction (the commit-time ownership
     * check, M4 review); if it throws, nothing changes.
     */
    async purge(node, { guard } = {}) {
      if (node.state === 'deleting') throw deletionInProgress();
      if (node.state !== 'trashed' && node.state !== 'purging') throw notInTrash();
      if (!isRoot(node)) throw notTrashRoot();
      const result = await purgeDeletion(node.deletionId, { guard });
      // A restore committed after the node was read: nothing was purged.
      if (!result.purged.length) throw notInTrash();
      return result;
    },

    purgeDeletion,
    workspaces,

    /**
     * Lifecycle sweeper (architecture §2.3): finish deletions stuck in `deleting`
     * (older than 2 minutes, or any at startup), finish `purging`, and purge trash
     * older than 30 days. Each step is idempotent; errors are logged, not thrown.
     */
    async sweep({ now = new Date(), startup = false } = {}) {
      const summary = { resumed: 0, purged: 0, expired: 0, errors: 0 };
      const run = async (ids, fn, key) => {
        for (const id of ids) {
          try {
            const r = await fn(id);
            if (r !== null) summary[key] += 1;
          } catch (err) {
            summary.errors += 1;
            logger.warn?.('lifecycle.sweep_failed', 'Sweeper step failed; it is retried on the next sweep', { deletionId: id, step: key, err });
          }
        }
      };
      const stuckBefore = startup ? now : new Date(now.getTime() - STUCK_DELETING_MS);
      await run(await db.files.distinct('deletionId', { state: 'deleting', deletingAt: { $lte: stuckBefore } }), (id) => api.resumeDeletion(id), 'resumed');
      await run(await db.files.distinct('deletionId', { state: 'purging' }), purgeDeletion, 'purged');
      const expiredBefore = new Date(now.getTime() - TRASH_RETENTION_MS);
      await run(await db.files.distinct('deletionId', { state: 'trashed', trashedAt: { $lte: expiredBefore } }), purgeDeletion, 'expired');
      // Workspaces (M4-T8): stuck deletions, interrupted purges, 30-day purge.
      try {
        const ws = await workspaces.sweep({ now, startup });
        summary.workspacesResumed = ws.workspacesResumed;
        summary.workspacesPurged = ws.workspacesPurged;
        summary.errors += ws.errors;
      } catch (err) {
        summary.errors += 1;
        logger.warn?.('lifecycle.sweep_failed', 'Workspace sweep failed; it is retried on the next sweep', { step: 'workspaces', err });
      }
      // Orphaned history (§9.6): keep detecting and MARKING; never delete.
      try {
        const orphans = await detectAndMarkOrphans(db, { migration: 'sweeper', reportDir, logger, now });
        summary.orphanRowsMarked = orphans.rows;
        metrics?.orphanRows?.set(await countMarkedOrphanRows(db));
      } catch (err) {
        summary.errors += 1;
        logger.warn?.('lifecycle.sweep_failed', 'Orphan detection failed; it is retried on the next sweep', { step: 'orphans', err });
      }
      if (summary.resumed || summary.purged || summary.expired || summary.errors || summary.orphanRowsMarked || summary.workspacesResumed || summary.workspacesPurged) logger.info?.('lifecycle.sweep', 'Lifecycle sweep finished', summary);
      return summary;
    },

    /** Runs the sweep now (startup recovery, M2-T12) and then every 10 minutes. */
    startSweeper({ intervalMs = SWEEP_INTERVAL_MS } = {}) {
      let running = null;
      const tick = (startup) => {
        if (running) return running;
        running = api.sweep({ startup })
          .catch((err) => logger.warn?.('lifecycle.sweep_failed', 'Lifecycle sweep failed', { err }))
          .finally(() => (running = null));
        return running;
      };
      const first = tick(true);
      const timer = setInterval(() => tick(false), intervalMs);
      timer.unref?.();
      return {
        firstRun: first,
        async stop() {
          clearInterval(timer);
          await running;
        },
      };
    },
  };
  return api;

  /**
   * Purge (architecture §2.3): trashed → purging (one transaction for the whole
   * deletion), then history, search entries and file records, in that order.
   * History goes before the record, so a crash never leaves orphaned history;
   * every step is idempotent and the sweeper completes an interrupted purge.
   * `guard` (owner purges only, not the sweeper) runs first in the transaction.
   */
  async function purgeDeletion(deletionId, { guard } = {}) {
    const { modifiedCount: moved } = await withTransaction(db, async (session) => {
      await guard?.(session);
      return db.files.updateMany({ deletionId, state: 'trashed' }, { $set: { state: 'purging', purgingAt: new Date() } }, { session });
    });
    if (moved) metrics?.lifecycleTransitions?.inc({ to: 'purging' }, moved);
    const nodes = await db.files.find({ deletionId, state: 'purging' }, { projection: { _id: 1 } }).toArray();
    if (!nodes.length) return { purged: [], historyRows: 0 };
    const ids = nodes.map((n) => n._id);
    const history = await db.docUpdates.deleteMany({ fileId: { $in: ids } });
    await db.searchIndex.deleteMany({ _id: { $in: ids } });
    const removed = await db.files.deleteMany({ _id: { $in: ids }, state: 'purging' });
    metrics?.lifecycleTransitions?.inc({ to: 'removed' }, removed.deletedCount);
    logger.info?.('lifecycle.purged', 'Purged from trash', { deletionId, nodes: removed.deletedCount, historyRows: history.deletedCount });
    return { purged: ids.map((id) => id.toHexString()), historyRows: history.deletedCount };
  }
}
