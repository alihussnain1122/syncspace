import { readFileSync } from 'node:fs';
import { connectDatabase } from '../../server/db.js';
import { hashPassword } from '../../server/lib/passwords.js';
import { verifyEmailByOperator } from '../../server/services/verification.js';
import { expect, test } from './fixtures.js';
import { CLOSED_MAIL_DIR, linkIn, mailTo } from './mail.js';

// M4-T5/T6/T9 in the real app (production build): on a server with public
// registration CLOSED, an owner invites a new person by email; the invitee
// opens the link, registers with the invited address, verifies it by mail,
// accepts, and lands in the workspace. Runs against the second E2E instance
// (playwright.config.js), which exists only with E2E_PROD=1.

const PROD = process.env.E2E_PROD === '1';
const PORT = process.env.E2E_PORT || '3100';
const CLOSED = `http://localhost:${process.env.E2E_CLOSED_PORT || String(Number(PORT) + 1)}`;
const stamp = Date.now();
const olive = { name: 'Olive Owner', email: `inv-olive-${stamp}@example.test`, password: 'olive-password-1' };
const ivan = { name: 'Ivan Invitee', email: `inv-ivan-${stamp}@example.test`, password: 'ivan-password-1' };
const mail = (address) => mailTo(address, CLOSED_MAIL_DIR);

/**
 * With registration closed, the owner's account is created by the operator,
 * not through the UI: inserted directly and verified with the same service
 * scripts/verify-email.js uses.
 */
async function seedOwner() {
  const info = JSON.parse(readFileSync('node_modules/.cache/e2e-closed/mongo.json', 'utf8'));
  let uri = info.uri;
  if (!uri) {
    const u = new URL(process.env.E2E_MONGODB_URI);
    u.pathname = `/${info.dbName}`;
    uri = u.toString();
  }
  const quiet = { info() {}, warn() {}, error() {}, log() {} };
  const db = await connectDatabase(uri, { logger: quiet, requireReplicaSet: true });
  try {
    await db.users.insertOne({ email: olive.email, name: olive.name, passwordHash: await hashPassword(olive.password), createdAt: new Date() });
    await verifyEmailByOperator(db, { email: olive.email, reason: 'E2E setup: owner account created by the operator', operator: 'e2e' }, { logger: quiet });
  } finally {
    await db.close();
  }
}

test.describe.serial('invitations with registration closed (M4-T5, T6, T9)', () => {
  test.skip(!PROD, 'The registration-closed server runs only in the production E2E (E2E_PROD=1).');

  test('invite → register while registration is closed → verify email → accept → join', async ({ browser }) => {
    await seedOwner();
    const ownerCtx = await browser.newContext({ baseURL: CLOSED });
    const inviteeCtx = await browser.newContext({ baseURL: CLOSED });
    try {
      const owner = await ownerCtx.newPage();
      const invitee = await inviteeCtx.newPage();

      // Registration is closed to everyone without an invitation.
      await invitee.goto('/register');
      await expect(invitee.getByTestId('registration-disabled')).toBeVisible();
      await expect(invitee.getByRole('button', { name: 'Create account' })).toHaveCount(0);

      // The owner signs in, creates a workspace, and invites Ivan by email.
      await owner.goto('/login');
      await owner.getByLabel('Email').fill(olive.email);
      await owner.getByLabel('Password').fill(olive.password);
      await owner.getByRole('button', { name: 'Sign in' }).click();
      await expect(owner.getByRole('heading', { name: 'Workspaces', exact: true })).toBeVisible();
      await owner.getByLabel('New workspace name').fill('Invite E2E');
      await owner.getByRole('button', { name: 'Create workspace' }).click();
      await expect(owner.getByTestId('workspace-name')).toHaveText('Invite E2E');
      await owner.getByRole('button', { name: 'Members' }).click();

      // Adding him directly fails (no account yet) and offers an invitation instead.
      await owner.getByLabel('Email of an existing SyncSpace user').fill(ivan.email);
      await owner.getByRole('button', { name: 'Add', exact: true }).click();
      await owner.getByRole('button', { name: `Invite ${ivan.email} by email instead` }).click();
      await expect(owner.getByLabel('Email address to invite')).toHaveValue(ivan.email);
      await owner.getByLabel('Role for the invitation').selectOption('viewer');
      await expect(owner.getByRole('radio', { name: 'Send it by email' })).toBeChecked();
      await owner.getByRole('button', { name: 'Send invitation' }).click();
      await expect(owner.getByTestId('invite-created')).toContainText(`Invitation emailed to ${ivan.email}`);
      await expect(owner.getByTestId('invite-link')).toHaveCount(0);
      const row = owner.getByTestId('invitation-row').filter({ hasText: ivan.email });
      await expect(row.getByTestId('invitation-status')).toHaveText('Pending');

      await expect.poll(() => mail(ivan.email).length).toBe(1);
      const invitation = mail(ivan.email)[0];
      expect(invitation.subject).toBe('Olive Owner invited you to "Invite E2E" on SyncSpace');
      const inviteLink = linkIn(invitation);
      expect(inviteLink).toMatch(new RegExp(`^${CLOSED}/invite#token=[A-Za-z0-9_-]{43}$`));

      // Ivan opens it: a preview with a masked address; the token leaves the address bar.
      await invitee.goto(inviteLink);
      await expect(invitee.getByRole('heading', { name: "You're invited to Invite E2E" })).toBeVisible();
      await expect(invitee.getByTestId('invite-email')).toHaveText('i•••@example.test');
      expect(invitee.url()).toBe(`${CLOSED}/invite`);

      // He registers with the invited address although registration is closed.
      await invitee.getByRole('link', { name: 'Create an account' }).click();
      await expect(invitee.getByTestId('invite-registration')).toBeVisible();
      await invitee.getByLabel('Display name').fill(ivan.name);
      await invitee.getByLabel('Email').fill(ivan.email);
      await invitee.getByLabel('Password').fill(ivan.password);
      await invitee.getByRole('button', { name: 'Create account' }).click();

      // Back on the invitation: he must verify first; the link did not verify him.
      await expect(invitee).toHaveURL(`${CLOSED}/invite`);
      await expect(invitee.getByTestId('invite-verify')).toContainText('Verify your email address to accept this invitation.');
      await expect(invitee.getByRole('button', { name: 'Accept invitation' })).toHaveCount(0);
      await invitee.getByRole('button', { name: 'Send verification email' }).click();
      await expect(invitee.getByText(`We sent a link to ${ivan.email}`)).toBeVisible();
      await expect.poll(() => mail(ivan.email).length).toBe(2);
      const verification = mail(ivan.email)[1];
      expect(verification.subject).toBe('Verify your email address for SyncSpace');
      await invitee.goto(linkIn(verification));
      await expect(invitee.getByRole('heading', { name: 'Email address verified' })).toBeVisible();
      await invitee.getByRole('link', { name: 'Continue to your invitation' }).click();

      // Accept, and land in the workspace as a viewer.
      await invitee.getByRole('button', { name: 'Accept invitation' }).click();
      await expect(invitee).toHaveURL(/\/w\/[0-9a-f]{24}$/);
      await expect(invitee.getByTestId('workspace-name')).toHaveText('Invite E2E');
      await expect(invitee.getByTestId('role-badge')).toHaveAttribute('data-role', 'viewer');
      await expect(invitee.getByTestId('role-badge')).toHaveText('View only');

      // The owner sees him as a member and the invitation as accepted.
      await owner.reload();
      await owner.getByRole('button', { name: 'Members' }).click();
      await expect(owner.getByRole('list', { name: 'Members' })).toContainText(ivan.name);
      await expect(owner.getByTestId('invitation-row').filter({ hasText: ivan.email }).getByTestId('invitation-status')).toHaveText('Accepted');

      // The link was single-use.
      await invitee.goto(inviteLink);
      await expect(invitee.getByRole('heading', { name: "This invitation can't be used" })).toBeVisible();
      await expect(invitee.getByText('This invitation is invalid or has expired.')).toBeVisible();
    } finally {
      await ownerCtx.close();
      await inviteeCtx.close();
    }
  });
});
