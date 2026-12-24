// Runs after Playwright's webServer is up and before any test.
//
// In dev mode (the default for `npm run test:e2e`) Next.js/Turbopack compiles
// each route and its client chunks on first request. The IDE route bundles
// Monaco, and compiling it cold takes longer than a single expect timeout, so
// the first navigation would fail for reasons unrelated to the app. Requesting
// every page and the scripts it references once here moves that one-time cost
// out of the test. Assertions and timeouts in the tests are unchanged.
// Production builds (E2E_PROD=1) are precompiled; the warm-up is skipped.

const ROUTES = ['/login', '/register', '/', '/w/000000000000000000000000'];

export default async function globalSetup(config) {
  if (process.env.E2E_PROD === '1') return;
  const baseURL = config.projects[0]?.use?.baseURL ?? `http://localhost:${process.env.E2E_PORT || '3100'}`;
  const started = Date.now();
  for (const route of ROUTES) {
    const html = await fetch(new URL(route, baseURL)).then((r) => r.text());
    const scripts = [...html.matchAll(/<script[^>]+src="([^"]+)"/g)].map((m) => m[1]);
    await Promise.all(scripts.map((src) => fetch(new URL(src, baseURL)).then((r) => r.arrayBuffer())));
  }
  console.log(`[e2e] warmed up ${ROUTES.length} routes in ${((Date.now() - started) / 1000).toFixed(1)}s`);
}
