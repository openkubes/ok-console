import { expect, test, type Page } from '@playwright/test'
import { assertWcagAa, openPrimaryNavigation, signInPrototype } from './support'

// Console v1.2.7 visibility.all (A5, A6, A10): the browser shows the ClusterList display rows as a separate, non-interactive
// section and never addresses them in another request. The prototype BFF has no OIDC gate, so the block is added to the
// real ClusterList response at the network boundary.
const rows = [
  { name: 'ok-peer-a', role: 'Workload cluster', readiness: 'Ready', kubernetesVersion: 'v1.34.1', freshness: 'Current', observedAt: '2026-08-21T17:59:00Z' },
  { name: 'ok-peer-b', role: 'Infrastructure plane', readiness: 'Unknown', kubernetesVersion: 'unknown', freshness: 'Stale', observedAt: null },
]
const withVisibility = async (page: Page, visibility: unknown) => {
  const urls: string[] = []
  page.on('request', request => urls.push(request.url()))
  await page.route('**/api/console/v0/clusters', async route => {
    const response = await route.fetch()
    const body = await response.json()
    body.data.visibility = visibility
    await route.fulfill({ response, json: body })
  })
  return urls
}
const openClusters = async (page: Page) => {
  await openPrimaryNavigation(page)
  await page.getByRole('navigation', { name: 'Primary navigation' }).getByRole('link', { name: /^Clusters / }).click()
  await expect(page.getByRole('heading', { name: 'Clusters', exact: true })).toBeVisible()
}

test('shows display-only rows below the assigned clusters without requesting anything for them', async ({ page }, testInfo) => {
  const urls = await withVisibility(page, { status: 'available', clusters: rows })
  await signInPrototype(page)
  await openClusters(page)
  const section = page.getByRole('region', { name: 'Other clusters of this installation' })
  await expect(section).toBeVisible()
  const table = section.getByRole('table', { name: 'Clusters visible to you' })
  await expect(table.getByRole('row')).toHaveCount(3)
  await expect(table).toContainText('ok-peer-a')
  await expect(table).toContainText('ok-peer-b')
  await expect(section).toContainText('grants no Kubernetes, resource or operations access')
  await expect(section.locator('a, button, input, select')).toHaveCount(0)
  // The operational cluster table is unchanged and the display rows never enter it.
  await expect(page.locator('.cluster-table .table-row').filter({ hasText: 'ok-peer-a' })).toHaveCount(0)
  await assertWcagAa(page, testInfo, 'clusters-visibility')
  await page.waitForTimeout(500)
  expect(urls.filter(url => /ok-peer-/.test(url))).toEqual([])
})

for (const [reason, text] of [['signInRequired', 'Sign in again'], ['notAuthorized', 'not available for this session']] as const) {
  test(`explains ${reason} without rows`, async ({ page }) => {
    await withVisibility(page, { status: 'unavailable', reason, clusters: [] })
    await signInPrototype(page)
    await openClusters(page)
    const section = page.getByRole('region', { name: 'Other clusters of this installation' })
    await expect(section.getByRole('status')).toContainText(text)
    await expect(section.getByRole('table')).toHaveCount(0)
  })
}

test('rejects a response whose visibility rows carry a cluster ID, so nothing from it is shown', async ({ page }) => {
  await withVisibility(page, { status: 'available', clusters: [{ ...rows[0], id: 'cluster-ok-peer-a' }] })
  await signInPrototype(page).catch(() => {})
  await page.goto('/#/clusters')
  await expect(page.getByText('ok-peer-a')).toHaveCount(0)
})
