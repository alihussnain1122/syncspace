import { expect, test } from './fixtures.js';
import { mailTo, verifyByMail } from './mail.js';

// M4-T10/T14/T15 in the real app (production build in CI): an unverified
// account sees the banner; the owner's members dialog shows the Unverified
// badge and refuses to add an unverified account with an inline explanation;
// after verifying by mail (real SMTP transport to the test sink) the same
// add succeeds.

const stamp = Date.now();
const alice = { name: 'Alice Identity', email: `identity-alice-${stamp}@example.test`, password: 'alice-password-1' };
const carol = { name: 'Carol Identity', email: `identity-carol-${stamp}@example.test`, password: 'carol-password-1' };

async function register(page, u) {
  await page.goto('/register');
  await page.getByLabel('Display name').fill(u.name);
  await page.getByLabel('Email').fill(u.email);
  await page.getByLabel('Password').fill(u.password);
  await page.getByRole('button', { name: 'Create account' }).click();
  await expect(page.getByRole('heading', { name: 'Workspaces', exact: true })).toBeVisible();
}

test('only accounts with a verified email can be added; the members dialog shows why (M4-T14)', async ({ browser }) => {
  const ctxA = await browser.newContext();
  const ctxC = await browser.newContext();
  try {
    const pageA = await ctxA.newPage();
    const pageC = await ctxC.newPage();
    await register(pageA, alice);
    await register(pageC, carol);

    // Unverified users see the banner; their own workspaces work as before.
    await expect(pageC.getByTestId('verify-email-banner')).toContainText('Verify your email to be added to new workspaces.');
    await expect(pageA.getByTestId('verify-email-banner')).toBeVisible();
    await pageA.getByLabel('New workspace name').fill('Identity E2E');
    await pageA.getByRole('button', { name: 'Create workspace' }).click();
    await expect(pageA.getByTestId('workspace-name')).toHaveText('Identity E2E');

    await pageA.getByRole('button', { name: 'Members' }).click();
    const list = pageA.getByRole('list', { name: 'Members' });
    await expect(list.getByRole('listitem').filter({ hasText: alice.name }).getByTestId('unverified-badge')).toHaveText('Unverified');
    await pageA.getByLabel('Email of an existing SyncSpace user').fill(carol.email);
    await pageA.getByRole('button', { name: 'Add', exact: true }).click();
    await expect(pageA.getByText("This account hasn't verified its email address yet. Ask them to verify it (or ask an administrator to verify it), then add them again.")).toBeVisible();
    await expect(list).not.toContainText(carol.name);
    expect(mailTo(carol.email)).toHaveLength(0);

    // Carol verifies through the mailed link.
    await verifyByMail(pageC, carol);

    await pageA.getByRole('button', { name: 'Add', exact: true }).click();
    const row = list.getByRole('listitem').filter({ hasText: carol.name });
    await expect(row).toBeVisible();
    await expect(row.getByTestId('unverified-badge')).toHaveCount(0);
    await expect(pageA.getByLabel(`Role for ${carol.name}`)).toHaveValue('editor');
  } finally {
    await ctxA.close();
    await ctxC.close();
  }
});
