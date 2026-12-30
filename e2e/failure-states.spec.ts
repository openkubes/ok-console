import { expect, test } from '@playwright/test'
import { assertUnavailableMetrics, assertCurrentFixture, injectBffFailure, signInPrototype, openKubesHeaders } from './support'
import { E2E_CURRENT_ORIGIN } from './ports'

test('default recorded fixtures show Unknown without failure injection', async ({ page }) => {
  await signInPrototype(page)
  const clusters = page.locator('.cluster-card')
  await expect(clusters).toHaveCount(4)
  await expect(clusters.getByText('Unknown', { exact: true })).toHaveCount(4)
  await expect(clusters.getByText('Ready', { exact: true })).toHaveCount(0)
  await expect(clusters.locator('.live-dot')).toHaveCount(0)
  await expect(page.getByRole('region', { name: 'Platform metrics' })).toContainText('Unavailable')
  await page.goto('/#/clusters')
  const management = page.locator('.cluster-table .table-row').filter({ hasText: 'ok-mgmt' })
  await expect(management).toContainText('Unknown')
  await management.getByRole('button', { name: 'Open ok-mgmt' }).click()
  await expect(page.locator('.title-actions .status')).toHaveText('Unknown')
  await expect(page.locator('.lifecycle-step .status')).toHaveCount(4)
  for (const stage of await page.locator('.lifecycle-step .status').all()) await expect(stage).toHaveText('Unknown')
})

for (const failure of ['stale', 'degraded'] as const) {
  test.describe(`${failure} injection on current fixtures`, () => {
    test.use({ baseURL: E2E_CURRENT_ORIGIN })
    test(`${failure} observations remain usable and visibly qualified`, async ({ page }) => {
      await assertCurrentFixture(page)
      await injectBffFailure(page, failure)
      await signInPrototype(page)
      if (failure === 'stale') await assertUnavailableMetrics(page)
      const status = page.getByRole('status')
      await expect(status).toBeVisible()
      await expect(status).toContainText(failure === 'stale' ? 'Some observations are stale' : 'The local failure injector omitted non-essential source data.')
      await expect(page.getByRole('heading', { name: 'Cluster posture' })).toBeVisible()
      if (failure === 'stale') {
        const clusters = page.locator('.cluster-card')
        await expect(clusters).toHaveCount(4)
        await expect(clusters.getByText('Unknown', { exact: true })).toHaveCount(4)
        await expect(clusters.getByText('Ready', { exact: true })).toHaveCount(0)
        await expect(page.getByRole('region', { name: 'Platform metrics' })).toContainText('Unavailable')
      }
    })
  })
}

for (const failure of ['forbidden', 'unavailable', 'incompatible'] as const) {
  test(`${failure} fails closed with a bounded correlation-bearing view`, async ({ page }) => {
    await injectBffFailure(page, failure)
    await page.goto('/')
    await page.getByRole('button', { name: 'Continue with OpenKubes Identity' }).click()
    await page.getByRole('button', { name: 'Simulate identity provider return' }).click()
    await page.getByRole('button', { name: 'Enter Console' }).click()

    const alert = page.getByRole('alert')
    // UAM-1 M1: a single sign-on session (this prototype sign-in is federated) whose observation is FORBIDDEN has no
    // Console access; every other failure keeps the generic view. Both stay bounded and correlation-bearing.
    await expect(alert).toContainText(failure === 'forbidden' ? 'No Console access' : 'Platform data is unavailable')
    await expect(alert).toContainText(/Correlation ID corr-[0-9a-f-]+/)
    await expect(alert).not.toContainText(/stack|exception|postgres|observed-state|cookie|authorization header/i)
    if (failure === 'unavailable') await expect(page.getByRole('button', { name: 'Retry safely' })).toBeVisible()
    // F-2: the failure view replaces the shell, so it must keep the session's own exit.
    await alert.getByRole('button', { name: /Sign out of/ }).click()
    await expect(page.getByRole('alert')).toHaveCount(0)
    await expect(page.getByRole('button', { name: 'Continue with OpenKubes Identity' })).toBeVisible()
  })
}

test('stale Current Evidence renders the affected cluster Unknown', async ({ page }) => {
  const { createServer } = await import('node:http')
  const { readFile } = await import('node:fs/promises')
  const { normalizeOpenKubesObservedState } = await import('../bff/adapters/openKubesObservedState.mjs')
  const { createConsoleBffHandler, prototypeAuthorizer } = await import('../bff/app.mjs')
  const fixture = JSON.parse(await readFile(new URL('../bff/fixtures/observed-state.json', import.meta.url), 'utf8'))
  for (const item of fixture.evidence) item.observedAt = fixture.observedAt
  const cluster = fixture.clusters[0]
  const evidence = fixture.evidence.find((item: { id: string }) => item.id === cluster.evidenceId)
  evidence.classification = 'Current'
  evidence.observedAt = new Date(Date.parse(fixture.observedAt) - 15 * 3600000).toISOString()
  const snapshot = normalizeOpenKubesObservedState({
    apiVersion: 'observed.openkubes.io/v0alpha2', kind: 'ConsoleObservedState',
    metadata: { observedAt: fixture.observedAt, sourceRevision: fixture.sourceRevision }, data: fixture,
  }, { now: () => new Date(fixture.observedAt) })
  const server = createServer(createConsoleBffHandler({ source: { readSnapshot: async () => snapshot }, authorizer: prototypeAuthorizer }))
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  try {
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('No fixture server address')
    await page.route('**/api/console/v0/**', async route => {
      const response = await fetch(`http://127.0.0.1:${address.port}${new URL(route.request().url()).pathname}`, { headers: openKubesHeaders(route.request()) })
      await route.fulfill({ status: response.status, contentType: 'application/json', body: await response.text() })
    })
    await signInPrototype(page)
    const affectedCluster = page.getByRole('article').filter({ hasText: cluster.name })
    await expect(affectedCluster.getByText('Unknown', { exact: true })).toBeVisible()
    await expect(affectedCluster.getByText('Ready', { exact: true })).toHaveCount(0)
    await affectedCluster.locator('button.card-main').click()
    await expect(page.getByRole('heading', { name: 'ok-mgmt', exact: true })).toBeVisible()
    const basis = page.locator('button.evidence-card').filter({ hasText: evidence.title })
    await expect(basis.getByText('Last observed: Ready', { exact: true })).toBeVisible()
    await expect(basis.locator('.status-ready')).toHaveCount(0)
    await basis.click()
    const drawer = page.getByRole('dialog')
    await expect(drawer).toContainText('Stale observation: older than the freshness window')
    await expect(drawer.getByText('Last observed: Ready', { exact: true })).toBeVisible()
    await expect(drawer.locator('.status-ready')).toHaveCount(0)
  } finally {
    try { if (!page.isClosed()) await page.unrouteAll({ behavior: 'ignoreErrors' }) }
    finally {
      server.closeAllConnections()
      await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
    }
  }
})
