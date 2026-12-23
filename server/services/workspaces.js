import * as Y from 'yjs';
import { validateEmail, validateNodeName, validateWorkspaceName } from '../../src/shared/names.js';
import { colorForUser } from '../../src/shared/colors.js';
import { badRequest, conflict, forbidden, HttpError, notFound } from '../lib/errors.js';
import { toObjectId } from '../lib/http-utils.js';

export const TEXT_FIELD = 'content';
const MAX_NODES_PER_WORKSPACE = 2000;
const MAX_WORKSPACES_PER_USER = 100;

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

export function createWorkspaceService({ db, realtime }) {
  /**
   * The single authorization primitive: resolves a workspace id from the URL
   * to a workspace the given user is a member of. Unknown and unauthorized
   * workspaces are indistinguishable (404) so ids cannot be probed.
   */
  async function requireMembership(userId, workspaceIdRaw) {
    const workspaceId = toObjectId(workspaceIdRaw);
    if (!workspaceId) throw notFound('Workspace not found.');
    const membership = await db.memberships.findOne({ workspaceId, userId });
    if (!membership) throw notFound('Workspace not found.');
    const workspace = await db.workspaces.findOne({ _id: workspaceId });
    if (!workspace) throw notFound('Workspace not found.');
    return { workspace, membership };
  }

  /** Resolves a file id to a node whose workspace the user belongs to. */
  async function requireNodeAccess(userId, nodeIdRaw) {
    const nodeId = toObjectId(nodeIdRaw);
    if (!nodeId) throw notFound('File not found.');
    const node = await db.files.findOne({ _id: nodeId });
    if (!node) throw notFound('File not found.');
    const membership = await db.memberships.findOne({ workspaceId: node.workspaceId, userId });
    if (!membership) throw notFound('File not found.');
    return { node, membership };
  }

  async function seedDocument(fileId, text) {
    const doc = new Y.Doc();
    doc.getText(TEXT_FIELD).insert(0, text);
    const update = Y.encodeStateAsUpdate(doc);
    doc.destroy();
    await db.docUpdates.insertOne({ fileId, update: Buffer.from(update), size: update.byteLength, createdAt: new Date() });
  }

  async function collectDescendants(workspaceId, rootId) {
    const ids = [rootId];
    let frontier = [rootId];
    while (frontier.length) {
      const children = await db.files
        .find({ workspaceId, parentId: { $in: frontier } }, { projection: { _id: 1 } })
        .toArray();
      frontier = children.map((c) => c._id);
      ids.push(...frontier);
    }
    return ids;
  }

  return {
    requireMembership,
    requireNodeAccess,

    async listForUser(userId) {
      const memberships = await db.memberships.find({ userId }).toArray();
      if (!memberships.length) return [];
      const roleById = new Map(memberships.map((m) => [m.workspaceId.toHexString(), m.role]));
      const workspaces = await db.workspaces
        .find({ _id: { $in: memberships.map((m) => m.workspaceId) } })
        .sort({ createdAt: -1 })
        .toArray();
      return workspaces.map((w) => serializeWorkspace(w, roleById.get(w._id.toHexString())));
    },

    async create(userId, { name }) {
      const v = validateWorkspaceName(name);
      if (!v.ok) throw badRequest(v.error, { field: 'name' });
      const count = await db.memberships.countDocuments({ userId, role: 'owner' });
      if (count >= MAX_WORKSPACES_PER_USER) throw badRequest('Workspace limit reached.');
      const now = new Date();
      const { insertedId } = await db.workspaces.insertOne({ name: v.value, ownerId: userId, createdAt: now });
      await db.memberships.insertOne({ workspaceId: insertedId, userId, role: 'owner', createdAt: now });
      const readme = await db.files.insertOne({
        workspaceId: insertedId,
        parentId: null,
        name: 'README.md',
        type: 'file',
        createdBy: userId,
        createdAt: now,
        updatedAt: now,
      });
      await seedDocument(readme.insertedId, WELCOME);
      const ws = await db.workspaces.findOne({ _id: insertedId });
      return serializeWorkspace(ws, 'owner');
    },

    async get(userId, workspaceId) {
      const { workspace, membership } = await requireMembership(userId, workspaceId);
      return serializeWorkspace(workspace, membership.role);
    },

    async listMembers(userId, workspaceId) {
      const { workspace } = await requireMembership(userId, workspaceId);
      const memberships = await db.memberships.find({ workspaceId: workspace._id }).sort({ createdAt: 1 }).toArray();
      const users = await db.users
        .find({ _id: { $in: memberships.map((m) => m.userId) } }, { projection: { name: 1, email: 1 } })
        .toArray();
      const byId = new Map(users.map((u) => [u._id.toHexString(), u]));
      return memberships
        .filter((m) => byId.has(m.userId.toHexString()))
        .map((m) => {
          const u = byId.get(m.userId.toHexString());
          const id = u._id.toHexString();
          return { id, name: u.name, email: u.email, role: m.role, color: colorForUser(id) };
        });
    },

    async addMember(userId, workspaceId, { email }) {
      const { workspace, membership } = await requireMembership(userId, workspaceId);
      if (membership.role !== 'owner') throw forbidden('Only the workspace owner can add members.');
      const e = validateEmail(email);
      if (!e.ok) throw badRequest(e.error, { field: 'email' });
      const invitee = await db.users.findOne({ email: e.value });
      if (!invitee) {
        throw new HttpError(404, 'user_not_found', 'No SyncSpace account uses that email. Ask them to register first.');
      }
      try {
        await db.memberships.insertOne({ workspaceId: workspace._id, userId: invitee._id, role: 'editor', createdAt: new Date() });
      } catch (err) {
        if (err?.code === 11000) throw conflict('That user is already a member.');
        throw err;
      }
      const id = invitee._id.toHexString();
      return { id, name: invitee.name, email: invitee.email, role: 'editor', color: colorForUser(id) };
    },

    async removeMember(userId, workspaceId, memberIdRaw) {
      const { workspace, membership } = await requireMembership(userId, workspaceId);
      const memberId = toObjectId(memberIdRaw);
      if (!memberId) throw notFound('Member not found.');
      const isSelf = memberId.equals(userId);
      if (membership.role !== 'owner' && !isSelf) throw forbidden('Only the workspace owner can remove members.');
      if (isSelf && membership.role === 'owner') throw badRequest('The owner cannot leave their own workspace.');
      const res = await db.memberships.deleteOne({ workspaceId: workspace._id, userId: memberId, role: { $ne: 'owner' } });
      if (!res.deletedCount) throw notFound('Member not found.');
      // Disconnect the removed user from any open collaboration rooms.
      await realtime.memberRemoved(workspace._id.toHexString(), memberId.toHexString());
    },

    async listNodes(userId, workspaceId) {
      const { workspace } = await requireMembership(userId, workspaceId);
      const nodes = await db.files.find({ workspaceId: workspace._id }).sort({ type: -1, name: 1 }).toArray();
      return nodes.map(serializeNode);
    },

    async createNode(userId, workspaceId, { name, type, parentId }) {
      const { workspace } = await requireMembership(userId, workspaceId);
      if (type !== 'file' && type !== 'folder') throw badRequest('Type must be "file" or "folder".', { field: 'type' });
      const v = validateNodeName(name);
      if (!v.ok) throw badRequest(v.error, { field: 'name' });
      let parent = null;
      if (parentId !== null && parentId !== undefined && parentId !== '') {
        const pid = toObjectId(parentId);
        parent = pid && (await db.files.findOne({ _id: pid, workspaceId: workspace._id }));
        if (!parent || parent.type !== 'folder') throw badRequest('Parent folder not found.', { field: 'parentId' });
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
          createdBy: userId,
          createdAt: now,
          updatedAt: now,
        });
        const node = await db.files.findOne({ _id: insertedId });
        realtime.treeChanged(workspace._id.toHexString());
        return serializeNode(node);
      } catch (err) {
        if (err?.code === 11000) throw conflict(`"${v.value}" already exists in this folder.`);
        throw err;
      }
    },

    async renameNode(userId, nodeId, { name }) {
      const { node } = await requireNodeAccess(userId, nodeId);
      const v = validateNodeName(name);
      if (!v.ok) throw badRequest(v.error, { field: 'name' });
      if (v.value === node.name) return serializeNode(node);
      try {
        await db.files.updateOne({ _id: node._id }, { $set: { name: v.value, updatedAt: new Date() } });
      } catch (err) {
        if (err?.code === 11000) throw conflict(`"${v.value}" already exists in this folder.`);
        throw err;
      }
      realtime.treeChanged(node.workspaceId.toHexString());
      return serializeNode(await db.files.findOne({ _id: node._id }));
    },

    async deleteNode(userId, nodeId) {
      const { node } = await requireNodeAccess(userId, nodeId);
      const ids = node.type === 'folder' ? await collectDescendants(node.workspaceId, node._id) : [node._id];
      // Close live rooms (and wait for in-flight writes) before deleting, so no
      // connection keeps editing a deleted file and no update is re-inserted.
      await realtime.filesDeleted(ids.map((id) => id.toHexString()));
      await db.files.deleteMany({ _id: { $in: ids }, workspaceId: node.workspaceId });
      await db.docUpdates.deleteMany({ fileId: { $in: ids } });
      realtime.treeChanged(node.workspaceId.toHexString());
      return { deleted: ids.map((id) => id.toHexString()) };
    },

    async getNode(userId, nodeId) {
      const { node } = await requireNodeAccess(userId, nodeId);
      return serializeNode(node);
    },
  };
}
