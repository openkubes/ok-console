import { once } from 'node:events'
import { execFileSync } from 'node:child_process'
import { readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import AxeBuilder from '@axe-core/playwright'
import { chromium, expect, test, type Locator } from '@playwright/test'
import pg from 'pg'
import { digestSessionValue, readSessionCookie } from '../../bff/security/session.mjs'
import { launchTrustedChromium } from '../../scripts/okai-functional/browser-trust.mjs'
import { demoCookies } from '../../scripts/okai-functional/demo.mjs'
import { loadPrivateRuntime } from '../../scripts/okai-functional/private-runtime.mjs'
import { close, createFunctionalBff, listen } from '../../scripts/okai-functional/server.mjs'
import { startRecordedWorkloadEvaluation } from '../../scripts/okai-functional/workload-evaluation.mjs'

const directory = process.env.OKAI_FUNCTIONAL_DIRECTORY
const web = process.env.OKAI_FUNCTIONAL_TEST_STATIC_ROOT
test.skip(!directory || !web, 'Use make okai-test to prepare the disposable fixture environment.')

async function setup(viewport: { width: number; height: number } | null, local = false, workload = false) {
  const probe = createServer().listen(0, '127.0.0.1')
  await once(probe, 'listening')
  const address = probe.address()
  await new Promise<void>((done) => probe.close(() => done()))
  if (!directory || !web || !address || typeof address === 'string') throw new Error('Invalid test fixture setup.')
  const privateRuntime = local ? await loadPrivateRuntime() : undefined
  const provider = privateRuntime ? await privateRuntime.startDedicatedProvider(directory, AbortSignal.timeout(45_000),
    new URL('../../scripts/okai-functional/workspace.mjs', import.meta.url).href) : undefined
  const evaluation = workload ? await startRecordedWorkloadEvaluation() : undefined
  let runtime
  let browser
  try {
    runtime = await createFunctionalBff({ directory, privateRuntime, transport: provider?.transport,
      recorded: local, port: address.port, staticRoot: pathToFileURL(web + '/'), workloadEvaluation: evaluation?.evaluation })
    await listen(runtime)
    browser = await launchTrustedChromium(chromium, await readFile(join(directory, 'certificate.pem')), { headless: true, viewport })
    const page = browser.context.pages()[0]
    await browser.context.route('**/*', (route) =>
      new URL(route.request().url()).origin === runtime.origin ? route.continue() : route.abort())
    await browser.context.addCookies(demoCookies(await runtime.issueFixtureSession()))
    await page.goto(runtime.origin + '/#/ask-okai')
    return { runtime, page, browser, provider, evaluation }
  } catch (error) {
    try { await browser?.close() } finally {
      try { if (runtime) await close(runtime) } finally {
        await evaluation?.stop()
        await provider?.stop()
      }
    }
    throw error
  }
}

test('recorded workload evaluation through the authenticated ADR-021 boundary', async ({ viewport }, testInfo) => {
  test.skip(process.env.OKAI_WP03_LOCAL_EVALUATION !== 'recorded', 'Requires explicit local evaluation opt-in.')
  const { runtime, page, browser, evaluation } = await setup(viewport, false, true)
  const evidenceDir = process.env.OKAI_WP03_EVIDENCE
  async function screenshot(name: string) {
    if (evidenceDir) await page.screenshot({ path: join(evidenceDir, `${testInfo.project.name}-${name}.png`), fullPage: true })
  }
  const path = '/api/console/v0/investigations'
  try {
    await page.goto(runtime.origin + '/#/ok-ai')
    await expect(page.getByRole('heading', { name: 'OK AI Hub' })).toBeVisible()
    await screenshot('hub')
    await page.getByRole('link', { name: 'Open Ask OKAI' }).click()
    await page.goto(runtime.origin + '/#/workloads')
    await page.getByRole('link', { name: /^Open investigation for .* \/ Deployment \/ wp01-crash$/ }).click()
    const scenario = page.getByRole('combobox', { name: 'Investigation scenario' })
    const button = page.getByRole('button', { name: 'Investigate', exact: true })
    await expect(scenario).toHaveValue('wp01-crash')
    await expect(page.getByLabel('Selected workload context')).toContainText('wp01-crash')
    // The recorded evaluation replays a decision; it must not claim a model data release.
    await expect(page.getByText('None · recorded decision replayed')).toBeVisible()
    await button.click()
    await page.getByRole('button', { name: 'Cancel', exact: true }).click()
    await expect(page.getByText('Investigation cancelled.')).toBeVisible()
    await expect(page.getByRole('region', { name: 'Investigation result' })).toHaveCount(0)
    await page.waitForTimeout(450)
    await expect(page.getByRole('region', { name: 'Investigation result' })).toHaveCount(0)
    await expect(page.getByRole('region', { name: 'Investigation progress' })).toHaveCount(0)
    await screenshot('cancelled')

    let evidencePath = ''
    const scenarios = [
      ['wp01-healthy', 'Workload healthy', 'healthy'],
      ['wp01-crash', 'Supported finding', 'supported'],
      ['wp01-image', 'Supported finding', 'supported'],
      ['wp01-no-endpoints', 'Supported finding', 'supported'],
      ['wp01-healthy-history', 'Insufficient evidence', 'abstained'],
    ]
    for (const [id, heading, outcome] of scenarios) {
      await scenario.selectOption(id)
      const response = page.waitForResponse((reply) => reply.url().endsWith(path) && reply.request().method() === 'POST')
      await button.click()
      const reply = await response
      expect(reply.status()).toBe(201)
      const { data } = await reply.json()
      expect(data).toMatchObject({ workloadOutcome: outcome, scenario: { id, evaluation: true },
        source: { liveClusterAccess: false }, analysis: { liveModel: false } })
      await expect(page.getByRole('heading', { name: heading, exact: true })).toBeVisible()
      await expect(page.getByText('Recorded synthetic · target-bound').first()).toBeVisible()
      if (id === 'wp01-crash') {
        await expect(page.getByText('No counter-evidence found in the recorded capture.')).toBeVisible()
        const supporting = page.getByRole('link', { name: 'wp02-pod-status', exact: true })
        evidencePath = (await supporting.getAttribute('href'))!
        const evidenceResponse = page.waitForResponse((response) => response.url().endsWith(evidencePath))
        await supporting.click()
        const evidence = await (await evidenceResponse).json()
        expect(evidence.data).toMatchObject({ origin: 'Recorded synthetic', status: 'available', synthetic: true })
        await expect(page.getByRole('heading', { name: 'Evidence details' })).toBeVisible()
      }
      if (id === 'wp01-healthy-history') {
        await expect(page.getByText('Only observation coverage was returned for the requested window, so no signal could support a claim.')).toBeVisible()
      }
      if (['wp01-crash', 'wp01-healthy-history'].includes(id)) await screenshot(id)
    }
    // History is kept in tab memory only, so navigate inside the app instead of reloading.
    await page.evaluate(() => { window.location.hash = '#/ok-ai/history' })
    await page.getByRole('link', { name: /Open result for Deployment wp01-crash/ }).click()
    await expect(page.getByText('Reopened from this session’s history.')).toBeVisible()
    await expect(page.getByRole('heading', { name: 'Supported finding', exact: true })).toBeVisible()
    const extraFields = await page.evaluate(async (url) => {
      const token = document.cookie.match(/__Host-ok_console_csrf=([^;]+)/)?.[1] ?? ''
      return (await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': token },
        body: JSON.stringify({ scenarioId: 'wp01-healthy', workload: 'unrelated' }) })).status
    }, path)
    expect(extraFields).toBe(400)
    await page.route('**/api/console/v0/investigations', (route) => route.continue({
      headers: { ...route.request().headers(), 'x-csrf-token': 'invalid' },
    }), { times: 1 })
    await button.click()
    await expect(page.getByRole('alert')).toContainText('Access to this fixture investigation was denied.')

    // Same-tab session replacement: neither the previous session's history nor its late cancellation write is shown.
    await page.evaluate(() => { window.location.hash = '#/ok-ai/history' })
    await expect(page.getByRole('link', { name: /Open result for/ }).first()).toBeVisible()
    await page.evaluate(() => { window.location.hash = '#/ask-okai/wp01-crash' })
    await expect(scenario).toHaveValue('wp01-crash')
    let releaseHeld = () => {}
    const held = new Promise<void>((done) => { releaseHeld = done })
    await page.route('**/api/console/v0/investigations', async (route) => {
      await held
      await route.continue().catch(() => {})
    }, { times: 1 })
    await button.click()
    await expect(page.getByRole('region', { name: 'Investigation progress' })).toBeVisible()
    try {
      await browser.context.addCookies(demoCookies(await runtime.issueFixtureSession('fixture-operator')))
      await expect(page.getByRole('region', { name: 'Investigation progress' })).toHaveCount(0)
    } finally {
      releaseHeld()
    }
    await expect(page.getByRole('region', { name: 'Investigation result' })).toHaveCount(0)
    await page.evaluate(() => { window.location.hash = '#/ok-ai/history' })
    await expect(page.getByText('No investigations in this session yet.')).toBeVisible()
    await expect(page.getByText('0 this session')).toBeVisible()
    await expect(page.getByRole('link', { name: /Open result for/ })).toHaveCount(0)
    await page.evaluate(() => { window.location.hash = '#/ok-ai' })
    await expect(page.getByText('0 completed · 0 abstained · 0 without result')).toBeVisible()
    expect(await page.evaluate(async (url) => (await fetch(url)).status, evidencePath)).toBe(404)
    expect(await page.evaluate(async (url) => {
      const token = document.cookie.match(/__Host-ok_console_csrf=([^;]+)/)?.[1] ?? ''
      return (await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': token },
        body: JSON.stringify({ scenarioId: 'wp01-healthy' }) })).status
    }, path)).toBe(403)
  } finally {
    try { await browser.close() } finally { try { await close(runtime) } finally { await evaluation?.stop() } }
  }
})

test('live Kind cluster selection through the authenticated ADR-021 boundary', async ({ viewport }) => {
  const helperFile = process.env.OKAI_WP06_INTEGRATION_HELPER
  test.skip(!helperFile, 'Requires the isolated Kind HTTPS qualification helper.')
  test.setTimeout(155_000)
  const helper = await import(pathToFileURL(helperFile!).href)
  const probe = createServer().listen(0, '127.0.0.1')
  await once(probe, 'listening')
  const address = probe.address()
  await new Promise<void>((done) => probe.close(() => done()))
  if (!address || typeof address === 'string' || !directory || !web) throw new Error('Invalid local review workspace')
  const runtime = await createFunctionalBff({ directory, port: address.port, staticRoot: pathToFileURL(web + '/'),
    workloadEvaluation: helper.createEvaluation })
  try {
    await listen(runtime)
    const browser = await launchTrustedChromium(chromium, await readFile(join(directory, 'certificate.pem')),
      { headless: true, viewport })
    const capture = process.env.OKAI_ACCEPTANCE_EVIDENCE
    const receipt: unknown[] = []
    const errors: string[] = []
    if (capture) await browser.context.tracing.start({ screenshots: false, snapshots: false, sources: false })
    try {
      await browser.context.route('**/*', route =>
        new URL(route.request().url()).origin === runtime.origin ? route.continue() : route.abort())
      await browser.context.addCookies(demoCookies(await runtime.issueFixtureSession()))
      const page = browser.context.pages()[0]
      page.on('pageerror', error => errors.push(error.name))
      await page.goto(runtime.origin + '/#/ask-okai')
      const clusters = page.getByRole('combobox', { name: 'Cluster' })
      await expect(clusters.locator('option')).toHaveText(['okai-wp06-a', 'okai-wp06-b'])
      for (const [cluster, result] of [['okai-wp06-a', 'Workload healthy'], ['okai-wp06-b', 'Supported finding']]) {
        await clusters.selectOption(cluster)
        await expect(page.getByRole('combobox', { name: 'Investigation scenario' }))
          .toHaveValue(cluster.endsWith('-a') ? 'kind-a-workload' : 'kind-b-workload')
        const posted = page.waitForResponse(item =>
          item.request().method() === 'POST' && item.url().endsWith('/api/console/v0/investigations'))
        await page.getByRole('button', { name: 'Investigate', exact: true }).click()
        const response = await posted
        const body = await response.json()
        const { data } = body
        const safeString = (value: unknown) => typeof value === 'string' &&
          /^[a-z0-9 .,:·_#–'’()-]{1,250}$/i.test(value) ? value : undefined
        const observation = {
          cluster, status: response.status(), kind: safeString(body.kind), apiVersion: typeof body.apiVersion === 'string' && /^[a-z0-9./]+$/.test(body.apiVersion) ? body.apiVersion : undefined,
          errorCode: safeString(body.error?.code),
          errorReasons: body.error?.details?.map((item: {reason?: string}) => safeString(item.reason)),
          result: data && {
            investigationId: safeString(data.investigationId), schema: safeString(data.schema), outcome: safeString(data.outcome),
            workloadOutcome: safeString(data.workloadOutcome), summary: safeString(data.summary),
            scenario: { id: safeString(data.scenario?.id), synthetic: data.scenario?.synthetic === true,
              evaluation: data.scenario?.evaluation === true, evidenceMode: safeString(data.scenario?.evidenceMode) },
            source: { kind: safeString(data.source?.kind), freshness: safeString(data.source?.freshness),
              liveClusterAccess: data.source?.liveClusterAccess === true },
            analysis: { kind: safeString(data.analysis?.kind), liveModel: data.analysis?.liveModel === true },
            evidence: data.evidence?.map((item: Record<string, unknown>) => ({
              id: safeString(item.id), type: safeString(item.type), origin: safeString(item.origin),
              integrity: safeString(item.integrity), clusterBinding: safeString(item.clusterBinding) })),
            hypothesisCount: data.hypotheses?.length,
            warningCodes: body.meta?.warnings?.map((item: {code?: string}) => safeString(item.code)),
          },
        }
        receipt.push(observation)
        expect(response.status(), JSON.stringify(observation)).toBe(201)
        expect(data.target).toMatchObject({ cluster, workload: { name: 'wp01-healthy' } })
        expect(data.analysis).toMatchObject({ liveModel: true })
        expect(data.evidence.every((item: { integrity: string }) => item.integrity === 'facade_verified')).toBe(true)
        try {
          expect(data.workloadOutcome, 'Verified facade outcome before rendering')
            .toBe(cluster.endsWith('-a') ? 'healthy' : 'supported')
          await expect(page.getByRole('heading', { name: result })).toBeVisible()
        } finally {
          if (capture) receipt.push({ expected: result, headings: (await page.getByRole('heading').allTextContents()).map(safeString),
            alerts: (await page.getByRole('alert').allTextContents()).map(safeString), errors: [...errors] })
        }
      }
    } finally {
      try {
        if (capture) {
          await writeFile(join(capture, 'console-responses.json'), JSON.stringify(receipt, null, 2), { mode: 0o600 })
          const raw = join(directory, 'protected-live-trace.zip')
          try {
            await browser.context.tracing.stop({ path: raw })
            const text = execFileSync('unzip', ['-p', raw, 'trace.trace'], { encoding: 'utf8' })
            // Keep action order and error types. The raw trace contains browser request metadata.
            const trace = text.trim().split('\n').flatMap(line => {
              const event = JSON.parse(line)
              if (!['before', 'after', 'event'].includes(event.type)) return []
              return [{ type: event.type, callId: event.callId, method: event.method,
                startTime: event.startTime, endTime: event.endTime, error: event.error ? true : undefined }]
            })
            await writeFile(join(capture, 'browser-trace.json'), JSON.stringify(trace, null, 2), { mode: 0o600 })
          } finally {
            await rm(raw, { force: true })
          }
        }
      } finally { await browser.close() }
    }
  } finally { try { await close(runtime) } finally { await helper.stop() } }
})

async function verifySessionEnd({ runtime, page, browser }: Awaited<ReturnType<typeof setup>>) {
  const oidcRequests: string[] = []
  page.on('request', (request) => {
    if (new URL(request.url()).pathname === '/api/console/v0/auth/oidc/start') oidcRequests.push(request.method())
  })
  const notice = page.getByRole('heading', { name: 'Demo-Sitzung beendet' })
  const assertEnded = async () => {
    await expect(notice).toBeVisible()
    await expect(page.getByText('make okai-stop', { exact: true })).toBeVisible()
    await expect(page.getByText('make okai-demo', { exact: true })).toBeVisible()
    await expect(page.getByText('make okai-demo-local', { exact: true })).toBeVisible()
    await expect(page.getByRole('button', { name: /sign in|oidc/i })).toHaveCount(0)
    await expect(page.getByRole('heading', { name: 'Ask OKAI', exact: true })).toHaveCount(0)
  }
  const nav = page.getByRole('button', { name: 'Open navigation' })
  if (await nav.isVisible()) await nav.click()
  const logout = page.waitForResponse((response) =>
    new URL(response.url()).pathname === '/api/console/v0/auth/session' && response.request().method() === 'DELETE')
  await page.getByRole('button', { name: /sign out of/i }).click()
  expect((await logout).status()).toBe(204)
  await assertEnded()
  await page.reload()
  await assertEnded()

  const session = await runtime.issueFixtureSession()
  await browser.context.addCookies(demoCookies(session))
  await page.goto(runtime.origin + '/#/ask-okai')
  await page.reload()
  const investigate = page.getByRole('button', { name: 'Investigate', exact: true })
  await expect(investigate).toBeEnabled()
  await page.route('**/api/console/v0/investigations', (route) => route.continue({
    headers: { ...route.request().headers(), 'x-csrf-token': 'invalid' },
  }), { times: 1 })
  const stillAuthenticated = page.waitForResponse((response) =>
    new URL(response.url()).pathname === '/api/console/v0/auth/session' && response.request().method() === 'GET')
  await investigate.click()
  expect((await stillAuthenticated).status()).toBe(200)
  await expect(page.getByText('Access to this fixture investigation was denied.')).toBeVisible()
  await expect(notice).toHaveCount(0)
  await expect(investigate).toBeEnabled()

  const connectionString = (await readFile(join(directory!, 'postgres-url'), 'utf8')).trim()
  const db = new pg.Client({ connectionString, connectionTimeoutMillis: 2_000, query_timeout: 2_000 })
  const sessionId = readSessionCookie(session.cookie)
  if (!sessionId) throw new Error('Expected the disposable browser session.')
  await db.connect()
  try {
    const expired = await db.query(`UPDATE ok_console.sessions SET idle_expires_at = clock_timestamp() - interval '1 second'
      WHERE session_digest = $1 AND revoked_at IS NULL`, [digestSessionValue(sessionId)])
    expect(expired.rowCount).toBe(1)
  } finally { await db.end() }

  const rejected = page.waitForResponse((response) =>
    new URL(response.url()).pathname === '/api/console/v0/investigations' && response.request().method() === 'POST')
  await investigate.click()
  expect((await rejected).status()).toBe(403)
  await assertEnded()
  await page.reload()
  await assertEnded()
  expect(oidcRequests).toEqual([])
}

test('public mock verifies Pod evidence, abstention, ownership and session end', async ({ viewport }) => {
  const fixture = await setup(viewport)
  const { runtime, page, browser } = fixture
  try {
    const scenario = page.getByRole('combobox', { name: 'Investigation scenario' })
    const investigate = page.getByRole('button', { name: 'Investigate', exact: true })
    const investigationResponse = () => page.waitForResponse((response) =>
      response.url().endsWith('/api/console/v0/investigations') && response.request().method() === 'POST')
    await scenario.selectOption('example-crashloop')
    const result = investigationResponse()
    await scenario.focus()
    await page.keyboard.press('Tab')
    await expect(investigate).toBeFocused()
    await page.keyboard.press('Enter')
    const reply = await result
    expect(reply.status()).toBe(201)
    const { data } = await reply.json()
    expect(data).toMatchObject({
      outcome: 'completed', scenario: { fixture: 'example-crashloop@1', synthetic: true },
      source: { liveClusterAccess: false }, analysis: { liveModel: false },
    })
    const url = '/api/console/v0/investigations/' + data.investigationId
    const evidencePath = url + '/evidence/ev-status'
    if (process.env.OKAI_ADR021_URL) {
      expect(data.analysis.producer).toMatch(/ADR-021 Profile B \(OpenAPI 1\.1\.0\), invocation inv-profile-b-[0-9]+$/)
      const notice = page.getByRole('region', { name: 'Investigation result' }).getByRole('note')
      await expect(notice).toContainText('Profile B returned scoped references over loopback HTTP')
    }
    const claim = page.getByRole('listitem').filter({ hasText: 'The last run exited with code 2.' })
    await expect(claim.getByText('supported', { exact: true })).toBeVisible()
    await expect(claim.getByRole('link', { name: 'Evidence ev-status' })).toHaveAttribute('href', evidencePath)
    const evidence = await page.evaluate(async (path) => (await fetch(path)).json(), evidencePath)
    expect(evidence.data).toMatchObject({
      id: 'ev-status', source: 'k8s_get_resources', integrity: 'verified', clusterBinding: 'bound', synthetic: true,
      digest: data.evidence.find(({ id }: { id: string }) => id === 'ev-status').digest,
    })
    const recommendations = page.getByRole('region', { name: 'Recommendations' })
    await expect(recommendations.getByText('Not executed', { exact: true })).toBeVisible()
    await expect(recommendations.getByRole('button')).toHaveCount(0)
    const accessibility = await new AxeBuilder({ page }).include('.okai-picker').include('.okai-results').analyze()
    expect(accessibility.violations).toEqual([])

    await scenario.selectOption('example-inconclusive')
    const inconclusive = investigationResponse()
    await investigate.click()
    const inconclusiveReply = await inconclusive
    expect(inconclusiveReply.status()).toBe(201)
    expect((await inconclusiveReply.json()).data).toMatchObject({ outcome: 'inconclusive' })
    await expect(page.getByRole('heading', { name: 'Investigation inconclusive' })).toBeVisible()
    await expect(recommendations.getByText('No evidence-backed recommendation is available for this result.')).toBeVisible()

    await browser.context.addCookies(demoCookies(await runtime.issueFixtureSession()))
    for (const path of [url, evidencePath]) {
      expect(await page.evaluate(async (target) => (await fetch(target)).status, path)).toBe(404)
    }
    await verifySessionEnd(fixture)
  } finally { try { await browser.close() } finally { await close(runtime) } }
})

async function expectTokenColors(element: Locator, foreground: string, background: string) {
  await expect(element).toBeVisible()
  const { actual, expected } = await element.evaluate((node, [foregroundToken, backgroundToken]) => {
    const probe = document.createElement('span')
    probe.hidden = true
    probe.style.color = `var(${foregroundToken})`
    probe.style.backgroundColor = `var(${backgroundToken})`
    node.append(probe)
    const colors = (target: Element) => {
      const style = getComputedStyle(target)
      return { color: style.color, background: style.backgroundColor }
    }
    try { return { actual: colors(node), expected: colors(probe) } } finally { probe.remove() }
  }, [foreground, background])
  expect(expected.background).not.toBe('rgba(0, 0, 0, 0)')
  expect(actual).toEqual(expected)
}

test('public mock uses Console status, notice and alert tokens in all three themes', async ({ viewport }) => {
  const { runtime, page, browser } = await setup(viewport)
  try {
    const shell = page.locator('.app-shell')
    const themes = [
      { id: 'solar', name: 'Solarized Light' },
      { id: 'dark', name: 'Midnight' },
      { id: 'light', name: 'Light (Ice Blue)' },
    ]
    const selectTheme = async ({ id, name }: typeof themes[number]) => {
      const radio = page.getByRole('group', { name: 'Appearance' }).getByRole('radio', { name, exact: true })
      await radio.focus()
      await page.keyboard.press('Space')
      await expect(radio).toBeFocused()
      await expect(shell).toHaveAttribute('data-ui', id)
    }
    const expectContrast = async (selector: string) => {
      const analysis = await new AxeBuilder({ page }).include(selector).withRules(['color-contrast']).analyze()
      expect(analysis.violations).toEqual([])
    }

    await expect(shell).toHaveAttribute('data-ui', 'solar')
    await page.getByRole('combobox', { name: 'Investigation scenario' }).selectOption('example-crashloop')
    const investigate = page.getByRole('button', { name: 'Investigate', exact: true })
    const investigationRoute = '**/api/console/v0/investigations'
    const realResult = page.waitForResponse((response) =>
      new URL(response.url()).pathname === '/api/console/v0/investigations' && response.request().method() === 'POST')
    await investigate.click()
    const reply = await realResult
    expect(reply.status()).toBe(201)
    const fixture = await reply.json()
    await expect(page.getByText('fully supported', { exact: true })).toBeVisible()

    // Exercise the existing partial-assessment display with a synthetic browser response.
    const partial = { ...fixture, data: { ...fixture.data,
      verification: { ...fixture.data.verification, assessment: 'partially_supported' },
    } }
    await page.route(investigationRoute, (route) => route.fulfill({ status: 201, json: partial }), { times: 1 })
    await investigate.click()
    const result = page.getByRole('region', { name: 'Investigation result' })
    for (const theme of themes) {
      await test.step(`${theme.name} result colors`, async () => {
        await selectTheme(theme)
        await expectTokenColors(result.getByText('partially supported', { exact: true }), '--ui-warning', '--ui-warning-bg')
        await expectTokenColors(page.getByText('supported', { exact: true }).first(), '--ui-success', '--ui-success-bg')
        await expectTokenColors(page.getByText('contradicted', { exact: true }), '--ui-danger', '--ui-danger-bg')
        await expectTokenColors(page.getByText('Not executed', { exact: true }), '--ui-neutral', '--ui-neutral-bg')
        await expectTokenColors(result.getByRole('note'), '--ui-link', '--ui-accent-soft')
        await expectContrast('.okai-results')
      })
    }

    await page.route(investigationRoute, (route) => route.fulfill({ status: 503, json: {} }), { times: 1 })
    await investigate.click()
    for (const theme of themes) {
      await test.step(`${theme.name} error colors`, async () => {
        await selectTheme(theme)
        const alert = page.getByRole('region', { name: 'Fixture scenario' }).getByRole('alert')
        await expect(alert).toHaveText('The fixture investigation is unavailable. Try again.')
        await expectTokenColors(alert, '--ui-danger', '--ui-danger-bg')
        await expectContrast('.okai-picker [role="alert"]')
      })
    }
  } finally { try { await browser.close() } finally { await close(runtime) } }
})

test('OK AI Hub labels capability states and uses Console themes', async ({ viewport }) => {
  const { runtime, page, browser } = await setup(viewport)
  try {
    const scenario = page.getByRole('combobox', { name: 'Investigation scenario' })
    await expect(scenario).toBeVisible()
    const menu = page.getByRole('button', { name: 'Open navigation' })
    if (await menu.isVisible()) await menu.click()
    const hubLink = page.getByRole('navigation', { name: 'Primary navigation' }).getByRole('link', { name: /^OK AI\b/ })
    await hubLink.click()
    await expect(hubLink).toHaveAttribute('aria-current', 'page')
    const hub = page.getByRole('region', { name: 'OK AI Hub' })
    const cards = hub.getByRole('article')
    const available = cards.first()
    await expect(available).toHaveAccessibleName('Ask OKAI')
    await expect(cards).toHaveCount(4)
    for (const name of ['AI Coding', 'MCP Toolkit']) {
      await expect(hub.getByRole('article', { name }).getByText('Planned', { exact: true })).toBeVisible()
      await expect(hub.getByRole('article', { name }).getByRole('link')).toHaveCount(0)
    }
    // AI Operations links only to the clearly labelled future remediation preview.
    const operations = hub.getByRole('article', { name: 'AI Operations' })
    await expect(operations.getByText('Preview', { exact: true })).toBeVisible()
    await expect(operations.getByRole('link')).toHaveAttribute('href', '#/ok-ai/remediation')
    await expect(hub.getByRole('button')).toHaveCount(0)
    await expect(hub.getByText('Diagnostics available')).toBeVisible()
    const investigate = available.getByRole('link', { name: 'Open Ask OKAI' })

    const stacked = await menu.isVisible()
    const askCard = await available.boundingBox()
    const codingCard = await cards.nth(1).boundingBox()
    if (!askCard || !codingCard) throw new Error('Expected visible Hub cards.')
    if (stacked) {
      expect(codingCard.y).toBeGreaterThanOrEqual(askCard.y + askCard.height)
      expect(codingCard.x).toBe(askCard.x)
    } else {
      expect(codingCard.y).toBe(askCard.y)
      expect(codingCard.x).toBeGreaterThanOrEqual(askCard.x + askCard.width)
    }

    await expect(available.getByText('Available', { exact: true })).toBeVisible()
    for (const [id, name] of [['solar', 'Solarized Light'], ['dark', 'Midnight'], ['light', 'Light (Ice Blue)']]) {
      const radio = page.getByRole('group', { name: 'Appearance' }).getByRole('radio', { name, exact: true })
      await radio.focus()
      await page.keyboard.press('Space')
      await expect(page.locator('.app-shell')).toHaveAttribute('data-ui', id)
      await expectTokenColors(available.getByText('Available', { exact: true }), '--ui-success', '--ui-success-bg')
      await expectTokenColors(hub.getByText('Planned', { exact: true }).first(), '--ui-neutral', '--ui-neutral-bg')
      const result = await new AxeBuilder({ page }).include('.okai-hub').withRules(['color-contrast']).analyze()
      expect(result.violations).toEqual([])
    }

    // The capability state follows the actual service check rather than always reading "Available".
    const scenariosRoute = '**/api/console/v0/investigations/scenarios'
    await page.route(scenariosRoute, (route) => route.fulfill({ status: 503, json: {} }))
    await page.evaluate(() => { window.location.hash = '#/workloads' })
    await page.evaluate(() => { window.location.hash = '#/ok-ai' })
    await expect(hub.getByText('OK AI is unavailable')).toBeVisible()
    await expect(available.getByText('Unavailable', { exact: true })).toBeVisible()
    await page.unroute(scenariosRoute)
    await page.evaluate(() => { window.location.hash = '#/workloads' })
    await page.evaluate(() => { window.location.hash = '#/ok-ai' })
    await expect(available.getByText('Available', { exact: true })).toBeVisible()

    await investigate.focus()
    await page.keyboard.press('Enter')
    await expect(scenario).toBeVisible()
    await expect(hubLink).toHaveAttribute('aria-current', 'location')
    if (await menu.isVisible()) await menu.click()
    await hubLink.click()
    await expect(hub).toBeVisible()

    if (await menu.isVisible()) await menu.click()
    await page.getByRole('button', { name: /sign out of/i }).click()
    await expect(page.getByRole('heading', { name: 'Demo-Sitzung beendet' })).toBeVisible()
    await expect(hub).toHaveCount(0)
  } finally { try { await browser.close() } finally { await close(runtime) } }
})

test('private local profile verifies a recorded restart and session end', async ({ viewport }, info) => {
  test.skip(process.env.OKAI_TEST_LOCAL !== '1' || info.project.name !== 'desktop', 'The private probe is explicit and runs once.')
  test.setTimeout(155_000)
  const fixture = await setup(viewport, true)
  const { runtime, page, browser, provider } = fixture
  try {
    await page.getByRole('navigation', { name: 'Primary navigation' }).getByRole('link', { name: /^OK AI\b/ }).click()
    await page.getByRole('link', { name: 'Open Ask OKAI' }).click()
    await page.getByRole('combobox', { name: 'Investigation scenario' }).selectOption('recorded-restarts')
    await page.getByRole('button', { name: 'Investigate', exact: true }).click()
    await expect(page.getByRole('heading', { name: 'Repeated container restarts' })).toBeVisible({ timeout: 100_000 })
    await expect(page.getByText('Signature and evidence digest verified')).toBeVisible()
    await verifySessionEnd(fixture)
  } finally {
    try { await browser.close() } finally { try { await close(runtime) } finally { await provider?.stop() } }
  }
})
