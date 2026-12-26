import { randomUUID } from 'node:crypto';
import { HttpError } from '../lib/errors.js';
import { defaultLogger } from '../lib/logger.js';
import { withTransaction } from '../lib/transactions.js';

// Workspace lifecycle (architecture §2.3 "Workspaces", roadmap M4-T8, M-003):
//
//   active ──delete──► deleting ──rooms drained──► trashed ──30 days──► purging ──► removed
//     ▲                                               │
//     └──────────────restore (within 30 days)─────────┘
//
// The same protections as file deletion (M2):
// - every transition is a conditional update on the expected state (and the
//   deletionId), so concurrent delete / restore / purge have exactly one winner;
// - G1: REST (requireMembership, requireNodeAccess), invitations and WebSocket
//   upgrades require `state: 'active'`;
// - G2: an in-memory workspace fence stops new rooms and joins in this process
//   from the moment the deletion starts;
// - G3/G4: every room of the workspace stops accepting edits, flushes what it
//   accepted, closes its sockets (4410) and is destroyed. A failed flush leaves
//   the workspace in `deleting` (503); the sweeper finishes it later, so no
//   acknowledged edit is lost.
// Files keep their own states: restoring a workspace brings back exactly what it
// had (its trash included). Restore and the sweeper's purge use disjoint
// conditions on `trashedAt`, so they can never both win.

export const WORKSPACE_RETENTION_MS = 30 * 24 * 60 * 60_000;
export const WORKSPACE_STUCK_DELETING_MS = 2 * 60_000;

const DELETION_FIELDS = { deletionId: '', deletedBy: '', deletingAt: '', trashedAt: '' };
const notFound = () => new HttpError(404, 'not_found', 'Workspace not found.');
export const workspaceDeletionInProgress = () => new HttpError(409, 'deletion_in_progress', 'This workspace is being deleted.');
export const workspaceAlreadyDeleted = () => new HttpError(409, 'already_deleted', 'This workspace has already been deleted.');
const ownerChanged = () => new HttpError(409, 'conflict', 'The owner of this workspace changed. Reload and try again.');
const notDeleted = () => new HttpError(409, 'not_deleted', 'This workspace is not deleted.');
const restoreExpired = () =>
  new HttpError(409, 'restore_expired', 'This workspace was deleted more than 30 days ago and can no longer be restored.');
const drainUnavailable = () =>
  new HttpError(503, 'database_unavailable', 'The deletion is waiting for the database; it will finish automatically.');

export function createWorkspaceLifecycle({ db, realtime, logger = defaultLogger, metrics, clock = () => new Date() }) {
  // Deletions running in this process; the sweeper leaves them alone.
  const inProgress = new Set();

  const audit = (doc, session) => db.auditEvents.insertOne({ ...doc, createdAt: doc.createdAt ?? clock() }, { session });

  /** Fence (G2) and drain (G3, flush, close 4410, G4) every room of the workspace. */
  async function fenceAndDrain(workspace, deletionId) {
    const hex = workspace._id.toHexString();
    realtime.fenceWorkspace(hex, deletionId);
    try {
      await realtime.drainWorkspace(hex);
    } catch (err) {
      // Keep the fence and the `deleting` state; the sweeper finishes once MongoDB is back.
      logger.warn?.('workspace.drain_failed', 'Workspace deletion is waiting for pending edits to be written', { workspaceId: hex, deletionId, err });
      throw drainUnavailable();
    }
  }

  /** deleting → trashed with its audit record in one transaction, then release the fence. */
  async function finish(workspaceId, deletionId) {
    const trashedAt = clock();
    const moved = await withTransaction(db, async (session) => {
      const res = await db.workspaces.findOneAndUpdate(
        { _id: workspaceId, state: 'deleting', deletionId },
        { $set: { state: 'trashed', trashedAt } },
        { session, returnDocument: 'after' },
      );
      if (!res) return null;
      await audit({ type: 'workspace_deleted', workspaceId, userId: res.deletedBy, actor: res.deletedBy?.toHexString?.() ?? null, deletionId, createdAt: trashedAt }, session);
      return res;
    });
    realtime.unfenceWorkspace(workspaceId.toHexString(), deletionId);
    if (moved) metrics?.workspaceTransitions?.inc({ to: 'trashed' });
    return moved;
  }

  async function resume(workspace) {
    if (inProgress.has(workspace.deletionId)) return null;
    inProgress.add(workspace.deletionId);
    try {
      await fenceAndDrain(workspace, workspace.deletionId);
      return await finish(workspace._id, workspace.deletionId);
    } finally {
      inProgress.delete(workspace.deletionId);
    }
  }

  /**
   * Purge: trashed → purging (with its audit record), then history, search
   * entries, files, invitations, memberships and finally the workspace record.
   * History goes before file records, so no orphaned history is created.
   * Every step is idempotent; the sweeper finishes an interrupted purge.
   * Phase 1 orphaned history (rows with no file record) is never touched here.
   */
  async function purge(workspaceId, { cutoff }) {
    const now = clock();
    await withTransaction(db, async (session) => {
      const res = await db.workspaces.findOneAndUpdate(
        { _id: workspaceId, state: 'trashed', trashedAt: { $lte: cutoff } },
        { $set: { state: 'purging', purgingAt: now } },
        { session },
      );
      if (res) await audit({ type: 'workspace_purged', workspaceId, userId: res.deletedBy ?? null, actor: 'sweeper', deletionId: res.deletionId, createdAt: now }, session);
      return res;
    });
    const ws = await db.workspaces.findOne({ _id: workspaceId, state: 'purging' }, { projection: { _id: 1 } });
    if (!ws) return null;
    metrics?.workspaceTransitions?.inc({ to: 'purging' });
    const files = await db.files.find({ workspaceId }, { projection: { _id: 1 } }).toArray();
    const ids = files.map((f) => f._id);
    const history = ids.length ? await db.docUpdates.deleteMany({ fileId: { $in: ids } }) : { deletedCount: 0 };
    if (ids.length) await db.searchIndex.deleteMany({ _id: { $in: ids } });
    const removedFiles = await db.files.deleteMany({ workspaceId });
    await db.invitations.deleteMany({ workspaceId });
    await db.memberships.deleteMany({ workspaceId });
    const removed = await db.workspaces.deleteOne({ _id: workspaceId, state: 'purging' });
    if (removed.deletedCount) metrics?.workspaceTransitions?.inc({ to: 'removed' });
    logger.info?.('workspace.purged', 'Workspace purged', { workspaceId: workspaceId.toHexString(), files: removedFiles.deletedCount, historyRows: history.deletedCount });
    return { files: removedFiles.deletedCount, historyRows: history.deletedCount };
  }

  return {
    /** Owner deletes the workspace: active → deleting → (rooms drained) → trashed. */
    async delete(userId, workspace) {
      if (workspace.state === 'deleting') throw workspaceDeletionInProgress();
      if (workspace.state !== 'active') throw workspaceAlreadyDeleted();
      const deletionId = randomUUID();
      // Conditional on the state AND the owner: a request from someone who stopped
      // being the owner (a transfer committed meanwhile) cannot delete it.
      const won = await db.workspaces.findOneAndUpdate(
        { _id: workspace._id, state: 'active', ownerId: userId },
        { $set: { state: 'deleting', deletionId, deletedBy: userId, deletingAt: clock() } },
        { returnDocument: 'after' },
      );
      if (!won) {
        const current = await db.workspaces.findOne({ _id: workspace._id }, { projection: { state: 1, ownerId: 1 } });
        if (!current || current.state === 'purging') throw notFound();
        if (current.state === 'deleting') throw workspaceDeletionInProgress();
        if (current.state === 'active') throw ownerChanged();
        throw workspaceAlreadyDeleted();
      }
      metrics?.workspaceTransitions?.inc({ to: 'deleting' });
      inProgress.add(deletionId);
      try {
        await fenceAndDrain(won, deletionId);
        const done = await finish(won._id, deletionId);
        logger.info?.('workspace.trashed', 'Workspace deleted', { workspaceId: won._id.toHexString(), deletionId });
        return { deleted: true, trashedAt: done?.trashedAt ?? null, restoreUntil: done ? new Date(done.trashedAt.getTime() + WORKSPACE_RETENTION_MS) : null };
      } finally {
        inProgress.delete(deletionId);
      }
    },

    /** Owner restores a deleted workspace within 30 days: trashed → active. */
    async restore(userId, workspace) {
      if (workspace.state === 'deleting') throw workspaceDeletionInProgress();
      if (workspace.state === 'active') throw notDeleted();
      if (workspace.state !== 'trashed') throw notFound();
      const now = clock();
      const cutoff = new Date(now.getTime() - WORKSPACE_RETENTION_MS);
      const restored = await withTransaction(db, async (session) => {
        const res = await db.workspaces.findOneAndUpdate(
          { _id: workspace._id, state: 'trashed', deletionId: workspace.deletionId, ownerId: userId, trashedAt: { $gt: cutoff } },
          { $set: { state: 'active', restoredAt: now }, $unset: DELETION_FIELDS },
          { session, returnDocument: 'after' },
        );
        if (res) await audit({ type: 'workspace_restored', workspaceId: workspace._id, userId, actor: userId.toHexString(), deletionId: workspace.deletionId, createdAt: now }, session);
        return res;
      });
      if (!restored) {
        const current = await db.workspaces.findOne({ _id: workspace._id }, { projection: { state: 1, trashedAt: 1 } });
        if (!current || current.state === 'purging') throw notFound();
        if (current.state === 'trashed' && current.trashedAt <= cutoff) throw restoreExpired();
        if (current.state === 'active') throw notDeleted();
        if (current.state === 'trashed') throw ownerChanged();
        throw workspaceDeletionInProgress();
      }
      metrics?.workspaceTransitions?.inc({ to: 'active' });
      logger.info?.('workspace.restored', 'Workspace restored', { workspaceId: workspace._id.toHexString(), deletionId: workspace.deletionId });
      return restored;
    },

    /**
     * Sweeper part (called from the file lifecycle's sweep): finish deletions stuck
     * in `deleting`, finish purges, and purge workspaces deleted 30+ days ago.
     */
    async sweep({ now = clock(), startup = false } = {}) {
      const summary = { workspacesResumed: 0, workspacesPurged: 0, errors: 0 };
      const stuckBefore = startup ? now : new Date(now.getTime() - WORKSPACE_STUCK_DELETING_MS);
      const cutoff = new Date(now.getTime() - WORKSPACE_RETENTION_MS);
      const step = async (key, fn) => {
        try {
          if ((await fn()) !== null) summary[key] += 1;
        } catch (err) {
          summary.errors += 1;
          logger.warn?.('workspace.sweep_failed', 'Workspace sweeper step failed; it is retried on the next sweep', { step: key, err });
        }
      };
      for (const ws of await db.workspaces.find({ state: 'deleting', deletingAt: { $lte: stuckBefore } }).toArray()) {
        await step('workspacesResumed', () => resume(ws));
      }
      // An interrupted purge: the record is already `purging`, so any cutoff applies.
      for (const ws of await db.workspaces.find({ state: 'purging' }, { projection: { _id: 1 } }).toArray()) {
        await step('workspacesPurged', () => purge(ws._id, { cutoff: now }));
      }
      for (const ws of await db.workspaces.find({ state: 'trashed', trashedAt: { $lte: cutoff } }, { projection: { _id: 1 } }).toArray()) {
        await step('workspacesPurged', () => purge(ws._id, { cutoff }));
      }
      return summary;
    },

    /** Exposed for tests that drive a purge directly (still only after 30 days). */
    purgeExpired: (workspaceId, now = clock()) => purge(workspaceId, { cutoff: new Date(now.getTime() - WORKSPACE_RETENTION_MS) }),
  };
}
