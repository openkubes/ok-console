import { request as httpsRequest } from 'node:https'
import { expect } from '@playwright/test'
import { join } from 'node:path'
import { demoCookies } from '../demo.mjs'

export async function run({ page, scope, runtime, session }) {
  const button = name => page.getByRole('button', { name, exact: true })
  const ask = button('Ask OK AI')
  const question = 'What did the initial snapshot and its event have in common?'
  const start = async () => {
    await page.getByRole('textbox').fill(question)
    await ask.click()
  }
  const approve = button('Approve one read')
  const shot = name => page.screenshot({ path: join(process.env.WP15_EVIDENCE, name + '.png'), fullPage: true })
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
  const calls = []
  let turn = crypto.randomUUID(), nonce
  page.on('request', request => {
    if (!request.url().endsWith('/__wp15')) return
    const action = request.headers()['x-wp15-action']
    calls.push(action)
    if (action === 'ask') turn = request.headers()['x-wp15-turn']
    if (action === 'approve') nonce = request.headers()['x-wp15-decision']
  })
  const direct = (action, decision = 'wrong', invalid = false) => page.evaluate(async opts => {
    const csrf = document.cookie.match(/__Host-ok_console_csrf=([^;]+)/)?.[1]
    return (await fetch('/__wp15', { method: 'POST', headers: {
      'x-wp15-action': opts.action, 'x-wp15-turn': opts.turn, 'x-wp15-decision': opts.decision,
      ...(opts.action === 'ask' ? { 'x-wp15-question': opts.text } : {}),
      'x-csrf-token': opts.invalid ? 'wrong' : csrf,
    } })).status
  }, { turn, action, decision, invalid, text: Buffer.from(question).toString('base64url') })
  await shot('ready')
  expect(calls).toHaveLength(0)
  expect(await direct('ask', '', true)).toBe(403)
  expect(await direct('approve')).toBe(403)
  expect(await page.evaluate(async () => (await fetch('/api/console/v0/investigations/scenarios')).status)).toBe(404)
  // A raw HTTP client can retain dot segments which a browser typically normalizes.
  const pathStatus = await new Promise((resolve, reject) => {
    const probe = httpsRequest(runtime.origin, { path: '/api/console/v0/./investigations/scenarios',
      ca: runtime.certificate, timeout: 3000 }, response => {
      response.resume()
      resolve(response.statusCode)
    })
    probe.on('error', reject).on('timeout', () => probe.destroy(new Error('Timed out'))).end()
  })
  expect(pathStatus).toBe(403)
  console.log('PASS non-canonical route rejected before BFF dispatch')
  const other = await runtime.issueFixtureSession()
  await page.context().addCookies(demoCookies(other))
  expect(await direct('ask')).toBe(403)
  await page.context().addCookies(demoCookies(session))
  console.log('PASS no automatic request, CSRF, missing proposal, same-subject foreign session and ordinary route denied')

  await start()
  await button('Cancel').click()
  await expect(page.getByText(/Cancelled\. Late responses/)).toBeVisible()
  await shot('cancelled')
  await wait(1600)
  await expect(approve).toHaveCount(0)
  console.log('PASS cancellation')
  await start()
  await expect(approve).toBeVisible({ timeout: 80000 })
  await expect(button('wp14-history-event')).toHaveCount(0)
  await button('Deny').click()
  await expect(page.getByText(/Read denied/)).toBeVisible()
  await shot('denied')
  expect(await direct('approve')).toBe(403)
  console.log('PASS denial, no evidence, replay rejected')
  await wait(700)
  await start()
  await expect(approve).toBeVisible({ timeout: 80000 })
  await shot('pending')
  expect(await direct('approve')).toBe(403)
  expect(await direct('wp14-history-fault')).toBe(403)
  await approve.focus()
  await page.keyboard.press('Enter')
  await expect(page.getByRole('heading', { name: 'Verified evidence' })).toBeVisible({ timeout: 27000 })
  expect(nonce).toBeTruthy()
  expect(await direct('approve', nonce)).toBe(403)
  expect(await direct('other-id')).toBe(403)
  for (const [id, type] of [['fault', 'recorded-fault-state'], ['event', 'event-observation'], ['recovery', 'recorded-recovery-state']]) {
    await button('wp14-history-' + id).click()
    await expect(page.getByText(type, { exact: true })).toBeVisible()
  }
  await expect(page.getByText(/Diagnosis abstained/)).toBeVisible()
  await shot('answer')
  console.log('PASS proposal, keyboard approval, duplicate rejected, two supporting citations and one counter, abstention')
  scope.allowed = false
  await expect(page.getByText(/Investigation unavailable/)).toBeVisible({ timeout: 8000 })
  await expect(button('wp14-history-recovery')).toHaveCount(0)
  await shot('unavailable')
  scope.allowed = true
  expect(await direct('wp14-history-recovery')).toBe(403)
  expect(await runtime.sessionRuntime.sessionStore.revoke(session.cookie)).toBe(true)
  expect(await direct('ask')).toBe(403)
  console.log('PASS scope withdrawal, no revival, session revoked')
}
