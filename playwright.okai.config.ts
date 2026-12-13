import { defineConfig } from '@playwright/test'

export default defineConfig({
  testDir: './e2e/okai',
  testMatch: '**/*.okai.ts',
  outputDir: 'test-results/okai',
  workers: 1,
  reporter: 'list',
  use: { browserName: 'chromium', reducedMotion: 'reduce' },
  projects: [
    { name: 'desktop', use: { viewport: { width: 1440, height: 1000 } } },
    { name: 'mobile', use: { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true } },
  ],
})
