import assert from 'node:assert/strict'
import { once } from 'node:events'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { chromium, expect } from '@playwright/test'
import { launchTrustedChromium } from './okai-functional/browser-trust.mjs'

const origin = 'https://127.0.0.1:58776'
const [directory, mode, replicas, revision] = process.argv.slice(2)
assert.ok(['open', 'test'].includes(mode))
const browser = await launchTrustedChromium(chromium, await readFile(join(directory, 'web.crt')), {
  headless: mode === 'test', viewport: null, timeout: 12_000,
  ...(mode === 'test' ? { args: ['--window-size=1120,700'] } : {}),
})
try {
  const { context } = browser
  await context.route('**/*', route =>
    new URL(route.request().url()).origin === origin ? route.continue() : route.abort())
  const page = context.pages()[0]
  page.setDefaultTimeout(8_000)
  await page.goto(origin + '/#/workloads', { timeout: 10_000 })
  if (mode === 'test') {
    const unsigned = await page.evaluate(async () => (await fetch('/api/console/v0/overview')).status)
    assert.ok([401, 403].includes(unsigned), 'Unauthenticated observation must be denied')
  }
  const login = JSON.parse(await readFile(join(directory, 'login.json'), 'utf8'))
  const status = await page.evaluate(async (body) => (await fetch('/api/console/v0/auth/local', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...body, reason: 'Read-only Kind integration lab review' }), signal: AbortSignal.timeout(6000),
  })).status, login)
  assert.equal(status, 200, 'Lab reader authentication failed')
  await page.reload({ timeout: 10_000 })

  const ready = page.locator('article.claim-card').filter({ has: page.getByRole('heading', { name: 'openkubes-console/sample-ready', exact: true }) })
  const failing = page.locator('article.claim-card').filter({ has: page.getByRole('heading', { name: 'openkubes-console/sample-failing', exact: true }) })
  await expect(ready).toBeVisible({ timeout: 12_000 })
  await expect(failing).toBeVisible()
  if (mode === 'open') {
    console.log('Authenticated Kind Lab Workloads are open.')
    const stop = () => { void context.close() }
    for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.once(signal, stop)
    await once(context, 'close')
  } else {
    assert.equal(page.viewportSize(), null)
    const height = await page.evaluate(() => window.innerHeight)
    const cdp = await context.newCDPSession(page)
    try {
      const { windowId } = await cdp.send('Browser.getWindowForTarget')
      await cdp.send('Browser.setWindowBounds', { windowId, bounds: { width: 1280, height: 950 } })
      await page.waitForFunction((previous) => window.innerHeight >= previous + 200, height, { timeout: 4000 })
      const { fillsWindow, resizedHeight } = await page.evaluate(() => ({
        fillsWindow: Boolean(document.elementFromPoint(window.innerWidth - 2, window.innerHeight - 2)?.closest('.main-column')),
        resizedHeight: window.innerHeight,
      }))
      assert.equal(fillsWindow, true, 'The Console should fill the resized browser viewport.')
      console.log(`Console fills the resized Chromium viewport (${height} → ${resizedHeight} px high).`)
    } finally { await cdp.detach() }
    await expect(ready.getByText(`${replicas}/${replicas}`, { exact: true })).toBeVisible()
    await expect(failing.getByText('0/1', { exact: true })).toBeVisible()
    await expect(page.getByText(/Management-plane readiness remains Unknown/)).toBeVisible()
    await page.getByLabel('Namespace', { exact: true }).selectOption('openkubes-console')
    await ready.getByRole('button', { name: /View Pods/ }).click()
    const readyPodRows = page.getByRole('region', { name: 'Deployment details' }).getByRole('row').filter({ hasText: 'Ready' })
    await expect.poll(() => readyPodRows.count()).toBeGreaterThanOrEqual(Number(replicas))
    await failing.getByRole('button', { name: /View Pods/ }).click()
    await page.getByRole('button', { name: /^sample-failing-/ }).click()
    const pod = page.getByRole('region', { name: 'Pod details' })
    await expect(pod.getByRole('columnheader', { name: 'Restarts' })).toBeVisible()
    const container = pod.getByRole('row').filter({ has: page.getByRole('rowheader', { name: 'fixture', exact: true }) })
    await expect(container.getByRole('cell').last()).toHaveText(/^[1-9][0-9]*$/)
    const events = pod.getByRole('region', { name: 'Kubernetes events' })
    await expect(events.getByRole('cell', { name: 'BackOff', exact: true })).toBeVisible()
    await pod.getByText('Ask OK AI about this Pod', { exact: true }).click()
    await expect(pod.getByText(/Live investigations are unavailable/)).toBeVisible()
    const checks = await page.evaluate(async () => {
      const base = '/api/console/v0'
      const result = await fetch(base + '/evidence/ev-observed-deployment-openkubes-console-sample-ready')
      return {
        evidence: result.ok ? (await result.json()).data : null,
        mutation: (await fetch(base + '/operations/create-cluster/dry-run', { method: 'POST' })).status,
        investigation: (await fetch(base + '/investigations/scenarios')).status,
      }
    })
    assert.equal(checks.mutation, 403)
    assert.equal(checks.investigation, 403)
    assert.equal(checks.evidence?.revision, `resourceVersion:${revision};replicas:${replicas}/${replicas}`)
    console.log(`Console verified healthy ${replicas}/${replicas}, failing 0/1 and evidence resourceVersion ${revision}.`)
  }
} finally {
  await browser.close()
}
