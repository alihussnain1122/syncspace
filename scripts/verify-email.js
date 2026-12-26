#!/usr/bin/env node
// Operator attestation of an email address (architecture §5.4 method B, M4-T12).
//   node scripts/verify-email.js --email <address> --reason "<how you confirmed it>" --operator <your label>
// Use it only after confirming, out of band, that the person controls the
// address. It sets the account's verification fields and writes one durable
// audit_events record in the same transaction, plus a structured log line.
// Requires shell access to the server: there is deliberately no HTTP route.
// Exit code 0 when the account is verified (now or already), 1 otherwise.
import { parseArgs } from 'node:util';
import { loadConfig } from '../server/config.js';
import { connectDatabase } from '../server/db.js';
import { createLogger } from '../server/lib/logger.js';
import { verifyEmailByOperator } from '../server/services/verification.js';

const USAGE = 'Usage: node scripts/verify-email.js --email <address> --reason "<how you confirmed it>" --operator <your label>';

let values;
try {
  ({ values } = parseArgs({ options: { email: { type: 'string' }, reason: { type: 'string' }, operator: { type: 'string' } } }));
} catch (err) {
  console.error(`${err.message}\n${USAGE}`);
  process.exit(1);
}
const missing = ['email', 'reason', 'operator'].filter((k) => !values[k]?.trim());
if (missing.length) {
  console.error(`Missing --${missing.join(', --')}.\n${USAGE}`);
  process.exit(1);
}

let logger = createLogger();
let db;
try {
  const config = loadConfig();
  logger = createLogger({ level: config.logLevel });
  db = await connectDatabase(config.mongoUri, { logger: { warn() {} } });
  const result = await verifyEmailByOperator(db, values, { logger });
  console.error(result.status === 'verified' ? 'Email address verified; audit record written.' : 'This account was already verified; nothing changed.');
  process.exitCode = 0;
} catch (err) {
  console.error(err.message);
  process.exitCode = 1;
} finally {
  await db?.close().catch(() => {});
}
