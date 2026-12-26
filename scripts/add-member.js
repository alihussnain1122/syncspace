#!/usr/bin/env node
// Development helper: add an existing user to a workspace from the command line.
//   npm run dev:add-member -- --email bob@example.com --workspace "Demo"
// --workspace accepts a workspace id or exact name. The normal way to do this
// is the Members dialog in the UI (workspace owners only); this script exists
// for local setup and is refused when NODE_ENV=production. Like the UI, it goes
// through grantMembership, so the account must have a verified email (Q13):
// verify it first with the dev outbox or scripts/verify-email.js.
import { parseArgs } from 'node:util';
import { ObjectId } from 'mongodb';
import { loadConfig } from '../server/config.js';
import { connectDatabase } from '../server/db.js';
import { grantMembership } from '../server/services/workspaces.js';
import { validateEmail } from '../src/shared/names.js';

if (process.env.NODE_ENV === 'production') {
  console.error('add-member is a development tool and is disabled when NODE_ENV=production.');
  process.exit(1);
}

const { values } = parseArgs({ options: { email: { type: 'string' }, workspace: { type: 'string' } } });
if (!values.email || !values.workspace) {
  console.error('Usage: npm run dev:add-member -- --email <user email> --workspace <workspace id or name>');
  process.exit(1);
}

const config = loadConfig();
const db = await connectDatabase(config.mongoUri, { logger: { warn() {} } });
try {
  const e = validateEmail(values.email);
  if (!e.ok) throw new Error(e.error);
  const user = await db.users.findOne({ email: e.value });
  if (!user) throw new Error(`No user with email ${values.email}. Register the account first.`);
  const query = ObjectId.isValid(values.workspace) && values.workspace.length === 24
    ? { _id: new ObjectId(values.workspace) }
    : { name: values.workspace };
  const matches = await db.workspaces.find(query).limit(2).toArray();
  if (matches.length === 0) throw new Error(`Workspace "${values.workspace}" not found.`);
  if (matches.length > 1) throw new Error(`Several workspaces are named "${values.workspace}"; pass the id instead.`);
  const ws = matches[0];
  if (await db.memberships.findOne({ workspaceId: ws._id, userId: user._id })) {
    console.log(`${user.email} is already a member of "${ws.name}".`);
  } else {
    await grantMembership(db, { workspaceId: ws._id, userId: user._id, role: 'editor' });
    console.log(`Added ${user.email} to "${ws.name}" as editor.`);
  }
} catch (err) {
  console.error(err.message);
  process.exitCode = 1;
} finally {
  await db.close();
}
