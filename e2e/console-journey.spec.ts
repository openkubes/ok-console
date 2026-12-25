import { expect, test, type Page } from '@playwright/test'
import { assertWcagAa, openPrimaryNavigation, signInPrototype } from './support'
import { E2E_ORIGIN } from './ports'

const expectOverview = async (page: Page) => {
  await expect(page.getByText('Console BFF')).toBeVisible()
  await expect(page.getByRole('article').filter({ hasText: 'ok-mgmt' }).getByText('4 capabilities')).toBeVisible()
}

const openManagementEvidence = async (page: Page) => {
  await openPrimaryNavigation(page)
  await page.getByRole('link', { name: /Clusters Health, resources & access/ }).click()
  await expect(page.getByRole('heading', { name: 'Clusters' })).toBeVisible()
  await page.getByRole('button', { name: 'Open ok-mgmt', exact: true }).click()
  await expect(page.getByRole('heading', { name: 'ok-mgmt' })).toBeVisible()
  await expect(page.getByText('Lifecycle posture')).toBeVisible()

  await page.getByRole('tab', { name: 'Evidence' }).click()
  const evidence = page.locator('.evidence-row').first()
  await expect(evidence).toBeVisible()
  await evidence.click()
  await expect(page.getByRole('dialog', { name: 'ok-mgmt external cluster observation' })).toBeVisible()
}

// Each whole-page axe scan costs about as much CPU as the rest of the journey,
// so each gets its own test instead of sharing the journey's timeout.
test('sign-in to Overview, Clusters, Detail, and Evidence uses the same-origin BFF', async ({ page }, testInfo) => {
  const apiResponses: Array<{ url: string, status: number }> = []
  page.on('response', (response) => {
    if (response.url().includes('/api/console/v0/')) apiResponses.push({ url: response.url(), status: response.status() })
  })

  await signInPrototype(page)
  await expectOverview(page)
  await page.screenshot({ path: testInfo.outputPath('overview.png'), fullPage: true })

  await openManagementEvidence(page)
  await page.screenshot({ path: testInfo.outputPath('cluster-evidence.png'), fullPage: true })
  await page.keyboard.press('Escape')
  await expect(page.getByRole('dialog')).toHaveCount(0)

  expect(apiResponses.length).toBeGreaterThanOrEqual(5)
  expect(apiResponses.every(({ url, status }) => new URL(url).origin === E2E_ORIGIN && status === 200)).toBe(true)
})

test('Overview has no automated WCAG A/AA violations', async ({ page }, testInfo) => {
  await signInPrototype(page)
  await expectOverview(page)
  await assertWcagAa(page, testInfo, 'overview')
})

test('cluster Evidence dialog has no automated WCAG A/AA violations', async ({ page }, testInfo) => {
  await signInPrototype(page)
  await expectOverview(page)
  await openManagementEvidence(page)
  await assertWcagAa(page, testInfo, 'evidence-dialog')
})

test('keyboard path exposes focus and reaches the main landmark', async ({ page }) => {
  await page.goto('/')
  await page.keyboard.press('Tab')
  const provider = page.getByRole('button', { name: 'Continue with OpenKubes Identity' })
  await expect(provider).toBeFocused()
  await page.keyboard.press('Enter')
  await page.getByRole('button', { name: 'Simulate identity provider return' }).click()
  await page.getByRole('button', { name: 'Enter Console' }).click()
  await expect(page.getByRole('heading', { name: 'Welcome to OpenKubes' })).toBeVisible()

  await page.keyboard.press('Tab')
  const skip = page.getByRole('link', { name: 'Skip to content' })
  await expect(skip).toBeFocused()
  await page.keyboard.press('Enter')
  await expect(page.locator('#main-content')).toBeFocused()
})
