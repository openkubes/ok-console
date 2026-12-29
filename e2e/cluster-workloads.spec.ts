import { expect, test, type Page } from '@playwright/test'
import { assertWcagAa, openPrimaryNavigation, signInPrototype } from './support'
import { E2E_CURRENT_ORIGIN } from './ports'

// The pinned-clock current fixture keeps every cluster summary Current, which the per-cluster read requires.
test.use({ baseURL: E2E_CURRENT_ORIGIN })

const deployment = (name: string, namespace: string, readiness: 'Ready' | 'Pending', pods: unknown[] = [], replicaSets: unknown[] = []) => ({
  name, uid: `${name}-uid`, namespace, resourceVersion: '19', readiness,
  desiredReplicas: 1, availableReplicas: readiness === 'Ready' ? 1 : 0, replicaSets, pods, events: [],
})

// The BFF fixture carries no workload inventory, so the overview response is extended with a valid
// bounded projection: the primary cluster through /overview, ok-ai through ?workloadClusterId=.
const routeInventories = async (page: Page) => {
  await page.route(/\/api\/console\/v0\/overview(?:\?|$)/, async route => {
    const response = await route.fetch()
    if (!response.ok()) return route.fulfill({ response })
    const body = await response.json()
    const clusterId = new URL(route.request().url()).searchParams.get('workloadClusterId') ?? 'cluster-ok-shared'
    const observedAt = body.meta.observedAt
    const deployments = clusterId === 'cluster-ok-shared' ? [
      deployment('console-host', 'observations', 'Ready'),
      deployment('worker', 'jobs', 'Pending', [{
        name: 'worker-7d9-abc', uid: 'worker-pod', resourceVersion: '23', replicaSet: 'worker-7d9', replicaSetUid: 'worker-rs',
        phase: 'Running', readiness: 'Pending',
        containers: [{ name: 'worker', state: 'waiting', reason: 'CrashLoopBackOff', ready: false, restartCount: 4 }],
        events: [{ uid: 'worker-event', type: 'Warning', reason: 'BackOff', observedAt, count: 3 }],
      }], [{ name: 'worker-7d9', uid: 'worker-rs', resourceVersion: '22', readiness: 'Pending' }]),
    ] : clusterId === 'cluster-ok-ai' ? [deployment('ai-observer', 'observations', 'Ready')] : undefined
    if (deployments) body.data.workloadInventory = { schema: 'openkubes.workload-inventory/v1', clusterId, status: 'observed', observedAt, deployments }
    await route.fulfill({ response, json: body })
  })
}

const openCluster = async (page: Page, name: string) => {
  const clustersHeading = page.getByRole('heading', { name: 'Clusters', exact: true })
  // Navigate only when needed: on a compact viewport the menu closes on a page change, not on a no-op navigation.
  if (!await clustersHeading.isVisible()) {
    await openPrimaryNavigation(page)
    await page.getByRole('navigation', { name: 'Primary navigation' }).getByRole('link', { name: /^Clusters / }).click()
  }
  await expect(clustersHeading).toBeVisible()
  await page.getByRole('button', { name: `Open ${name}`, exact: true }).click()
  await expect(page.getByRole('heading', { name, level: 1 })).toBeVisible()
  return page.getByRole('tablist', { name: 'Cluster detail' })
}

test('shows the selected cluster\'s workload inventory in its Workloads tab', async ({ page }, testInfo) => {
  await routeInventories(page)
  await signInPrototype(page)

  const tabs = await openCluster(page, 'ok-shared')
  const workloadsTab = tabs.getByRole('tab', { name: 'Workloads' })
  await expect(workloadsTab).toBeVisible()
  // Workloads follows Evidence; Changes and Virtual Machines, when present, come after it.
  await expect(tabs.getByRole('tab').nth(3)).toHaveText('Evidence')
  await expect(tabs.getByRole('tab').nth(4)).toHaveText('Workloads')
  await workloadsTab.click()
  await expect(workloadsTab).toHaveAttribute('aria-selected', 'true')

  const panel = page.getByRole('tabpanel', { name: 'Workloads' })
  const inventory = panel.getByRole('region', { name: 'Live Kubernetes workload inventory' })
  await expect(inventory.getByRole('heading', { name: 'Live Kubernetes inventory on ok-shared' })).toBeVisible()
  await expect(inventory.getByText('2 of 2')).toBeVisible()
  // Deployments are the only observed type: no Type filter, the type is shown in each row.
  await expect(inventory.getByLabel('Type')).toHaveCount(0)
  await expect(inventory.getByLabel('Status').locator('option')).toHaveText(['All', 'Ready', 'Pending'])

  await inventory.getByLabel('Status').selectOption('Pending')
  await expect(inventory.getByText('1 of 2')).toBeVisible()
  await inventory.getByLabel('Namespace').selectOption('observations')
  await expect(inventory.getByText('No workloads match')).toBeVisible()
  await inventory.getByRole('status').getByRole('button', { name: 'Clear filters' }).click()
  await expect(inventory.getByText('2 of 2')).toBeVisible()
  await expect(inventory.getByRole('button', { name: 'Clear filters' })).toHaveCount(0)

  const worker = inventory.getByRole('button', { name: /^worker Deployment · jobs/ })
  await expect(worker).toHaveAttribute('aria-expanded', 'false')
  await worker.click()
  await expect(worker).toHaveAttribute('aria-expanded', 'true')
  const detail = inventory.getByRole('region', { name: 'Deployment details' })
  await expect(detail.getByRole('heading', { name: 'jobs/worker Pods' })).toBeVisible()
  await detail.getByRole('button', { name: 'worker-7d9-abc' }).click()
  const pod = detail.getByRole('region', { name: 'Pod details' })
  await expect(pod.getByRole('cell', { name: 'CrashLoopBackOff' })).toBeVisible()
  await expect(pod.getByRole('cell', { name: '4', exact: true })).toBeVisible()
  await expect(pod.getByRole('cell', { name: 'BackOff', exact: true })).toBeVisible()
  await expect(pod.getByText('Ask OK AI about this Pod')).toBeVisible()

  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(page.viewportSize()!.width)
  await assertWcagAa(page, testInfo, 'cluster-workloads')

  // Another cluster keeps its own context and uses the per-cluster read.
  await page.getByRole('button', { name: '← All clusters' }).click()
  const aiTabs = await openCluster(page, 'ok-ai')
  await aiTabs.getByRole('tab', { name: 'Workloads' }).click()
  const aiInventory = page.getByRole('tabpanel', { name: 'Workloads' })
  await expect(aiInventory.getByRole('heading', { name: 'Live Kubernetes inventory on ok-ai' })).toBeVisible()
  await expect(aiInventory.getByRole('button', { name: /^ai-observer Deployment · observations/ })).toBeVisible()
  await expect(aiInventory.getByRole('button', { name: /^console-host/ })).toHaveCount(0)

  // A cluster without a reported inventory has no Workloads tab. The absence is asserted only after ok-mgmt's own
  // inventory read has been answered; before that, no tab is not yet an answer.
  await page.getByRole('button', { name: '← All clusters' }).click()
  const managementRead = page.waitForResponse(response => response.request().headers()['x-openkubes-resource-inventory'] === 'v1'
    && new URL(response.url()).pathname.endsWith('/overview') && !new URL(response.url()).search)
  const managementTabs = await openCluster(page, 'ok-mgmt')
  expect((await managementRead).ok()).toBe(true)
  await expect(managementTabs.getByRole('tab', { name: 'Overview' })).toBeVisible()
  await expect(managementTabs.getByRole('tab', { name: 'Workloads' })).toHaveCount(0)
  // Background refreshes keep reading the overview: stop intercepting and let running rewrites finish (their errors
  // still fail the test) before the context closes, so no reply is disposed mid-rewrite.
  await page.unrouteAll({ behavior: 'wait' })
})
