import { readFileSync } from 'node:fs';
import { MongoClient, ObjectId } from 'mongodb';
import * as Y from 'yjs';
import { expect, test } from './fixtures.js';
import { verifyByMail } from './mail.js';

// M4-T4 / T9 in the real app (production build in CI), two browser contexts.
// Alice (owner) downgrades Bob (editor) to viewer while Bob has edits the
// server never received. Bob's tab freezes them: kept on screen, read-only,
// never merged with Alice's later edits, never shown as Saved, never stored.
// Copy puts exactly Bob's local text on the clipboard; Discard reloads the
// server's text, and Bob continues as a viewer who cannot type or undo.
//
// "Never received" is produced by Bob's own network: his file socket goes
// through page.routeWebSocket, which can hold back what his browser sends.

const stamp = Date.now();
const alice = { name: 'Alice Roles', email: `roles-alice-${stamp}@example.test`, password: 'alice-password-1' };
const bob = { name: 'Bob Roles', email: `roles-bob-${stamp}@example.test`, password: 'bob-password-1' };
const FILE = 'roles.js';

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

async function focusEnd(page) {
  await page.evaluate(() => {
    const { editor } = window.__syncspaceE2E;
    editor.setPosition(editor.getModel().getFullModelRange().getEndPosition());
    editor.focus();
  });
  await expect.poll(() => page.evaluate(() => window.__syncspaceE2E.editor.hasTextFocus())).toBe(true);
}

async function append(page, text) {
  await focusEnd(page);
  await page.keyboard.insertText(text);
}

/** Every way to change a read-only document from the keyboard: typing, deleting, pasting, undo, redo. */
async function tryToEdit(page) {
  await focusEnd(page);
  await page.keyboard.type('typed-by-viewer');
  await page.keyboard.insertText('inserted-by-viewer');
  await page.keyboard.press('Backspace');
  for (const combo of ['Control+z', 'Control+y', 'Control+Shift+z']) await page.keyboard.press(combo);
  await page.evaluate(() => {
    const { editor } = window.__syncspaceE2E;
    editor.trigger('keyboard', 'undo', null);
    editor.trigger('keyboard', 'redo', null);
  });
}

/** The file's text as stored in MongoDB (every persisted update, applied in order). */
async function storedText(fileId) {
  const info = JSON.parse(readFileSync('node_modules/.cache/e2e/mongo.json', 'utf8'));
  let uri = info.uri;
  if (!uri) {
    const u = new URL(process.env.E2E_MONGODB_URI);
    u.pathname = `/${info.dbName}`;
    uri = u.toString();
  }
  const client = new MongoClient(uri);
  try {
    await client.connect();
    const rows = await client.db().collection('doc_updates').find({ fileId: new ObjectId(fileId) }).sort({ _id: 1 }).toArray();
    const doc = new Y.Doc();
    for (const r of rows) Y.applyUpdate(doc, new Uint8Array(r.update.buffer));
    return doc.getText('content').toString();
  } finally {
    await client.close();
  }
}

test.describe.serial('role changes (M4-T4, T9)', () => {
  let contexts = [];
  let pageA;
  let pageB;
  let fileId;
  const net = { holdBobUploads: false, heldFrames: 0 };

  test.beforeAll(async ({ browser }) => {
    const ctxA = await browser.newContext();
    const ctxB = await browser.newContext();
    contexts = [ctxA, ctxB];
    for (const ctx of contexts) await ctx.addInitScript(initScript);
    pageA = await ctxA.newPage();
    pageB = await ctxB.newPage();
    // Bob's file sockets pass through here unchanged, except while uploads are held.
    await pageB.routeWebSocket(/\/file\//, (ws) => {
      const server = ws.connectToServer();
      ws.onMessage((m) => {
        if (net.holdBobUploads) net.heldFrames += 1;
        else server.send(m);
      });
      server.onMessage((m) => ws.send(m));
      ws.onClose((code, reason) => server.close({ code, reason }));
      server.onClose((code, reason) => ws.close({ code, reason }));
    });

    await register(pageA, alice);
    await register(pageB, bob);
    // M4-T16 setup: only accounts with a verified email can be added (Q13).
    await verifyByMail(pageB, bob);
    await pageA.getByLabel('New workspace name').fill('Roles E2E');
    await pageA.getByRole('button', { name: 'Create workspace' }).click();
    await expect(pageA.getByTestId('workspace-name')).toHaveText('Roles E2E');
    await expect(pageA.getByTestId('role-badge')).toHaveText('Owner');
    const workspaceUrl = pageA.url();
    await pageA.getByRole('button', { name: 'Members' }).click();
    await pageA.getByLabel('Email of an existing SyncSpace user').fill(bob.email);
    await expect(pageA.getByLabel('Role for the new member')).toHaveValue('editor');
    await pageA.getByRole('button', { name: 'Add', exact: true }).click();
    await expect(pageA.getByLabel(`Role for ${bob.name}`)).toHaveValue('editor');
    await pageA.getByRole('button', { name: 'Done' }).click();

    await pageA.getByRole('button', { name: 'New file' }).click();
    await pageA.getByRole('textbox', { name: 'File name' }).fill(FILE);
    await pageA.keyboard.press('Enter');
    await expect(pageA.getByRole('tab', { name: /roles\.js/ })).toBeVisible();
    await expect(status(pageA)).toHaveAttribute('data-status', 'saved');
    await pageA.waitForFunction(() => window.__syncspaceE2E?.editor.getModel());
    fileId = await pageA.evaluate(async (name) => {
      const workspaceId = window.location.pathname.split('/')[2];
      const { nodes } = await (await fetch(`/api/workspaces/${workspaceId}/files`)).json();
      return nodes.find((n) => n.name === name).id;
    }, FILE);
    await append(pageA, 'base();');

    await pageB.goto(workspaceUrl);
    await expect(pageB.getByTestId('role-badge')).toHaveText('Editor');
    await pageB.getByTestId(`tree-file-${FILE}`).click();
    await pageB.waitForFunction(() => window.__syncspaceE2E?.editor.getModel());
    await expect.poll(() => docText(pageB)).toBe('base();');
  });

  test.afterAll(async () => {
    for (const ctx of contexts) await ctx.close();
  });

  test('downgraded with unsaved edits: the tab freezes them, Copy is exact, nothing reaches Alice or MongoDB', async () => {
    expect(fileId).toMatch(/^[0-9a-f]{24}$/);
    await append(pageB, '\nbob_saved();');
    await expect(status(pageB)).toHaveAttribute('data-status', 'saved');
    await expect.poll(() => docText(pageA)).toBe('base();\nbob_saved();');

    // Bob keeps typing; his uploads stall on the way.
    net.holdBobUploads = true;
    await append(pageB, '\nBOB_UNSAVED("é 🚀");\n  indented();');
    const bobLocal = 'base();\nbob_saved();\nBOB_UNSAVED("é 🚀");\n  indented();';
    await expect.poll(() => docText(pageB)).toBe(bobLocal);
    await expect(status(pageB)).not.toHaveAttribute('data-status', 'saved');
    expect(net.heldFrames).toBeGreaterThan(0);

    await pageA.getByRole('button', { name: 'Members' }).click();
    await pageA.getByLabel(`Role for ${bob.name}`).selectOption('viewer');
    await expect(pageA.getByLabel(`Role for ${bob.name}`)).toHaveValue('viewer');
    await pageA.getByRole('button', { name: 'Done' }).click();

    const panel = pageB.getByTestId('frozen-panel');
    await expect(panel).toHaveAttribute('data-reason', 'role');
    await expect(panel).toContainText('Not saved — you are now a viewer');
    await expect(panel).toContainText('Some of your recent edits may not have been saved. Copy them before continuing.');
    await expect(status(pageB)).toContainText('Not saved — you are now a viewer');
    await expect(pageB.getByTestId('role-badge')).toHaveText('View only');
    await expect(pageB.getByRole('button', { name: 'New file' })).toHaveCount(0);
    expect(await docText(pageB)).toBe(bobLocal);
    net.holdBobUploads = false;

    // Alice keeps working. Bob's frozen tab does not merge her edits, and his never reach her.
    await append(pageA, '\nalice_after();');
    await expect(status(pageA)).toHaveAttribute('data-status', 'saved');
    await pageB.waitForTimeout(1500);
    expect(await docText(pageB)).toBe(bobLocal);
    expect(await docText(pageA)).toBe('base();\nbob_saved();\nalice_after();');
    await expect(status(pageB)).not.toHaveAttribute('data-status', 'saved');

    // Read-only: typing, deleting and undo/redo change nothing.
    await tryToEdit(pageB);
    await pageB.waitForTimeout(300);
    expect(await docText(pageB)).toBe(bobLocal);

    // Copy: exactly Bob's local text. (Windows stores clipboard text with CRLF
    // line endings, for the Clipboard API too: decision Q15. CI runs Linux, exact.)
    await contexts[1].grantPermissions(['clipboard-read', 'clipboard-write'], { origin: new URL(pageB.url()).origin });
    await pageB.getByRole('button', { name: 'Copy unsaved text' }).click();
    await expect(pageB.getByText('Copied to the clipboard.')).toBeVisible();
    let clip = await pageB.evaluate(() => navigator.clipboard.readText());
    if (process.platform === 'win32') clip = clip.replace(/\r\n/g, '\n');
    expect(clip).toBe(bobLocal);

    // Leaving the page asks first.
    const dialog = new Promise((resolve) => pageB.once('dialog', resolve));
    await pageB.close({ runBeforeUnload: true });
    const d = await dialog;
    expect(d.type()).toBe('beforeunload');
    await d.dismiss();
    expect(pageB.isClosed()).toBe(false);

    // MongoDB holds Alice's text and none of Bob's frozen edits.
    await expect.poll(() => storedText(fileId)).toBe('base();\nbob_saved();\nalice_after();');
  });

  test('Discard reloads the server text; Bob continues as a viewer who cannot type, undo or redo', async () => {
    await pageB.getByRole('button', { name: 'Discard and continue as viewer' }).click();
    await expect(pageB.getByTestId('frozen-panel')).toHaveCount(0);
    await expect(status(pageB)).toHaveAttribute('data-status', 'saved');
    await expect.poll(() => docText(pageB)).toBe('base();\nbob_saved();\nalice_after();');
    await expect(pageB.getByTestId('role-badge')).toHaveText('View only');

    await tryToEdit(pageB);
    await pageB.waitForTimeout(500);
    expect(await docText(pageB)).toBe('base();\nbob_saved();\nalice_after();');
    expect(await docText(pageA)).toBe('base();\nbob_saved();\nalice_after();');

    // Still a live viewer: Alice's new edits arrive.
    await append(pageA, '\nlive();');
    await expect.poll(() => docText(pageB)).toBe('base();\nbob_saved();\nalice_after();\nlive();');
    // Nothing is frozen any more, so leaving needs no confirmation.
    const dialogs = [];
    pageB.on('dialog', (dlg) => {
      dialogs.push(dlg.type());
      dlg.dismiss();
    });
    await pageB.close({ runBeforeUnload: true });
    expect(dialogs).toEqual([]);
    await expect.poll(() => storedText(fileId)).toBe('base();\nbob_saved();\nalice_after();\nlive();');
  });
});
