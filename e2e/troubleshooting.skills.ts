import { expect, test } from '@playwright/test'
import { assertWcagAa, openPrimaryNavigation, signInPrototype } from './support'

test('independent skills and evidence with OKAI unconfigured', async ({ page, baseURL }, info) => {
  const calls: string[] = []
  const external: string[] = []
  await page.route('**/*', route => {
    const url = new URL(route.request().url())
    if (url.origin !== baseURL) {
      external.push(url.origin)
      return route.abort()
    }
    if (url.pathname.endsWith('/skills/runs')) calls.push(route.request().postDataJSON().origin)
    return route.continue()
  })
  await signInPrototype(page)
  await openPrimaryNavigation(page)
  await page.getByRole('navigation', { name: 'Primary navigation' }).getByRole('link', { name: /GitOps and Skills/ }).click()
  const run = page.getByRole('button', { name: 'Run read-only check' })
  const tabs = (name: string) => page.getByRole('tab', { name, exact: true })
  const nav = page.getByRole('navigation', { name: 'Primary navigation' })
  const fits = async () => expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(page.viewportSize()!.width)
  await expect(run).toBeVisible()
  await fits()
  await assertWcagAa(page, info, 'skills-catalog')
  await page.screenshot({ path: info.outputPath('catalog.png'), fullPage: true })
  await tabs('Sources').click()
  await expect(page.getByText(/SHA-256 ·/)).toBeVisible()
  await fits()
  await tabs('Approvals').click()
  await expect(page.getByText('No approvals required')).toBeVisible()
  await tabs('Catalog').click()
  expect(calls).toEqual([])
  await run.click()
  await expect(page.getByText('1 of 3 replicas available.')).toBeVisible()
  await expect(page.getByText('Rollout exceeded its progress deadline.')).toBeVisible()
  await fits()
  await assertWcagAa(page, info, 'skills-result')
  await page.screenshot({ path: info.outputPath('result.png'), fullPage: true })
  await page.getByRole('button', { name: 'View in Evidence & Audit' }).click()
  await expect(page.getByRole('dialog')).toContainText('Troubleshooting · team-a / web')
  await page.screenshot({ path: info.outputPath('drawer.png'), fullPage: true })
  await page.keyboard.press('Escape')
  await tabs('Catalog').click()
  await page.getByRole('combobox', { name: 'Deployment' }).selectOption({ label: 'demo / team-a / worker' })
  await run.click()
  await expect(page.getByText(/outside the allowed time window/)).toBeVisible()
  await tabs('Catalog').click()
  await page.getByRole('combobox', { name: 'Deployment' }).selectOption({ label: 'demo / team-a / api' })
  await run.click()
  await expect(page.getByText('3 of 3 replicas available.')).toBeVisible()
  await openPrimaryNavigation(page)
  await nav.getByRole('link', { name: /Evidence & Audit/ }).click()
  await expect(page.getByText('Troubleshooting · team-a / web')).toBeVisible()
  await openPrimaryNavigation(page)
  await expect(nav.getByText('AI Operations')).toHaveCount(0)
  await nav.getByRole('link', { name: /OK AI Hub/ }).click()
  await expect(page.getByRole('link', { name: 'Open OK AI Settings' })).toBeVisible()
  await expect(page.getByRole('tab', { name: 'Catalog' })).toHaveCount(0)
  await page.screenshot({ path: info.outputPath('unconfigured.png'), fullPage: true })
  await page.getByRole('link', { name: 'Open OK AI Settings' }).click()
  await expect(page.getByRole('heading', { name: 'Settings', exact: true })).toBeVisible()
  await openPrimaryNavigation(page)
  await page.getByRole('button', { name: /Sign out of/ }).click()
  await page.getByRole('button', { name: 'Continue with OpenKubes Identity' }).click()
  await page.getByRole('button', { name: 'Simulate identity provider return' }).click()
  await page.getByRole('button', { name: 'Enter Console' }).click()
  await openPrimaryNavigation(page)
  await nav.getByRole('link', { name: /Evidence & Audit/ }).click()
  await expect(page.getByRole('heading', { name: 'Evidence & Audit', exact: true })).toBeVisible()
  await expect(page.getByText('Troubleshooting · team-a / web')).toHaveCount(0)
  expect(calls).toEqual(['manual', 'manual', 'manual'])
  expect(external).toEqual([])
})

test('configured Hub keeps chat and history. Only a deliberate link opens the skill', async ({ page, baseURL }, info) => {
  const calls: string[] = []
  const external: string[] = []
  await page.route('**/*', route => {
    const url = new URL(route.request().url())
    if (url.origin !== baseURL) {
      external.push(url.origin)
      return route.abort()
    }
    if (url.pathname.endsWith('/skills/runs')) calls.push(route.request().postDataJSON().origin)
    return route.continue()
  })
  await page.goto('/?hub=on')
  for (const name of ['Continue with OpenKubes Identity', 'Simulate identity provider return', 'Enter Console']) {
    await page.getByRole('button', { name }).click()
  }
  await expect(page.getByRole('heading', { name: 'Welcome to OpenKubes' })).toBeVisible()
  const nav = page.getByRole('navigation', { name: 'Primary navigation' })
  await openPrimaryNavigation(page)
  await nav.getByRole('link', { name: /OK AI Hub/ }).click()
  const ask = page.getByRole('link', { name: 'Open Ask OKAI' })
  await expect(ask).toBeVisible()
  await expect(page.getByRole('heading', { name: 'Model profile' })).toBeVisible()
  await expect(page.getByRole('link', { name: 'View history' })).toBeVisible()
  await page.screenshot({ path: info.outputPath('hub.png'), fullPage: true })
  await ask.click()
  await expect(page.getByRole('tablist', { name: 'Skills workspace' })).toHaveCount(0)
  await page.getByRole('textbox', { name: 'Your question' }).fill('Why is my deployment unavailable?')
  await page.getByRole('button', { name: /Approve and ask/ }).click()
  const review = page.getByRole('link', { name: 'Review Kubernetes Troubleshooting' })
  await expect(review).toBeVisible()
  await page.evaluate(() => window.scrollTo(0, 0))
  await page.screenshot({ path: info.outputPath('ask.png'), fullPage: true })
  await page.getByRole('button', { name: 'View source' }).click()
  await expect(page.getByLabel('Replica snapshot source')).toContainText('Synthetic Deployment web')
  await page.getByRole('button', { name: 'Hide source' }).click()
  await page.getByRole('textbox', { name: 'Follow-up question' }).fill('What should I check?')
  await page.getByRole('button', { name: /Send to/ }).click()
  await expect(page.getByRole('log')).toContainText('This example only covers replica availability.')
  await review.click()
  await expect(page.getByRole('heading', { name: 'GitOps and Skills' })).toBeVisible()
  expect(calls).toEqual([])
  await page.getByRole('button', { name: 'Run read-only check' }).click()
  await expect(page.getByText('Suggested by Ask')).toBeVisible()
  expect(calls).toEqual(['recommendation'])
  await openPrimaryNavigation(page)
  await nav.getByRole('link', { name: /OK AI Hub/ }).click()
  await page.getByRole('link', { name: 'View history' }).click()
  await expect(page.getByRole('heading', { name: 'Investigation history' })).toBeVisible()
  await expect(page.getByText('No investigations in this session yet.', { exact: false })).toHaveCount(0)
  await openPrimaryNavigation(page)
  await page.getByRole('link', { name: /Settings/ }).click()
  await expect(page.getByText(/Active — OpenAI-compatible/)).toBeVisible()
  expect(external).toEqual([])
})

test('the BFF refuses an unapproved target, alternate effect and automation', async ({ request }) => {
  const root = '/api/console/v0/skills'
  const { definition, pin, targets } = await (await request.get(root + '/catalog')).json()
  const operation = { apiVersion: definition.apiVersion, skill: pin, target: targets[0], origin: 'manual' }
  for (const [patch, status, code] of [
    [{ target: { ...targets[0], namespace: 'not-allowed' } }, 403, 'FORBIDDEN'],
    [{ effect: 'ChangesState' }, 400, 'VALIDATION_FAILED'],
    [{ origin: 'policy' }, 400, 'VALIDATION_FAILED'],
    [{ skill: { ...pin, digest: 'other' } }, 409, 'QUALIFICATION_CHANGED'],
  ] as const) {
    const response = await request.post(root + '/runs', { data: { ...operation, ...patch } })
    expect(response.status()).toBe(status)
    // A code and a correlation reference only: never which check failed or what exists.
    expect(await response.json()).toEqual({ error: { code, correlationId: null } })
  }
})

test('a URL alone never claims an Ask recommendation', async ({ page, baseURL }) => {
  const calls: string[] = []
  await page.route('**/*', route => {
    const url = new URL(route.request().url())
    if (url.origin !== baseURL) return route.abort()
    if (url.pathname.endsWith('/skills/runs')) calls.push(route.request().postDataJSON().origin)
    return route.continue()
  })
  const checkOnce = async () => {
    await expect(page.getByRole('heading', { name: 'GitOps and Skills' })).toBeVisible()
    await page.getByRole('button', { name: 'Run read-only check' }).click()
    await expect(page.getByText('Manual', { exact: true })).toBeVisible()
    await expect(page.getByText('Suggested by Ask')).toHaveCount(0)
  }
  await signInPrototype(page)
  // Typed or edited fragment: the exact route the Ask link uses, without an Ask recommendation.
  await page.evaluate(() => { window.location.hash = '#/gitops-skills/troubleshooting' })
  await checkOnce()
  // Bookmarked link: a fresh document load at that route.
  await page.goto('about:blank')
  await page.goto('/#/gitops-skills/troubleshooting')
  if (await page.getByRole('button', { name: 'Continue with OpenKubes Identity' }).isVisible()) {
    for (const name of ['Continue with OpenKubes Identity', 'Simulate identity provider return', 'Enter Console']) {
      await page.getByRole('button', { name }).click()
    }
    await page.evaluate(() => { window.location.hash = '#/gitops-skills/troubleshooting' })
  }
  await checkOnce()
  expect(calls).toEqual(['manual', 'manual'])
})

test('a modified click on the Ask link never attributes a later manual visit in the original tab', async ({ page, baseURL }) => {
  const calls: string[] = []
  await page.route('**/*', route => {
    const url = new URL(route.request().url())
    if (url.origin !== baseURL) return route.abort()
    if (url.pathname.endsWith('/skills/runs')) calls.push(route.request().postDataJSON().origin)
    return route.continue()
  })
  await page.goto('/?hub=on')
  for (const name of ['Continue with OpenKubes Identity', 'Simulate identity provider return', 'Enter Console']) {
    await page.getByRole('button', { name }).click()
  }
  await openPrimaryNavigation(page)
  await page.getByRole('navigation', { name: 'Primary navigation' }).getByRole('link', { name: /OK AI Hub/ }).click()
  await page.getByRole('link', { name: 'Open Ask OKAI' }).click()
  await page.getByRole('textbox', { name: 'Your question' }).fill('Why is my deployment unavailable?')
  await page.getByRole('button', { name: /Approve and ask/ }).click()
  const review = page.getByRole('link', { name: 'Review Kubernetes Troubleshooting' })
  await expect(review).toBeVisible()
  const ask = await page.evaluate(() => window.location.hash)
  // Cmd/Ctrl-click opens the recommendation elsewhere; this tab stays on Ask (Codex K-edge case).
  const popup = page.context().waitForEvent('page', { timeout: 5_000 }).catch(() => undefined)
  await review.click({ modifiers: ['ControlOrMeta'] })
  await (await popup)?.close()
  expect(await page.evaluate(() => window.location.hash)).toBe(ask)
  // Then the route is typed in the original tab.
  await page.evaluate(() => { window.location.hash = '#/gitops-skills/troubleshooting' })
  await expect(page.getByRole('heading', { name: 'GitOps and Skills' })).toBeVisible()
  await page.getByRole('button', { name: 'Run read-only check' }).click()
  await expect(page.getByText('Manual', { exact: true })).toBeVisible()
  await expect(page.getByText('Suggested by Ask')).toHaveCount(0)
  expect(calls).toEqual(['manual'])
})
