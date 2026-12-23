#!/usr/bin/env node
// Development helper: add an existing user to a workspace from the command line.
//   npm run dev:add-member -- --email bob@example.com --workspace "Demo"
// --workspace accepts a workspace id or exact name. The normal way to do this
// is the Members dialog in the UI (workspace owners only); this script exists
// for local setup and is refused when NODE_ENV=production.
import { parseArgs } from 'node:util';
import { ObjectId } from 'mongodb';
import { loadConfig } from '../server/config.js';
import { connectDatabase } from '../server/db.js';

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
  const user = await db.users.findOne({ email: values.email.trim().toLowerCase() });
  if (!user) throw new Error(`No user with email ${values.email}. Register the account first.`);
  const query = ObjectId.isValid(values.workspace) && values.workspace.length === 24
    ? { _id: new ObjectId(values.workspace) }
    : { name: values.workspace };
  const matches = await db.workspaces.find(query).limit(2).toArray();
  if (matches.length === 0) throw new Error(`Workspace "${values.workspace}" not found.`);
  if (matches.length > 1) throw new Error(`Several workspaces are named "${values.workspace}"; pass the id instead.`);
  const ws = matches[0];
  const res = await db.memberships.updateOne(
    { workspaceId: ws._id, userId: user._id },
    { $setOnInsert: { workspaceId: ws._id, userId: user._id, role: 'editor', createdAt: new Date() } },
    { upsert: true },
  );
  console.log(res.upsertedCount ? `Added ${user.email} to "${ws.name}" as editor.` : `${user.email} is already a member of "${ws.name}".`);
} catch (err) {
  console.error(err.message);
  process.exitCode = 1;
} finally {
  await db.close();
}
