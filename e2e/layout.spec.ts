import { mkdir } from 'node:fs/promises'
import { expect, test, type Locator, type Page } from '@playwright/test'
import { E2E_LAYOUT_ORIGIN } from './ports'

// v0.1.5 F01/F04 responsive regression: the real Cluster access form and Register Existing Cluster connection options,
// rendered with the real Console stylesheets in the shell markup (e2e/layout/harness.tsx), at desktop, tablet and
// mobile widths. Fails on horizontal overflow, overlapping controls, or a hidden or misplaced primary action.
const VIEWPORTS = [{ name: 'desktop', width: 1440, height: 1000 }, { name: 'tablet', width: 834, height: 1112 }, { name: 'mobile', width: 390, height: 844 }]
const evidence = process.env.OK_E2E_LAYOUT_EVIDENCE

type Box = { x: number, y: number, width: number, height: number }
const overlap = (a: Box, b: Box) => Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x) > 1 && Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y) > 1
const inside = (inner: Box, outer: Box) => inner.x >= outer.x - 1 && inner.y >= outer.y - 1 && inner.x + inner.width <= outer.x + outer.width + 1 && inner.y + inner.height <= outer.y + outer.height + 1

async function boxes(items: Locator) {
  return Promise.all((await items.all()).map(async item => ({ label: (await item.innerText()).split('\n')[0].slice(0, 40), box: (await item.boundingBox())! })))
}
async function expectNoOverlap(items: Locator) {
  const all = await boxes(items)
  for (let i = 0; i < all.length; i++) for (let j = i + 1; j < all.length; j++)
    expect(overlap(all[i].box, all[j].box), `"${all[i].label}" overlaps "${all[j].label}"`).toBe(false)
}
async function expectInside(items: Locator, container: Locator) {
  const outer = (await container.boundingBox())!
  for (const { label, box } of await boxes(items)) expect(inside(box, outer), `"${label}" leaves its container`).toBe(true)
}
async function expectNoHorizontalOverflow(page: Page, ...containers: Locator[]) {
  expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth), 'page scrolls horizontally').toBeLessThanOrEqual(0)
  for (const container of containers) for (const element of await container.all())
    expect(await element.evaluate(node => node.scrollWidth - node.clientWidth), 'content overflows horizontally').toBeLessThanOrEqual(0)
}
async function keep(page: Page, name: string) {
  if (!evidence) return
  await mkdir(evidence, { recursive: true })
  await page.screenshot({ path: `${evidence}/${name}.png`, fullPage: true })
}

test.describe('responsive forms (F01, F04)', () => {
  // The spec sets its own three viewports; one browser project is enough.
  test.skip(({ viewport }) => (viewport?.width ?? 0) < 1000, 'runs once, in the desktop project')

  for (const viewport of VIEWPORTS) {
    test(`F01 Cluster access: Assign access form at ${viewport.name} ${viewport.width}px`, async ({ page }) => {
      await page.setViewportSize(viewport)
      await page.goto(`${E2E_LAYOUT_ORIGIN}/e2e/layout/harness.html#assign`)
      await page.getByRole('button', { name: 'Assign access' }).click()
      const form = page.getByRole('form', { name: 'Assign cluster access' })
      await form.getByLabel('User').selectOption({ label: 'platform-operator-with-a-long-name (Local)' })
      await form.getByRole('combobox', { name: /^Cluster/ }).selectOption({ label: 'local' })
      await form.getByRole('radio', { name: /^Editor/ }).check()

      await expectNoHorizontalOverflow(page, form, form.locator('fieldset'))
      await expectNoOverlap(form.locator(':scope > *'))
      for (const fieldset of await form.locator('fieldset').all()) {
        await expectNoOverlap(fieldset.locator('label'))
        await expectInside(fieldset.locator('label, p'), fieldset)
      }
      // User and Cluster share a row where there is room; on mobile they stack.
      const [user, cluster] = [(await form.getByLabel('User').boundingBox())!, (await form.getByRole('combobox', { name: /^Cluster/ }).boundingBox())!]
      if (viewport.name === 'mobile') expect(cluster.y).toBeGreaterThan(user.y + user.height)
      else expect(Math.abs(cluster.y - user.y)).toBeLessThanOrEqual(1)
      // Viewer and Editor descriptions get the full form width. (By name: UAM-3a adds "Also apply to" before it when
      // several clusters are writable.)
      const formBox = (await form.boundingBox())!
      const accessLevel = form.getByRole('group', { name: 'Access level' })
      for (const option of await accessLevel.locator('label').all())
        expect((await option.boundingBox())!.width).toBeGreaterThan(formBox.width * 0.8)
      // The action sits on its own row below the fields, at the right edge (full width on mobile), and is visible.
      const submit = form.getByRole('button', { name: 'Assign access' })
      await submit.scrollIntoViewIfNeeded()
      await expect(submit).toBeInViewport()
      const button = (await submit.boundingBox())!
      const level = (await accessLevel.boundingBox())!
      expect(button.y).toBeGreaterThanOrEqual(level.y + level.height)
      expect(Math.abs(button.x + button.width - (formBox.x + formBox.width))).toBeLessThanOrEqual(1)
      await keep(page, `f01-assign-${viewport.name}`)
    })

    for (const routes of ['none', 'routes'] as const) {
      test(`F04 Register: connection options with ${routes === 'none' ? 'no authorized Pull route' : 'an authorized Pull route'} at ${viewport.name} ${viewport.width}px`, async ({ page }) => {
        await page.setViewportSize(viewport)
        await page.goto(`${E2E_LAYOUT_ORIGIN}/e2e/layout/harness.html#register-${routes}`)
        const pull = page.getByRole('radio', { name: /Private mTLS pull/ })
        await expect(pull).toBeVisible()
        const options = page.locator('.connection-options')
        if (routes === 'none') {
          await expect(pull).toBeDisabled()
          await expect(page.getByRole('note')).toContainText('registration.pull.routes')
        } else {
          await expect(pull).toBeEnabled()
          await expect(page.getByRole('note')).toHaveCount(0)
        }
        await expectNoHorizontalOverflow(page, options, page.locator('.connection-setup'))
        await expectNoOverlap(options.locator('label'))
        await expectInside(options.locator('label'), options)
        await keep(page, `f04-register-${routes}-${viewport.name}`)
      })
    }
  }
})

test.describe('Object Storage tiles (OK-293 D2)', () => {
  test.skip(({ viewport }) => (viewport?.width ?? 0) < 1000, 'runs once, in the desktop project')

  for (const viewport of VIEWPORTS) {
    for (const variant of ['object-storage', 'object-storage-mixed'] as const) {
      test(`D2 ${variant === 'object-storage' ? 'build stamp' : 'mixed builds'}: no tile figure is clipped at ${viewport.name} ${viewport.width}px`, async ({ page }) => {
        await page.setViewportSize(viewport)
        await page.goto(`${E2E_LAYOUT_ORIGIN}/e2e/layout/harness.html#${variant}`)
        const version = page.getByRole('article', { name: 'Version' })
        await expect(version).toContainText(variant === 'object-storage' ? 'Build 6fcef9a75' : 'Builds 6fcef9a75 (2026-12-18), abcdef1 (2026-12-01)')
        const tiles = page.locator('.addon-tile')
        await expect(tiles).toHaveCount(4)
        await expectNoHorizontalOverflow(page, tiles, tiles.locator('.addon-figure'))
        await expectNoOverlap(tiles)
        for (const tile of await tiles.all()) await expectInside(tile.locator('.addon-figure, p'), tile)
        await keep(page, `d2-${variant}-${viewport.name}`)
      })
    }
  }
})
