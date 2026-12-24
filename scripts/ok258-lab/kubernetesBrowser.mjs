import assert from 'node:assert/strict'
import { chmod, readFile, writeFile } from 'node:fs/promises'
import { createHash, X509Certificate } from 'node:crypto'
import { chromium, request as playwrightRequest } from '@playwright/test'

const root = process.env.LAB_ROOT
const origin = process.env.LAB_CONSOLE_ORIGIN
const gateway = process.env.LAB_GATEWAY_ORIGIN
const cluster = origin + '/api/console/v0/clusters/cluster-ok258-target'
const endpoint = cluster + '/local-kubeconfig'
const localLogin = origin + '/api/console/v0/local-identity/login'
const session = origin + '/api/console/v0/auth/session'
const credentials = { username: 'lab-operator', password: (await readFile(root + '/operator-password', 'utf8')).trim() }
const options = (who = 'operator') => ({
  clientCertificates: [{ origin, certPath: root + '/' + who + '.pem', keyPath: root + '/' + who + '.key' }],
})
const savedState = root + '/kubernetes-session.json'
const headers = async (client) => {
  const state = await client.storageState()
  const csrf = state.cookies.find(item => item.name === '__Host-ok_console_csrf')?.value
  assert.ok(csrf)
  return { Origin: origin, 'X-CSRF-Token': csrf }
}
const validateAndSave = async config => {
  assert.equal(config.clusters[0].cluster.server, gateway)
  assert.equal(config.contexts[0].context.namespace, 'ok258-lab')
  assert.match(config.users[0].user.token, /^okg_v1_/)
  assert.deepEqual(Object.keys(config.users[0].user), ['token'])
  await writeFile(root + '/operator.kubeconfig', JSON.stringify(config), { mode: 0o600 })
  await chmod(root + '/operator.kubeconfig', 0o600)
}

async function verifyFederated(client, { targetOrigin = origin, retries = 0, candidate = true } = {}) {
  const startUrl = targetOrigin + '/api/console/v0/auth/oidc/start'
  let start = await client.get(startUrl, { maxRedirects: 0 })
  for (let attempt = 0; start.status() === 503 && attempt < retries; attempt++) {
    await new Promise(resolve => setTimeout(resolve, 600))
    start = await client.get(startUrl, { maxRedirects: 0 })
  }
  assert.equal(start.status(), 302)
  const authorization = new URL(start.headers().location)
  const authorize = await client.get(process.env.LAB_OIDC_BROWSER + authorization.pathname + authorization.search, { maxRedirects: 0 })
  assert.equal(authorize.status(), 302)
  const callback = await client.get(authorize.headers().location, { maxRedirects: 0 })
  assert.equal(callback.status(), 303)
  const oidcSession = await client.get(targetOrigin + '/api/console/v0/auth/session')
  assert.equal(oidcSession.status(), 200)
  assert.equal((await oidcSession.json()).data.subject.method, 'OIDC')
  assert.equal((await client.get(cluster.replace(origin, targetOrigin))).status(), 200)
  if (!candidate) return
  const csrf = await headers(client)
  assert.equal((await client.post(endpoint, { headers: csrf })).status(), 403)
  for (const [method, path] of [['POST', '/enrollment'], ['POST', '/enrollment/terminal'], ['DELETE', '/enrollment']]) {
    assert.equal((await client.fetch(origin + '/api/console/v0' + path, { method, headers: csrf, data: {} })).status(), 403)
  }
}

const mode = process.argv[2]
if (mode === 'oidc-recovered' || mode === 'canonical-oidc') {
  const client = await playwrightRequest.newContext({ ignoreHTTPSErrors: true })
  const canonical = mode === 'canonical-oidc'
  try { await verifyFederated(client, canonical ? { targetOrigin: process.env.LAB_CANONICAL_ORIGIN, candidate: false } : { retries: 12 }) }
  finally { await client.dispose() }
  console.log(canonical ? 'PASS canonical Console completed its independently configured OIDC sign-in'
    : 'PASS federated PKCE recovered in the same Console process and enrollment writes remained blocked')
} else if (!mode) {
  const negative = await playwrightRequest.newContext({ ignoreHTTPSErrors: true })
  const other = await playwrightRequest.newContext({ ignoreHTTPSErrors: true, ...options('other-operator') })
  try {
    assert.equal((await negative.post(localLogin, { headers: { Origin: origin }, data: credentials })).status(), 403)
    assert.equal((await other.post(localLogin, { headers: { Origin: origin }, data: credentials })).status(), 403)
    assert.equal((await negative.post(origin + '/api/console/v0/auth/local', { headers: { Origin: origin }, data: credentials })).status(), 405)
    await verifyFederated(negative)
    console.log('PASS federated PKCE works without a Local certificate, and exceptional access and enrollment writes are disabled')
  } finally { await negative.dispose(); await other.dispose() }

  const cert = new X509Certificate(await readFile(root + '/console.pem'))
  const spkiHash = createHash('sha256').update(cert.publicKey.export({ type: 'spki', format: 'der' })).digest('base64')
  const browser = await chromium.launch({ args: ['--ignore-certificate-errors-spki-list=' + spkiHash] })
  try {
    const context = await browser.newContext({ ...options(), acceptDownloads: true })
    const page = await context.newPage()
    page.on('pageerror', error => console.error('Browser error:', error.message))
    const entry = await page.goto(origin + '/#/clusters')
    assert.equal(entry?.status(), 200, 'The fixture browser must reach the Console through its client-certificate TLS proxy.')
    await page.getByRole('button', { name: 'Continue with identity provider' }).waitFor()
    await page.getByLabel('Username').fill(credentials.username)
    await page.getByLabel('Password').fill(credentials.password)
    const [login] = await Promise.all([
      page.waitForResponse(response => response.url() === localLogin && response.request().method() === 'POST'),
      page.getByRole('button', { name: 'Sign in', exact: true }).click(),
    ])
    assert.equal(login.status(), 200)
    assert.equal((await login.json()).data.subject.method, 'Local')
    const clusterButton = page.getByRole('button', { name: 'Open ok258-target', exact: true })
    try {
      await clusterButton.waitFor({ timeout: 16_000 })
    } catch (error) {
      const retry = page.getByRole('button', { name: 'Retry safely' })
      if (!await retry.isVisible()) throw error
      await retry.click()
      console.log('PASS browser retried a transient fixture observation failure')
    }
    await clusterButton.click({ timeout: 16_000 })
    // Unified Cluster Access: the Local Gateway method is one region of the cluster's Access tab.
    await page.getByRole('button', { name: 'Get kubeconfig', exact: true }).click({ timeout: 15_000 })
    const localGateway = page.getByRole('region', { name: 'Local Gateway access' })
    const [download] = await Promise.all([page.waitForEvent('download'), localGateway.getByRole('button', { name: 'Download kubeconfig', exact: true }).click({ timeout: 15_000 })])
    const file = root + '/operator.kubeconfig'
    await download.saveAs(file)
    await chmod(file, 0o600)
    const config = JSON.parse(await readFile(file, 'utf8'))
    assert.equal(config.clusters[0].cluster.server, gateway)
    assert.match(config.users[0].user.token, /^okg_v1_/)
    await writeFile(savedState, JSON.stringify(await context.storageState()), { mode: 0o600 })
    console.log('PASS Chromium signed in with password and approved client certificate and downloaded the original kubeconfig')
  } finally { await browser.close() }
} else {
  const freshLogin = ['fresh-session', 'no-oidc', 'startup-outage', 'disabled'].includes(mode)
  const client = await playwrightRequest.newContext({
    ignoreHTTPSErrors: true, ...options(), ...(freshLogin ? {} : { storageState: savedState }),
  })
  try {
    if (mode === 'no-oidc') {
      assert.equal((await client.get(origin + '/api/console/v0/auth/oidc/start', { maxRedirects: 0 })).status(), 503)
    }
    if (freshLogin) {
      assert.equal((await client.post(localLogin, { headers: { Origin: origin }, data: credentials })).status(), 200)
      await writeFile(savedState, JSON.stringify(await client.storageState()), { mode: 0o600 })
    }
    const fields = await headers(client)
    if (mode === 'logout') {
      assert.equal((await client.delete(session, { headers: fields })).status(), 204)
      console.log('PASS normal logout revoked the issuing Local session')
    } else {
      assert.equal((await client.get(session)).status(), 200)
      if (['outage', 'startup-outage', 'disabled'].includes(mode)) {
        if (mode === 'disabled') assert.equal((await client.get(cluster)).status(), 200)
        const expected = mode === 'disabled' ? 404 : 503
        for (let attempt = 0; attempt < 20; attempt++) {
          const availability = await client.get(endpoint + '-availability')
          if (availability.status() === expected) break
          assert.notEqual(attempt, 19, 'Kubeconfig availability was not withdrawn')
          await new Promise(resolve => setTimeout(resolve, 300))
        }
        assert.equal((await client.post(endpoint, { headers: fields })).status(), mode === 'disabled' ? 403 : 503)
        console.log('PASS active Console session and denied kubeconfig download when gateway is ' + mode)
      } else {
        const response = await client.post(endpoint, { headers: fields })
        assert.equal(response.status(), 200)
        await validateAndSave(await response.json())
        console.log('PASS issued a fresh grant from a healthy gateway')
      }
    }
  } finally { await client.dispose() }
}
