import { defineConfig, devices } from '@playwright/test';

// The stack (API, worker, web, services) is started by ci/run.sh or by hand: no webServer here.
// The API limits sign-ups to 10 per IP per 15 minutes and each run needs 3: use a fresh database per run
// (or truncate rate_limits) when running more than three times in a quarter hour.
export default defineConfig({
  testDir: './tests',
  fullyParallel: false,
  workers: 1,
  retries: process.env.CI ? 1 : 0,
  timeout: 180_000,
  expect: { timeout: 10_000 },
  reporter: process.env.CI ? [['list'], ['html', { open: 'never' }]] : 'list',
  use: {
    baseURL: process.env.E2E_BASE_URL ?? 'http://localhost:3000',
    trace: 'on-first-retry',
  },
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }],
});
