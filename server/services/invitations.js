import { createHash, randomBytes } from 'node:crypto';
import { validateEmail } from '../../src/shared/names.js';
import { HttpError, badRequest, notFound } from '../lib/errors.js';
import { toObjectId } from '../lib/http-utils.js';
import { defaultLogger } from '../lib/logger.js';
import { withTransaction } from '../lib/transactions.js';
import { MailUnavailableError } from '../mail/index.js';
import { MEMBER_ROLES, requirePermission } from './permissions.js';
import { grantMembership, requireStillOwner } from './workspaces.js';

// Email-bound invitations (architecture §5.3, decision Q8, roadmap M4-T5/T6/T13).
//
// - Bound to an address normalized with the Phase 1 rule (validateEmail: trim,
//   lowercase; Q16). At most one pending invitation per (workspace, address):
//   creating a new one revokes the previous one (M-004 partial unique index on
//   `status: 'pending'`).
// - Token: 32 random bytes, base64url, only its SHA-256 stored. 7 days, single
//   use, revocable. `manual` delivery shows the link to the owner once;
//   `system` delivery emails it and never shows or logs it. Emailing (`send`)
//   always rotates the token: the database holds no raw token to resend.
// - Accept: only the signed-in account whose address equals the invitation's
//   AND whose address is verified. An invitation link never verifies an
//   address by itself (Batch 3 rule; a stricter reading of §5.3/§5.4).
//   One transaction consumes the invitation and calls grantMembership, so a
//   refused grant (already a member, a race) rolls the consumption back.
// - Failed attempts (wrong account, unverified, already a member) never use
//   the invitation. Unknown, expired, used and revoked share one error.

export const INVITATION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export const MAX_PENDING_PER_WORKSPACE = 100;
const TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;

export const INVALID_INVITATION_MESSAGE = 'This invitation is invalid or has expired.';
export const MISMATCH_MESSAGE = 'This invitation was sent to a different email address. Sign in with that address.';
export const UNVERIFIED_MESSAGE = 'Verify your email address to accept this invitation.';
export const ALREADY_MEMBER_MESSAGE = 'You are already a member of this workspace.';

const hashToken = (token) => createHash('sha256').update(token).digest('hex');
const invalid = () => new HttpError(400, 'invalid_invitation', INVALID_INVITATION_MESSAGE);

/** `bob@example.com` → `b•••@example.com` (architecture §5.3 preview). */
export function maskEmail(email) {
  const at = email.lastIndexOf('@');
  if (at < 1) return '•••';
  return `${email[0]}•••${email.slice(at)}`;
}

export function invitationStatus(inv, now = new Date()) {
  if (inv.status === 'pending' && inv.expiresAt <= now) return 'expired';
  return inv.status;
}

function serializeForOwner(inv, now) {
  return {
    id: inv._id.toHexString(),
    email: inv.email,
    role: inv.role,
    delivery: inv.delivery,
    status: invitationStatus(inv, now),
    createdAt: inv.createdAt,
    sentAt: inv.sentAt ?? null,
    expiresAt: inv.expiresAt,
    usedAt: inv.usedAt ?? null,
    revokedAt: inv.revokedAt ?? null,
  };
}

export function createInvitationService({ db, config, mailer, metrics, logger = defaultLogger, clock = () => new Date() }) {
  const count = (result) => metrics?.invitations?.inc({ result });
  const linkFor = (token) => `${config.appOrigin}/invite#token=${token}`;
  // Test-only pause points (ownership race tests); empty in production.
  const testHooks = {};
  const MANAGE = 'Only the workspace owner can manage invitations.';

  async function requireOwner(userId, workspaceIdRaw) {
    const workspaceId = toObjectId(workspaceIdRaw);
    const found = workspaceId && (await db.workspaces.findOne({ _id: workspaceId }));
    // A deleted workspace (M4-T8) is treated like a missing one.
    const workspace = found?.state === 'active' ? found : null;
    const membership = workspace && (await db.memberships.findOne({ workspaceId, userId }));
    if (!workspace || !membership) throw notFound('Workspace not found.');
    requirePermission(membership, 'members.manage', MANAGE);
    return workspace;
  }

  async function sendInvitationMail({ email, token, workspace, inviter, role }) {
    await mailer.send({
      to: email,
      subject: `${inviter.name} invited you to "${workspace.name}" on SyncSpace`,
      text: [
        `${inviter.name} invited you to the workspace "${workspace.name}" on SyncSpace as ${role === 'viewer' ? 'a viewer' : 'an editor'}.`,
        '',
        'Open this link to accept:',
        '',
        linkFor(token),
        '',
        `To accept, sign in (or create an account) with this email address (${email}) and verify it. The invitation works once and expires in 7 days.`,
        'If you were not expecting this, you can ignore this email.',
        '',
      ].join('\n'),
    });
  }

  /** Finds a usable (pending, unexpired, workspace still there) invitation by raw token. */
  async function findUsable(token, now) {
    if (typeof token !== 'string' || !TOKEN_RE.test(token)) return null;
    const inv = await db.invitations.findOne({ tokenHash: hashToken(token) });
    if (!inv || invitationStatus(inv, now) !== 'pending') return null;
    const workspace = await db.workspaces.findOne({ _id: inv.workspaceId });
    // Invitations to a deleted workspace (M4-T8) stop working; restoring it brings them back.
    if (!workspace || workspace.state !== 'active') return null;
    return { inv, workspace };
  }

  return {
    testHooks,
    async create(userId, workspaceIdRaw, { email, role, delivery } = {}) {
      const workspace = await requireOwner(userId, workspaceIdRaw);
      if (role !== undefined && role !== null && !MEMBER_ROLES.includes(role)) throw badRequest('Role must be "editor" or "viewer".', { field: 'role' });
      const memberRole = role ?? 'editor';
      const e = validateEmail(email);
      if (!e.ok) throw badRequest(e.error, { field: 'email' });
      const mode = delivery ?? (mailer.available ? 'system' : 'manual');
      if (mode !== 'system' && mode !== 'manual') throw badRequest('Delivery must be "system" or "manual".', { field: 'delivery' });
      if (mode === 'system' && !mailer.available) throw new MailUnavailableError();

      const existing = await db.users.findOne({ email: e.value }, { projection: { _id: 1 } });
      if (existing && (await db.memberships.findOne({ workspaceId: workspace._id, userId: existing._id }))) {
        throw new HttpError(409, 'already_member', 'That person is already a member of this workspace.');
      }
      const now = clock();
      const pending = await db.invitations.countDocuments({ workspaceId: workspace._id, status: 'pending', expiresAt: { $gt: now } });
      if (pending >= MAX_PENDING_PER_WORKSPACE) {
        throw new HttpError(409, 'too_many_invitations', `A workspace can have at most ${MAX_PENDING_PER_WORKSPACE} pending invitations. Revoke some first.`);
      }

      const token = randomBytes(32).toString('base64url');
      const doc = {
        workspaceId: workspace._id,
        email: e.value,
        tokenHash: hashToken(token),
        role: memberRole,
        delivery: mode,
        status: 'pending',
        createdBy: userId,
        createdAt: now,
        sentAt: null,
        expiresAt: new Date(now.getTime() + INVITATION_TTL_MS),
        usedAt: null,
        usedBy: null,
        revokedAt: null,
      };
      // One pending invitation per address: the previous one is revoked in the same transaction.
      let insertedId;
      try {
        await testHooks.afterOwnerCheck?.('create');
        insertedId = await withTransaction(db, async (session) => {
          // Still the owner at commit time (a transfer may have happened since requireOwner).
          await requireStillOwner(db, { workspaceId: workspace._id, userId, session, message: MANAGE });
          await db.invitations.updateMany(
            { workspaceId: workspace._id, email: e.value, status: 'pending' },
            { $set: { status: 'revoked', revokedAt: now } },
            { session },
          );
          const res = await db.invitations.insertOne({ ...doc }, { session });
          return res.insertedId;
        });
      } catch (err) {
        // A concurrent create for the same address won (unique pending index, M-004).
        if (err?.code === 11000) throw new HttpError(409, 'invitation_conflict', 'Another invitation for this address was just created. Reload the list.');
        throw err;
      }

      if (mode === 'system') {
        const inviter = await db.users.findOne({ _id: userId }, { projection: { name: 1 } });
        try {
          await sendInvitationMail({ email: e.value, token, workspace, inviter, role: memberRole });
        } catch (err) {
          await db.invitations.updateOne({ _id: insertedId, status: 'pending' }, { $set: { status: 'revoked', revokedAt: clock() } });
          throw err;
        }
        await db.invitations.updateOne({ _id: insertedId }, { $set: { sentAt: clock() } });
      }
      count('created');
      const saved = await db.invitations.findOne({ _id: insertedId });
      // The link is returned once, and only for manual delivery.
      return { invitation: serializeForOwner(saved, clock()), ...(mode === 'manual' ? { link: linkFor(token) } : {}) };
    },

    async list(userId, workspaceIdRaw) {
      const workspace = await requireOwner(userId, workspaceIdRaw);
      const rows = await db.invitations.find({ workspaceId: workspace._id }).sort({ createdAt: -1 }).limit(200).toArray();
      const now = clock();
      return rows.map((r) => serializeForOwner(r, now));
    },

    async revoke(userId, workspaceIdRaw, invitationIdRaw) {
      const workspace = await requireOwner(userId, workspaceIdRaw);
      const id = toObjectId(invitationIdRaw);
      const inv = id && (await db.invitations.findOne({ _id: id, workspaceId: workspace._id }));
      if (!inv) throw notFound('Invitation not found.');
      await testHooks.afterOwnerCheck?.('revoke');
      const res = await withTransaction(db, async (session) => {
        await requireStillOwner(db, { workspaceId: workspace._id, userId, session, message: MANAGE });
        return db.invitations.updateOne({ _id: id, status: 'pending' }, { $set: { status: 'revoked', revokedAt: clock() } }, { session });
      });
      if (res.modifiedCount !== 1) throw new HttpError(409, 'not_pending', 'This invitation is no longer pending.');
      count('revoked');
      return serializeForOwner(await db.invitations.findOne({ _id: id }), clock());
    },

    /**
     * Emails a pending invitation (first send of a manual one, or a re-send).
     * Always a new token with a new 7-day lifetime; the previous link stops
     * working. The database is changed only after the mail was accepted, so a
     * failed send leaves the invitation as it was.
     */
    async send(userId, workspaceIdRaw, invitationIdRaw) {
      const workspace = await requireOwner(userId, workspaceIdRaw);
      if (!mailer.available) throw new MailUnavailableError();
      const id = toObjectId(invitationIdRaw);
      const inv = id && (await db.invitations.findOne({ _id: id, workspaceId: workspace._id }));
      if (!inv) throw notFound('Invitation not found.');
      if (inv.status !== 'pending') throw new HttpError(409, 'not_pending', 'This invitation is no longer pending.');
      const token = randomBytes(32).toString('base64url');
      const inviter = await db.users.findOne({ _id: userId }, { projection: { name: 1 } });
      await sendInvitationMail({ email: inv.email, token, workspace, inviter, role: inv.role });
      const now = clock();
      await testHooks.afterOwnerCheck?.('send');
      // If ownership moved while the mail was out, the new token is never stored,
      // so the link just sent does not work.
      const res = await withTransaction(db, async (session) => {
        await requireStillOwner(db, { workspaceId: workspace._id, userId, session, message: MANAGE });
        return db.invitations.updateOne(
          { _id: id, status: 'pending', tokenHash: inv.tokenHash },
          { $set: { tokenHash: hashToken(token), delivery: 'system', sentAt: now, expiresAt: new Date(now.getTime() + INVITATION_TTL_MS) } },
          { session },
        );
      });
      if (res.modifiedCount !== 1) throw new HttpError(409, 'not_pending', 'This invitation changed meanwhile. Reload and try again.');
      return serializeForOwner(await db.invitations.findOne({ _id: id }), now);
    },

    /** What a token holder may see before signing in (§5.3): no full address, no ids. */
    async preview(token) {
      const found = await findUsable(token, clock());
      if (!found) {
        count('invalid');
        throw invalid();
      }
      const { inv, workspace } = found;
      const inviter = await db.users.findOne({ _id: inv.createdBy }, { projection: { name: 1 } });
      return {
        workspaceName: workspace.name,
        inviterName: inviter?.name ?? null,
        role: inv.role,
        email: maskEmail(inv.email),
        expiresAt: inv.expiresAt,
        mailAvailable: mailer.available,
      };
    },

    async accept(user, token) {
      const now = clock();
      const found = await findUsable(token, now);
      if (!found) {
        count('invalid');
        throw invalid();
      }
      const { inv, workspace } = found;
      if (inv.email !== user.email) {
        count('mismatch');
        throw new HttpError(403, 'invitation_email_mismatch', MISMATCH_MESSAGE);
      }
      if (!user.emailVerifiedAt) {
        count('unverified');
        throw new HttpError(403, 'email_unverified', UNVERIFIED_MESSAGE, { mailAvailable: mailer.available });
      }
      const alreadyMember = () => new HttpError(409, 'already_member', ALREADY_MEMBER_MESSAGE, { workspaceId: workspace._id.toHexString() });
      if (await db.memberships.findOne({ workspaceId: workspace._id, userId: user._id })) {
        count('already_member');
        throw alreadyMember();
      }
      try {
        await withTransaction(db, async (session) => {
          const consumed = await db.invitations.findOneAndUpdate(
            { _id: inv._id, tokenHash: inv.tokenHash, email: user.email, status: 'pending', expiresAt: { $gt: now } },
            { $set: { status: 'accepted', usedAt: now, usedBy: user._id } },
            { session },
          );
          if (!consumed) throw invalid();
          // The single membership grant path (Q13): it re-checks verification and duplicates.
          await grantMembership(db, { workspaceId: workspace._id, userId: user._id, role: inv.role, session });
        });
      } catch (err) {
        if (err?.status === 409 && err.code === 'conflict') {
          count('already_member');
          throw alreadyMember();
        }
        if (err?.code === 'invalid_invitation') count('invalid');
        throw err;
      }
      count('accepted');
      logger.info?.('invitation.accepted', 'Invitation accepted', { workspaceId: workspace._id.toHexString(), userId: user._id.toHexString(), role: inv.role });
      return { workspace: { id: workspace._id.toHexString(), name: workspace.name }, role: inv.role };
    },

    /**
     * Registration while public registration is closed (§5.3, D2-8): allowed only
     * with a usable invitation for exactly this address. Does not use the invitation.
     */
    async allowsRegistration(token, email) {
      const e = validateEmail(email);
      if (!e.ok) return false;
      const found = await findUsable(token, clock());
      return Boolean(found && found.inv.email === e.value);
    },
  };
}
