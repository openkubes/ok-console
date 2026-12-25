import { expect, test, type Page } from '@playwright/test'
import { assertWcagAa, openPrimaryNavigation, signInPrototype } from './support'
import { E2E_CURRENT_ORIGIN } from './ports'

// The pinned-clock current fixture keeps every cluster summary Current, which the per-cluster read requires.
test.use({ baseURL: E2E_CURRENT_ORIGIN })

const pod = (name: string, replicaSet: string, readiness: 'Ready' | 'Pending', restartCount: number) => ({
  name, uid: `${name}-uid`, resourceVersion: '23', replicaSet, replicaSetUid: `${replicaSet}-uid`, phase: 'Running', readiness,
  containers: [{ name: 'app', state: readiness === 'Ready' ? 'running' : 'waiting', reason: readiness === 'Ready' ? null : 'CrashLoopBackOff',
    ready: readiness === 'Ready', restartCount }],
  events: [],
})
const deployment = (name: string, namespace: string, pods: ReturnType<typeof pod>[]) => ({
  name, uid: `${name}-uid`, namespace, resourceVersion: '19', readiness: pods.every(item => item.readiness === 'Ready') ? 'Ready' : 'Pending',
  desiredReplicas: pods.length, availableReplicas: pods.filter(item => item.readiness === 'Ready').length,
  replicaSets: [{ name: `${name}-rs`, uid: `${name}-rs-uid`, resourceVersion: '22', readiness: 'Ready' }], pods, events: [],
})

// The BFF fixture carries no workload inventory, so the BFF's own overview response is extended with a valid bounded
// projection: the primary cluster through /overview and ok-ai through ?workloadClusterId=. Authorization stays the BFF's.
const routeInventories = async (page: Page) => {
  await page.route(/\/api\/console\/v0\/overview(?:\?|$)/, async route => {
    const response = await route.fetch()
    if (!response.ok()) return route.fulfill({ response })
    const body = await response.json()
    const clusterId = new URL(route.request().url()).searchParams.get('workloadClusterId') ?? 'cluster-ok-shared'
    const deployments = clusterId === 'cluster-ok-shared' ? [
      deployment('console-host', 'observations', [pod('console-host-6f7-x2k', 'console-host-rs', 'Ready', 0)]),
      deployment('worker', 'jobs', [pod('worker-7d9-abc', 'worker-rs', 'Pending', 4), pod('worker-7d9-def', 'worker-rs', 'Ready', 0)]),
    ] : clusterId === 'cluster-ok-ai' ? [deployment('ai-observer', 'observations', [pod('ai-observer-5c4-q9z', 'ai-observer-rs', 'Ready', 1)])] : undefined
    if (deployments) body.data.workloadInventory = { schema: 'openkubes.workload-inventory/v1', clusterId, status: 'observed', observedAt: body.meta.observedAt, deployments }
    await route.fulfill({ response, json: body })
  })
}

const noHorizontalOverflow = async (page: Page) =>
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(page.viewportSize()!.width)

const openExplorer = async (page: Page) => {
  await openPrimaryNavigation(page)
  const navigation = page.getByRole('navigation', { name: 'Primary navigation' })
  await navigation.getByRole('link', { name: /Add-ons/ }).click()
  await expect(page.getByRole('heading', { level: 1, name: 'Add-ons' })).toBeVisible()
  await page.getByRole('link', { name: 'Open Resource Explorer' }).click()
  await expect(page.getByRole('heading', { level: 1, name: 'Resource Explorer' })).toBeVisible()
  await expect(page).toHaveURL(/#\/addons\/resource-explorer$/)
}

test('lists, filters and details the released Pods in every theme and viewport', async ({ page }, testInfo) => {
  const foreign: string[] = []
  page.on('request', request => { if (!request.url().startsWith(`${E2E_CURRENT_ORIGIN}/`)) foreign.push(request.url()) })
  await routeInventories(page)
  await signInPrototype(page)
  await openExplorer(page)

  const explorer = page.getByRole('region', { name: 'Resource Explorer' })
  await expect(explorer.getByRole('combobox', { name: 'Cluster', exact: true })).toHaveValue('cluster-ok-shared')
  await expect(explorer.getByRole('note')).toContainText('up to 24 Deployments and 40 Pods per Deployment')
  const table = explorer.getByRole('region', { name: 'Pods on ok-shared' })
  await expect(table.getByRole('rowheader')).toHaveText(['worker-7d9-abc', 'worker-7d9-def', 'console-host-6f7-x2k'])
  await expect(explorer.getByText('3 of 3 Pods')).toBeVisible()

  await explorer.getByRole('combobox', { name: 'Namespace', exact: true }).selectOption('jobs')
  await expect(explorer.getByText('2 of 3 Pods')).toBeVisible()
  const podButton = table.getByRole('button', { name: 'worker-7d9-abc' })
  await podButton.click()
  // The Pod detail is a side drawer with tabs; the Pod is part of the Explorer address.
  await expect(page.getByRole('dialog', { name: 'worker-7d9-abc' })).toBeVisible()
  await expect(page).toHaveURL(/#\/addons\/resource-explorer\?.*pod=worker-7d9-abc-uid/)
  const detail = explorer.getByRole('region', { name: 'worker-7d9-abc details' })
  await expect(detail).toContainText('It is not the Kubernetes object')
  await expect(detail.getByRole('region', { name: 'worker-7d9-abc released fields' })).toContainText('worker-rs')
  await detail.getByRole('tab', { name: 'Containers & events' }).click()
  await expect(detail.getByRole('cell', { name: 'CrashLoopBackOff' })).toBeVisible()
  await expect(page.locator('body')).not.toContainText(/apiVersion|kind: Pod/)
  await page.keyboard.press('Escape')
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await expect(podButton).toBeFocused()
  await expect(page).not.toHaveURL(/pod=/)

  for (const theme of ['Solarized Light', 'Light (Ice Blue)', 'Midnight']) {
    const name = theme.split(' ')[0].toLowerCase()
    await page.locator(`label[title="${theme}"]`).click()
    // Each theme is checked with the Pod drawer open, then without it for the navigation.
    await podButton.click()
    await expect(detail.getByRole('region', { name: 'worker-7d9-abc released fields' })).toBeVisible()
    await noHorizontalOverflow(page)
    await assertWcagAa(page, testInfo, `resource-explorer-${name}`)
    await page.screenshot({ path: testInfo.outputPath(`resource-explorer-${name}.png`), fullPage: true })
    await page.keyboard.press('Escape')
    await expect(page.getByRole('dialog')).toHaveCount(0)
    if (testInfo.project.name === 'chromium-compact') {
      // The expanded mobile navigation, with Add-ons marked as the current location.
      await openPrimaryNavigation(page)
      const navigation = page.getByRole('navigation', { name: 'Primary navigation' })
      await expect(navigation.getByRole('link', { name: /Add-ons/ })).toHaveAttribute('aria-current', 'location')
      await noHorizontalOverflow(page)
      await assertWcagAa(page, testInfo, `expanded-navigation-${name}`)
      await page.screenshot({ path: testInfo.outputPath(`navigation-expanded-${name}.png`) })
      await page.locator('.menu-close').click()
      await expect(page.getByRole('button', { name: 'Open navigation' })).toBeVisible()
    }
  }

  // Another cluster: rows of ok-shared are cleared and only the per-cluster read is shown.
  await explorer.getByRole('combobox', { name: 'Cluster', exact: true }).selectOption('cluster-ok-ai')
  await expect(explorer.getByRole('region', { name: 'Pods on ok-ai' }).getByRole('rowheader')).toHaveText(['ai-observer-5c4-q9z'])
  await expect(page.getByText('worker-7d9-abc')).toHaveCount(0)
  expect(foreign).toEqual([])
})

test('shows a BFF 403 for a selected cluster as denied without rows', async ({ page }, testInfo) => {
  await routeInventories(page)
  await signInPrototype(page)
  await openExplorer(page)
  // The real BFF answers 403 through its test failure injection for the per-cluster read only.
  await page.route(/\/api\/console\/v0\/overview\?workloadClusterId=/, async route => {
    const target = new URL(route.request().url())
    target.searchParams.set('failure', 'forbidden')
    await route.continue({ url: target.href })
  })
  const denied = page.waitForResponse(response => response.url().includes('workloadClusterId=cluster-ok-ai') && response.status() === 403)
  await page.getByRole('combobox', { name: 'Cluster', exact: true }).selectOption('cluster-ok-ai')
  await denied
  await expect(page.getByRole('alert')).toContainText('not permitted to read the Pod inventory of ok-ai')
  await expect(page.getByRole('region', { name: /^Pods on / })).toHaveCount(0)
  await assertWcagAa(page, testInfo, 'resource-explorer-denied')
})

test('ends the Console session when the per-cluster read answers 401', async ({ page }) => {
  await routeInventories(page)
  await signInPrototype(page)
  await openExplorer(page)
  // The prototype test BFF needs no session cookie, so the 401 is answered at the network boundary. The BFF's own 401
  // for ended, expired, revoked or insufficient sessions is covered by bff/openKubesObservedState.test.ts.
  await page.route(/\/api\/console\/v0\/overview\?workloadClusterId=/, route =>
    route.fulfill({ status: 401, contentType: 'application/json', body: '{}' }))
  await page.getByRole('combobox', { name: 'Cluster', exact: true }).selectOption('cluster-ok-ai')
  await expect(page.getByRole('button', { name: 'Continue with OpenKubes Identity' })).toBeVisible()
  await expect(page.getByText('worker-7d9-abc')).toHaveCount(0)
})

test('shows Deployments and ReplicaSets from the same released inventory', async ({ page }, testInfo) => {
  await routeInventories(page)
  await signInPrototype(page)
  await openExplorer(page)
  const explorer = page.getByRole('region', { name: 'Resource Explorer' })
  const kinds = explorer.getByRole('group', { name: 'Resource kind' })
  await kinds.getByRole('button', { name: 'Deployments', exact: true }).click()
  const deployments = explorer.getByRole('region', { name: 'Deployments on ok-shared' })
  await expect(deployments.getByRole('rowheader')).toHaveText(['worker', 'console-host'])
  await deployments.getByRole('button', { name: 'worker', exact: true }).click()
  await expect(page.getByRole('dialog', { name: 'worker' })).toBeVisible()
  await expect(page).toHaveURL(/kind=deployments.*item=worker-uid/)
  await page.getByRole('tab', { name: 'Pods' }).click()
  await expect(page.getByRole('region', { name: 'Pods of worker' }).getByRole('rowheader')).toHaveText(['worker-7d9-abc', 'worker-7d9-def'])
  await assertWcagAa(page, testInfo, 'resource-explorer-deployment-drawer')
  await page.keyboard.press('Escape')
  await kinds.getByRole('button', { name: 'ReplicaSets', exact: true }).click()
  await expect(explorer.getByRole('region', { name: 'ReplicaSets on ok-shared' }).getByRole('rowheader')).toHaveText(['worker-rs', 'console-host-rs'])
  await expect(page.locator('body')).not.toContainText(/apiVersion|kind: Deployment/)
})
