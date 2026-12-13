import { once } from 'node:events'
import { readFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { chromium, expect, test } from '@playwright/test'
import { launchTrustedChromium } from '../../scripts/okai-functional/browser-trust.mjs'
import { demoCookies } from '../../scripts/okai-functional/demo.mjs'
import { loadPrivateRuntime } from '../../scripts/okai-functional/private-runtime.mjs'
import { close, createFunctionalBff, listen } from '../../scripts/okai-functional/server.mjs'

const directory = process.env.OKAI_FUNCTIONAL_DIRECTORY
const web = process.env.OKAI_FUNCTIONAL_TEST_STATIC_ROOT
test.skip(!directory || !web, 'Use make okai-test to prepare the disposable fixture environment.')

async function setup(viewport: { width: number; height: number } | null, local = false) {
  const probe = createServer().listen(0, '127.0.0.1')
  await once(probe, 'listening')
  const address = probe.address()
  await new Promise<void>((done) => probe.close(() => done()))
  if (!directory || !web || !address || typeof address === 'string') throw new Error('Invalid test fixture setup.')
  const privateRuntime = local ? await loadPrivateRuntime() : undefined
  const provider = privateRuntime ? await privateRuntime.startDedicatedProvider(directory, AbortSignal.timeout(45_000),
    new URL('../../scripts/okai-functional/workspace.mjs', import.meta.url).href) : undefined
  let runtime
  let browser
  try {
    runtime = await createFunctionalBff({ directory, privateRuntime, transport: provider?.transport,
      recorded: local, port: address.port, staticRoot: pathToFileURL(web + '/') })
    await listen(runtime)
    browser = await launchTrustedChromium(chromium, await readFile(join(directory, 'certificate.pem')), { headless: true, viewport })
    const page = browser.context.pages()[0]
    await browser.context.route('**/*', (route) =>
      new URL(route.request().url()).origin === runtime.origin ? route.continue() : route.abort())
    await browser.context.addCookies(demoCookies(await runtime.issueFixtureSession()))
    await page.goto(runtime.origin + '/#/ask-okai')
    return { runtime, page, browser, provider }
  } catch (error) {
    try { await browser?.close() } finally { try { if (runtime) await close(runtime) } finally { await provider?.stop() } }
    throw error
  }
}

test('public mock verifies recorded fixture claims and denies a second session', async ({ viewport }) => {
  const { runtime, page, browser } = await setup(viewport)
  try {
    await page.getByRole('combobox', { name: 'Investigation scenario' }).selectOption('example-crashloop')
    const result = page.waitForResponse((response) =>
      response.url().endsWith('/api/console/v0/investigations') && response.request().method() === 'POST')
    await page.getByRole('button', { name: 'Ask OKAI', exact: true }).click()
    const reply = await result
    expect(reply.status()).toBe(201)
    const { data } = await reply.json()
    expect(data.analysis.liveModel).toBe(false)
    expect(data.source.liveClusterAccess).toBe(false)
    await expect(page.getByRole('heading', { name: 'Investigation claims' })).toBeVisible()
    await browser.context.addCookies(demoCookies(await runtime.issueFixtureSession()))
    const url = '/api/console/v0/investigations/' + data.investigationId
    expect(await page.evaluate(async (path) => (await fetch(path)).status, url)).toBe(404)
  } finally { try { await browser.close() } finally { await close(runtime) } }
})

test('private local profile verifies a recorded restart through the admitted runtime', async ({ viewport }, info) => {
  test.skip(process.env.OKAI_TEST_LOCAL !== '1' || info.project.name !== 'desktop', 'The private probe is explicit and runs once.')
  test.setTimeout(155_000)
  const { runtime, page, browser, provider } = await setup(viewport, true)
  try {
    await page.getByRole('combobox', { name: 'Investigation scenario' }).selectOption('recorded-restarts')
    await page.getByRole('button', { name: 'Ask OKAI', exact: true }).click()
    await expect(page.getByRole('heading', { name: 'Repeated container restarts' })).toBeVisible({ timeout: 100_000 })
    await expect(page.getByText('Signature and evidence digest verified')).toBeVisible()
  } finally {
    try { await browser.close() } finally { try { await close(runtime) } finally { await provider?.stop() } }
  }
})
