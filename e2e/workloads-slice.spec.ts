import { expect, test } from '@playwright/test'
import { assertWcagAa, signInPrototype } from './support'
import { E2E_CURRENT_ORIGIN } from './ports'

test.use({ baseURL: E2E_CURRENT_ORIGIN })

test('places the cluster selector before live inventory and switches the inventory scope', async ({ page }, testInfo) => {
  await page.route(/\/api\/console\/v0\/overview(?:\?|$)/, async route => {
    const response = await route.fetch()
    if (!response.ok()) return route.fulfill({ response })
    const body = await response.json()
    const clusterId = new URL(route.request().url()).searchParams.get('workloadClusterId') ?? 'cluster-ok-shared'
    const name = clusterId === 'cluster-ok-ai' ? 'ai-observer' : 'console-host'
    body.data.workloadInventory = {
      schema: 'openkubes.workload-inventory/v1', clusterId, status: 'observed', observedAt: body.meta.observedAt,
      deployments: [{
        name, uid: name, namespace: 'observations', resourceVersion: '19', readiness: 'Ready',
        desiredReplicas: 1, availableReplicas: 1, replicaSets: [], pods: [], events: null,
      }],
    }
    await route.fulfill({ response, json: body })
  })
  await signInPrototype(page)
  // Console 0.1.1: Resource Explorer replaces Workloads in the navigation; the Workloads page keeps its address.
  await expect(page.getByRole('navigation', { name: 'Primary navigation' }).getByRole('link', { name: /^Workloads / })).toHaveCount(0)
  await page.evaluate(() => { window.location.hash = '#/workloads' })
  await expect(page.getByRole('heading', { level: 1, name: 'Workloads' })).toBeVisible()

  const filter = page.getByRole('combobox', { name: 'Filter workloads by cluster' })
  const inventory = page.getByRole('region', { name: 'Live Kubernetes workload inventory' })
  await expect(page.getByRole('option', { name: 'All clusters', exact: true })).toBeAttached()
  await expect(inventory.getByRole('heading', { name: 'Live Kubernetes inventory on ok-shared' })).toBeVisible()
  await expect(inventory.getByRole('button', { name: /^console-host Deployment · observations/ })).toBeVisible()
  await expect(page.getByText(/^Detailed live inventory is shown one cluster at a time/)).toBeVisible()
  const above = await filter.boundingBox()
  const below = await inventory.boundingBox()
  expect(above!.y + above!.height).toBeLessThan(below!.y)

  await filter.selectOption('ok-ai')
  await expect(inventory.getByRole('heading', { name: 'Live Kubernetes inventory on ok-ai' })).toBeVisible()
  await expect(inventory.getByRole('button', { name: /^ai-observer Deployment · observations/ })).toBeVisible()
  await expect(page.getByRole('button', { name: /^console-host Deployment/ })).toHaveCount(0)
  await expect(page.getByText(/Detailed live inventory is shown one cluster at a time/)).toHaveCount(0)
  await assertWcagAa(page, testInfo, 'workload-filter')
})
