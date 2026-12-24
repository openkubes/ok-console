import { expect, test } from '@playwright/test'
import { assertWcagAa, openPrimaryNavigation, signInPrototype } from './support'
import { E2E_CURRENT_ORIGIN } from './ports'

const appearances = [
  { id: 'light', name: 'Light (Ice Blue)', scheme: 'light' },
  { id: 'dark', name: 'Midnight', scheme: 'dark' },
  { id: 'solar', name: 'Solarized Light', scheme: 'light' },
] as const

test('searches and filters the responsive cluster list, then returns from Evidence with state and focus', async ({ page }, testInfo) => {
  await signInPrototype(page)
  await openPrimaryNavigation(page)
  await page.getByRole('navigation', { name: 'Primary navigation' }).getByRole('link', { name: /^Clusters / }).click()
  await expect(page.getByRole('heading', { name: 'Clusters', exact: true })).toBeVisible()
  const appearance = page.getByRole('group', { name: 'Appearance' })
  const shell = page.locator('.app-shell')
  await expect(appearance.getByRole('radio', { name: 'Solarized Light' })).toBeChecked()
  await appearance.getByRole('radio', { name: 'Solarized Light' }).focus()
  await page.keyboard.press('ArrowLeft')
  await expect(appearance.getByRole('radio', { name: 'Midnight' })).toBeChecked()

  const search = page.getByRole('textbox', { name: 'Search clusters' })
  await search.fill(' OpenStack ')
  await page.getByRole('button', { name: 'Ready · 0' }).click()
  await expect(page.getByRole('heading', { name: 'No clusters match' })).toBeVisible()
  await page.getByRole('button', { name: 'Attention · 1' }).click()
  await page.getByRole('combobox', { name: 'Sort by' }).selectOption('Freshness')
  const row = page.getByRole('row').filter({ hasText: 'ok-shared' })
  await expect(row).toBeVisible()
  await expect(row.getByText('Unknown', { exact: true })).toBeVisible()
  await expect(row.getByRole('button', { name: /^Evidence:/ })).toBeVisible()

  for (const { id, name, scheme } of appearances) {
    const radio = appearance.getByRole('radio', { name, exact: true })
    await radio.focus()
    await page.keyboard.press('Space')
    await expect(radio).toBeChecked()
    await expect(shell).toHaveAttribute('data-ui', id)
    await expect(shell).toHaveCSS('color-scheme', scheme)
    await expect(search).toHaveValue(' OpenStack ')
    await expect(page.getByRole('button', { name: 'Attention · 1' })).toHaveAttribute('aria-pressed', 'true')
    await assertWcagAa(page, testInfo, `clusters-${id}`)
    const screenshot = testInfo.outputPath(`clusters-${id}.png`)
    await page.screenshot({ path: screenshot, fullPage: true })
    await testInfo.attach(`clusters-${id}.png`, { path: screenshot, contentType: 'image/png' })
  }
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(page.viewportSize()!.width)

  const open = row.getByRole('button', { name: 'Open ok-shared' })
  await open.click()
  await expect(page.getByRole('heading', { name: 'ok-shared', level: 1 })).toBeFocused()
  const tabs = page.getByRole('tablist', { name: 'Cluster detail' })
  await tabs.getByRole('tab', { name: 'Overview' }).focus()
  await page.keyboard.press('ArrowRight')
  await expect(tabs.getByRole('tab', { name: 'Lifecycle' })).toBeFocused()
  await expect(tabs.getByRole('tab', { name: 'Lifecycle' })).toHaveAttribute('aria-selected', 'true')
  await tabs.getByRole('tab', { name: 'Evidence' }).click()
  const entry = page.getByRole('tabpanel', { name: 'Evidence' }).getByRole('button').first()
  await entry.click()
  const dialog = page.getByRole('dialog')
  const close = dialog.getByRole('button', { name: 'Close evidence' })
  await expect(close).toBeFocused()
  await page.keyboard.press('Shift+Tab')
  await expect(dialog.getByRole('button', { name: 'Close', exact: true })).toBeFocused()
  await page.keyboard.press('Escape')
  await expect(dialog).toHaveCount(0)
  await expect(entry).toBeFocused()
  await page.getByRole('button', { name: '← All clusters' }).click()
  await expect(search).toHaveValue(' OpenStack ')
  await expect(page.getByRole('combobox', { name: 'Sort by' })).toHaveValue('Freshness')
  await expect(open).toBeFocused()
})

test.describe('current BFF cluster observations', () => {
  test.use({ baseURL: E2E_CURRENT_ORIGIN })
  test('derives Ready and Attention from the current authorized rows', async ({ page }) => {
    await signInPrototype(page)
    await openPrimaryNavigation(page)
    await page.getByRole('navigation', { name: 'Primary navigation' }).getByRole('link', { name: /^Clusters / }).click()
    const inventory = page.getByRole('table', { name: 'Cluster inventory' })
    await expect(inventory).toBeVisible()
    const ready = inventory.getByRole('row').filter({ has: page.getByText('Ready', { exact: true }) })
    const readyCount = await ready.count()
    expect(readyCount).toBeGreaterThan(0)
    await page.getByRole('button', { name: `Ready · ${readyCount}` }).click()
    await expect(inventory.getByRole('row')).toHaveCount(readyCount + 1)
    await expect(inventory.getByText('Unknown', { exact: true })).toHaveCount(0)
  })
})
