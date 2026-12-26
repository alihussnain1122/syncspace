import { expect, test } from './fixtures.js';
import { verifyByMail } from './mail.js';

// M5-T1 to T3 in the real app (production build in CI), two browser contexts.
// Alice opens a nested file with quick open using only the keyboard, then moves
// it with the command palette and the move dialog, again keyboard only. Bob,
// who has the file open, sees the tree change live and keeps editing it.

const stamp = Date.now();
const alice = { name: 'Alice Nav', email: `nav-alice-${stamp}@example.test`, password: 'alice-password-1' };
const bob = { name: 'Bob Nav', email: `nav-bob-${stamp}@example.test`, password: 'bob-password-1' };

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
const activeTab = (page) => page.locator('[role="tab"][aria-selected="true"]');

test.describe.serial('quick open, command palette and move (M5-T1, T2, T3)', () => {
  let contexts = [];
  let pageA;
  let pageB;

  test.beforeAll(async ({ browser }) => {
    contexts = [await browser.newContext(), await browser.newContext()];
    for (const ctx of contexts) await ctx.addInitScript(initScript);
    [pageA, pageB] = [await contexts[0].newPage(), await contexts[1].newPage()];
    await register(pageA, alice);
    await register(pageB, bob);
    await verifyByMail(pageB, bob);
    await pageA.getByLabel('New workspace name').fill(`Nav E2E ${stamp}`);
    await pageA.getByRole('button', { name: 'Create workspace' }).click();
    await expect(pageA.getByTestId('role-badge')).toHaveText('Owner');
    const url = pageA.url();
    // Setup through the API (the same calls the Explorer makes): lib/, lib/deep/, lib/deep/target.js, archive/.
    await pageA.evaluate(async (bobEmail) => {
      const ws = window.location.pathname.split('/')[2];
      const post = async (path, body) => {
        const r = await fetch(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
        if (!r.ok) throw new Error(`${path} ${r.status}`);
        return r.json();
      };
      const lib = (await post(`/api/workspaces/${ws}/files`, { name: 'lib', type: 'folder', parentId: null })).node;
      const deep = (await post(`/api/workspaces/${ws}/files`, { name: 'deep', type: 'folder', parentId: lib.id })).node;
      await post(`/api/workspaces/${ws}/files`, { name: 'target.js', type: 'file', parentId: deep.id });
      await post(`/api/workspaces/${ws}/files`, { name: 'archive', type: 'folder', parentId: null });
      await post(`/api/workspaces/${ws}/members`, { email: bobEmail });
    }, bob.email);
    await pageA.reload();
    await expect(pageA.getByTestId('tree-folder-lib')).toBeVisible();
    await pageB.goto(url);
    await expect(pageB.getByTestId('role-badge')).toHaveText('Editor');
  });

  test.afterAll(async () => {
    for (const ctx of contexts) await ctx.close();
  });

  test('keyboard only: Ctrl+P, type, Enter opens the nested file', async () => {
    await pageA.keyboard.press('Control+p');
    const input = pageA.getByRole('combobox', { name: 'Go to file' });
    await expect(input).toBeFocused();
    await pageA.keyboard.type('targ');
    await expect(pageA.getByTestId('picker-option').first()).toHaveText('lib/deep/target.js');
    await pageA.keyboard.press('Enter');
    await expect(pageA.getByTestId('picker')).toHaveCount(0);
    await expect(activeTab(pageA)).toContainText('target.js');
    await pageA.waitForFunction(() => window.__syncspaceE2E?.editor.getModel());
    await expect(pageA.getByTestId('status-indicator').first()).toHaveAttribute('data-status', 'saved');
    await pageA.evaluate(() => window.__syncspaceE2E.editor.focus());
    await pageA.keyboard.type('moved_later();');
    await expect(pageA.getByTestId('status-indicator').first()).toHaveAttribute('data-status', 'saved');

    // Bob opens the same file the same way.
    await pageB.keyboard.press('Control+p');
    await pageB.keyboard.type('target');
    await pageB.keyboard.press('Enter');
    await pageB.waitForFunction(() => window.__syncspaceE2E?.editor.getModel());
    await expect.poll(() => docText(pageB)).toBe('moved_later();');
  });

  test('keyboard only: the palette moves the open file; Bob’s tree updates live and the file keeps syncing', async () => {
    // Bob sees the file at lib/deep/ before the move.
    await expect(pageB.getByTestId('tree-file-target.js')).toHaveAttribute('title', 'lib/deep/target.js');

    // The editor has focus: Monaco's binding opens the palette.
    await expect.poll(() => pageA.evaluate(() => window.__syncspaceE2E.editor.hasTextFocus())).toBe(true);
    await pageA.keyboard.press('Control+Shift+p');
    await expect(pageA.getByRole('combobox', { name: 'Command palette' })).toBeFocused();
    await pageA.keyboard.type('move the open');
    await pageA.keyboard.press('Enter');
    const move = pageA.getByRole('combobox', { name: 'Move "target.js" to…' });
    await expect(move).toBeFocused();
    await pageA.keyboard.type('archive');
    await expect(pageA.getByTestId('picker-option').first()).toHaveText('archive');
    await pageA.keyboard.press('Enter');
    await expect(pageA.getByTestId('picker')).toHaveCount(0);

    // Alice: the tab stays open; the file is now under archive/.
    await expect(activeTab(pageA)).toContainText('target.js');
    await expect(pageA.getByTestId('tree-file-target.js')).toHaveAttribute('title', 'archive/target.js');
    // Bob, without reloading: the Explorer shows the new place.
    await expect(pageB.getByTestId('tree-file-target.js')).toHaveAttribute('title', 'archive/target.js');

    // Editing continues for both after the move.
    await pageA.evaluate(() => {
      const { editor } = window.__syncspaceE2E;
      editor.setPosition(editor.getModel().getFullModelRange().getEndPosition());
      editor.focus();
    });
    await pageA.keyboard.insertText('\nafter_move();');
    await expect(pageA.getByTestId('status-indicator').first()).toHaveAttribute('data-status', 'saved');
    await expect.poll(() => docText(pageB)).toBe('moved_later();\nafter_move();');
  });
});
