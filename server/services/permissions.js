import { forbidden } from '../lib/errors.js';

// Permission table (architecture §5.2, D2-4). Phase 2 M2 has owners and editors;
// M4 adds the viewer role to this table.
const TABLE = {
  'files.read': ['owner', 'editor'],
  'files.write': ['owner', 'editor'],
  'trash.purge': ['owner'],
  'members.manage': ['owner'],
};

export function can(role, action) {
  return Boolean(TABLE[action]?.includes(role));
}

export function requirePermission(membership, action, message) {
  if (!can(membership?.role, action)) throw forbidden(message);
}
