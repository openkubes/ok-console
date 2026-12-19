import { expect, test } from '@playwright/test'
import { assertWcagAa, signInPrototype } from './support'

const themes = [
  { id: 'light', name: 'Light (Ice Blue)', background: 'rgb(240, 245, 251)', surface: 'rgb(255, 255, 255)' },
  { id: 'dark', name: 'Midnight', background: 'rgb(14, 22, 38)', surface: 'rgb(21, 32, 52)' },
  { id: 'solar', name: 'Solarized Light', background: 'rgb(250, 244, 226)', surface: 'rgb(255, 251, 239)' },
]

// Live (BFF) routes only: the fixture Developer Workspaces preview is not offered in BFF data mode.
const routes: Array<{ id: string; heading: string; card?: string; empty?: string }> = [
  { id: 'overview', heading: 'Welcome to OpenKubes', card: '.metric' },
  { id: 'clusters', heading: 'Clusters', card: '.table-panel' },
  { id: 'workloads', heading: 'Workloads', card: '.claim-card' },
  { id: 'agents', heading: 'AI Agents', card: '.agent-card' },
  // The e2e BFF observes no capabilities; the live Console shows the empty state, never a fixture catalog.
  { id: 'capabilities', heading: 'Capabilities', empty: 'No capabilities observed' },
  { id: 'evidence', heading: 'Evidence & Audit', card: '.evidence-list' },
]

test('keeps content surfaces aligned with the selected appearance across Console routes', async ({ page }, testInfo) => {
  await signInPrototype(page)
  const appearance = page.getByRole('group', { name: 'Appearance' })
  const content = page.locator('#main-content')
  for (const theme of themes) {
    await appearance.getByRole('radio', { name: theme.name, exact: true }).focus()
    await page.keyboard.press('Space')
    for (const route of routes) {
      await page.goto(`/#/${route.id}`)
      await expect(content.getByRole('heading', { name: route.heading, exact: true, level: 1 })).toBeVisible()
      await expect(page.locator('.app-shell')).toHaveAttribute('data-ui', theme.id)
      await expect(page.locator('.main-column')).toHaveCSS('background-color', theme.background)
      if (route.card) await expect(content.locator(route.card).first()).toHaveCSS('background-color', theme.surface)
      else await expect(content.getByRole('heading', { name: route.empty })).toBeVisible()
      if (theme.id !== 'light' && ['overview', 'workloads', 'evidence'].includes(route.id)) {
        await assertWcagAa(page, testInfo, `${route.id}-${theme.id}`)
      }
    }
  }
})
