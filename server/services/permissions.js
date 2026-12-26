import { forbidden } from '../lib/errors.js';

// Permission table (architecture §5.2, D2-4). Services call requirePermission
// right after requireMembership / requireNodeAccess, so a non-member still gets
// 404 (never 403) and a member without the permission gets 403.
//
//   action           owner  editor  viewer
//   files.read         ✓      ✓       ✓    workspace, members, tree, open a file, trash list
//   files.write        ✓      ✓       —    edit content, create, rename, trash, restore
//   trash.purge        ✓      —       —
//   members.manage     ✓      —       —    add, change role, remove someone else
//   workspace.leave    —      ✓       ✓    the owner transfers ownership first
//   workspace.transfer ✓      —       —    make another (verified) member the owner (M4-T7)
//   workspace.delete   ✓      —       —    delete and restore the workspace (M4-T8)
//
// Collaboration rooms apply files.write per message (server/collab/room.js):
// a viewer's document updates are dropped.
export const ROLES = ['owner', 'editor', 'viewer'];
export const MEMBER_ROLES = ['editor', 'viewer']; // roles that can be granted or changed to

const TABLE = {
  'files.read': ['owner', 'editor', 'viewer'],
  'files.write': ['owner', 'editor'],
  'trash.purge': ['owner'],
  'members.manage': ['owner'],
  'workspace.leave': ['editor', 'viewer'],
  'workspace.transfer': ['owner'],
  'workspace.delete': ['owner'],
};

export const ACTIONS = Object.keys(TABLE);

export function can(role, action) {
  return Boolean(TABLE[action]?.includes(role));
}

export function requirePermission(membership, action, message) {
  if (!can(membership?.role, action)) throw forbidden(message);
}
