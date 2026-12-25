import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { expect, test, type Page } from '@playwright/test'
import { assertWcagAa, openPrimaryNavigation, signInPrototype } from './support'
import { E2E_CURRENT_ORIGIN } from './ports'

// The pinned-clock current fixture keeps every cluster summary Current, which the inventory rows require.
test.use({ baseURL: E2E_CURRENT_ORIGIN })

// Optional review screenshots; the directory is supplied by the operator and never committed.
const screenshotDir = process.env.OK_E2E_SCREENSHOT_DIR

const container = (name: string, restartCount: number | null, state = 'running', reason: string | null = null) =>
  ({ name, state, reason, ready: state === 'running', restartCount })
const pod = (name: string, rs: string, phase: string, readiness: string, containers: unknown[], events: unknown[] | null = []) => ({
  name, uid: `${name}-uid`, resourceVersion: '31', replicaSet: rs, replicaSetUid: `${rs}-uid`, phase, readiness, containers, events,
})
const deployment = (name: string, namespace: string, desired: number, available: number, pods: unknown[], events: unknown[] | null = []) => ({
  name, uid: `${name}-uid`, namespace, resourceVersion: '19', readiness: available >= desired ? 'Ready' : 'Pending',
  desiredReplicas: desired, availableReplicas: available,
  replicaSets: [{ name: `${name}-rs`, uid: `${name}-rs-uid`, resourceVersion: '22', readiness: available >= desired ? 'Ready' : 'Pending' }],
  pods, events,
})

// The BFF fixture carries no workload inventory, so the overview response is extended with a valid bounded projection.
const routeInventory = async (page: Page) => {
  await page.route(/\/api\/console\/v0\/overview(?:\?|$)/, async route => {
    const response = await route.fetch()
    if (!response.ok()) return route.fulfill({ response })
    const body = await response.json()
    const observedAt: string = body.meta.observedAt
    const minutesAgo = (minutes: number) => new Date(Date.parse(observedAt) - minutes * 60_000).toISOString().replace(/\.\d+Z$/, 'Z')
    if (!new URL(route.request().url()).searchParams.get('workloadClusterId')) body.data.workloadInventory = {
      schema: 'openkubes.workload-inventory/v1', clusterId: 'cluster-ok-shared', status: 'observed', observedAt,
      deployments: [
        deployment('console-host', 'observations', 2, 2, [
          pod('console-host-6f9-a', 'console-host-rs', 'Running', 'Ready', [container('console', 0), container('proxy', 1)]),
          pod('console-host-6f9-b', 'console-host-rs', 'Running', 'Ready', [container('console', 0), container('proxy', 0)],
            [{ uid: 'e-pulled', type: 'Normal', reason: 'Pulled', observedAt: minutesAgo(12), count: 1 }]),
        ], [{ uid: 'e-scaled', type: 'Normal', reason: 'ScalingReplicaSet', observedAt: minutesAgo(40), count: 1 }]),
        deployment('worker', 'jobs', 3, 1, [
          pod('worker-7d9-abc', 'worker-rs', 'Running', 'Pending', [container('worker', 14, 'waiting', 'CrashLoopBackOff')],
            [{ uid: 'e-backoff', type: 'Warning', reason: 'BackOff', observedAt: minutesAgo(2), count: 37 }]),
          pod('worker-7d9-def', 'worker-rs', 'Pending', 'Pending', [container('worker', 0, 'waiting', 'ContainerCreating')],
            [{ uid: 'e-sched', type: 'Warning', reason: 'FailedScheduling', observedAt: minutesAgo(5), count: 6 }]),
          pod('worker-7d9-ghi', 'worker-rs', 'Running', 'Ready', [container('worker', 3)]),
        ], [{ uid: 'e-create', type: 'Normal', reason: 'SuccessfulCreate', observedAt: minutesAgo(30), count: 3 }]),
        deployment('metrics-relay', 'observations', 1, 0, [
          pod('metrics-relay-5c4-x', 'metrics-relay-rs', 'Failed', 'Failed', [container('relay', 6, 'terminated', 'OOMKilled')],
            [{ uid: 'e-unhealthy', type: 'Warning', reason: 'Unhealthy', observedAt: minutesAgo(9), count: 11 }]),
        ], null),
      ],
    }
    await route.fulfill({ response, json: body })
  })
}

const openCluster = async (page: Page, name: string) => {
  await openPrimaryNavigation(page)
  await page.getByRole('navigation', { name: 'Primary navigation' }).getByRole('link', { name: /^Clusters / }).click()
  await expect(page.getByRole('heading', { name: 'Clusters', exact: true })).toBeVisible()
  await page.getByRole('button', { name: `Open ${name}`, exact: true }).click()
  await expect(page.getByRole('heading', { name, level: 1 })).toBeVisible()
}

const selectAppearance = async (page: Page, name: string) => {
  const radio = page.getByRole('group', { name: 'Appearance' }).getByRole('radio', { name, exact: true })
  await radio.focus()
  await page.keyboard.press('Space')
  await expect(radio).toBeChecked()
}

test('shows cluster health tiles, Pod readiness, restart hotspots and Warning-first events from the released inventory', async ({ page }, testInfo) => {
  await routeInventory(page)
  await signInPrototype(page)

  // Platform Overview: fleet readiness beside the existing metric tiles.
  const fleet = page.getByRole('region', { name: 'Fleet readiness' })
  await expect(fleet.getByRole('img', { name: /^Cluster readiness: \d+ of \d+ clusters? Ready/ })).toBeVisible()
  await assertWcagAa(page, testInfo, 'platform-overview-fleet-readiness')

  await openCluster(page, 'ok-shared')
  const health = page.getByRole('region', { name: 'Cluster health' })
  await expect(health.getByRole('note')).toContainText('cover the configured namespaces only (jobs, observations), not the whole cluster')
  await expect(health.locator('article', { hasText: 'Deployments available' })).toContainText('1 of 3')
  await expect(health.locator('article', { hasText: 'Deployments available' })).toContainText('3 of 6 desired replicas available')
  await expect(health.locator('article', { hasText: 'Pods ready' })).toContainText('3 of 6')
  await expect(health.locator('article', { hasText: 'Restarting containers' })).toContainText('Most restarts: worker (14)')
  await expect(health.getByRole('img', { name: 'Pod readiness: 3 of 6 Pods Ready, 2 Not ready, 1 Failed, 0 Unknown.' })).toBeVisible()

  const hotspots = health.getByRole('region', { name: 'Restart hotspots' })
  await expect(hotspots.getByRole('row').nth(1)).toContainText('worker')
  await expect(hotspots.getByRole('row').nth(1)).toContainText('14')

  const events = health.getByRole('region', { name: 'Recent Kubernetes events' })
  const rows = events.getByRole('row')
  await expect(rows).toHaveCount(7)
  for (const index of [1, 2, 3]) await expect(rows.nth(index).getByRole('cell').first()).toHaveText('Warning')
  await expect(rows.nth(1)).toContainText('BackOff')
  await expect(rows.nth(4).getByRole('cell').first()).toHaveText('Normal')
  await expect(health.getByText(/Events not released for 1 object/)).toBeVisible()

  // Review screenshots in the default order, before any sorting.
  if (screenshotDir) {
    mkdirSync(screenshotDir, { recursive: true })
    const viewport = testInfo.project.name.replace('chromium-', '')
    for (const [theme, label] of [['light', 'Light (Ice Blue)'], ['dark', 'Midnight']] as const) {
      await selectAppearance(page, label)
      await page.screenshot({ path: join(screenshotDir, `cluster-health-${theme}-${viewport}.png`), fullPage: true, animations: 'disabled' })
      await page.getByRole('button', { name: '← All clusters' }).click()
      await openPrimaryNavigation(page)
      await page.getByRole('navigation', { name: 'Primary navigation' }).getByRole('link', { name: /^Platform Overview / }).click()
      await expect(fleet).toBeVisible()
      await page.screenshot({ path: join(screenshotDir, `platform-overview-${theme}-${viewport}.png`), fullPage: true, animations: 'disabled' })
      await openCluster(page, 'ok-shared')
    }
    await selectAppearance(page, 'Light (Ice Blue)')
  }

  // Keyboard: the events table is a focusable scroll region and its sort headers are buttons.
  await events.focus()
  await expect(events).toBeFocused()
  await events.getByRole('button', { name: /^Count/ }).press('Enter')
  await expect(events.getByRole('columnheader', { name: /Count/ })).toHaveAttribute('aria-sort', 'ascending')

  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(page.viewportSize()!.width)
  await assertWcagAa(page, testInfo, 'cluster-overview-health')

  await selectAppearance(page, 'Midnight')
  await expect(page.locator('.app-shell')).toHaveAttribute('data-ui', 'dark')
  await assertWcagAa(page, testInfo, 'cluster-overview-health-dark')
})

test('names an absent workload inventory instead of showing zero', async ({ page }) => {
  await signInPrototype(page)
  await openCluster(page, 'ok-mgmt')
  const health = page.getByRole('region', { name: 'Cluster health' })
  await expect(health.locator('article', { hasText: 'Workload inventory' })).toContainText('Not reported')
  await expect(health.getByRole('img')).toHaveCount(0)
})
