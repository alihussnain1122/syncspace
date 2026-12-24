import { expect, test } from '@playwright/test';

// Responsive layout of the IDE at desktop, laptop, tablet and mobile widths.
// One user and one page that is resized, so the layout must also follow live
// viewport changes. Below 768px the Explorer is a modal drawer; at 768px and
// above it is an inline sidebar.

const stamp = Date.now();
const user = { name: 'Responsive E2E', email: `responsive-${stamp}@example.test`, password: 'responsive-password-1' };

const VIEWPORTS = [
  { label: 'desktop', width: 1440, height: 900 },
  { label: 'laptop', width: 1024, height: 768 },
  { label: 'tablet', width: 768, height: 1024 },
  { label: 'mobile', width: 390, height: 844 },
];

function layout(page) {
  return page.evaluate(() => {
    const header = document.querySelector('header');
    const footer = document.querySelector('footer');
    const editor = document.querySelector('.monaco-editor')?.getBoundingClientRect();
    return {
      pageOverflowX: document.documentElement.scrollWidth > window.innerWidth,
      headerOverflow: header.scrollWidth > header.clientWidth + 1,
      footerWraps: footer.scrollHeight > footer.clientHeight + 1,
      editorWidth: editor ? editor.width : 0,
    };
  });
}

async function expectInViewport(page, locator) {
  const box = await locator.boundingBox();
  const { width, height } = page.viewportSize();
  expect(box, 'element is rendered').not.toBeNull();
  expect(box.x).toBeGreaterThanOrEqual(0);
  expect(box.y).toBeGreaterThanOrEqual(0);
  expect(box.x + box.width).toBeLessThanOrEqual(width + 1);
  expect(box.y + box.height).toBeLessThanOrEqual(height + 1);
}

const isFocusInsideExplorer = (page) =>
  page.evaluate(() => !!document.querySelector('[data-testid=sidebar]')?.contains(document.activeElement));

test('IDE layout adapts from desktop to mobile', async ({ page }) => {
  await page.goto('/register');
  await page.getByLabel('Display name').fill(user.name);
  await page.getByLabel('Email').fill(user.email);
  await page.getByLabel('Password').fill(user.password);
  await page.getByRole('button', { name: 'Create account' }).click();
  await expect(page.getByRole('heading', { name: 'Workspaces', exact: true })).toBeVisible();

  await page.getByLabel('New workspace name').fill('Responsive Layout Workspace With A Long Name');
  await page.getByRole('button', { name: 'Create workspace' }).click();
  await expect(page.locator('.monaco-editor')).toBeVisible();
  // Enough tabs that the strip overflows on narrow screens; the long one is
  // opened last, so it is the active tab.
  for (const name of ['alpha.js', 'beta.js', 'gamma.js', 'a-rather-long-file-name-for-the-tab-strip.js']) {
    await page.getByRole('button', { name: 'New file' }).click();
    await page.getByRole('textbox', { name: 'File name' }).fill(name);
    await page.keyboard.press('Enter');
    await expect(page.getByRole('tab', { name, selected: true })).toBeVisible();
  }

  const banner = page.getByRole('banner');
  const members = banner.getByRole('button', { name: 'Members' });
  const account = banner.getByRole('button', { name: `Account: ${user.name}` });
  const sidebarToggle = banner.getByRole('button', { name: /sidebar \(Ctrl\+B\)/ });

  for (const vp of VIEWPORTS) {
    await test.step(`${vp.label} ${vp.width}px`, async () => {
      await page.setViewportSize({ width: vp.width, height: vp.height });
      const narrow = vp.width < 768;

      // Desktop-like widths keep (or reopen) the inline sidebar.
      if (!narrow && (await page.getByRole('button', { name: 'Show sidebar (Ctrl+B)' }).isVisible())) {
        await sidebarToggle.click();
      }
      if (narrow) await expect(page.getByTestId('explorer-drawer')).toHaveCount(0);
      else await expect(page.getByTestId('sidebar')).toBeVisible();

      await expect.poll(() => layout(page)).toMatchObject({ pageOverflowX: false, headerOverflow: false, footerWraps: false });
      const { editorWidth } = await layout(page);
      expect(editorWidth, 'editor keeps a usable width').toBeGreaterThanOrEqual(vp.width * 0.6);

      // Navigation, presence and account controls stay on screen.
      await expectInViewport(page, members);
      await expectInViewport(page, account);
      await expectInViewport(page, banner.getByRole('group', { name: /^Online:/ }));
      // The active tab, including its close button, is scrolled into view.
      await expectInViewport(page, page.getByRole('tab', { selected: true }));
      await expectInViewport(page, page.getByRole('button', { name: 'Close a-rather-long-file-name-for-the-tab-strip.js' }));

      // Dialogs fit the viewport.
      await members.click();
      const dialog = page.locator('dialog[open]');
      await expect(dialog).toBeVisible();
      await expectInViewport(page, dialog);
      await page.keyboard.press('Escape');
      await expect(dialog).toHaveCount(0);
    });
  }

  await test.step('mobile Explorer drawer is keyboard accessible', async () => {
    await sidebarToggle.focus();
    await page.keyboard.press('Enter');
    const drawer = page.getByRole('dialog', { name: 'Explorer' });
    await expect(drawer).toBeVisible();
    await expect.poll(() => isFocusInsideExplorer(page)).toBe(true);

    // Tab and Shift+Tab cycle inside the drawer.
    for (let i = 0; i < 8; i++) {
      await page.keyboard.press('Tab');
      expect(await isFocusInsideExplorer(page), `focus inside drawer after Tab #${i + 1}`).toBe(true);
    }
    for (let i = 0; i < 8; i++) {
      await page.keyboard.press('Shift+Tab');
      expect(await isFocusInsideExplorer(page), `focus inside drawer after Shift+Tab #${i + 1}`).toBe(true);
    }

    // Escape closes it and returns focus to the toggle.
    await page.keyboard.press('Escape');
    await expect(page.getByTestId('explorer-drawer')).toHaveCount(0);
    await expect(sidebarToggle).toBeFocused();

    // Opening a file from the drawer closes it, leaving the editor full width.
    await sidebarToggle.click();
    await page.getByTestId('tree-file-README.md').click();
    await expect(page.getByTestId('explorer-drawer')).toHaveCount(0);
    await expect(page.getByRole('tab', { name: /README.md/, selected: true })).toBeVisible();
    expect((await layout(page)).editorWidth).toBeGreaterThanOrEqual(389);

    // The backdrop also closes it.
    await sidebarToggle.click();
    await expect(drawer).toBeVisible();
    await page.getByTestId('explorer-backdrop').click({ position: { x: 370, y: 400 } });
    await expect(page.getByTestId('explorer-drawer')).toHaveCount(0);
  });
});
