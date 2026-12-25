import { expect, test, type Page } from '@playwright/test'
import { assertWcagAa, openPrimaryNavigation, signInPrototype } from './support'

// GitOps and Skills roadmap preview (OK-270 Track A): reachable from the primary navigation, marked Planned, accessible
// and without horizontal overflow in every theme and viewport. That the page makes no request is a unit test.
const noHorizontalOverflow = async (page: Page) =>
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(page.viewportSize()!.width)

test('opens the GitOps and Skills roadmap preview from the navigation in every theme', async ({ page }, testInfo) => {
  await signInPrototype(page)
  await openPrimaryNavigation(page)
  const nav = page.getByRole('navigation', { name: 'Primary navigation' })
  const link = nav.getByRole('link', { name: /GitOps and Skills/ })
  await expect(link.getByText('Planned')).toBeVisible()
  await link.click()
  await expect(page).toHaveURL(/#\/gitops-skills$/)
  await expect(page.getByRole('heading', { level: 1, name: 'GitOps and Skills' })).toBeVisible()
  await expect(page.getByText('Target release: v1.3 (tentative)')).toBeVisible()
  await page.getByRole('button', { name: 'Changes state' }).click()
  await expect(page.getByRole('list', { name: 'Representative skills' }).getByRole('heading', { level: 3 })).toHaveText(['Blue-Green Deployment', 'Canary Deployment', 'Rollback'])

  for (const theme of ['Solarized Light', 'Light (Ice Blue)', 'Midnight']) {
    const name = theme.split(' ')[0].toLowerCase()
    await page.locator(`label[title="${theme}"]`).click()
    await noHorizontalOverflow(page)
    await assertWcagAa(page, testInfo, `gitops-skills-${name}`)
    await page.screenshot({ path: testInfo.outputPath(`gitops-skills-${name}.png`), fullPage: true })
  }
})

test('keeps the Planned badge in the collapsed sidebar tooltip', async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== 'chromium-desktop', 'The sidebar collapses on desktop widths')
  await signInPrototype(page)
  await page.getByRole('button', { name: 'Collapse navigation' }).click()
  const link = page.getByRole('navigation', { name: 'Primary navigation' }).getByRole('link', { name: /GitOps and Skills/ })
  await link.hover()
  // Collapsed, the label is clipped to 1px until hover or focus opens it as a tooltip: measure it, not mere visibility.
  const tooltip = link.locator(':scope > span')
  await expect.poll(async () => (await tooltip.boundingBox())?.width ?? 0).toBeGreaterThan(100)
  const badge = await link.getByText('Planned').boundingBox()
  expect(badge?.width ?? 0).toBeGreaterThan(30)
  await page.screenshot({ path: testInfo.outputPath('gitops-skills-collapsed.png') })
  await page.getByRole('button', { name: 'Expand navigation' }).click()
})
