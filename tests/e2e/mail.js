import { readdirSync, readFileSync } from 'node:fs';
import { expect } from './fixtures.js';

// Reads mail the E2E server sent through SMTP to the test sink (start-server.js).
const MAIL_DIR = 'node_modules/.cache/e2e/mail';
/** The registration-closed instance's mailbox (production E2E only). */
export const CLOSED_MAIL_DIR = 'node_modules/.cache/e2e-closed/mail';

export function mailTo(address, dir = MAIL_DIR) {
  let files = [];
  try {
    files = readdirSync(dir).sort();
  } catch {
    return [];
  }
  return files.map((f) => JSON.parse(readFileSync(`${dir}/${f}`, 'utf8'))).filter((m) => m.to.includes(address));
}

/** The first http(s) link in a delivered message. */
export function linkIn(message) {
  return /(https?:\/\/\S+)/.exec(message.text)[1];
}

/**
 * Verifies the signed-in user's email the way a person does (M4-T10, T16
 * setup): "Send verification email" on the workspace list, then open the
 * link from the delivered message.
 */
export async function verifyByMail(page, user) {
  await page.goto('/');
  const before = mailTo(user.email).length;
  await page.getByRole('button', { name: 'Send verification email' }).click();
  await expect(page.getByText(`We sent a link to ${user.email}`)).toBeVisible();
  await expect.poll(() => mailTo(user.email).length).toBe(before + 1);
  const message = mailTo(user.email).at(-1);
  expect(message.subject).toBe('Verify your email address for SyncSpace');
  const link = /(https?:\/\/\S+)/.exec(message.text)[1];
  expect(link).toMatch(/\/verify-email#token=[A-Za-z0-9_-]{43}$/);
  await page.goto(link);
  await expect(page.getByRole('heading', { name: 'Email address verified' })).toBeVisible();
  await page.goto('/');
  await expect(page.getByTestId('verify-email-banner')).toHaveCount(0);
}
