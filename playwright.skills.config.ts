import { defineConfig } from '@playwright/test'

const gitReplay = process.env.SKILLS_GIT_REPLAY === '1'
const baseURL = gitReplay ? 'http://127.0.0.1:5294' : 'http://127.0.0.1:5293'
export default defineConfig({
  testDir: './e2e', testMatch: gitReplay ? '**/troubleshooting.git.ts' : '**/*.skills.ts', workers: 1, reporter: 'list',
  use: { baseURL, browserName: 'chromium', reducedMotion: 'reduce' },
  projects: [
    { name: 'desktop', use: { viewport: { width: 1440, height: 980 } } },
    { name: 'mobile', use: { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true } },
  ],
  webServer: { command: gitReplay ? 'node scripts/skills-demo.mjs --git-replay' : 'node scripts/skills-demo.mjs --test-port', url: baseURL, reuseExistingServer: false, timeout: 20000 },
})
