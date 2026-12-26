import { expect, test } from './fixtures.js';
import { verifyByMail } from './mail.js';

// M5-T4 to T7 in the real app (production build in CI), two browser contexts.
// Alice (owner) types text; once it is saved, Bob (viewer) finds it with the
// search panel, keyboard only, and opening the result shows that line selected.
// Alice opens a result for the file she is editing: her document and the live
// sync with Bob are untouched. A trashed file disappears from results.

const stamp = Date.now();
const alice = { name: 'Alice Search', email: `search-alice-${stamp}@example.test`, password: 'alice-password-1' };
const bob = { name: 'Bob Search', email: `search-bob-${stamp}@example.test`, password: 'bob-password-1' };
const MARK = `needle_${stamp}`;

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
const selection = (page) =>
  page.evaluate(() => {
    const { editor } = window.__syncspaceE2E;
    const s = editor.getSelection();
    const visible = editor.getVisibleRanges();
    return {
      line: s.startLineNumber,
      column: s.startColumn,
      text: editor.getModel().getValueInRange(s),
      visible: visible.some((r) => r.startLineNumber <= s.startLineNumber && s.startLineNumber <= r.endLineNumber),
    };
  });

test.describe.serial('workspace search (M5-T4 to T7)', () => {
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
    await pageA.getByLabel('New workspace name').fill(`Search E2E ${stamp}`);
    await pageA.getByRole('button', { name: 'Create workspace' }).click();
    await expect(pageA.getByTestId('role-badge')).toHaveText('Owner');
    const url = pageA.url();
    await pageA.evaluate(async (bobEmail) => {
      const ws = window.location.pathname.split('/')[2];
      const post = async (path, body) => {
        const r = await fetch(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
        if (!r.ok) throw new Error(`${path} ${r.status}`);
        return r.json();
      };
      const src = (await post(`/api/workspaces/${ws}/files`, { name: 'src', type: 'folder', parentId: null })).node;
      await post(`/api/workspaces/${ws}/files`, { name: 'find.js', type: 'file', parentId: src.id });
      await post(`/api/workspaces/${ws}/members`, { email: bobEmail, role: 'viewer' });
    }, bob.email);
    await pageA.reload();
    await expect(pageA.getByTestId('tree-folder-src')).toBeVisible();
    await pageB.goto(url);
    await expect(pageB.getByTestId('role-badge')).toHaveText('View only');
  });

  test.afterAll(async () => {
    for (const ctx of contexts) await ctx.close();
  });

  test('text Alice saves is found by Bob; keyboard only, the result opens at its line', async () => {
    await pageA.keyboard.press('Control+p');
    await pageA.keyboard.type('find.js');
    await pageA.keyboard.press('Enter');
    await expect(activeTab(pageA)).toContainText('find.js');
    await pageA.waitForFunction(() => window.__syncspaceE2E?.editor.getModel());
    await expect(pageA.getByTestId('status-indicator').first()).toHaveAttribute('data-status', 'saved');
    await pageA.evaluate(() => window.__syncspaceE2E.editor.focus());
    await pageA.keyboard.insertText(`// one\n// two\n// three\n// four\nconst ${MARK} = 42;\n// six\n`);
    await expect(pageA.getByTestId('status-indicator').first()).toHaveAttribute('data-status', 'saved');

    // Bob: Ctrl+Shift+F, type, ↓ into the results, ↓ to the match, Enter.
    await pageB.keyboard.press('Control+Shift+f');
    const box = pageB.getByRole('searchbox', { name: 'Search in files' });
    await expect(box).toBeFocused();
    await pageB.keyboard.type(MARK);
    // The index follows "Saved" within about 2 s; until then Enter searches again.
    await expect(async () => {
      await pageB.keyboard.press('Enter');
      await expect(pageB.getByTestId('search-file')).toHaveAttribute('title', 'src/find.js', { timeout: 750 });
    }).toPass({ timeout: 6000 });
    await expect(pageB.getByText('1 result in 1 file')).toBeVisible();
    await pageB.keyboard.press('ArrowDown');
    await pageB.keyboard.press('ArrowDown');
    await expect(pageB.getByTestId('search-match')).toBeFocused();
    await pageB.keyboard.press('Enter');
    await expect(activeTab(pageB)).toContainText('find.js');
    await expect.poll(() => selection(pageB)).toEqual({ line: 5, column: 7, text: MARK, visible: true });
    // Bob is a viewer: the file opened read-only.
    await expect.poll(() => pageB.evaluate(() => window.__syncspaceE2E.editor.getOption(window.__syncspaceE2E.monaco.editor.EditorOption.readOnly))).toBe(true);
  });

  test('opening a result in the file being edited keeps the document and the live sync', async () => {
    const before = await docText(pageA);
    await pageA.keyboard.press('Control+Shift+f');
    await pageA.getByRole('searchbox', { name: 'Search in files' }).fill('three');
    await pageA.getByTestId('search-match').click();
    await expect.poll(() => selection(pageA)).toMatchObject({ line: 3, text: 'three' });
    expect(await docText(pageA)).toBe(before);
    // Typing goes on, replacing the selection like any edit, and reaches Bob.
    await pageA.keyboard.insertText('THREE');
    await expect(pageA.getByTestId('status-indicator').first()).toHaveAttribute('data-status', 'saved');
    await expect.poll(() => docText(pageB)).toBe(before.replace('three', 'THREE'));
  });

  test('a trashed file is no longer found', async () => {
    await pageA.evaluate(async () => {
      const ws = window.location.pathname.split('/')[2];
      const { nodes } = await (await fetch(`/api/workspaces/${ws}/files`)).json();
      const file = nodes.find((n) => n.name === 'find.js');
      const r = await fetch(`/api/files/${file.id}`, { method: 'DELETE' });
      if (!r.ok) throw new Error(`delete ${r.status}`);
    });
    const box = pageB.getByRole('searchbox', { name: 'Search in files' });
    await pageB.getByRole('button', { name: 'Search', exact: true }).click();
    await box.fill(`${MARK} `);
    await expect(pageB.getByText(`No results for “${MARK}”.`)).toBeVisible();
  });
});
