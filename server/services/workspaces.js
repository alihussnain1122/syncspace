import * as Y from 'yjs';
import { validateEmail, validateNodeName, validateWorkspaceName } from '../../src/shared/names.js';
import { colorForUser } from '../../src/shared/colors.js';
import { badRequest, conflict, forbidden, HttpError, notFound } from '../lib/errors.js';
import { toObjectId } from '../lib/http-utils.js';
import { createLifecycle, inactiveConflict } from './lifecycle.js';
import { WORKSPACE_RETENTION_MS } from './workspace-lifecycle.js';
import { MEMBER_ROLES, requirePermission } from './permissions.js';
import { withTransaction } from '../lib/transactions.js';
import { textHash } from '../search/indexer.js';

export const TEXT_FIELD = 'content';
const MAX_NODES_PER_WORKSPACE = 2000;
// Ownership limit (Phase 1): owner memberships per account, counted in every
// workspace state, so a deleted workspace counts until it is purged and a restore
// can never exceed it. Creation and ownership transfer (M4-T7) both enforce it.
export const MAX_WORKSPACES_PER_USER = 100;
const VIEW_ONLY = 'You have view-only access to this workspace.';

function parseMemberRole(role, fallback) {
  if (role === undefined || role === null) return fallback;
  if (!MEMBER_ROLES.includes(role)) throw badRequest('Role must be "editor" or "viewer".', { field: 'role' });
  return role;
}

function serializeMember(user, role) {
  const id = user._id.toHexString();
  return { id, name: user.name, email: user.email, role, color: colorForUser(id), emailVerified: Boolean(user.emailVerifiedAt) };
}

export const EMAIL_UNVERIFIED_MESSAGE =
  "This account hasn't verified its email address yet. Ask them to verify it (or ask an administrator to verify it), then add them again.";
export const TRANSFER_UNVERIFIED_MESSAGE =
  "This member hasn't verified their email address yet. Ownership can only go to a verified account: ask them (or an administrator) to verify it first.";

/**
 * The Q13 rule (architecture §5.5): only accounts with a verified email receive
 * memberships or roles granted by someone else. Shared by grantMembership and
 * ownership transfer, so both apply exactly the same check.
 */
export function requireVerifiedRecipient(user, message = EMAIL_UNVERIFIED_MESSAGE) {
  if (!user?.emailVerifiedAt) throw new HttpError(409, 'email_unverified', message);
}

const ownershipLimit = (name) =>
  new HttpError(
    409,
    'ownership_limit',
    `${name} already owns ${MAX_WORKSPACES_PER_USER} workspaces, the most one account can own (deleted workspaces count until they are purged). They need to delete one before they can take over this workspace.`,
  );
/**
 * Owner-only writes re-check ownership at commit time (M4 review of Batch 4).
 * Call inside the transaction that makes the change, before it: a conditional
 * write on the workspace record that matches only while the caller is still the
 * owner of an active workspace. Ownership transfer and deletion write the same
 * record, so MongoDB orders them with this transaction: a transfer committed
 * first makes the guard fail (403, nothing written); a transfer that comes
 * second waits for (retries after) this commit and sees its result. The request
 * may have passed its permission check earlier; that check alone is not trusted.
 */
export async function requireStillOwner(db, { workspaceId, userId, session, message }) {
  const res = await db.workspaces.updateOne({ _id: workspaceId, state: 'active', ownerId: userId }, { $inc: { ownerWrites: 1 } }, { session });
  if (res.matchedCount === 1) return;
  const ws = await db.workspaces.findOne({ _id: workspaceId }, { projection: { state: 1 }, session });
  if (!ws || ws.state !== 'active') throw notFound('Workspace not found.');
  throw forbidden(message);
}

const transferConflict = () => conflict('Ownership or membership changed while transferring. Reload and try again.');

/**
 * The only code path that gives someone a membership on another person's behalf
 * (decision Q13, architecture §5.5): direct additions, scripts/add-member.js and,
 * in later batches, invitation acceptance. The account must have a verified
 * email address. Creating your own workspace (`create`) is the one other place
 * a membership is inserted, and is out of scope of the rule.
 * @returns {Promise<object>} the user document (without the password hash)
 */
export async function grantMembership(db, { workspaceId, userId, role, session }) {
  if (!MEMBER_ROLES.includes(role)) throw badRequest('Role must be "editor" or "viewer".', { field: 'role' });
  // Nobody joins a workspace that is being deleted or is in the trash (M4-T8).
  const workspace = await db.workspaces.findOne({ _id: workspaceId }, { projection: { state: 1 }, session });
  if (!workspace || workspace.state !== 'active') throw notFound('Workspace not found.');
  const user = await db.users.findOne({ _id: userId }, { projection: { passwordHash: 0 }, session });
  if (!user) throw notFound('No such account.');
  if (await db.memberships.findOne({ workspaceId, userId }, { session })) throw conflict('That user is already a member.');
  requireVerifiedRecipient(user);
  try {
    await db.memberships.insertOne({ workspaceId, userId, role, createdAt: new Date() }, { session });
  } catch (err) {
    if (err?.code === 11000) throw conflict('That user is already a member.');
    throw err;
  }
  return user;
}

const WELCOME = `# Welcome to SyncSpace

This workspace is shared in real time with every member.

- Create files and folders from the Explorer on the left.
- Invite a teammate from **Members** in the top bar (they need an account first).
- Everyone editing a file sees each other's named cursors and selections.

Privacy note: workspace members can see your edits, cursor position and text
selection while you have a file open. Presence is never stored.
`;

function serializeWorkspace(ws, role) {
  return { id: ws._id.toHexString(), name: ws.name, role, createdAt: ws.createdAt };
}

export function serializeNode(node) {
  return {
    id: node._id.toHexString(),
    workspaceId: node.workspaceId.toHexString(),
    parentId: node.parentId ? node.parentId.toHexString() : null,
    name: node.name,
    type: node.type,
    createdAt: node.createdAt,
    updatedAt: node.updatedAt,
  };
}

export function createWorkspaceService({ db, realtime, logger, metrics, reportDir, indexSearch = true }) {
  const lifecycle = createLifecycle({ db, realtime, logger, metrics, reportDir });
  // Test-only fault injection points (M2-T13); empty in production.
  const testHooks = {};

  /**
   * The single authorization primitive: resolves a workspace id from the URL
   * to a workspace the given user is a member of. Unknown and unauthorized
   * workspaces are indistinguishable (404) so ids cannot be probed.
   */
  async function requireMembership(userId, workspaceIdRaw, { states = ['active'] } = {}) {
    const workspaceId = toObjectId(workspaceIdRaw);
    if (!workspaceId) throw notFound('Workspace not found.');
    const membership = await db.memberships.findOne({ workspaceId, userId });
    if (!membership) throw notFound('Workspace not found.');
    const workspace = await db.workspaces.findOne({ _id: workspaceId });
    // G1 at workspace level (M4-T8): only active workspaces, unless the caller
    // handles other lifecycle states itself (delete and restore).
    if (!workspace || !states.includes(workspace.state)) throw notFound('Workspace not found.');
    return { workspace, membership };
  }

  /**
   * Resolves a file id to a node whose workspace the user belongs to.
   * G1 (architecture §2.3): by default only active nodes are visible (404 otherwise).
   * Mutations pass the lifecycle states they handle themselves, so a request that
   * loses a race gets a 409 rather than a 404.
   */
  async function requireNodeAccess(userId, nodeIdRaw, { states = ['active'] } = {}) {
    const nodeId = toObjectId(nodeIdRaw);
    if (!nodeId) throw notFound('File not found.');
    const node = await db.files.findOne({ _id: nodeId });
    if (!node || !states.includes(node.state)) throw notFound('File not found.');
    const membership = await db.memberships.findOne({ workspaceId: node.workspaceId, userId });
    if (!membership) throw notFound('File not found.');
    // G1 at workspace level (M4-T8): files of a deleted workspace are unreachable.
    const workspace = await db.workspaces.findOne({ _id: node.workspaceId }, { projection: { state: 1 } });
    if (!workspace || workspace.state !== 'active') throw notFound('File not found.');
    return { node, membership };
  }

  function seedUpdate(text) {
    const doc = new Y.Doc();
    doc.getText(TEXT_FIELD).insert(0, text);
    const update = Y.encodeStateAsUpdate(doc);
    doc.destroy();
    return update;
  }

  return {
    requireMembership,
    requireNodeAccess,

    async listForUser(userId) {
      const memberships = await db.memberships.find({ userId }).toArray();
      if (!memberships.length) return [];
      const roleById = new Map(memberships.map((m) => [m.workspaceId.toHexString(), m.role]));
      const workspaces = await db.workspaces
        .find({ _id: { $in: memberships.map((m) => m.workspaceId) }, state: 'active' })
        .sort({ createdAt: -1 })
        .toArray();
      return workspaces.map((w) => serializeWorkspace(w, roleById.get(w._id.toHexString())));
    },

    async create(userId, { name }) {
      const v = validateWorkspaceName(name);
      if (!v.ok) throw badRequest(v.error, { field: 'name' });
      const now = new Date();
      const seed = seedUpdate(WELCOME);
      // Workspace + owner membership + README record + seed update commit together
      // (M2-T13): a failure leaves no partial workspace behind.
      const insertedId = await withTransaction(db, async (session) => {
        // The ownership limit is checked inside the transaction, after a write to
        // the account's own record: concurrent creations and transfers to the same
        // account conflict there and are retried, so the limit cannot be raced.
        await db.users.updateOne({ _id: userId }, { $inc: { ownershipChanges: 1 } }, { session });
        const count = await db.memberships.countDocuments({ userId, role: 'owner' }, { session });
        if (count >= MAX_WORKSPACES_PER_USER) throw badRequest('Workspace limit reached.');
        const { insertedId: wsId } = await db.workspaces.insertOne({ name: v.value, ownerId: userId, state: 'active', createdAt: now }, { session });
        await db.memberships.insertOne({ workspaceId: wsId, userId, role: 'owner', createdAt: now }, { session });
        const readme = await db.files.insertOne(
          { workspaceId: wsId, parentId: null, name: 'README.md', type: 'file', state: 'active', createdBy: userId, createdAt: now, updatedAt: now },
          { session },
        );
        await testHooks.beforeSeed?.();
        const { insertedId: cursor } = await db.docUpdates.insertOne({ fileId: readme.insertedId, update: Buffer.from(seed), size: seed.byteLength, createdAt: now }, { session });
        // Search entry for the seeded README (M5-T4), committed with its history so
        // a new workspace is searchable at once and never has a missing entry.
        if (indexSearch) {
          await db.searchIndex.insertOne(
            { _id: readme.insertedId, workspaceId: wsId, text: WELCOME, chars: WELCOME.length, textHash: textHash(WELCOME), logCursor: cursor, indexedAt: now },
            { session },
          );
        }
        return wsId;
      });
      const ws = await db.workspaces.findOne({ _id: insertedId });
      return serializeWorkspace(ws, 'owner');
    },

    /** The owner's deleted workspaces that can still be restored (M4-T8). */
    async listDeleted(userId) {
      const owned = await db.memberships.find({ userId, role: 'owner' }, { projection: { workspaceId: 1 } }).toArray();
      if (!owned.length) return [];
      const rows = await db.workspaces
        .find({ _id: { $in: owned.map((m) => m.workspaceId) }, state: { $in: ['deleting', 'trashed'] } })
        .sort({ deletingAt: -1 })
        .toArray();
      return rows.map((w) => ({
        id: w._id.toHexString(),
        name: w.name,
        state: w.state,
        deletedAt: w.trashedAt ?? w.deletingAt ?? null,
        restoreUntil: w.trashedAt ? new Date(w.trashedAt.getTime() + WORKSPACE_RETENTION_MS) : null,
      }));
    },

    /**
     * Ownership transfer (M4-T7, architecture §2.4/§5.5): the owner makes another
     * member the owner and becomes an editor. The recipient must be a verified
     * member below the ownership limit. One transaction moves `workspaces.ownerId`
     * and both membership roles, each conditional on the state read before, and
     * writes the audit record: it commits whole or not at all, and concurrent
     * transfers (or a concurrent deletion) leave exactly one owner.
     */
    async transferOwnership(userId, workspaceIdRaw, { memberId } = {}) {
      const tally = (result) => metrics?.ownershipTransfers?.inc({ result });
      const { workspace, membership } = await requireMembership(userId, workspaceIdRaw);
      requirePermission(membership, 'workspace.transfer', 'Only the workspace owner can transfer ownership.');
      const recipientId = toObjectId(memberId);
      if (!recipientId) {
        tally('invalid');
        throw badRequest('Choose the member who should become the owner.', { field: 'memberId' });
      }
      if (recipientId.equals(userId)) {
        tally('invalid');
        throw badRequest('You already own this workspace.', { field: 'memberId' });
      }
      const target = await db.memberships.findOne({ workspaceId: workspace._id, userId: recipientId });
      const recipient = target && (await db.users.findOne({ _id: recipientId }, { projection: { name: 1, email: 1, emailVerifiedAt: 1 } }));
      if (!target || !recipient) {
        tally('invalid');
        throw notFound('Member not found.');
      }
      const now = new Date();
      try {
        await withTransaction(db, async (session) => {
          // Serializes ownership changes for the recipient (see create); re-reads
          // the verification state inside the transaction.
          await db.users.updateOne({ _id: recipientId }, { $inc: { ownershipChanges: 1 } }, { session });
          const fresh = await db.users.findOne({ _id: recipientId }, { projection: { emailVerifiedAt: 1 }, session });
          requireVerifiedRecipient(fresh, TRANSFER_UNVERIFIED_MESSAGE);
          const owned = await db.memberships.countDocuments({ userId: recipientId, role: 'owner' }, { session });
          if (owned >= MAX_WORKSPACES_PER_USER) throw ownershipLimit(recipient.name);
          const ws = await db.workspaces.updateOne(
            { _id: workspace._id, state: 'active', ownerId: userId },
            { $set: { ownerId: recipientId, ownerChangedAt: now } },
            { session },
          );
          if (ws.modifiedCount !== 1) throw transferConflict();
          const demoted = await db.memberships.updateOne(
            { workspaceId: workspace._id, userId, role: 'owner' },
            { $set: { role: 'editor', roleChangedAt: now, roleChangedBy: userId } },
            { session },
          );
          if (demoted.modifiedCount !== 1) throw transferConflict();
          // The role before promotion comes from this write, not the earlier read, so
          // a role change committed just before the transfer is recorded correctly.
          const before = await db.memberships.findOneAndUpdate(
            { workspaceId: workspace._id, userId: recipientId, role: { $in: MEMBER_ROLES } },
            { $set: { role: 'owner', roleChangedAt: now, roleChangedBy: userId } },
            { session, returnDocument: 'before', projection: { role: 1 } },
          );
          if (!before) throw transferConflict();
          await db.auditEvents.insertOne(
            { type: 'ownership_transferred', workspaceId: workspace._id, userId: recipientId, fromUserId: userId, actor: userId.toHexString(), previousRole: before.role, createdAt: now },
            { session },
          );
        });
      } catch (err) {
        tally(err?.code === 'email_unverified' ? 'unverified' : err?.code === 'ownership_limit' ? 'limit' : 'conflict');
        throw err;
      }
      tally('transferred');
      logger?.info?.('workspace.ownership_transferred', 'Ownership transferred', { workspaceId: workspace._id.toHexString(), from: userId.toHexString(), to: recipientId.toHexString() });
      // Both people reconnect with their new roles (4405, as for any role change).
      await realtime.roleChanged(workspace._id.toHexString(), userId.toHexString());
      await realtime.roleChanged(workspace._id.toHexString(), recipientId.toHexString());
      return { workspace: serializeWorkspace(workspace, 'editor'), owner: serializeMember(recipient, 'owner') };
    },

    /** Owner deletes the workspace (M4-T8): fence, drain every room, trash for 30 days. */
    async deleteWorkspace(userId, workspaceIdRaw) {
      const { workspace, membership } = await requireMembership(userId, workspaceIdRaw, { states: ['active', 'deleting', 'trashed'] });
      requirePermission(membership, 'workspace.delete', 'Only the workspace owner can delete the workspace.');
      return lifecycle.workspaces.delete(userId, workspace);
    },

    /** Owner restores a deleted workspace within 30 days (M4-T8). */
    async restoreWorkspace(userId, workspaceIdRaw) {
      const { workspace, membership } = await requireMembership(userId, workspaceIdRaw, { states: ['active', 'deleting', 'trashed', 'purging'] });
      requirePermission(membership, 'workspace.delete', 'Only the workspace owner can restore the workspace.');
      const restored = await lifecycle.workspaces.restore(userId, workspace);
      return serializeWorkspace(restored, membership.role);
    },

    async get(userId, workspaceId) {
      const { workspace, membership } = await requireMembership(userId, workspaceId);
      requirePermission(membership, 'files.read');
      return serializeWorkspace(workspace, membership.role);
    },

    async listMembers(userId, workspaceId) {
      const { workspace, membership } = await requireMembership(userId, workspaceId);
      requirePermission(membership, 'files.read');
      const memberships = await db.memberships.find({ workspaceId: workspace._id }).sort({ createdAt: 1 }).toArray();
      const users = await db.users
        .find({ _id: { $in: memberships.map((m) => m.userId) } }, { projection: { name: 1, email: 1, emailVerifiedAt: 1 } })
        .toArray();
      const byId = new Map(users.map((u) => [u._id.toHexString(), u]));
      return memberships
        .filter((m) => byId.has(m.userId.toHexString()))
        .map((m) => serializeMember(byId.get(m.userId.toHexString()), m.role));
    },

    async addMember(userId, workspaceId, { email, role }) {
      const { workspace, membership } = await requireMembership(userId, workspaceId);
      requirePermission(membership, 'members.manage', 'Only the workspace owner can add members.');
      const memberRole = parseMemberRole(role, 'editor');
      const e = validateEmail(email);
      if (!e.ok) throw badRequest(e.error, { field: 'email' });
      const invitee = await db.users.findOne({ email: e.value }, { projection: { _id: 1 } });
      if (!invitee) {
        throw new HttpError(404, 'user_not_found', 'No SyncSpace account uses that email. Ask them to register first.');
      }
      await testHooks.afterOwnerCheck?.('addMember');
      const user = await withTransaction(db, async (session) => {
        await requireStillOwner(db, { workspaceId: workspace._id, userId, session, message: 'Only the workspace owner can add members.' });
        await testHooks.afterOwnerGuard?.('addMember');
        return grantMembership(db, { workspaceId: workspace._id, userId: invitee._id, role: memberRole, session });
      });
      return serializeMember(user, memberRole);
    },

    /**
     * Changes a member's role between editor and viewer (M4-T4). Owner only; the
     * owner's own role changes only through ownership transfer. The member's open
     * sockets in this workspace are closed with 4405, so they reconnect with the
     * new role (or freeze unsaved edits, architecture §3.2).
     */
    async changeRole(userId, workspaceId, memberIdRaw, { role }) {
      const { workspace, membership } = await requireMembership(userId, workspaceId);
      requirePermission(membership, 'members.manage', 'Only the workspace owner can change roles.');
      const memberId = toObjectId(memberIdRaw);
      if (!memberId) throw notFound('Member not found.');
      const newRole = parseMemberRole(role, undefined);
      if (!newRole) throw badRequest('Role must be "editor" or "viewer".', { field: 'role' });
      const target = await db.memberships.findOne({ workspaceId: workspace._id, userId: memberId });
      if (!target) throw notFound('Member not found.');
      if (target.role === 'owner') throw badRequest("The owner's role changes only by transferring ownership.");
      const user = await db.users.findOne({ _id: memberId }, { projection: { name: 1, email: 1 } });
      if (!user) throw notFound('Member not found.');
      if (target.role === newRole) return serializeMember(user, newRole);
      await testHooks.afterOwnerCheck?.('changeRole');
      await withTransaction(db, async (session) => {
        await requireStillOwner(db, { workspaceId: workspace._id, userId, session, message: 'Only the workspace owner can change roles.' });
        await testHooks.afterOwnerGuard?.('changeRole');
        // Conditional on the role read above, so a concurrent change is not overwritten silently.
        const res = await db.memberships.updateOne(
          { _id: target._id, role: target.role },
          { $set: { role: newRole, roleChangedAt: new Date(), roleChangedBy: userId } },
          { session },
        );
        if (!res.matchedCount) throw conflict('The role was changed by someone else. Reload and try again.');
      });
      await realtime.roleChanged(workspace._id.toHexString(), memberId.toHexString());
      return serializeMember(user, newRole);
    },

    async removeMember(userId, workspaceId, memberIdRaw) {
      const { workspace, membership } = await requireMembership(userId, workspaceId);
      const memberId = toObjectId(memberIdRaw);
      if (!memberId) throw notFound('Member not found.');
      const isSelf = memberId.equals(userId);
      if (isSelf) {
        if (membership.role === 'owner') throw badRequest('The owner cannot leave their own workspace.');
        requirePermission(membership, 'workspace.leave');
      } else {
        requirePermission(membership, 'members.manage', 'Only the workspace owner can remove members.');
      }
      const remove = (session) => db.memberships.deleteOne({ workspaceId: workspace._id, userId: memberId, role: { $ne: 'owner' } }, { session });
      let res;
      if (isSelf) {
        // Leaving is not an owner action: no ownership re-check.
        res = await remove();
      } else {
        await testHooks.afterOwnerCheck?.('removeMember');
        res = await withTransaction(db, async (session) => {
          await requireStillOwner(db, { workspaceId: workspace._id, userId, session, message: 'Only the workspace owner can remove members.' });
          await testHooks.afterOwnerGuard?.('removeMember');
          return remove(session);
        });
      }
      if (!res.deletedCount) throw notFound('Member not found.');
      // Disconnect the removed user from any open collaboration rooms.
      await realtime.memberRemoved(workspace._id.toHexString(), memberId.toHexString());
    },

    /** Workspace search (M5-T6): the same read check as the file tree. */
    async requireReadAccess(userId, workspaceId) {
      const { workspace, membership } = await requireMembership(userId, workspaceId);
      requirePermission(membership, 'files.read');
      return workspace;
    },

    async listNodes(userId, workspaceId) {
      const { workspace, membership } = await requireMembership(userId, workspaceId);
      requirePermission(membership, 'files.read');
      const nodes = await db.files.find({ workspaceId: workspace._id, state: 'active' }).sort({ type: -1, name: 1 }).toArray();
      return nodes.map(serializeNode);
    },

    async createNode(userId, workspaceId, { name, type, parentId }) {
      const { workspace, membership } = await requireMembership(userId, workspaceId);
      requirePermission(membership, 'files.write', VIEW_ONLY);
      if (type !== 'file' && type !== 'folder') throw badRequest('Type must be "file" or "folder".', { field: 'type' });
      const v = validateNodeName(name);
      if (!v.ok) throw badRequest(v.error, { field: 'name' });
      let parent = null;
      if (parentId !== null && parentId !== undefined && parentId !== '') {
        const pid = toObjectId(parentId);
        parent = pid && (await db.files.findOne({ _id: pid, workspaceId: workspace._id }));
        if (!parent || parent.type !== 'folder' || parent.state === 'purging') throw badRequest('Parent folder not found.', { field: 'parentId' });
        // G5: nothing is created inside a folder that is being deleted or is in the trash.
        if (parent.state !== 'active') throw inactiveConflict(parent);
      }
      const count = await db.files.countDocuments({ workspaceId: workspace._id });
      if (count >= MAX_NODES_PER_WORKSPACE) throw badRequest('This workspace has reached its file limit.');
      const now = new Date();
      try {
        const { insertedId } = await db.files.insertOne({
          workspaceId: workspace._id,
          parentId: parent ? parent._id : null,
          name: v.value,
          type,
          state: 'active',
          createdBy: userId,
          createdAt: now,
          updatedAt: now,
        });
        // A delete of the parent may have started after the check above. Re-read it:
        // if it is no longer active, remove the new (empty) node, so no active
        // orphan is left (the deletion's re-sweep covers the other interleaving).
        if (parent) {
          const current = await db.files.findOne({ _id: parent._id }, { projection: { state: 1 } });
          if (current?.state !== 'active') {
            await db.files.deleteOne({ _id: insertedId, state: 'active' });
            throw inactiveConflict(current);
          }
        }
        const node = await db.files.findOne({ _id: insertedId });
        realtime.treeChanged(workspace._id.toHexString());
        return serializeNode(node);
      } catch (err) {
        if (err?.code === 11000) throw conflict(`"${v.value}" already exists in this folder.`);
        throw err;
      }
    },

    async renameNode(userId, nodeId, { name }) {
      const { node, membership } = await requireNodeAccess(userId, nodeId, { states: ['active', 'deleting', 'trashed'] });
      requirePermission(membership, 'files.write', VIEW_ONLY);
      if (node.state !== 'active') throw inactiveConflict(node);
      const v = validateNodeName(name);
      if (!v.ok) throw badRequest(v.error, { field: 'name' });
      if (v.value === node.name) return serializeNode(node);
      let res;
      try {
        // G5: conditional on the node still being active (a concurrent delete wins → 409).
        res = await db.files.updateOne({ _id: node._id, state: 'active' }, { $set: { name: v.value, updatedAt: new Date() } });
      } catch (err) {
        if (err?.code === 11000) throw conflict(`"${v.value}" already exists in this folder.`);
        throw err;
      }
      if (!res.matchedCount) throw inactiveConflict(await db.files.findOne({ _id: node._id }, { projection: { state: 1 } }));
      realtime.treeChanged(node.workspaceId.toHexString());
      return serializeNode(await db.files.findOne({ _id: node._id }));
    },

    /**
     * Moves a node into another folder of the same workspace, or to the root
     * (M5-T3, G5). One transaction that:
     *  - writes the workspace record (active only), so moves in one workspace run
     *    one at a time and the cycle check below cannot be raced by another move,
     *    and a workspace deletion is ordered against it;
     *  - re-reads the node (must be active: a concurrent delete wins → 409);
     *  - checks the target folder: same workspace, active (409 if being deleted or
     *    in the trash), and not the node itself or one of its descendants (400);
     *  - writes the target folder (still active), so a folder deletion marking it
     *    is ordered against the move and never leaves the moved node behind;
     *  - moves the node, conditional on its parent being unchanged; a name taken
     *    in the target folder is 409.
     * The client's ids are only lookup keys: every check uses the stored records.
     */
    async moveNode(userId, nodeId, { parentId }) {
      const { node, membership } = await requireNodeAccess(userId, nodeId, { states: ['active', 'deleting', 'trashed'] });
      requirePermission(membership, 'files.write', VIEW_ONLY);
      if (node.state !== 'active') throw inactiveConflict(node);
      let targetId = null;
      if (parentId !== null && parentId !== '') {
        targetId = toObjectId(parentId);
        if (!targetId) throw badRequest('Folder not found.', { field: 'parentId' });
      }
      const folderNotFound = () => badRequest('Folder not found.', { field: 'parentId' });
      await testHooks.afterMoveAccess?.();
      const moved = await withTransaction(db, async (session) => {
        const ws = await db.workspaces.updateOne({ _id: node.workspaceId, state: 'active' }, { $inc: { treeMoves: 1 } }, { session });
        if (!ws.matchedCount) throw notFound('File not found.');
        const current = await db.files.findOne({ _id: node._id }, { session });
        if (!current || current.state === 'purging') throw notFound('File not found.');
        if (current.state !== 'active') throw inactiveConflict(current);
        const sameParent = targetId ? current.parentId?.equals(targetId) : !current.parentId;
        if (sameParent) return { node: current, changed: false };
        if (targetId) {
          const target = await db.files.findOne({ _id: targetId, workspaceId: node.workspaceId }, { session });
          if (!target || target.type !== 'folder' || target.state === 'purging') throw folderNotFound();
          if (target.state !== 'active') throw inactiveConflict(target);
          if (current.type === 'folder') {
            // Cycle check over the stored tree: walk up from the target to the root.
            const folders = await db.files
              .find({ workspaceId: node.workspaceId, type: 'folder' }, { projection: { parentId: 1 }, session })
              .toArray();
            const parentOf = new Map(folders.map((f) => [f._id.toHexString(), f.parentId]));
            let cursor = target._id;
            for (let steps = 0; cursor; steps++) {
              if (cursor.equals(current._id)) throw badRequest('A folder cannot be moved into itself or one of its subfolders.', { field: 'parentId' });
              if (steps > folders.length) throw conflict('The folder structure changed. Reload and try again.');
              cursor = parentOf.get(cursor.toHexString()) ?? null;
            }
          }
          const held = await db.files.updateOne({ _id: target._id, state: 'active' }, { $inc: { childMoves: 1 } }, { session });
          if (!held.matchedCount) throw inactiveConflict(await db.files.findOne({ _id: target._id }, { projection: { state: 1 }, session }));
        }
        await testHooks.afterMoveHold?.();
        try {
          const res = await db.files.updateOne(
            { _id: current._id, state: 'active', parentId: current.parentId ?? null },
            { $set: { parentId: targetId, updatedAt: new Date() } },
            { session },
          );
          if (!res.matchedCount) throw conflict('This item changed meanwhile. Reload and try again.');
        } catch (err) {
          if (err?.code === 11000) throw conflict(`"${current.name}" already exists in that folder.`);
          throw err;
        }
        return { node: await db.files.findOne({ _id: current._id }, { session }), changed: true };
      });
      if (moved.changed) realtime.treeChanged(node.workspaceId.toHexString());
      return serializeNode(moved.node);
    },

    /** Moves the node and its subtree to the trash (M2-T9); history is kept for restore. */
    async deleteNode(userId, nodeId) {
      const { node, membership } = await requireNodeAccess(userId, nodeId, { states: ['active', 'deleting', 'trashed'] });
      requirePermission(membership, 'files.write', VIEW_ONLY);
      return lifecycle.deleteNode(userId, node);
    },

    /** Trashed roots of the workspace (M2-T10). */
    async listTrash(userId, workspaceId) {
      const { workspace, membership } = await requireMembership(userId, workspaceId);
      requirePermission(membership, 'files.read');
      return lifecycle.listTrash(workspace._id);
    },

    /** Restores a trashed subtree (M2-T10). */
    async restoreNode(userId, nodeId) {
      // 'purging' is included so a restore that loses to an in-flight purge gets 409
      // not_in_trash; once the purge has removed the records the file is gone (404).
      const { node, membership } = await requireNodeAccess(userId, nodeId, { states: ['deleting', 'trashed', 'purging', 'active'] });
      requirePermission(membership, 'files.write', VIEW_ONLY);
      return lifecycle.restore(node);
    },

    /** Deletes a trashed subtree forever: history, search entries, records (M2-T11). Owner only. */
    async purgeNode(userId, nodeId) {
      const { node, membership } = await requireNodeAccess(userId, nodeId, { states: ['deleting', 'trashed', 'purging', 'active'] });
      const message = 'Only the workspace owner can delete items forever.';
      requirePermission(membership, 'trash.purge', message);
      await testHooks.afterOwnerCheck?.('purgeNode');
      // Still the owner (of an active workspace) when trashed → purging commits (M4 review).
      return lifecycle.purge(node, {
        guard: async (session) => {
          await requireStillOwner(db, { workspaceId: node.workspaceId, userId, session, message });
          await testHooks.afterOwnerGuard?.('purgeNode');
        },
      });
    },

    lifecycle,
    testHooks,

    async getNode(userId, nodeId) {
      const { node, membership } = await requireNodeAccess(userId, nodeId);
      requirePermission(membership, 'files.read');
      return serializeNode(node);
    },
  };
}
