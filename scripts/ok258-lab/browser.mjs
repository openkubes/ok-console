import assert from 'node:assert/strict'
import { chmod, readFile, writeFile } from 'node:fs/promises'
import { setTimeout as delay } from 'node:timers/promises'
import { chromium } from '@playwright/test'
import { freshTotp, readTotpSecret } from '../dev/localTotp.mjs'

const root = process.env.LAB_ROOT
const origin = process.env.OK_CONSOLE_ORIGIN
const password = (await readFile(root + '/operator-password', 'utf8')).trim()
const browser = await chromium.launch({ args: ['--ignore-certificate-errors-spki-list=' + process.env.LAB_SERVER_SPKI] })
try {
  const page = await browser.newPage({ acceptDownloads: true })
  await page.goto(origin + '/#/clusters')
  await page.getByLabel('Username').fill('lab-operator')
  await page.getByLabel('Password').fill(password)
  await page.getByLabel('Authenticator code').fill(await freshTotp(await readTotpSecret(root + '/lab-operator.totp')))
  await page.getByRole('button', { name: 'Sign in', exact: true }).click()
  await page.getByRole('button', { name: 'Open ok258-target', exact: true }).click({ timeout: 55_000 })
  // Unified Cluster Access: the Local Gateway method is one region of the cluster's Access tab.
  await page.getByRole('button', { name: 'Get kubeconfig', exact: true }).click({ timeout: 55_000 })
  const downloadButton = page.getByRole('region', { name: 'Local Gateway access' }).getByRole('button', { name: 'Download kubeconfig', exact: true })
  console.log('PASS real Local login and cluster selection while the gateway cannot start')
  await writeFile(root + '/session.json', JSON.stringify(await page.context().cookies()), { mode: 0o600 })
  await downloadButton.waitFor({ timeout: 55_000 })
  const endpoint = origin + '/api/console/v0/clusters/cluster-ok258-target/local-kubeconfig'
  const signedOut = await browser.newContext()
  assert.equal((await signedOut.request.post(endpoint)).status(), 403)
  await signedOut.close()
  assert.equal((await page.request.post(endpoint)).status(), 403)
  assert.equal((await page.request.post(endpoint.replace('ok258-target', 'unknown'))).status(), 404)
  const otherReader = await browser.newContext()
  try {
    const login = await otherReader.request.post(origin + '/api/console/v0/local-identity/login', {
      headers: { Origin: origin },
      data: { username: 'lab-other-reader', password: (await readFile(root + '/other-password', 'utf8')).trim(),
        code: await freshTotp(await readTotpSecret(root + '/lab-other-reader.totp')) },
    })
    assert.equal(login.status(), 200)
    assert.equal((await otherReader.request.get(endpoint.replace('/local-kubeconfig', ''))).status(), 200)
    const csrf = (await otherReader.cookies()).find(cookie => cookie.name === '__Host-ok_console_csrf')?.value
    assert.ok(csrf)
    const headers = { Origin: origin, 'X-CSRF-Token': csrf }
    assert.equal((await otherReader.request.get(endpoint + '-availability')).status(), 403)
    assert.equal((await otherReader.request.post(endpoint, { headers })).status(), 403)
    assert.equal((await otherReader.request.delete(origin + '/api/console/v0/auth/session', { headers })).status(), 204)
    console.log('PASS another authenticated Local cluster reader with valid CSRF cannot download or see Local availability')
  } finally { await otherReader.close() }
  for (const filename of ['first.kubeconfig', 'operator.kubeconfig']) {
    const [download, response] = await Promise.all([
      page.waitForEvent('download'), page.waitForResponse(item => item.url() === endpoint && item.request().method() === 'POST'),
      downloadButton.click(),
    ])
    assert.equal(response.status(), 200)
    assert.equal(response.headers()['cache-control'], 'no-store')
    assert.equal(response.headers()['x-content-type-options'], 'nosniff')
    assert.equal(download.suggestedFilename(), 'ok258-target.kubeconfig')
    await download.saveAs(root + '/' + filename)
    await chmod(root + '/' + filename, 0o600)
  }
  const values = JSON.parse(await readFile(root + '/operator.kubeconfig', 'utf8'))
  assert.match(values.users[0].user.token, /^okg_v1_/)
  assert.deepEqual(Object.keys(values.users[0].user), ['token'])
  assert.equal(values.contexts[0].context.namespace, 'ok258-lab')
  assert.equal(values.clusters[0].cluster.server, process.env.LAB_GATEWAY_ORIGIN)
  const stored = await page.evaluate(() => JSON.stringify([localStorage, sessionStorage]))
  assert.ok(!stored.includes(values.users[0].user.token))
  await writeFile(root + '/browser-downloaded', '', { mode: 0o600 })
  console.log('PASS missing CSRF and unknown-route denial, two browser downloads and response hygiene')
  const deadline = Date.now() + 90_000
  while (!(await readFile(root + '/credential-loss-start', 'utf8').catch(() => undefined))) {
    assert.ok(Date.now() < deadline, 'Timed out before the credential-loss check.')
    await delay(200)
  }
  await downloadButton.waitFor({ timeout: 12_000 })
  await writeFile(root + '/browser-watching', '', { mode: 0o600 })
  await downloadButton.waitFor({ state: 'hidden', timeout: 20_000 })
  await writeFile(root + '/browser-withdrawn', '', { mode: 0o600 })
  await downloadButton.waitFor({ timeout: 65_000 })
  console.log('PASS open cluster screen withdrew Get Kubeconfig during the outage and restored it after recovery')
} finally { await browser.close() }
