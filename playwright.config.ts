import { defineConfig } from '@playwright/test'
import { E2E_CURRENT_ORIGIN, E2E_CURRENT_PORT, E2E_LAYOUT_ORIGIN, E2E_LAYOUT_PORT, E2E_ORIGIN, E2E_PORT } from './e2e/ports'

export default defineConfig({
  testDir: './e2e',
  testIgnore: ['branding/**'],
  outputDir: 'test-results/e2e',
  fullyParallel: false,
  forbidOnly: Boolean(process.env.CI),
  retries: process.env.CI ? 1 : 0,
  workers: process.env.CI ? 1 : undefined,
  reporter: [
    ['list'],
    ['html', { outputFolder: 'playwright-report', open: 'never' }],
  ],
  expect: { timeout: 10_000 },
  use: {
    baseURL: E2E_ORIGIN,
    colorScheme: 'light',
    locale: 'en-US',
    reducedMotion: 'reduce',
    screenshot: 'only-on-failure',
    timezoneId: 'UTC',
    trace: 'retain-on-failure',
    video: 'retain-on-failure',
  },
  webServer: [{
    command: 'pnpm e2e:serve',
    env: { OK_E2E_PORT: String(E2E_PORT) },
    url: `${E2E_ORIGIN}/health/ready`,
    reuseExistingServer: !process.env.CI,
    timeout: 30_000,
  }, {
    command: 'node e2e/current-fixture-server.mjs',
    env: { OK_E2E_CURRENT_PORT: String(E2E_CURRENT_PORT) },
    gracefulShutdown: { signal: 'SIGTERM', timeout: 5000 },
    url: `${E2E_CURRENT_ORIGIN}/health/ready`,
    reuseExistingServer: false,
    timeout: 30_000,
  }, {
    // Layout harness for e2e/layout.spec.ts: real components and stylesheets, fixed data, no backend.
    command: `pnpm exec vite --host 127.0.0.1 --port ${E2E_LAYOUT_PORT} --strictPort`,
    url: `${E2E_LAYOUT_ORIGIN}/e2e/layout/harness.html`,
    reuseExistingServer: false,
    timeout: 60_000,
  }],
  projects: [
    {
      name: 'chromium-desktop',
      use: { browserName: 'chromium', viewport: { width: 1440, height: 1000 } },
    },
    {
      name: 'chromium-compact',
      use: { browserName: 'chromium', viewport: { width: 390, height: 844 } },
    },
  ],
})
