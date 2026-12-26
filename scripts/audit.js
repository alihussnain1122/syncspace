#!/usr/bin/env node
// Reads an account's audit records (architecture §5.5, M4-T12): email
// verification, ownership received (M4-T7) and workspace delete / restore /
// purge (M4-T8).
//   node scripts/audit.js --user <email>
// Prints one JSON line per record, oldest first. Records never contain tokens,
// token hashes or IP addresses. Shell access only: there is no HTTP route.
import { parseArgs } from 'node:util';
import { loadConfig } from '../server/config.js';
import { connectDatabase } from '../server/db.js';
import { auditEventsFor } from '../server/services/verification.js';

let values;
try {
  ({ values } = parseArgs({ options: { user: { type: 'string' } } }));
} catch (err) {
  console.error(err.message);
  process.exit(1);
}
if (!values.user?.trim()) {
  console.error('Usage: node scripts/audit.js --user <email>');
  process.exit(1);
}

let db;
try {
  const config = loadConfig();
  db = await connectDatabase(config.mongoUri, { logger: { warn() {} } });
  const events = await auditEventsFor(db, values.user);
  for (const e of events) {
    console.log(JSON.stringify({ ...e, _id: e._id.toHexString(), userId: e.userId.toHexString(), verificationId: e.verificationId?.toHexString(), createdAt: e.createdAt.toISOString() }));
  }
  if (!events.length) console.error('No audit records for this account.');
  process.exitCode = 0;
} catch (err) {
  console.error(err.message);
  process.exitCode = 1;
} finally {
  await db?.close().catch(() => {});
}
