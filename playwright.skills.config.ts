import { defineConfig } from '@playwright/test'

const baseURL = 'http://127.0.0.1:5293'
export default defineConfig({
  testDir: './e2e', testMatch: '**/*.skills.ts', workers: 1, reporter: 'list',
  use: { baseURL, browserName: 'chromium', reducedMotion: 'reduce' },
  projects: [
    { name: 'desktop', use: { viewport: { width: 1440, height: 980 } } },
    { name: 'mobile', use: { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true } },
  ],
  webServer: { command: 'node scripts/skills-demo.mjs --test-port', url: baseURL, reuseExistingServer: false, timeout: 20000 },
})
