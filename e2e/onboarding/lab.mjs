import { createHash, generateKeyPairSync, randomBytes, sign } from 'node:crypto'
import { execFile, spawn } from 'node:child_process'
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises'
import { createServer as httpsServer } from 'node:https'
import { createServer as netServer } from 'node:net'
import { resolve, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import assert from 'node:assert/strict'
import pg from 'pg'
import { chromium, expect } from '@playwright/test'
import { waitFor } from '../oidc/harness.mjs'
import { createObservedStateMtlsFetch } from '../../bff/adapters/mtlsFetch.mjs'

process.umask(0o077)
const root = resolve(process.env.OK223_LAB_DIR ?? '')
assert.ok(root.includes('/ok223-onboarding.') && process.env.OK223_LAB_IMAGE && process.env.OK223_LAB_CHART, 'Use the dedicated OK-223 lab directory and an exact image and chart.')
const runId = randomBytes(4).toString('hex')
const command = promisify(execFile)
const commands = []
const listeners = []
const startedContainers = []
const owned = { a: join(root, 'ok223-onboard-a.kubeconfig'), b: join(root, 'ok223-onboard-b.kubeconfig') }
const image = process.env.OK223_LAB_IMAGE
const digest = value => createHash('sha256').update(value)
const pgImage = 'postgres:16-alpine@sha256:cf78e76683b9ca8c5733cbbdce6c9262b45b6767934dd0a95e671f9a0fc20685'
const run = async (binary, args, options = {}) => {
  try { return (await command(binary, args, { timeout: 125_000, maxBuffer: 8 * 1024 * 1024, ...options })).stdout }
  catch (error) { throw new Error(`${binary} ${args[0]} failed: ${error.code ?? 'unknown'}`) }
}
const k = (target, ...args) => run('kubectl', ['--kubeconfig', owned[target], '--context', `kind-ok223-onboard-${target}`, '--request-timeout=12s', ...args])
let browser, database

const tempFile = async (name, data) => { const namePath = join(root, name); await writeFile(namePath, data); return namePath }
const port = () => new Promise(resolvePort => {
  const server = netServer()
  server.listen(0, '127.0.0.1', () => { const p = server.address().port; server.close(() => resolvePort(p)) })
})
const listen = async (tls, handler) => {
  const server = httpsServer(tls, handler)
  await new Promise(resolveListen => server.listen(0, '127.0.0.1', resolveListen))
  listeners.push(server)
  return `https://127.0.0.1:${server.address().port}`
}
const child = (binary, args, env = process.env) => {
  const worker = spawn(binary, args, { env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] })
  commands.push(worker)
  const lines = []
  worker.stdout.on('data', chunk => lines.push(chunk.toString()))
  worker.stderr.on('data', chunk => lines.push(chunk.toString()))
  worker.lines = lines
  return worker
}
const kill = (worker) => {
  if (!worker?.pid || worker.exitCode !== null || worker.signalCode) return
  try { process.kill(-worker.pid, 'SIGKILL') } catch (error) { if (error.code !== 'ESRCH') throw error }
}
const forwarding = async (target, namespace, service, localPort) => {
  const worker = child('kubectl', ['--kubeconfig', owned[target], '--context', `kind-ok223-onboard-${target}`,
    '-n', namespace, 'port-forward', '--address', '127.0.0.1', `service/${service}`, `${localPort}:8443`])
  await waitFor('private port-forward', () => worker.lines.join('').includes('Forwarding from 127.0.0.1'), 15_000, 100)
  return worker
}

const certify = async (name, purpose, san) => {
  await run('openssl', ['req', '-new', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes',
    '-keyout', join(root, `${name}.key`), '-out', join(root, `${name}.csr`), '-subj', `/CN=${name}`])
  const extension = await tempFile(`${name}.ext`, `basicConstraints=critical,CA:FALSE\nsubjectKeyIdentifier=hash\nauthorityKeyIdentifier=keyid,issuer\nextendedKeyUsage=${purpose}\nsubjectAltName=${san}\n`)
  await run('openssl', ['x509', '-req', '-in', join(root, `${name}.csr`), '-CA', join(root, 'ca.crt'), '-CAkey', join(root, 'ca.key'),
    '-CAcreateserial', '-out', join(root, `${name}.crt`), '-extfile', extension, '-days', '1'])
}

const oidcFixture = async (tls, consoleOrigin, audit) => {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
  const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'lab', alg: 'RS256', use: 'sig' }
  const pending = new Map()
  const clientSecret = randomBytes(18).toString('hex')
  let issuer
  const serverOrigin = await listen(tls, async (request, response) => {
    const url = new URL(request.url, issuer)
    const json = (status, data) => response.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }).end(JSON.stringify(data))
    if (url.pathname === '/lab/.well-known/openid-configuration') return json(200, { issuer, authorization_endpoint: `${issuer}/authorize`,
      token_endpoint: `${issuer}/token`, jwks_uri: `${issuer}/jwks`, response_types_supported: ['code'],
      subject_types_supported: ['public'], id_token_signing_alg_values_supported: ['RS256'], token_endpoint_auth_methods_supported: ['client_secret_basic', 'none'] })
    if (url.pathname === '/lab/jwks') return json(200, { keys: [jwk] })
    if (url.pathname === '/lab/authorize') {
      const p = url.searchParams
      const redirect = new URL(p.get('redirect_uri'))
      const clientId = p.get('client_id')
      const browser = clientId === 'lab-console' && redirect.href === `${consoleOrigin}/api/console/v0/auth/oidc/callback`
      const terminal = clientId === 'lab-installer' && redirect.protocol === 'http:' && redirect.hostname === '127.0.0.1' && redirect.pathname === '/callback'
      if ((!browser && !terminal) || p.get('code_challenge_method') !== 'S256') return json(400, { error: 'invalid_request' })
      const code = randomBytes(24).toString('base64url')
      const subject = audit.foreign ? 'foreign-operator' : 'lab-operator'
      pending.set(code, { redirect: redirect.href, clientId, nonce: p.get('nonce'), challenge: p.get('code_challenge'), subject })
      redirect.search = new URLSearchParams({ code, state: p.get('state') }).toString()
      response.writeHead(302, { Location: redirect.href, 'Referrer-Policy': 'no-referrer' }).end()
      return
    }
    if (url.pathname === '/lab/token' && request.method === 'POST') {
      let body = ''
      for await (const chunk of request) body += chunk
      const p = new URLSearchParams(body)
      const binding = pending.get(p.get('code'))
      pending.delete(p.get('code'))
      const [scheme, base64] = (request.headers.authorization ?? '').split(/\s+/)
      const decoded = base64 ? Buffer.from(base64, 'base64').toString().split(':').map(value => decodeURIComponent(value.replaceAll('+', ' '))) : []
      const backend = scheme?.toLowerCase() === 'basic' && decoded[0] === 'lab-console' && decoded[1] === clientSecret
      audit.exchange = { binding: Boolean(binding), backend, basicHeader: scheme?.toLowerCase() === 'basic', clientIdMatches: decoded[0] === 'lab-console', postClient: p.get('client_id') === 'lab-console', redirect: p.get('redirect_uri') === binding?.redirect, pkce: digest(p.get('code_verifier') ?? '').digest('base64url') === binding?.challenge }
      if (!binding || (binding.clientId === 'lab-console' ? !backend : p.get('client_id') !== 'lab-installer') ||
        p.get('redirect_uri') !== binding.redirect || digest(p.get('code_verifier') ?? '').digest('base64url') !== binding.challenge) {
        return json(400, { error: 'invalid_grant' })
      }
      const encode = value => Buffer.from(JSON.stringify(value)).toString('base64url')
      const iat = Math.floor(Date.now() / 1000)
      const payload = `${encode({ alg: 'RS256', kid: 'lab' })}.${encode({ iss: issuer, aud: binding.clientId, sub: binding.subject, iat, exp: iat + 300, nonce: binding.nonce })}`
      const assertion = `${payload}.${sign('RSA-SHA256', Buffer.from(payload), privateKey).toString('base64url')}`
      audit.assertions.push(assertion)
      return json(200, { token_type: 'Bearer', id_token: assertion, access_token: randomBytes(24).toString('hex'), expires_in: 300 })
    }
    return json(404, { error: 'not_found' })
  })
  issuer = `${serverOrigin}/lab`
  return { issuer, clientSecret }
}

async function qualify() {
  await mkdir(root, { recursive: false }).catch(error => { if (error.code !== 'EEXIST') throw error })
  for (const [label, file] of Object.entries(owned)) {
    const nodes = JSON.parse(await k(label, 'get', 'nodes', '-o', 'json')).items
    assert.equal(nodes.length, 1)
    assert.equal(nodes[0].metadata.name, `ok223-onboard-${label}-control-plane`)
    assert.ok(file.startsWith(root))
  }
  await run('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-days', '1',
    '-keyout', join(root, 'ca.key'), '-out', join(root, 'ca.crt'), '-subj', '/CN=Disposable OK-223 CA',
    '-addext', 'basicConstraints=critical,CA:TRUE', '-addext', 'subjectKeyIdentifier=hash'])
  const identity = 'spiffe://lab.openkubes.test/enrollment/reader'
  await certify('server', 'serverAuth', 'IP:127.0.0.1')
  await certify('client', 'clientAuth', `URI:${identity}`)
  const tls = { cert: await readFile(join(root, 'server.crt')), key: await readFile(join(root, 'server.key')) }
  const chart = await readFile(process.env.OK223_LAB_CHART)
  const archive = `${await listen(tls, (_request, response) => response.writeHead(200).end(chart))}/producer.tgz`
  const consolePort = await port()
  const consoleOrigin = `https://127.0.0.1:${consolePort}`
  const audit = { assertions: [], foreign: false, exchange: null }
  const { issuer, clientSecret } = await oidcFixture(tls, consoleOrigin, audit)
  const postgres = `ok223-postgres-${runId}`
  const password = randomBytes(24).toString('hex')
  const envFile = await tempFile('pg.env', `POSTGRES_PASSWORD=${password}\nPOSTGRES_DB=ok_console\n`)
  startedContainers.push(postgres)
  await run('docker', ['run', '-d', '--name', postgres, '--env-file', envFile, '--tmpfs', '/var/lib/postgresql/data', '-p', '127.0.0.1::5432', pgImage])
  const pgPort = Number((await run('docker', ['port', postgres, '5432/tcp'])).trim().split(':').at(-1))
  const url = `postgresql://postgres:${password}@127.0.0.1:${pgPort}/ok_console`
  database = await waitFor('PostgreSQL', async () => {
    const candidate = new pg.Client({ connectionString: url, connectionTimeoutMillis: 1000 })
    try { await candidate.connect(); return candidate }
    catch (error) { await candidate.end().catch(() => {}); throw error }
  }, 50_000)
  const migrations = 'bff/security/postgres'
  for (const name of (await readdir(migrations)).filter(name => name.endsWith('.sql')).sort()) await database.query(await readFile(join(migrations, name), 'utf8'))
  const primaryNs = `ok223-primary-${runId}`
  await k('a', 'create', 'namespace', primaryNs)
  await k('a', '-n', primaryNs, 'create', 'secret', 'generic', 'primary-tls', `--from-file=tls.crt=${join(root, 'server.crt')}`,
    `--from-file=tls.key=${join(root, 'server.key')}`, `--from-file=client-ca.crt=${join(root, 'ca.crt')}`)
  await run('helm', ['upgrade', '--install', 'primary-producer', process.env.OK223_LAB_CHART,
    '--kubeconfig', owned.a, '--kube-context', 'kind-ok223-onboard-a', '-n', primaryNs, '--wait', '--timeout', '90s',
    ...[ `image=${image}`, 'clusterName=lab-primary', 'tenantId=platform', 'environmentId=lab', 'tls.existingSecret=primary-tls', `tls.clientIdentity=${identity}` ].flatMap(value => ['--set-string', value])])
  const primaryPort = await port()
  await forwarding('a', primaryNs, 'primary-producer', primaryPort)
  const routes = []
  for (const id of ['a', 'b']) {
    const targetPort = await port()
    const namespace = `ok223-${id}-${runId}`
    routes.push({ id, namespace, clusterName: `lab-${id}`, endpoint: `https://127.0.0.1:${targetPort}/api/console-observed-state/v0alpha2`,
      clientIdentity: identity, clientCaFile: join(root, 'ca.crt'), clientCertificateFile: join(root, 'client.crt'),
      clientKeyFile: join(root, 'client.key'), ingressPeers: [], workloadInventory: { [namespace]: ['openkubes-observer'] } })
  }
  const settings = { terminal: { clientId: 'lab-installer', jwks: `${issuer}/jwks` },
    chart: { archive, image, sha256: digest(chart).digest('hex') }, routes }
  const readPermissions = ['platform.read', 'clusters.read', 'evidence.read', 'clusters.register']
  const subjects = { version: 'v1', subjects: [
    { providerSubject: 'lab-operator', identityId: 'lab-operator', displayName: 'Lab Operator', tenantIds: ['platform'], permissions: readPermissions, assurance: ['Federated'] },
    { providerSubject: 'foreign-operator', identityId: 'foreign-operator', displayName: 'Foreign Operator', tenantIds: ['foreign'], permissions: readPermissions, assurance: ['Federated'] },
  ] }
  const env = { ...process.env, NODE_EXTRA_CA_CERTS: join(root, 'ca.crt'), OK_CONSOLE_DEPLOYMENT_POLICY: 'observed-read-only',
    OK_CONSOLE_BFF_HOST: '127.0.0.1', OK_CONSOLE_BFF_PORT: String(consolePort), OK_CONSOLE_ORIGIN: consoleOrigin,
    OK_CONSOLE_LOCAL_TLS_CERT_FILE: join(root, 'server.crt'), OK_CONSOLE_LOCAL_TLS_KEY_FILE: join(root, 'server.key'),
    OK_CONSOLE_SESSION_STORE_MODE: 'postgres', OK_CONSOLE_POSTGRES_URL_FILE: await tempFile('pg.url', url),
    OK_CONSOLE_POSTGRES_ALLOW_INSECURE_LOOPBACK: 'true', OK_CONSOLE_SESSION_EPOCH: runId, OK_CONSOLE_AUTHORIZATION_REVISION: runId,
    OK_CONSOLE_SESSION_ENVELOPE_PRIMARY_KEY_ID: 'lab', OK_CONSOLE_SESSION_ENVELOPE_KEYS_FILE: await tempFile('session-keys',
      JSON.stringify({ lab: randomBytes(32).toString('base64') })),
    OK_CONSOLE_ENVIRONMENT_ID: 'lab', OK_CONSOLE_TENANT_ID: 'platform', OK_CONSOLE_LOCAL_ACCESS_MODE: 'disabled',
    OK_CONSOLE_OIDC_ENABLED: 'true', OK_CONSOLE_OIDC_PROVIDER_ID: 'lab-oidc', OK_CONSOLE_OIDC_ISSUER: issuer,
    OK_CONSOLE_OIDC_CLIENT_ID: 'lab-console', OK_CONSOLE_OIDC_CLIENT_SECRET_FILE: await tempFile('oidc-secret', clientSecret),
    OK_CONSOLE_OIDC_SUBJECT_MAPPINGS_FILE: await tempFile('subjects.json', JSON.stringify(subjects)),
    OK_CONSOLE_LOCAL_ACCESS_PEPPER_FILE: await tempFile('pepper', randomBytes(32).toString('base64')),
    OK_CONSOLE_OBSERVED_STATE_MODE: 'openkubes', OK_CONSOLE_OBSERVED_STATE_URL: `https://127.0.0.1:${primaryPort}/api/console-observed-state/v0alpha2`,
    OK_CONSOLE_OBSERVED_STATE_CA_FILE: join(root, 'ca.crt'), OK_CONSOLE_OBSERVED_STATE_CLIENT_CERT_FILE: join(root, 'client.crt'),
    OK_CONSOLE_OBSERVED_STATE_CLIENT_KEY_FILE: join(root, 'client.key'), OK_CONSOLE_ENROLLMENT_FILE: await tempFile('settings.json', JSON.stringify(settings)) }
  const bff = child(process.execPath, ['bff/server.mjs'], env)
  browser = await chromium.launch({ headless: true })
  const session = await browser.newContext({ ignoreHTTPSErrors: true })
  await waitFor('Console HTTPS', async () => {
    if (bff.exitCode !== null) throw new Error(`Console failed to start: ${bff.lines.join('').slice(0, 1000)}`)
    return (await session.request.get(`${consoleOrigin}/health/ready`)).status() === 204
  }, 20_000, 200)
  const page = await session.newPage()
  await page.goto(`${consoleOrigin}/#/clusters`)
  await page.getByRole('button', { name: /Continue with OpenKubes Identity/ }).click()
  await page.getByRole('button', { name: /Continue to identity provider/ }).click()
  try { await expect(page.getByText('Lab Operator', { exact: true })).toBeVisible() }
  catch (error) { console.error(JSON.stringify({ exchange: audit.exchange, assertionCount: audit.assertions.length, diagnostics: bff.lines.filter(line => line.includes('OIDC_CALLBACK_FAILED')).slice(-3) })); throw error }
  const forwards = new Map()
  const proofs = new Map()
  const enroll = async route => {
    await page.goto(`${consoleOrigin}/#/register`)
    await page.getByLabel('Private cluster route').selectOption(route.id)
    await page.getByRole('button', { name: 'Get install command' }).click()
    const installBox = page.getByRole('textbox', { name: 'Helm install command' })
    await expect(installBox).toBeVisible()
    const installCommand = await installBox.inputValue()
    const intent = /--intent '([a-f0-9-]{36})'/.exec(installCommand)?.[1]
    const hash = /'([a-f0-9]{64})'/.exec(installCommand)?.[1]
    assert.ok(intent && hash)
    const installer = await session.request.get(`${consoleOrigin}/api/console/v0/enrollment/installer`)
    assert.equal(digest(await installer.body()).digest('hex'), hash)
    const path = await tempFile(`installer-${route.id}.mjs`, await installer.body())
    const install = child(process.execPath, [path, '--origin', consoleOrigin, '--intent', intent, '--context', `kind-ok223-onboard-${route.id}`],
      { ...process.env, NODE_EXTRA_CA_CERTS: join(root, 'ca.crt'), KUBECONFIG: owned[route.id] })
    const auth = await waitFor('terminal authorization URL', () => install.lines.join('').match(/https:\/\/[^\s]+\/authorize\?[^\s]+/)?.[0], 15_000, 100)
    const login = await session.newPage()
    const assertionStart = audit.assertions.length
    await login.goto(auth)
    await login.close()
    await waitFor('helm and enrollment', () => {
      if (install.exitCode && install.exitCode !== 0) throw new Error(install.lines.at(-1))
      return install.exitCode === 0
    }, 112_000, 200)
    assert.ok(install.lines.join('').includes('Producer enrolled.'))
    const binding = (await database.query('SELECT cluster_uid, server_certificate FROM ok_console.cluster_enrollments WHERE intent_id = $1', [intent])).rows[0]
    assert.ok(binding && audit.assertions.length === assertionStart + 1)
    proofs.set(route.id, { intent, assertion: audit.assertions[assertionStart], clusterUid: binding.cluster_uid, certificate: binding.server_certificate })
    forwards.set(route.id, await forwarding(route.id, route.namespace, 'openkubes-observer', Number(new URL(route.endpoint).port)))
    await page.goto(`${consoleOrigin}/#/clusters`)
    if (route.id === 'b') await page.reload()
    try { await expect(page.getByRole('row').filter({ hasText: route.clusterName })).toContainText('Current observation', { timeout: 45_000 }) }
    catch (error) {
      const entries = (await database.query('SELECT route_id, activated_at, (cluster_uid IS NOT NULL) AS bound FROM ok_console.cluster_enrollments ORDER BY route_id')).rows
      console.error(JSON.stringify({ entries, diagnostics: bff.lines.filter(line => line.includes('projection_unavailable') || line.includes('enrollment_source_unavailable')).slice(-18) }))
      throw error
    }
    const release = await run('helm', ['get', 'all', 'openkubes-observer', '--kubeconfig', owned[route.id], '-n', route.namespace])
    assert.doesNotMatch(release, /PRIVATE KEY|tls\.key:|id_token|access_token/)
    assert.ok(audit.assertions.every(assertion => !release.includes(assertion) && !installCommand.includes(assertion) && !bff.lines.join('').includes(assertion)))
    const sa = `--as=system:serviceaccount:${route.namespace}:openkubes-observer`
    assert.equal((await k(route.id, 'auth', 'can-i', 'get', 'namespace/kube-system', sa)).trim(), 'yes')
    for (const [verb, resource] of [['get', 'secrets'], ['create', 'pods/exec'], ['get', 'pods/log'], ['patch', 'deployments']]) {
      const result = await command('kubectl', ['--kubeconfig', owned[route.id], 'auth', 'can-i', verb, resource, '-n', route.namespace, sa]).catch(error => error)
      assert.equal(result.stdout.trim(), 'no')
    }
  }
  for (const route of routes) await enroll(route)
  const [a, b] = routes
  const proof = proofs.get('b')
  const terminalEndpoint = `${consoleOrigin}/api/console/v0/enrollment/terminal`
  assert.notEqual(proofs.get('a').clusterUid, proof.clusterUid)
  assert.equal((await session.request.post(terminalEndpoint, { data: { ...proof, clusterUid: proofs.get('a').clusterUid } })).status(), 403)
  assert.equal((await session.request.post(terminalEndpoint, { data: proof })).status(), 200)
  assert.equal((await database.query('SELECT count(*)::int AS total FROM ok_console.cluster_enrollments')).rows[0].total, 2)
  const browserState = JSON.stringify(await session.storageState())
  assert.ok(audit.assertions.every(assertion => !browserState.includes(assertion)))
  console.log('PASS: both Kubernetes identities and UID-bound terminal enrollment, safe retry and metadata-only Helm release records')
  await page.goto(`${consoleOrigin}/#/workloads`)
  await page.getByRole('combobox', { name: 'Filter workloads by cluster' }).selectOption(b.clusterName)
  await expect(page.getByRole('button', { name: 'View Pods (1)' })).toBeVisible({ timeout: 20_000 })
  const evidenceUrl = `${consoleOrigin}/api/console/v0/evidence/ev-${b.clusterName}-hosting-state`
  const evidenceBefore = await (await session.request.get(evidenceUrl)).json()
  assert.equal(evidenceBefore.meta.freshness, 'Current')
  assert.equal(evidenceBefore.data.clusterId, `cluster-${b.clusterName}`)
  console.log('PASS: live Deployment and Pod inventory in the existing Workloads view and current Evidence through the Console BFF')
  const focus = name => page.getByRole('row').filter({ hasText: name })
  const liveFetch = createObservedStateMtlsFetch({ ca: proof.certificate,
    certificate: await readFile(join(root, 'client.crt')), privateKey: await readFile(join(root, 'client.key')) })
  const live = await liveFetch(new URL(b.endpoint), { headers: { 'X-OpenKubes-Cluster-Identity': 'v1' }, signal: AbortSignal.timeout(5000) })
  assert.equal(live.status, 200)
  const snapshot = await live.json()
  if (process.env.OK223_PORTAL_READER) {
    const { normalizeOpenKubesObservedState } = await import(pathToFileURL(resolve(process.env.OK223_PORTAL_READER)).href)
    const response = await liveFetch(new URL(b.endpoint), { signal: AbortSignal.timeout(5000) })
    const legacy = await response.json()
    assert.equal(legacy.data.clusterIdentity, undefined)
    const compatible = normalizeOpenKubesObservedState(legacy)
    assert.equal(compatible.clusters.find(item => item.id === `cluster-${b.clusterName}`).readiness, 'Ready')
    console.log('PASS: pinned downstream Portal reader consumes legacy v0alpha2 from the same producer')
  }
  const secretName = await k('b', '-n', b.namespace, 'get', 'deployment', 'openkubes-observer', '-o', 'jsonpath={.spec.template.spec.volumes[?(@.name=="tls")].secret.secretName}')
  const fixtureKey = Buffer.from(await k('b', '-n', b.namespace, 'get', 'secret', secretName, '-o', 'jsonpath={.data.tls\\.key}'), 'base64')
  const fixturePort = Number(new URL(b.endpoint).port)
  const changed = structuredClone(snapshot)
  changed.data.clusterIdentity.kubeSystemUid = proofs.get('a').clusterUid
  let replay = changed
  const previousForward = forwards.get('b')
  kill(previousForward)
  await waitFor('old private port-forward exit', () => previousForward.exitCode !== null || previousForward.signalCode, 5000, 100)
  const staleServer = httpsServer({ cert: proof.certificate, key: fixtureKey, ca: await readFile(join(root, 'ca.crt')),
    requestCert: true, rejectUnauthorized: true }, (_request, response) => response.writeHead(200, {
    'Content-Type': 'application/json; profile="observed.openkubes.io/v0alpha2"',
  }).end(JSON.stringify(replay)))
  await new Promise((resolveListen, reject) => staleServer.once('error', reject).listen(fixturePort, '127.0.0.1', resolveListen))
  try {
    await page.goto(`${consoleOrigin}/#/clusters`)
    await page.reload()
    await expect(focus(b.clusterName)).toContainText('Unknown', { timeout: 20_000 })
    await expect(focus(a.clusterName)).toContainText('Current observation')
    replay = structuredClone(snapshot)
    const old = new Date(Date.now() - 10 * 60_000).toISOString()
    replay.metadata.observedAt = old
    for (const evidence of replay.data.evidence) evidence.observedAt = old
    await page.reload()
    await expect(focus(b.clusterName)).toContainText('Unknown', { timeout: 20_000 })
    await expect(focus(b.clusterName)).not.toContainText('Current observation')
    const staleEvidence = await (await session.request.get(evidenceUrl)).json()
    assert.equal(staleEvidence.meta.freshness, 'Stale')
    await expect(focus(a.clusterName)).toContainText('Current observation')
    console.log('PASS: swapped Kubernetes identity and stale Evidence on the authenticated transport preserve the other source')
  } finally {
    staleServer.closeAllConnections()
    await new Promise(resolveClose => staleServer.close(resolveClose))
    forwards.set('b', await forwarding('b', b.namespace, 'openkubes-observer', fixturePort))
  }
  await page.reload()
  await expect(focus(b.clusterName)).toContainText('Current observation', { timeout: 25_000 })
  await k('b', '-n', b.namespace, 'scale', 'deployment/openkubes-observer', '--current-replicas=1', '--replicas=0')
  try {
    await page.goto(`${consoleOrigin}/#/clusters`)
    await expect(focus(b.clusterName)).toContainText('Unknown', { timeout: 45_000 })
    await expect(focus(a.clusterName)).toContainText('Current observation')
    await expect(focus('lab-primary')).toContainText('Current observation')
  } finally {
    const stoppedForward = forwards.get('b')
    kill(stoppedForward)
    await waitFor('failed private port-forward exit', () => stoppedForward.exitCode !== null || stoppedForward.signalCode, 5000, 100)
    await k('b', '-n', b.namespace, 'scale', 'deployment/openkubes-observer', '--current-replicas=0', '--replicas=1')
    await k('b', '-n', b.namespace, 'rollout', 'status', 'deployment/openkubes-observer', '--timeout=90s')
    forwards.set('b', await forwarding('b', b.namespace, 'openkubes-observer', Number(new URL(b.endpoint).port)))
  }
  await expect(focus(b.clusterName)).toContainText('Current observation', { timeout: 45_000 })
  const evidenceAfter = await (await session.request.get(evidenceUrl)).json()
  assert.equal(evidenceAfter.meta.freshness, 'Current')
  assert.ok(evidenceAfter.meta.observedAt > evidenceBefore.meta.observedAt)
  const revoked = await session.request.delete(`${consoleOrigin}/api/console/v0/enrollment`, { data: { routeId: b.id }, headers: { Origin: consoleOrigin } })
  assert.equal(revoked.status(), 200)
  await page.reload()
  await expect(focus(b.clusterName)).toHaveCount(0, { timeout: 20_000 })
  await expect(focus(a.clusterName)).toContainText('Current observation')
  audit.foreign = true
  const foreign = await browser.newContext({ ignoreHTTPSErrors: true })
  const foreignPage = await foreign.newPage()
  await foreignPage.goto(`${consoleOrigin}/api/console/v0/auth/oidc/start`)
  assert.equal((await foreign.request.get(`${consoleOrigin}/api/console/v0/enrollment`)).status(), 403)
  await foreign.close()
  console.log('PASS: two real Kubernetes clusters enrolled through the Console UI and terminal OIDC/PKCE installer. Inventory, outage isolation, recovery, revocation and foreign-tenant denial verified.')
}

const timer = setTimeout(() => { for (const worker of commands) kill(worker); process.exitCode = 1 }, 385_000)
try { await qualify() } finally {
  clearTimeout(timer)
  if (browser) await browser.close()
  for (const worker of commands.reverse()) kill(worker)
  for (const listener of listeners) { listener.closeAllConnections(); await new Promise(resolveClose => listener.close(resolveClose)) }
  if (database) await database.end()
  for (const container of startedContainers) await run('docker', ['rm', '-f', '-v', container]).catch(() => {})
}
