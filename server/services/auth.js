import { createHash, randomBytes } from 'node:crypto';
import { validateDisplayName, validateEmail, validatePassword } from '../../src/shared/names.js';
import { colorForUser } from '../../src/shared/colors.js';
import { badRequest, conflict, HttpError, unauthorized } from '../lib/errors.js';
import { dummyVerify, hashPassword, verifyPassword } from '../lib/passwords.js';

export function hashToken(token) {
  return createHash('sha256').update(token).digest('hex');
}

export function publicUser(user) {
  if (!user) return null;
  const id = user._id.toHexString();
  // emailVerified (M4-T10): Phase 1 accounts have no emailVerifiedAt, so they start unverified.
  return { id, email: user.email, name: user.name, color: colorForUser(id), emailVerified: Boolean(user.emailVerifiedAt) };
}

export function createAuthService({ db, config, realtime }) {
  // Set by create-server (the invitation service needs the mailer and metrics).
  let invitations = null;
  async function createSession(userId) {
    // The raw token only ever lives in the cookie; the database stores its hash
    // so a leaked database dump cannot be replayed as sessions.
    const token = randomBytes(32).toString('base64url');
    const now = new Date();
    await db.sessions.insertOne({
      _id: hashToken(token),
      userId,
      createdAt: now,
      expiresAt: new Date(now.getTime() + config.sessionTtlMs),
    });
    return token;
  }

  return {
    setInvitations(service) {
      invitations = service;
    },

    /**
     * Public registration, or (when it is closed) registration with a usable
     * invitation for exactly this address (M4-T6, architecture §5.3). Anything
     * else gets Phase 1's 403 registration_disabled and creates nothing. The
     * invitation is not used here, and the new account starts unverified.
     */
    async register({ email, password, name, invitationToken }) {
      if (!config.allowRegistration && !(invitationToken && (await invitations?.allowsRegistration(invitationToken, email)))) {
        throw new HttpError(403, 'registration_disabled', 'Registration is disabled.');
      }
      const e = validateEmail(email);
      if (!e.ok) throw badRequest(e.error, { field: 'email' });
      const n = validateDisplayName(name);
      if (!n.ok) throw badRequest(n.error, { field: 'name' });
      const p = validatePassword(password);
      if (!p.ok) throw badRequest(p.error, { field: 'password' });

      const passwordHash = await hashPassword(p.value);
      let insertedId;
      try {
        ({ insertedId } = await db.users.insertOne({
          email: e.value,
          name: n.value,
          passwordHash,
          createdAt: new Date(),
        }));
      } catch (err) {
        if (err?.code === 11000) throw conflict('An account with this email already exists.');
        throw err;
      }
      const user = await db.users.findOne({ _id: insertedId });
      const token = await createSession(insertedId);
      return { user: publicUser(user), token };
    },

    async login({ email, password }) {
      const e = validateEmail(email);
      if (!e.ok || typeof password !== 'string' || !password) {
        throw badRequest('Email and password are required.');
      }
      const user = await db.users.findOne({ email: e.value });
      const valid = user ? await verifyPassword(password, user.passwordHash) : await dummyVerify(password);
      if (!valid) throw new HttpError(401, 'invalid_credentials', 'Incorrect email or password.');
      const token = await createSession(user._id);
      return { user: publicUser(user), token };
    },

    async logout(token) {
      if (!token) return;
      const sessionId = hashToken(token);
      await db.sessions.deleteOne({ _id: sessionId });
      realtime.sessionEnded(sessionId);
    },

    /** Returns { user, sessionId } for a valid, unexpired session token, else null. */
    async resolveSession(token) {
      if (typeof token !== 'string' || token.length < 20 || token.length > 100) return null;
      const sessionId = hashToken(token);
      const session = await db.sessions.findOne({ _id: sessionId });
      if (!session || session.expiresAt <= new Date()) return null;
      const user = await db.users.findOne({ _id: session.userId }, { projection: { passwordHash: 0 } });
      if (!user) return null;
      return { user, sessionId, expiresAt: session.expiresAt };
    },

    async requireUser(token) {
      const s = await this.resolveSession(token);
      if (!s) throw unauthorized('Your session has expired. Please sign in again.');
      return s;
    },
  };
}
