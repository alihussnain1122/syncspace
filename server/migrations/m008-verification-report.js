import { createHash } from 'node:crypto';

// M-008 (architecture §9.2, decision Q13, roadmap M4-T15): the verified-identity
// transition report. It counts unverified accounts, and those of them that hold
// memberships, and writes one `migration_reports` entry. It changes NO
// membership, role or account: existing members keep their access and role
// whether or not they ever verify. They only need to verify before someone
// grants them a NEW membership (grantMembership, M4-T14).
//
// The report holds counts and a fingerprint of all memberships, never email
// addresses or names. Verification: the memberships fingerprint now equals the
// one recorded before anything else ran, i.e. no membership changed.

export const M008_ID = 'M-008-verification-report';

/** SHA-256 over every membership's (workspaceId, userId, role), in a stable order. */
export async function membershipsFingerprint(db) {
  const rows = await db.memberships.find({}, { projection: { _id: 0, workspaceId: 1, userId: 1, role: 1 } }).toArray();
  const lines = rows.map((m) => `${m.workspaceId.toHexString()}:${m.userId.toHexString()}:${m.role}`).sort();
  return { count: lines.length, sha256: createHash('sha256').update(lines.join('\n')).digest('hex') };
}

export async function verificationTransitionSummary(db) {
  const unverified = { emailVerifiedAt: { $exists: false } };
  const [accounts, unverifiedAccounts, members] = await Promise.all([
    db.users.countDocuments({}),
    db.users.countDocuments(unverified),
    db.memberships
      .aggregate([
        { $lookup: { from: 'users', localField: 'userId', foreignField: '_id', as: 'user' } },
        { $unwind: '$user' },
        { $match: { 'user.emailVerifiedAt': { $exists: false } } },
        { $group: { _id: '$userId', memberships: { $sum: 1 }, owned: { $sum: { $cond: [{ $eq: ['$role', 'owner'] }, 1, 0] } } } },
      ])
      .toArray(),
  ]);
  return {
    accounts,
    unverifiedAccounts,
    unverifiedAccountsWithMemberships: members.length,
    membershipsHeldByUnverified: members.reduce((n, m) => n + m.memberships, 0),
    unverifiedAccountsOwningWorkspaces: members.filter((m) => m.owned > 0).length,
  };
}

export const m008VerificationReport = {
  id: M008_ID,
  description: 'Report unverified accounts holding memberships (changes no membership, role or account)',
  async up(db, { logger }) {
    // Idempotent: a re-run after a crash keeps the first report.
    if (await db.migrationReports.findOne({ migration: M008_ID })) return;
    const before = await membershipsFingerprint(db);
    const summary = await verificationTransitionSummary(db);
    const now = new Date();
    await db.migrationReports.insertOne({
      _id: `verification-${now.toISOString().replace(/[:.]/g, '-')}`,
      migration: M008_ID,
      createdAt: now,
      summary,
      details: { memberships: before },
    });
    logger?.info?.('migration.verification_report', 'Verified-identity transition report written', summary);
  },
  async verify(db) {
    const report = await db.migrationReports.findOne({ migration: M008_ID });
    if (!report) return false;
    const now = await membershipsFingerprint(db);
    return now.sha256 === report.details.memberships.sha256 && now.count === report.details.memberships.count;
  },
};
