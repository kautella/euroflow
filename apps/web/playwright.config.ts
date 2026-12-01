import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: './browser',
  timeout: 45_000,
  expect: { timeout: 10_000 },
  reporter: 'line',
  fullyParallel: false,
  workers: 1,
  use: {
    browserName: 'chromium',
    baseURL: process.env.EUROFLOW_BROWSER_BASE_URL ?? 'http://127.0.0.1:3000',
  },
});
