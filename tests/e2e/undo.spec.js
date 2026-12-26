import { expect, test } from './fixtures.js';
import { verifyByMail } from './mail.js';

// M3-T4 / M3-T6: collaboration-aware undo in the real app (production build in
// CI), two independent browser contexts. For every document undo/redo entry
// point from the M3-T1 inventory: Alice edits, Bob edits, Alice undoes and
// redoes; Bob's text survives in both editors, the editors converge, and
// Monaco's own history is never used (no content change ever has Monaco's
// isUndoing/isRedoing flag).
//
// The editor is reached through the E2E hook (src/lib/monaco/e2eHook.js),
// enabled by an init script; everything used through it is public Monaco API.

const stamp = Date.now();
const alice = { name: 'Alice Undo', email: `undo-alice-${stamp}@example.test`, password: 'alice-password-1' };
const bob = { name: 'Bob Undo', email: `undo-bob-${stamp}@example.test`, password: 'bob-password-1' };
const MAC_UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36';
const FILE = 'undo.js';

/** Runs in every page before the app: enables the hook and counts Monaco-history changes. */
function initScript() {
  window.__SYNCSPACE_E2E_HOOKS__ = true;
  window.__nativeHistoryChanges = 0;
  const watched = new WeakSet();
  const watch = (model) => {
    if (watched.has(model)) return;
    watched.add(model);
    model.onDidChangeContent((e) => {
      if (e.isUndoing || e.isRedoing) window.__nativeHistoryChanges += 1;
    });
  };
  const timer = setInterval(() => {
    const hook = window.__syncspaceE2E;
    if (!hook) return;
    hook.monaco.editor.getModels().forEach(watch);
    hook.monaco.editor.onDidCreateModel(watch);
    clearInterval(timer);
  }, 20);
}

async function register(page, u) {
  await page.goto('/register');
  await page.getByLabel('Display name').fill(u.name);
  await page.getByLabel('Email').fill(u.email);
  await page.getByLabel('Password').fill(u.password);
  await page.getByRole('button', { name: 'Create account' }).click();
  await expect(page.getByRole('heading', { name: 'Workspaces', exact: true })).toBeVisible();
}

async function signIn(page, u) {
  await page.goto('/login');
  await page.getByLabel('Email').fill(u.email);
  await page.getByLabel('Password').fill(u.password);
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Workspaces', exact: true })).toBeVisible();
}

async function openFromTree(page, name) {
  await page.getByTestId(`tree-file-${name}`).click();
  await expect(page.getByRole('tab', { name: new RegExp(name.replace('.', '\\.')) })).toBeVisible();
  await expect(page.getByTestId('status-indicator').first()).toHaveAttribute('data-status', 'saved');
  await page.waitForFunction(() => window.__syncspaceE2E?.editor.getModel());
}

/** The Monaco model's text: exactly what this user's editor shows. */
const docText = (page) => page.evaluate(() => window.__syncspaceE2E.editor.getModel()?.getValue() ?? null);
const nativeHistoryChanges = (page) => page.evaluate(() => window.__nativeHistoryChanges);

/** Focuses the editor's text area with the caret at the end of the document. */
async function focusEnd(page) {
  await page.evaluate(() => {
    const { editor } = window.__syncspaceE2E;
    editor.setPosition(editor.getModel().getFullModelRange().getEndPosition());
    editor.focus();
  });
  await expect.poll(() => page.evaluate(() => window.__syncspaceE2E.editor.hasTextFocus())).toBe(true);
}

/** One edit, one input event (like a paste or an IME commit), so it is one undo step. */
async function append(page, text) {
  await focusEnd(page);
  await page.keyboard.insertText(text);
}

const keys = (combo) => (page) => page.keyboard.press(combo);
const trigger = (id) => (page) => page.evaluate((cmd) => window.__syncspaceE2E.editor.trigger('keyboard', cmd, null), id);
const historyInput = (inputType) => async (page) => {
  const prevented = await page.evaluate((type) => {
    const ev = new InputEvent('beforeinput', { inputType: type, bubbles: true, cancelable: true });
    document.activeElement.dispatchEvent(ev);
    return ev.defaultPrevented;
  }, inputType);
  expect(prevented, `${inputType} is cancelled so the browser does nothing itself`).toBe(true);
};

const ENTRY_POINTS = [
  { name: 'Ctrl+Z, then Ctrl+Shift+Z', undo: keys('Control+z'), redo: keys('Control+Shift+z') },
  { name: 'Ctrl+Z, then Ctrl+Y', undo: keys('Control+z'), redo: keys('Control+y') },
  { name: 'editor.trigger undo/redo', undo: trigger('undo'), redo: trigger('redo') },
  { name: 'native beforeinput historyUndo/historyRedo', undo: historyInput('historyUndo'), redo: historyInput('historyRedo') },
  { name: 'Cmd+Z, then Cmd+Shift+Z (macOS)', mac: true, undo: keys('Meta+z'), redo: keys('Meta+Shift+z') },
];

test.describe.serial('collaboration-aware undo (M3-T4, M3-T6)', () => {
  let contexts = [];
  let pageA;
  let pageB;
  let pageMac;
  let workspaceUrl;

  const users = () => [pageA, pageB, pageMac].filter(Boolean);

  /** Waits until Alice's and Bob's editors show the same text satisfying `check`. */
  async function converge(check, message) {
    await expect
      .poll(async () => {
        const [a, b] = await Promise.all([docText(pageA), docText(pageB)]);
        return a === b && check(a);
      }, { message })
      .toBe(true);
  }

  async function expectNoNativeHistory() {
    for (const page of users()) expect(await nativeHistoryChanges(page), "Monaco's own undo/redo ran").toBe(0);
  }

  test.beforeAll(async ({ browser }) => {
    const ctxA = await browser.newContext();
    const ctxB = await browser.newContext();
    const ctxMac = await browser.newContext({ userAgent: MAC_UA });
    contexts = [ctxA, ctxB, ctxMac];
    for (const ctx of contexts) await ctx.addInitScript(initScript);
    pageA = await ctxA.newPage();
    pageB = await ctxB.newPage();

    await register(pageA, alice);
    await register(pageB, bob);
    // M4-T16 setup: only accounts with a verified email can be added (Q13).
    await verifyByMail(pageB, bob);
    await pageA.getByLabel('New workspace name').fill('Undo E2E');
    await pageA.getByRole('button', { name: 'Create workspace' }).click();
    await expect(pageA.getByTestId('workspace-name')).toHaveText('Undo E2E');
    workspaceUrl = pageA.url();
    await pageA.getByRole('button', { name: 'Members' }).click();
    await pageA.getByLabel('Email of an existing SyncSpace user').fill(bob.email);
    await pageA.getByRole('button', { name: 'Add', exact: true }).click();
    await expect(pageA.getByRole('list', { name: 'Members' })).toContainText(bob.name);
    await pageA.getByRole('button', { name: 'Done' }).click();

    await pageA.getByRole('button', { name: 'New file' }).click();
    await pageA.getByRole('textbox', { name: 'File name' }).fill(FILE);
    await pageA.keyboard.press('Enter');
    await expect(pageA.getByRole('tab', { name: /undo\.js/ })).toBeVisible();
    await expect(pageA.getByTestId('status-indicator').first()).toHaveAttribute('data-status', 'saved');
    await pageA.waitForFunction(() => window.__syncspaceE2E?.editor.getModel());

    await pageB.goto(workspaceUrl);
    await openFromTree(pageB, FILE);
    await append(pageA, 'start();');
    await converge((t) => t === 'start();', 'both editors load the file');
  });

  test.afterAll(async () => {
    for (const ctx of contexts) await ctx.close();
  });

  for (const [i, ep] of ENTRY_POINTS.entries()) {
    test(`entry point: ${ep.name}`, async () => {
      if (ep.mac && !pageMac) {
        // Alice again, in a second browser with a macOS user agent (Monaco then binds Cmd).
        pageMac = await contexts[2].newPage();
        await signIn(pageMac, alice);
        await pageMac.goto(workspaceUrl);
        await openFromTree(pageMac, FILE);
      }
      const local = ep.mac ? pageMac : pageA;
      const mine = `alice${i}();`;
      const bobs = `bob${i}();`;

      await append(local, `\n${mine}`);
      await converge((t) => t.includes(mine), 'Alice’s edit reaches Bob');
      await append(pageB, `\n${bobs}`);
      await converge((t) => t.includes(mine) && t.includes(bobs), 'Bob’s edit reaches Alice');
      if (ep.mac) await expect.poll(() => docText(local)).toBe(await docText(pageB));

      await focusEnd(local);
      await ep.undo(local);
      await converge((t) => !t.includes(mine) && t.includes(bobs), 'undo removes only Alice’s edit, in both editors');
      if (ep.mac) await expect.poll(() => docText(local)).toBe(await docText(pageB));

      await ep.redo(local);
      await converge((t) => t.includes(mine) && t.includes(bobs), 'redo brings Alice’s edit back, in both editors');
      await expectNoNativeHistory();
    });
  }

  test('browser editing commands (document.execCommand undo/redo, as sent by the macOS Edit menu) do not change the document', async () => {
    await append(pageA, '\nexec();');
    await converge((t) => t.includes('exec();'), 'edit synced');
    const before = await docText(pageA);
    await focusEnd(pageA);
    await pageA.evaluate(() => {
      document.execCommand('undo');
      document.execCommand('redo');
    });
    await pageA.waitForTimeout(300);
    await converge((t) => t === before, 'document unchanged');
    await expectNoNativeHistory();
  });

  test('Ctrl+Z in the find box undoes the find text only', async () => {
    const before = await docText(pageA);
    await focusEnd(pageA);
    await pageA.keyboard.press('Control+f');
    const find = pageA.locator('.find-widget textarea').first();
    await expect(find).toBeFocused();
    await pageA.keyboard.type('zzz');
    await expect(find).toHaveValue('zzz');
    expect(await pageA.evaluate(() => window.__syncspaceE2E.editor.hasTextFocus())).toBe(false);
    await pageA.keyboard.press('Control+z');
    await expect(find).not.toHaveValue('zzz');
    await pageA.keyboard.press('Escape');
    await converge((t) => t === before, 'document unchanged');
    await expectNoNativeHistory();
  });

  test('the command palette offers no text undo, and Ctrl+Z in its input undoes the input only', async () => {
    const before = await docText(pageA);
    await focusEnd(pageA);
    await pageA.keyboard.press('F1');
    const input = pageA.locator('.quick-input-widget input').first();
    await expect(input).toBeFocused();
    await pageA.keyboard.type('undo');
    await expect(input).toHaveValue('>undo');
    const rows = pageA.locator('.quick-input-widget .monaco-list-row');
    await expect(rows.first()).toBeVisible();
    const labels = await rows.evaluateAll((els) => els.map((el) => el.getAttribute('aria-label') || el.textContent));
    expect(labels.some((l) => /^(Undo|Redo)\b/.test(l.trim()))).toBe(false);
    await pageA.keyboard.press('Control+z');
    await expect(input).not.toHaveValue('>undo');
    await pageA.keyboard.press('Escape');
    await converge((t) => t === before, 'document unchanged');
    await expectNoNativeHistory();
  });

  test('history survives switching tabs', async () => {
    await append(pageA, '\nbeforeSwitch();');
    await converge((t) => t.includes('beforeSwitch();'), 'edit synced');
    await append(pageB, '\nbobSwitch();');
    await converge((t) => t.includes('bobSwitch();'), 'Bob synced');

    await pageA.getByTestId('tree-file-README.md').click();
    await expect(pageA.getByRole('tab', { name: /README\.md/, selected: true })).toBeVisible();
    await pageA.waitForFunction(() => window.__syncspaceE2E.editor.getModel()?.getValue().includes('SyncSpace'));
    await pageA.getByRole('tab', { name: /undo\.js/ }).click();
    await pageA.waitForFunction(() => window.__syncspaceE2E.editor.getModel()?.getValue().includes('beforeSwitch'));

    await focusEnd(pageA);
    await pageA.keyboard.press('Control+z');
    await converge((t) => !t.includes('beforeSwitch();') && t.includes('bobSwitch();'), 'undo after switching back');
    await pageA.keyboard.press('Control+Shift+z');
    await converge((t) => t.includes('beforeSwitch();') && t.includes('bobSwitch();'), 'redo after switching back');
    await expectNoNativeHistory();
  });

  test('closing and reopening a tab starts with empty history; everyone’s text stays', async () => {
    await append(pageA, '\nbeforeClose();');
    await converge((t) => t.includes('beforeClose();'), 'edit synced');
    const before = await docText(pageB);

    await pageA.getByRole('button', { name: `Close ${FILE}` }).click();
    await expect(pageA.getByRole('tab', { name: /undo\.js/ })).toHaveCount(0);
    await openFromTree(pageA, FILE);
    await expect.poll(() => docText(pageA)).toBe(before);

    await focusEnd(pageA);
    await pageA.keyboard.press('Control+z');
    await trigger('undo')(pageA);
    await historyInput('historyUndo')(pageA);
    await pageA.waitForTimeout(300);
    await converge((t) => t === before, 'nothing to undo after reopening');
    await expectNoNativeHistory();
  });

  test('read-only (file too large): no entry point changes the document', async () => {
    await pageA.getByRole('button', { name: 'New file' }).click();
    await pageA.getByRole('textbox', { name: 'File name' }).fill('big.txt');
    await pageA.keyboard.press('Enter');
    await expect(pageA.getByRole('tab', { name: /big\.txt/ })).toBeVisible();
    await expect(pageA.getByTestId('status-indicator').first()).toHaveAttribute('data-status', 'saved');
    await pageA.waitForFunction(() => window.__syncspaceE2E?.editor.getModel()?.uri.path.length > 0);

    // One local edit past the 1,000,000-character limit: the server refuses it
    // and the tab becomes read-only, keeping the text on screen.
    await focusEnd(pageA);
    await pageA.evaluate(() => {
      const { editor } = window.__syncspaceE2E;
      const line = `${'x'.repeat(99)}\n`;
      editor.executeEdits('e2e', [{ range: editor.getModel().getFullModelRange(), text: line.repeat(10_001) }]);
    });
    await expect(pageA.locator('[data-testid="frozen-panel"][data-reason="too-large"]')).toBeVisible();
    const length = await pageA.evaluate(() => window.__syncspaceE2E.editor.getModel().getValueLength());
    expect(length).toBeGreaterThan(1_000_000);

    await focusEnd(pageA);
    for (const run of [keys('Control+z'), keys('Control+y'), keys('Control+Shift+z'), trigger('undo'), trigger('redo'), historyInput('historyUndo'), historyInput('historyRedo')]) {
      await run(pageA);
    }
    await pageA.waitForTimeout(300);
    expect(await pageA.evaluate(() => window.__syncspaceE2E.editor.getModel().getValueLength())).toBe(length);

    // The refused edit never reached Bob.
    await openFromTree(pageB, 'big.txt');
    expect(await docText(pageB)).toBe('');
    await expectNoNativeHistory();
  });
});
