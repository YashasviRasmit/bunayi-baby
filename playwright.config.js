// Browser (end-to-end) tests: real browsers click through a throwaway copy of the shop.
//   npm run test:e2e                       all browsers (install them once: npx playwright install)
//   npx playwright test --project=chromium  one browser
// Chromium = Chrome / Edge, Firefox, WebKit = Safari's engine (iPhone and Mac), plus a phone-sized screen.
import { defineConfig, devices } from '@playwright/test';

const PORT = Number(process.env.E2E_PORT || 3301);

export default defineConfig({
  testDir: './e2e',
  fullyParallel: false, // one shared shop, and the stock tests change it
  workers: 1,
  retries: process.env.CI ? 1 : 0,
  timeout: 30_000,
  reporter: process.env.CI ? [['list'], ['html', { open: 'never' }]] : 'list',
  use: {
    baseURL: `http://127.0.0.1:${PORT}`,
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
  },
  projects: [
    { name: 'chromium', use: { ...devices['Desktop Chrome'] } },
    // Firefox runs on GitHub (Linux). On Windows, security settings can stop the test copy of Firefox
    // from starting, so it is left out there unless E2E_FIREFOX=1.
    ...(process.platform !== 'win32' || process.env.E2E_FIREFOX ? [{ name: 'firefox', use: { ...devices['Desktop Firefox'] } }] : []),
    { name: 'webkit-iphone', use: { ...devices['iPhone 13'] } },
  ],
  webServer: {
    command: 'node e2e/server.mjs',
    url: `http://127.0.0.1:${PORT}/healthz`,
    reuseExistingServer: false,
    timeout: 60_000,
    env: { E2E_PORT: String(PORT) },
  },
});
