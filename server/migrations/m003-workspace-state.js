// M-003 (architecture §9.2, roadmap M4-T8): every existing workspace becomes
// `active`, so the workspace lifecycle (active → deleting → trashed → purging)
// can gate access on `state`. Idempotent: only workspaces without a state are
// touched, and nothing else about them changes. Phase 1 code ignores the field,
// so no rollback is needed (as M-001).
export const m003WorkspaceState = {
  id: 'M-003-workspace-state',
  description: "Set state: 'active' on every workspace without a state",
  async up(db, { logger }) {
    const res = await db.workspaces.updateMany({ state: { $exists: false } }, { $set: { state: 'active' } });
    logger?.info?.('migration.workspace_state', 'Workspace states set', { updated: res.modifiedCount });
  },
  async verify(db) {
    return (await db.workspaces.countDocuments({ state: { $exists: false } })) === 0;
  },
};
