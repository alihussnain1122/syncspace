import { expect, test } from './fixtures.js';
import { verifyByMail } from './mail.js';

// Two independent browser contexts (separate cookie jars) = two users.
// Covers: registration, workspace creation, inviting a member, file creation,
// real-time edits both ways, remote named cursors, presence, persistence
// across reload, and rejection of a non-member.

const stamp = Date.now();
const alice = { name: 'Alice E2E', email: `alice-${stamp}@example.test`, password: 'alice-password-1' };
const bob = { name: 'Bob E2E', email: `bob-${stamp}@example.test`, password: 'bob-password-1' };
const mallory = { name: 'Mallory E2E', email: `mallory-${stamp}@example.test`, password: 'mallory-password-1' };

async function register(page, u) {
  await page.goto('/register');
  await page.getByLabel('Display name').fill(u.name);
  await page.getByLabel('Email').fill(u.email);
  await page.getByLabel('Password').fill(u.password);
  await page.getByRole('button', { name: 'Create account' }).click();
  await expect(page.getByRole('heading', { name: 'Workspaces', exact: true })).toBeVisible();
}

// The document text as rendered: every visible line in on-screen order, joined
// with "\n". Uses each line's textContent rather than the container's
// innerText, which drops empty lines and breaks lines at the other user's
// remote-cursor decoration, so identical documents could read differently.
function editorText(page) {
  return page.locator('.monaco-editor .view-lines').evaluate((el) =>
    [...el.querySelectorAll(':scope > .view-line')]
      .sort((x, y) => parseFloat(x.style.top) - parseFloat(y.style.top))
      .map((line) => line.textContent.replace(/\u00a0/g, ' '))
      .join('\n'),
  );
}

async function typeInEditor(page, text) {
  await page.locator('.monaco-editor .view-lines').click();
  await page.keyboard.press('Control+End');
  await page.keyboard.type(text, { delay: 15 });
}

test('two users collaborate on the same file in real time', async ({ browser }) => {
  const ctxA = await browser.newContext();
  const ctxB = await browser.newContext();
  const ctxM = await browser.newContext();
  const pageA = await ctxA.newPage();
  const pageB = await ctxB.newPage();
  const pageM = await ctxM.newPage();

  await register(pageA, alice);
  await register(pageB, bob);
  // M4-T16 setup: only accounts with a verified email can be added (Q13).
  await verifyByMail(pageB, bob);
  await register(pageM, mallory);

  // Alice creates a workspace and lands in the IDE with README open.
  await pageA.getByLabel('New workspace name').fill('E2E Demo');
  await pageA.getByRole('button', { name: 'Create workspace' }).click();
  await expect(pageA.getByTestId('workspace-name')).toHaveText('E2E Demo');
  await expect(pageA.getByRole('tab', { name: /README.md/ })).toBeVisible();
  await expect(pageA.locator('.monaco-editor')).toBeVisible();
  await expect.poll(() => editorText(pageA)).toContain('Welcome to SyncSpace');
  const workspaceUrl = pageA.url();

  // Alice adds Bob as a member.
  await pageA.getByRole('button', { name: 'Members' }).click();
  await pageA.getByLabel('Email of an existing SyncSpace user').fill(bob.email);
  await pageA.getByRole('button', { name: 'Add', exact: true }).click();
  await expect(pageA.getByRole('list', { name: 'Members' })).toContainText(bob.name);
  await pageA.getByRole('button', { name: 'Done' }).click();

  // Alice creates a file.
  await pageA.getByRole('button', { name: 'New file' }).click();
  await pageA.getByRole('textbox', { name: 'File name' }).fill('collab.js');
  await pageA.keyboard.press('Enter');
  await expect(pageA.getByRole('tab', { name: /collab.js/ })).toBeVisible();
  await expect(pageA.getByTestId('status-indicator').first()).toHaveAttribute('data-status', 'saved');

  // Scenario A: Alice types, Bob opens the file and sees it.
  await typeInEditor(pageA, 'const fromAlice = 1;');
  await pageB.goto(workspaceUrl);
  await expect(pageB.getByTestId('workspace-name')).toHaveText('E2E Demo');
  await pageB.getByTestId('tree-file-collab.js').click();
  await expect(pageB.getByRole('tab', { name: /collab.js/ })).toBeVisible();
  await expect.poll(() => editorText(pageB)).toContain('const fromAlice = 1;');

  // Scenario B: Bob types, Alice sees it without refreshing.
  await typeInEditor(pageB, '\nconst fromBob = 2;');
  await expect.poll(() => editorText(pageA)).toContain('const fromBob = 2;');

  // Scenario C/D: both type at the same time.
  await Promise.all([typeInEditor(pageA, '\n// alice-concurrent'), typeInEditor(pageB, '\n// bob-concurrent')]);
  await expect.poll(async () => {
    const [a, b] = await Promise.all([editorText(pageA), editorText(pageB)]);
    return a === b && a.includes('alice-concurrent') && a.includes('bob-concurrent');
  }).toBe(true);

  // Named, colored remote cursor for Bob is visible in Alice's editor.
  await pageB.locator('.monaco-editor .view-lines').click();
  const remoteHead = pageA.locator('.yRemoteSelectionHead').first();
  await expect(remoteHead).toBeAttached();
  await expect
    .poll(() => remoteHead.evaluate((el) => getComputedStyle(el, '::after').content))
    .toContain(bob.name);

  // Presence: both users appear in each other's top bar and status bar.
  await expect(pageA.getByTestId('presence')).toHaveAttribute('aria-label', new RegExp(bob.name));
  await expect(pageB.getByTestId('presence')).toHaveAttribute('aria-label', new RegExp(alice.name));
  await expect(pageA.getByTestId('file-peers')).toContainText(bob.name);

  // Saved only after the server confirms persistence; reload restores content.
  await expect(pageA.getByTestId('status-indicator').first()).toHaveAttribute('data-status', 'saved');
  const finalText = await editorText(pageA);
  await pageB.reload();
  await expect(pageB.getByRole('tab', { name: /collab.js/ })).toBeVisible();
  await expect.poll(() => editorText(pageB)).toBe(finalText);

  // Bob leaves: his presence disappears for Alice.
  await pageB.close();
  await expect(pageA.getByTestId('file-peers')).toHaveText('Only you in this file');

  // Scenario F: a non-member cannot open the workspace.
  await pageM.goto(workspaceUrl);
  await expect(pageM.getByText('Workspace unavailable')).toBeVisible();
  await expect(pageM.locator('.monaco-editor')).toHaveCount(0);

  await ctxA.close();
  await ctxB.close();
  await ctxM.close();
});
