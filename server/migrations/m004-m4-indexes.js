// M-004 (architecture §9.2, roadmap M4 Batch 2): the indexes M4 needs.
//
// Deviation, approved for M4: the architecture lists `activity`, `search_index`
// and `csp_reports` under M-004 too. Those collections belong to M5/M6/M7 and get
// their indexes in those milestones' own migrations, so this one creates only:
//   - email_verifications: token lookup (unique), expiry (TTL), per-user throttle
//   - audit_events: by account and by type, oldest first (no TTL: kept for the
//     account's lifetime, §5.5)
//   - invitations (M4-T5, a later batch): token lookup (unique), at most one
//     pending invitation per workspace and address, listing, TTL 30 days after
//     expiry. "Pending" is `status: 'pending'` rather than the architecture's
//     `{ usedAt: null, revokedAt: null }`: partial-index filters on null are not
//     accepted by every MongoDB version we support (7.0 in Docker).
//   - workspaces: (state, trashedAt) for the workspace-deletion sweeper (M4-T8)
// Index creation is idempotent: re-running with the same options is a no-op.
// Rollback: drop these indexes (and the then-empty collections).

export const M004_INDEXES = [
  ['emailVerifications', { tokenHash: 1 }, { name: 'email_verifications_token', unique: true }],
  ['emailVerifications', { expiresAt: 1 }, { name: 'email_verifications_ttl', expireAfterSeconds: 0 }],
  ['emailVerifications', { userId: 1, createdAt: -1 }, { name: 'email_verifications_user' }],
  ['auditEvents', { userId: 1, createdAt: 1 }, { name: 'audit_events_user' }],
  ['auditEvents', { type: 1, createdAt: 1 }, { name: 'audit_events_type' }],
  ['invitations', { tokenHash: 1 }, { name: 'invitations_token', unique: true }],
  [
    'invitations',
    { workspaceId: 1, email: 1 },
    { name: 'invitations_pending_email', unique: true, partialFilterExpression: { status: 'pending' } },
  ],
  ['invitations', { workspaceId: 1, createdAt: -1 }, { name: 'invitations_workspace' }],
  ['invitations', { expiresAt: 1 }, { name: 'invitations_ttl', expireAfterSeconds: 30 * 24 * 60 * 60 }],
  ['workspaces', { state: 1, trashedAt: 1 }, { name: 'workspaces_sweeper' }],
];

async function indexNames(collection) {
  try {
    return new Set((await collection.listIndexes().toArray()).map((i) => i.name));
  } catch (err) {
    if (err?.codeName === 'NamespaceNotFound') return new Set();
    throw err;
  }
}

export const m004M4Indexes = {
  id: 'M-004-m4-indexes',
  description: 'Indexes for email verification, audit events, invitations and the workspace sweeper (M5/M6 indexes deferred)',
  async up(db, { logger }) {
    for (const [collection, key, options] of M004_INDEXES) await db[collection].createIndex(key, options);
    logger?.info?.('migration.m4_indexes', 'M4 indexes in place', { count: M004_INDEXES.length });
  },
  async verify(db) {
    for (const [collection, , options] of M004_INDEXES) {
      if (!(await indexNames(db[collection])).has(options.name)) return false;
    }
    return true;
  },
};
