import { describe, expect, it } from 'vitest';
import { invitationStatus, maskEmail, INVITATION_TTL_MS } from '../../server/services/invitations.js';

// M4-T5 pure helpers: the masked address in previews (architecture §5.3) and the
// status an owner sees (a pending invitation past its expiry shows as expired).

describe('maskEmail', () => {
  it('keeps the first character and the domain', () => {
    expect(maskEmail('bob@example.com')).toBe('b•••@example.com');
    expect(maskEmail('a@x.test')).toBe('a•••@x.test');
    expect(maskEmail('first.last+tag@sub.example.org')).toBe('f•••@sub.example.org');
  });

  it('never returns the local part of the address', () => {
    for (const email of ['alice@example.com', 'zz-top@example.com', 'quoted"at"@example.com']) {
      const masked = maskEmail(email);
      expect(masked).not.toContain(email.slice(1, email.lastIndexOf('@')));
    }
  });

  it('does not leak anything from malformed values', () => {
    expect(maskEmail('no-at-sign')).toBe('•••');
    expect(maskEmail('@example.com')).toBe('•••');
  });
});

describe('invitationStatus', () => {
  const now = new Date('2026-12-26T12:00:00Z');
  const at = (ms) => new Date(now.getTime() + ms);

  it('pending before expiry, expired at or after it', () => {
    expect(invitationStatus({ status: 'pending', expiresAt: at(1) }, now)).toBe('pending');
    expect(invitationStatus({ status: 'pending', expiresAt: at(0) }, now)).toBe('expired');
    expect(invitationStatus({ status: 'pending', expiresAt: at(-1) }, now)).toBe('expired');
  });

  it('accepted and revoked stay what they are, whatever the expiry', () => {
    expect(invitationStatus({ status: 'accepted', expiresAt: at(-1) }, now)).toBe('accepted');
    expect(invitationStatus({ status: 'revoked', expiresAt: at(1) }, now)).toBe('revoked');
  });

  it('invitations last seven days', () => {
    expect(INVITATION_TTL_MS).toBe(7 * 24 * 60 * 60 * 1000);
  });
});
