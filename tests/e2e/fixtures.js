import { appendFileSync } from 'node:fs';
import { test as base, expect } from '@playwright/test';

// CSP violation collector (Phase 2 M1-T7 spike, reused by the M7-T1 gate).
// With E2E_CSP_REPORT=<file>, every `securitypolicyviolation` event in every
// browser context (including contexts a spec creates with browser.newContext)
// is appended to that file as one JSON line. Without it, this is a no-op.
const OUT = process.env.E2E_CSP_REPORT;

// Playwright's own `context` fixture is created through browser.newContext,
// which is patched below, so guard against instrumenting a context twice.
const instrumented = new WeakSet();

async function instrument(context, testInfo) {
  if (!OUT || instrumented.has(context)) return;
  instrumented.add(context);
  await context.exposeBinding('__e2eCspViolation', ({ page }, v) => {
    let pagePath = '';
    try {
      pagePath = new URL(page.url()).pathname;
    } catch {
      /* about:blank */
    }
    appendFileSync(OUT, `${JSON.stringify({ via: 'browser', test: testInfo.title, page: pagePath, ...v })}\n`);
  });
  await context.addInitScript(() => {
    document.addEventListener('securitypolicyviolation', (e) => {
      window.__e2eCspViolation?.({
        directive: e.effectiveDirective,
        blocked: e.blockedURI,
        source: e.sourceFile,
        line: e.lineNumber,
        column: e.columnNumber,
        sample: e.sample,
        disposition: e.disposition,
      });
    });
  });
}

export const test = base.extend({
  // Fixture callbacks are named `provide` (Playwright passes them positionally)
  // so the React Hooks lint rule does not mistake them for React's `use`.
  context: async ({ context }, provide, testInfo) => {
    await instrument(context, testInfo);
    await provide(context);
  },
  cspNewContext: [
    async ({ browser }, provide, testInfo) => {
      const original = browser.newContext.bind(browser);
      browser.newContext = async (...args) => {
        const ctx = await original(...args);
        await instrument(ctx, testInfo);
        return ctx;
      };
      await provide();
      browser.newContext = original;
    },
    { auto: true },
  ],
});

export { expect };
