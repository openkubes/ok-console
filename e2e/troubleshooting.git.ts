import { expect, test } from '@playwright/test'
import { assertWcagAa, openPrimaryNavigation, signInPrototype } from './support'

test('Git-backed manual troubleshooting without a configured model', async ({ page, baseURL }, info) => {
  const calls: string[] = []
  const external: string[] = []
  await page.route('**/*', route => {
    const url = new URL(route.request().url())
    if (url.origin !== baseURL) {
      external.push(url.origin)
      return route.abort()
    }
    if (url.pathname.endsWith('/skills/runs')) calls.push(route.request().postDataJSON().skill.git.commit)
    return route.continue()
  })
  await signInPrototype(page)
  await openPrimaryNavigation(page)
  const nav = page.getByRole('navigation', { name: 'Primary navigation' })
  await nav.getByRole('link', { name: /GitOps and Skills/ }).click()
  await page.getByRole('tab', { name: 'Sources' }).click()
  await expect(page.getByText('Local Git replay', { exact: false })).toBeVisible()
  const commit = await page.getByText(/^[0-9a-f]{40}$/).innerText()
  await expect(page.getByText(/skills · skills-v0\.1\.0/)).toBeVisible()
  await assertWcagAa(page, info, 'git-source')
  await page.screenshot({ path: info.outputPath('source.png'), fullPage: true })
  await page.getByRole('tab', { name: 'Catalog' }).click()
  expect(calls).toEqual([])
  await page.getByRole('button', { name: 'Run read-only check' }).click()
  await expect(page.getByText('1 of 3 replicas available.')).toBeVisible()
  expect(calls).toEqual([commit])
  await page.getByText('Run details').click()
  await expect(page.getByText('Git commit · ' + commit)).toBeVisible()
  await assertWcagAa(page, info, 'git-result')
  await page.screenshot({ path: info.outputPath('run.png'), fullPage: true })
  await page.getByRole('button', { name: 'View in Evidence & Audit' }).click()
  await expect(page.getByRole('dialog')).toContainText(commit)
  await expect(page.getByRole('dialog')).toContainText('Test replay')
  await expect(page.getByRole('dialog')).toContainText('Session receipt, not stored in Evidence & Audit')
  await page.keyboard.press('Escape')
  await openPrimaryNavigation(page)
  await nav.getByRole('link', { name: /Evidence & Audit/ }).click()
  await expect(page.getByText('Troubleshooting · team-a / web')).toBeVisible()
  expect(external).toEqual([])
})
