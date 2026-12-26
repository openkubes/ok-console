import { expect, test, type Page } from '@playwright/test'
import { resourceInventoryFixture } from '../src/addons/resourceExplorer/fixture'
import { assertWcagAa, openPrimaryNavigation, signInPrototype } from './support'
import { E2E_CURRENT_ORIGIN } from './ports'

// The pinned-clock current fixture keeps every cluster summary Current, which the per-cluster read requires.
test.use({ baseURL: E2E_CURRENT_ORIGIN })

type Inventory = ReturnType<typeof resourceInventoryFixture>
const RESOURCE_HEADER = 'x-openkubes-resource-inventory'

// The BFF fixture carries no resource inventory, so the BFF's own overview response is extended with a valid closed
// projection when (and only when) the Explorer negotiates it: the primary cluster (ok-shared) through /overview with
// the full openkubes.resource-inventory/v1, and ok-ai through ?workloadClusterId= with only the workload inventory of a
// released Producer. Authorization stays the BFF's.
const routeInventories = async (page: Page, mutate: (inventory: Inventory) => void = () => {}) => {
  const negotiated: string[] = []
  await page.route(/\/api\/console\/v0\/overview(?:\?|$)/, async route => {
    const response = await route.fetch()
    if (!response.ok()) return route.fulfill({ response })
    const body = await response.json()
    const request = route.request()
    if (request.headers()[RESOURCE_HEADER] !== 'v1') return route.fulfill({ response, json: body })
    const clusterId = new URL(request.url()).searchParams.get('workloadClusterId') ?? 'cluster-ok-shared'
    negotiated.push(clusterId)
    if (clusterId === 'cluster-ok-shared') {
      const inventory = resourceInventoryFixture(clusterId, body.meta.observedAt)
      mutate(inventory)
      body.data.resourceInventory = inventory
    } else if (clusterId === 'cluster-ok-ai') {
      delete body.data.resourceInventory
      body.data.workloadInventory = { schema: 'openkubes.workload-inventory/v1', clusterId, status: 'observed', observedAt: body.meta.observedAt, deployments: [{
        name: 'ai-observer', uid: 'ai-observer-uid', namespace: 'observations', resourceVersion: '19', readiness: 'Ready', desiredReplicas: 1, availableReplicas: 1,
        replicaSets: [{ name: 'ai-observer-rs', uid: 'ai-observer-rs-uid', resourceVersion: '22', readiness: 'Ready' }], events: [],
        pods: [{ name: 'ai-observer-5c4-q9z', uid: 'ai-observer-5c4-q9z-uid', resourceVersion: '23', replicaSet: 'ai-observer-rs', replicaSetUid: 'ai-observer-rs-uid',
          phase: 'Running', readiness: 'Ready', containers: [{ name: 'app', state: 'running', reason: null, ready: true, restartCount: 1 }], events: [] }],
      }] }
    }
    await route.fulfill({ response, json: body })
  })
  return negotiated
}

const noHorizontalOverflow = async (page: Page) =>
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(page.viewportSize()!.width)

const openExplorer = async (page: Page, cluster = 'cluster-ok-shared') => {
  await openPrimaryNavigation(page)
  const navigation = page.getByRole('navigation', { name: 'Primary navigation' })
  await navigation.getByRole('link', { name: /Add-ons/ }).click()
  await expect(page.getByRole('heading', { level: 1, name: 'Add-ons' })).toBeVisible()
  await page.getByRole('link', { name: 'Open Resource Explorer' }).click()
  await expect(page.getByRole('heading', { level: 1, name: 'Resource Explorer' })).toBeVisible()
  await expect(page).toHaveURL(/#\/addons\/resource-explorer$/)
  // Without a workload inventory in the overview the first released cluster is preselected; pick the primary cluster.
  await page.getByRole('region', { name: 'Resource Explorer' }).getByRole('combobox', { name: 'Cluster', exact: true }).selectOption(cluster)
}
const kinds = (page: Page) => page.getByRole('navigation', { name: 'Resource kinds' })
const openKind = (page: Page, label: string) => kinds(page).getByRole('button', { name: new RegExp(`^${label} `) }).click()

test('lists, filters, details and relates all nineteen kinds in every theme and viewport', async ({ page }, testInfo) => {
  const foreign: string[] = []
  page.on('request', request => { if (!request.url().startsWith(`${E2E_CURRENT_ORIGIN}/`)) foreign.push(request.url()) })
  const negotiated = await routeInventories(page)
  await signInPrototype(page)
  await openExplorer(page)

  const explorer = page.getByRole('region', { name: 'Resource Explorer' })
  await expect(explorer.getByRole('combobox', { name: 'Cluster', exact: true })).toHaveValue('cluster-ok-shared')
  await expect(kinds(page).getByRole('button')).toHaveCount(19)
  const pods = explorer.getByRole('region', { name: 'Pods on ok-shared' })
  await expect(pods.getByRole('rowheader')).toHaveCount(7)
  await expect(explorer.getByText('7 of 7 Pods')).toBeVisible()
  // Only the Explorer's own reads negotiate the resource inventory.
  expect(negotiated.length).toBeGreaterThan(0)

  for (const [label, count] of [['Deployments', 2], ['ReplicaSets', 2], ['StatefulSets', 1], ['DaemonSets', 1], ['Jobs', 1], ['CronJobs', 1],
    ['Services', 3], ['PersistentVolumeClaims', 1], ['Events', 3], ['Namespaces', 3], ['Nodes', 3], ['Ingresses', 2], ['NetworkPolicies', 2],
    ['HorizontalPodAutoscalers', 1], ['PodDisruptionBudgets', 1], ['ServiceAccounts', 4], ['PersistentVolumes', 1], ['StorageClasses', 2], ['Pods', 7]] as const) {
    await openKind(page, label)
    await expect(explorer.getByRole('region', { name: `${label} on ok-shared` }).getByRole('rowheader')).toHaveCount(count)
  }

  await explorer.getByRole('combobox', { name: 'Namespace', exact: true }).selectOption('demo')
  await expect(explorer.getByText('3 of 7 Pods')).toBeVisible()
  await expect(page).toHaveURL(/namespace=demo/)

  // Deployment → ReplicaSet → Pod → Service through the relationship links, every step in the address.
  await openKind(page, 'Deployments')
  await explorer.getByRole('region', { name: 'Deployments on ok-shared' }).getByRole('button', { name: 'web', exact: true }).click()
  const dialog = page.getByRole('dialog')
  await expect(dialog).toHaveAccessibleName('web')
  await expect(page).toHaveURL(/kind=deployments.*item=web-uid/)
  await dialog.getByRole('tab', { name: 'Related' }).click()
  await dialog.getByRole('button', { name: 'web-7c9d5', exact: true }).click()
  await expect(dialog).toHaveAccessibleName('web-7c9d5')
  await dialog.getByRole('tab', { name: 'Related' }).click()
  await dialog.getByRole('button', { name: 'web-7c9d5-abcde' }).click()
  await expect(dialog).toHaveAccessibleName('web-7c9d5-abcde')
  await expect(page).toHaveURL(/pod=web-7c9d5-abcde-uid/)
  await dialog.getByRole('tab', { name: 'Containers' }).click()
  await expect(dialog.getByText('ghcr.io/openkubes/demo-web:1.4.2')).toBeVisible()
  await dialog.getByRole('tab', { name: 'Related' }).click()
  await dialog.getByRole('list', { name: 'web-7c9d5-abcde relationships' }).getByRole('button', { name: 'web', exact: true }).click()
  await expect(dialog).toHaveAccessibleName('web')
  await expect(explorer.getByRole('region', { name: 'Services on ok-shared' })).toBeVisible()
  await expect(page.locator('body')).not.toContainText(/apiVersion|annotations:|kind: Pod|podIP/)
  // Back returns through the opened items.
  await page.goBack()
  await expect(dialog).toHaveAccessibleName('web-7c9d5-abcde')
  await page.keyboard.press('Escape')
  await expect(page.getByRole('dialog')).toHaveCount(0)

  for (const theme of ['Solarized Light', 'Light (Ice Blue)', 'Midnight']) {
    const name = theme.split(' ')[0].toLowerCase()
    await page.locator(`label[title="${theme}"]`).click()
    await openKind(page, 'Pods')
    await noHorizontalOverflow(page)
    await assertWcagAa(page, testInfo, `resource-explorer-${name}`)
    await page.screenshot({ path: testInfo.outputPath(`resource-explorer-${name}.png`), fullPage: true })
    await explorer.getByRole('region', { name: 'Pods on ok-shared' }).getByRole('button', { name: 'db-0' }).click()
    await expect(dialog.getByRole('region', { name: 'db-0 fields' })).toBeVisible()
    await noHorizontalOverflow(page)
    await assertWcagAa(page, testInfo, `resource-explorer-drawer-${name}`)
    await page.screenshot({ path: testInfo.outputPath(`resource-explorer-drawer-${name}.png`), fullPage: true })
    await page.keyboard.press('Escape')
    await expect(page.getByRole('dialog')).toHaveCount(0)
  }

  // Another cluster with a released Producer: the workload inventory is shown, every other kind honestly unavailable.
  await explorer.getByRole('combobox', { name: 'Cluster', exact: true }).selectOption('cluster-ok-ai')
  await expect(explorer.getByRole('region', { name: 'Pods on ok-ai' }).getByRole('rowheader')).toHaveText(['ai-observer-5c4-q9z'])
  await expect(explorer.getByText(/reports the workload inventory only/)).toBeVisible()
  await openKind(page, 'Services')
  await expect(explorer.getByRole('status')).toContainText('Services are not reported by this cluster')
  await expect(page.getByText('web-7c9d5-abcde')).toHaveCount(0)
  expect(foreign).toEqual([])
})

test('states withheld, forbidden, unavailable and truncated kinds of a restricted session', async ({ page }, testInfo) => {
  // What the BFF's R1 filter releases to a session limited to namespace demo (bff/security/assignments.test.ts).
  await routeInventories(page, inventory => {
    inventory.kinds.nodes = { status: 'withheld', truncated: false, items: [] }
    inventory.kinds.namespaces.items = inventory.kinds.namespaces.items.filter(item => item.name === 'demo')
    inventory.kinds.services = { status: 'withheld', truncated: false, items: [] }
    inventory.kinds.jobs = { status: 'forbidden', truncated: false, items: [] }
    inventory.kinds.cronjobs = { status: 'unavailable', truncated: false, items: [] }
    for (const kind of ['pods', 'deployments', 'replicasets', 'statefulsets', 'daemonsets', 'persistentvolumeclaims', 'events'] as const) {
      const entry = inventory.kinds[kind] as { items: { namespace: string }[] }
      entry.items = entry.items.filter(item => item.namespace === 'demo')
    }
    inventory.kinds.pods.truncated = true
  })
  await signInPrototype(page)
  await openExplorer(page)
  const explorer = page.getByRole('region', { name: 'Resource Explorer' })
  await expect(explorer.getByText(/Only part of the Pods list is shown/)).toBeVisible()
  await expect(kinds(page).getByRole('button', { name: 'Nodes hidden' })).toBeVisible()
  await openKind(page, 'Nodes')
  await expect(explorer.getByRole('alert')).toContainText('Nodes are cluster-wide and are not shown')
  await assertWcagAa(page, testInfo, 'resource-explorer-withheld')
  await page.screenshot({ path: testInfo.outputPath('resource-explorer-withheld.png'), fullPage: true })
  await openKind(page, 'Services')
  await expect(explorer.getByRole('alert')).toContainText('Kubernetes does not allow you to list Services')
  await openKind(page, 'Jobs')
  await expect(explorer.getByRole('status')).toContainText('not allowed to list Jobs')
  await openKind(page, 'CronJobs')
  await expect(explorer.getByRole('status')).toContainText('CronJobs are not reported by this cluster')
  await openKind(page, 'Namespaces')
  await expect(explorer.getByRole('region', { name: 'Namespaces on ok-shared' }).getByRole('rowheader')).toHaveText(['demo'])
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
  await expect(page.getByRole('alert')).toContainText("you don't have access to the resources of ok-ai")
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
  await expect(page.getByText('web-7c9d5-abcde')).toHaveCount(0)
})
