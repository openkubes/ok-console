import { expect, test } from '@playwright/test'
import { assertWcagAa, openPrimaryNavigation, signInPrototype } from './support'

test('one skill across manual and suggested entry points, with no background execution', async ({ page, baseURL }, info) => {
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
  const entry = page.getByRole('navigation', { name: 'Skill entry points' })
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
  await entry.getByText('AI Operations').click()
  await expect(page.getByRole('heading', { name: 'AI Operations', exact: true })).toBeVisible()
  await page.getByRole('combobox', { name: 'Deployment' }).selectOption({ label: 'demo / team-a / worker' })
  await run.click()
  await expect(page.getByText(/outside the allowed time window/)).toBeVisible()
  await entry.getByText('Ask OKAI').click()
  await expect(page.getByText(/Simulated recommendation/)).toBeVisible()
  expect(calls).toEqual(['manual', 'manual'])
  await page.getByRole('combobox', { name: 'Deployment' }).selectOption({ label: 'demo / team-a / api' })
  await run.click()
  await expect(page.getByText('3 of 3 replicas available.')).toBeVisible()
  await expect(page.getByText('Suggested by Ask')).toBeVisible()
  await expect(page.getByText(/Skill SHA-256/)).toHaveCount(3)
  expect(calls).toEqual(['manual', 'manual', 'recommendation'])
  expect(external).toEqual([])
})

test('the BFF refuses an unapproved target, alternate effect and automation', async ({ request }) => {
  const root = '/api/console/v0/skills'
  const { definition, pin, targets } = await (await request.get(root + '/catalog')).json()
  const operation = { apiVersion: definition.apiVersion, skill: pin, target: targets[0], origin: 'manual' }
  for (const [patch, code] of [
    [{ target: { ...targets[0], namespace: 'not-allowed' } }, 403],
    [{ effect: 'ChangesState' }, 400],
    [{ origin: 'policy' }, 400],
    [{ skill: { ...pin, digest: 'other' } }, 409],
  ] as const) {
    const response = await request.post(root + '/runs', { data: { ...operation, ...patch } })
    expect(response.status()).toBe(code)
    expect(await response.json()).toEqual({})
  }
})
