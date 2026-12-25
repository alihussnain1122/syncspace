import { defineConfig, devices } from '@playwright/test';

const PORT = process.env.E2E_PORT || '3100';

export default defineConfig({
  testDir: 'tests/e2e',
  globalSetup: './tests/e2e/global-setup.js',
  timeout: 120_000,
  expect: { timeout: 15_000 },
  fullyParallel: false,
  workers: 1,
  reporter: [['list']],
  use: {
    baseURL: `http://localhost:${PORT}`,
    trace: 'retain-on-failure',
    ...devices['Desktop Chrome'],
    // E2E_CHANNEL=chrome uses the locally installed Google Chrome instead of
    // Playwright's downloaded Chromium (`npx playwright install chromium`).
    ...(process.env.E2E_CHANNEL ? { channel: process.env.E2E_CHANNEL } : {}),
    viewport: { width: 1360, height: 820 },
  },
  webServer: {
    command: 'node tests/e2e/start-server.js',
    url: `http://localhost:${PORT}/api/health`,
    timeout: 240_000,
    reuseExistingServer: false,
    stdout: 'pipe',
    env: { E2E_PORT: PORT, E2E_PROD: process.env.E2E_PROD || '0', ...(process.env.E2E_CSP_REPORT ? { E2E_CSP_REPORT: process.env.E2E_CSP_REPORT } : {}) },
  },
});
