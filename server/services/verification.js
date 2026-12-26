import { createHash, randomBytes } from 'node:crypto';
import { validateEmail } from '../../src/shared/names.js';
import { HttpError, badRequest, notFound } from '../lib/errors.js';
import { defaultLogger } from '../lib/logger.js';
import { withTransaction } from '../lib/transactions.js';
import { MailUnavailableError } from '../mail/index.js';
import { publicUser } from './auth.js';

// Verified identity (architecture §5.4/§5.5, decisions D2-24/D2-26, M4-T10/T12).
//
// An email address counts as verified only after proof of mailbox control
// (method A: a single-use link mailed by this server, opened while signed in
// to the same account) or an audited operator attestation (method B,
// scripts/verify-email.js). Each verification sets the user's fields and
// inserts one `audit_events` record in the same transaction.
//
// Tokens: 32 random bytes; only their SHA-256 is stored. The raw token exists
// in the email and the user's browser, never in the database, an API response
// or a log line. Audit records hold no token, hash or IP address.

export const VERIFICATION_TTL_MS = 24 * 60 * 60 * 1000;
export const MAX_REQUESTS_PER_HOUR = 5;
const TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;

export const INVALID_LINK_MESSAGE =
  'This verification link is invalid, expired or already used. Make sure you are signed in to the account that asked for it, or request a new link.';

const hashToken = (token) => createHash('sha256').update(token).digest('hex');
const invalidLink = () => new HttpError(400, 'invalid_verification_link', INVALID_LINK_MESSAGE);

export function isVerified(user) {
  return Boolean(user?.emailVerifiedAt);
}

/**
 * Sets the verification fields (only if not yet verified) and inserts the audit
 * record, inside `session`. Returns the audit id, or null if already verified.
 */
async function recordVerification(db, session, user, { method, actor, reason, verificationId, now }) {
  const fields = { emailVerifiedAt: now, emailVerifiedMethod: method };
  if (method === 'operator') Object.assign(fields, { emailVerifiedBy: actor, emailVerifiedReason: reason });
  const res = await db.users.updateOne({ _id: user._id, emailVerifiedAt: { $exists: false } }, { $set: fields }, { session });
  if (res.modifiedCount !== 1) return null;
  const audit = { type: 'email_verified', userId: user._id, email: user.email, method, actor, createdAt: now };
  if (reason) audit.reason = reason;
  if (verificationId) audit.verificationId = verificationId;
  const { insertedId } = await db.auditEvents.insertOne(audit, { session });
  return insertedId;
}

function logVerified(logger, user, auditId, method, actor) {
  // The structured duplicate of the audit record (§5.5), without the address.
  logger.info?.('audit.email_verified', 'Email address verified', { userId: user._id.toHexString(), method, actor, auditId: auditId.toHexString() });
}

export function createVerificationService({ db, config, mailer, logger = defaultLogger, clock = () => new Date() }) {
  return {
    mailAvailable: () => mailer.available,

    /** Method A, step 1: mail a 24-hour single-use link to the signed-in user's address. */
    async request(user) {
      if (isVerified(user)) return { alreadyVerified: true };
      if (!mailer.available) throw new MailUnavailableError();
      const now = clock();
      const recent = await db.emailVerifications.countDocuments({ userId: user._id, createdAt: { $gt: new Date(now.getTime() - 60 * 60 * 1000) } });
      if (recent >= MAX_REQUESTS_PER_HOUR) {
        throw new HttpError(429, 'rate_limited', 'Several verification emails were sent recently. Check your inbox and spam folder, or try again in an hour.');
      }
      const token = randomBytes(32).toString('base64url');
      const { insertedId } = await db.emailVerifications.insertOne({
        userId: user._id,
        email: user.email,
        tokenHash: hashToken(token),
        createdAt: now,
        expiresAt: new Date(now.getTime() + VERIFICATION_TTL_MS),
        usedAt: null,
        revokedAt: null,
      });
      const link = `${config.appOrigin}/verify-email#token=${token}`;
      try {
        await mailer.send({
          to: user.email,
          subject: 'Verify your email address for SyncSpace',
          text: [
            `Hi ${user.name},`,
            '',
            'Confirm that this is your email address by opening this link while signed in to SyncSpace:',
            '',
            link,
            '',
            'The link works once and expires in 24 hours. If you did not ask for this, you can ignore this email.',
            '',
          ].join('\n'),
        });
      } catch (err) {
        await db.emailVerifications.updateOne({ _id: insertedId }, { $set: { revokedAt: clock() } });
        throw err;
      }
      // Only the newest link works: earlier pending ones are revoked once this one is sent.
      await db.emailVerifications.updateMany(
        { userId: user._id, _id: { $ne: insertedId }, usedAt: null, revokedAt: null },
        { $set: { revokedAt: clock() } },
      );
      return { sent: true };
    },

    /** Method A, step 2: the signed-in user opened the link. */
    async confirm(user, token) {
      if (typeof token !== 'string' || !TOKEN_RE.test(token)) throw invalidLink();
      const tokenHash = hashToken(token);
      const now = clock();
      const result = await withTransaction(db, async (session) => {
        const record = await db.emailVerifications.findOne({ tokenHash }, { session });
        // Uniform error for unknown, expired, used, revoked, another account's, or
        // an address that changed since. Another account's attempt does not use the link.
        if (
          !record ||
          !record.userId.equals(user._id) ||
          record.usedAt ||
          record.revokedAt ||
          record.expiresAt <= now ||
          record.email !== user.email
        ) {
          throw invalidLink();
        }
        const used = await db.emailVerifications.updateOne({ _id: record._id, usedAt: null, revokedAt: null }, { $set: { usedAt: now } }, { session });
        if (used.modifiedCount !== 1) throw invalidLink();
        const auditId = await recordVerification(db, session, user, { method: 'mail', actor: 'self', verificationId: record._id, now });
        return { auditId };
      });
      if (result.auditId) logVerified(logger, user, result.auditId, 'mail', 'self');
      const fresh = await db.users.findOne({ _id: user._id }, { projection: { passwordHash: 0 } });
      return publicUser(fresh);
    },
  };
}

const LABEL_RE = /^[^\p{Cc}]{1,100}$/u;
const REASON_RE = /^[^\p{Cc}]{1,500}$/u;

/**
 * Method B (scripts/verify-email.js, and the test harness): an operator attests
 * the address after confirming it out of band. Requires shell access; there is
 * no HTTP route for it.
 * @returns {Promise<{ status: 'verified' | 'already_verified', userId: string, auditId?: string }>}
 */
export async function verifyEmailByOperator(db, { email, reason, operator }, { logger = defaultLogger, now = new Date() } = {}) {
  const e = validateEmail(email);
  if (!e.ok) throw badRequest(e.error, { field: 'email' });
  const r = typeof reason === 'string' ? reason.trim() : '';
  if (!REASON_RE.test(r)) throw badRequest('A reason is required (one line, at most 500 characters).', { field: 'reason' });
  const op = typeof operator === 'string' ? operator.trim() : '';
  if (!LABEL_RE.test(op)) throw badRequest('An operator label is required (one line, at most 100 characters).', { field: 'operator' });

  const user = await db.users.findOne({ email: e.value }, { projection: { passwordHash: 0 } });
  if (!user) throw notFound('No account uses that email address.');
  if (isVerified(user)) return { status: 'already_verified', userId: user._id.toHexString() };
  const auditId = await withTransaction(db, (session) => recordVerification(db, session, user, { method: 'operator', actor: op, reason: r, now }));
  if (!auditId) return { status: 'already_verified', userId: user._id.toHexString() };
  logVerified(logger, user, auditId, 'operator', op);
  return { status: 'verified', userId: user._id.toHexString(), auditId: auditId.toHexString() };
}

/** Audit records for one account, oldest first (scripts/audit.js). */
export async function auditEventsFor(db, email) {
  const e = validateEmail(email);
  if (!e.ok) throw badRequest(e.error, { field: 'email' });
  const user = await db.users.findOne({ email: e.value }, { projection: { _id: 1 } });
  if (!user) throw notFound('No account uses that email address.');
  return db.auditEvents.find({ userId: user._id }).sort({ createdAt: 1, _id: 1 }).toArray();
}
