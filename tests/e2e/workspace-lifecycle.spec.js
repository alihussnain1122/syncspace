import { expect, test } from './fixtures.js';
import { verifyByMail } from './mail.js';

// M4-T7 / M4-T8 in the real app (production build in CI), two browser contexts.
// Alice (owner) makes Bob (verified editor) the owner; both open tabs pick up
// their new roles without reloading. Bob deletes the workspace: Alice's open
// tab shows "Workspace deleted", the workspace leaves her list and its URL is
// unavailable. Bob restores it from "Deleted workspaces"; both get it back with
// the same file text and roles.

const stamp = Date.now();
const alice = { name: 'Alice Lifecycle', email: `life-alice-${stamp}@example.test`, password: 'alice-password-1' };
const bob = { name: 'Bob Lifecycle', email: `life-bob-${stamp}@example.test`, password: 'bob-password-1' };
const WS = `Lifecycle E2E ${stamp}`;
const FILE = 'kept.js';

function initScript() {
  window.__SYNCSPACE_E2E_HOOKS__ = true;
}

async function register(page, u) {
  await page.goto('/register');
  await page.getByLabel('Display name').fill(u.name);
  await page.getByLabel('Email').fill(u.email);
  await page.getByLabel('Password').fill(u.password);
  await page.getByRole('button', { name: 'Create account' }).click();
  await expect(page.getByRole('heading', { name: 'Workspaces', exact: true })).toBeVisible();
}

const docText = (page) => page.evaluate(() => window.__syncspaceE2E.editor.getModel()?.getValue() ?? null);
const status = (page) => page.getByTestId('status-indicator').first();
const workspaceLink = (page) => page.getByRole('link', { name: new RegExp(WS) });

async function openFile(page) {
  await page.getByTestId(`tree-file-${FILE}`).click();
  await page.waitForFunction(() => window.__syncspaceE2E?.editor.getModel());
}

test.describe.serial('ownership transfer and workspace deletion (M4-T7, T8)', () => {
  let contexts = [];
  let pageA;
  let pageB;
  let workspaceUrl;

  test.beforeAll(async ({ browser }) => {
    contexts = [await browser.newContext(), await browser.newContext()];
    for (const ctx of contexts) await ctx.addInitScript(initScript);
    [pageA, pageB] = [await contexts[0].newPage(), await contexts[1].newPage()];
    await register(pageA, alice);
    await register(pageB, bob);
    await verifyByMail(pageB, bob);

    await pageA.getByLabel('New workspace name').fill(WS);
    await pageA.getByRole('button', { name: 'Create workspace' }).click();
    await expect(pageA.getByTestId('workspace-name')).toHaveText(WS);
    workspaceUrl = pageA.url();
    await pageA.getByRole('button', { name: 'Members' }).click();
    await pageA.getByLabel('Email of an existing SyncSpace user').fill(bob.email);
    await pageA.getByRole('button', { name: 'Add', exact: true }).click();
    await expect(pageA.getByLabel(`Role for ${bob.name}`)).toHaveValue('editor');
    await pageA.getByRole('button', { name: 'Done' }).click();

    await pageA.getByRole('button', { name: 'New file' }).click();
    await pageA.getByRole('textbox', { name: 'File name' }).fill(FILE);
    await pageA.keyboard.press('Enter');
    await pageA.waitForFunction(() => window.__syncspaceE2E?.editor.getModel());
    await pageA.evaluate(() => window.__syncspaceE2E.editor.focus());
    await pageA.keyboard.insertText('kept_through_delete();');
    await expect(status(pageA)).toHaveAttribute('data-status', 'saved');

    await pageB.goto(workspaceUrl);
    await expect(pageB.getByTestId('role-badge')).toHaveText('Editor');
    await openFile(pageB);
    await expect.poll(() => docText(pageB)).toBe('kept_through_delete();');
  });

  test.afterAll(async () => {
    for (const ctx of contexts) await ctx.close();
  });

  test('Alice makes Bob the owner: both open tabs switch roles; Alice can no longer delete', async () => {
    await pageA.getByRole('button', { name: 'Members' }).click();
    await pageA.getByRole('button', { name: `Make ${bob.name} owner` }).click();
    await expect(pageA.getByRole('heading', { name: `Make ${bob.name} the owner?` })).toBeVisible();
    await pageA.getByRole('button', { name: 'Make owner', exact: true }).click();
    await expect(pageA.getByTestId('role-badge')).toHaveText('Editor');
    await expect(pageB.getByTestId('role-badge')).toHaveText('Owner');
    // Alice's dialog now shows a member's view: no owner controls.
    await expect(pageA.getByRole('button', { name: 'Delete workspace…' })).toHaveCount(0);
    await expect(pageA.getByRole('button', { name: /^Make .* owner$/ })).toHaveCount(0);
    await pageA.getByRole('button', { name: 'Done' }).click();
  });

  test('Bob deletes the workspace: Alice’s tab shows it, her list and the URL lose it; Bob restores it intact', async () => {
    await pageB.getByRole('button', { name: 'Members' }).click();
    await pageB.getByRole('button', { name: 'Delete workspace…' }).click();
    const confirm = pageB.getByRole('button', { name: 'Delete workspace', exact: true });
    await expect(confirm).toBeDisabled();
    await pageB.getByLabel(`Type "${WS}" to confirm`).fill(WS);
    await confirm.click();

    // Alice's open tab: closed with 4410, no reconnect, says what happened.
    await expect(pageA.getByRole('heading', { name: 'Workspace deleted' })).toBeVisible();
    // Bob lands on his list with the workspace under "Deleted workspaces".
    await expect(pageB.getByRole('heading', { name: 'Workspaces', exact: true })).toBeVisible();
    const deleted = pageB.getByTestId('deleted-workspace').filter({ hasText: WS });
    await expect(deleted).toContainText('Can be restored until');
    await expect(workspaceLink(pageB)).toHaveCount(0);

    await pageA.goto('/');
    await expect(pageA.getByRole('heading', { name: 'Workspaces', exact: true })).toBeVisible();
    await expect(workspaceLink(pageA)).toHaveCount(0);
    await expect(pageA.getByTestId('deleted-workspaces')).toHaveCount(0); // only the owner sees it
    await pageA.goto(workspaceUrl);
    await expect(pageA.getByRole('heading', { name: 'Workspace unavailable' })).toBeVisible();

    await deleted.getByRole('button', { name: 'Restore' }).click();
    await expect(workspaceLink(pageB)).toBeVisible();
    await expect(pageB.getByTestId('deleted-workspace')).toHaveCount(0);
    await workspaceLink(pageB).click();
    await expect(pageB.getByTestId('role-badge')).toHaveText('Owner');
    await openFile(pageB);
    await expect.poll(() => docText(pageB)).toBe('kept_through_delete();');

    await pageA.goto('/');
    await expect(workspaceLink(pageA)).toContainText('Editor');
    await workspaceLink(pageA).click();
    await expect(pageA.getByTestId('role-badge')).toHaveText('Editor');
    await openFile(pageA);
    await expect.poll(() => docText(pageA)).toBe('kept_through_delete();');
    // Editing works again after the restore, and reaches the other tab.
    await pageA.evaluate(() => {
      const { editor } = window.__syncspaceE2E;
      editor.setPosition(editor.getModel().getFullModelRange().getEndPosition());
      editor.focus();
    });
    await pageA.keyboard.insertText('\nafter_restore();');
    await expect(status(pageA)).toHaveAttribute('data-status', 'saved');
    await expect.poll(() => docText(pageB)).toBe('kept_through_delete();\nafter_restore();');
  });
});
