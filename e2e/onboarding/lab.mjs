import { createHash, generateKeyPairSync, randomBytes, scryptSync, sign } from 'node:crypto'
import { execFile, spawn } from 'node:child_process'
import { chmod, mkdir, readFile, readdir, writeFile } from 'node:fs/promises'
import { createServer as httpsServer, request as httpsRequest } from 'node:https'
import { createServer as netServer } from 'node:net'
import { resolve, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import assert from 'node:assert/strict'
import pg from 'pg'
import { chromium, expect } from '@playwright/test'
import { waitFor } from '../oidc/harness.mjs'
import { LocalIdentityClient } from '../../bff/cli/localIdentityTransport.mjs'
import { freshTotp, readTotpSecret, signInWithTotp } from '../../scripts/dev/localTotp.mjs'
import { createObservedStateMtlsFetch } from '../../bff/adapters/mtlsFetch.mjs'

process.umask(0o077)
const root = resolve(process.env.OK223_LAB_DIR ?? '')
assert.ok(root.includes('/ok223-onboarding.') && process.env.OK223_LAB_IMAGE && process.env.OK223_LAB_CHART, 'Use the dedicated OK-223 lab directory and an exact image and chart.')
const runId = randomBytes(4).toString('hex')
const localAuth = process.env.OK223_LAB_AUTH === 'local'
const migrationLab = process.env.OK223_LAB_TRANSPORT === 'pull-to-outbound'
const outboundLab = migrationLab || process.env.OK223_LAB_TRANSPORT === 'outbound'
const receiverHost = 'receiver.ok223.invalid'
const command = promisify(execFile)
const commands = []
const listeners = []
const startedContainers = []
const owned = { a: join(root, 'ok223-onboard-a.kubeconfig'), b: join(root, 'ok223-onboard-b.kubeconfig'),
  ...(outboundLab ? { p: join(root, 'ok223-onboard-p.kubeconfig') } : {}) }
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
const child = (binary, args, env = process.env, input) => {
  const worker = spawn(binary, args, { env, detached: true, stdio: [input ? 'pipe' : 'ignore', 'pipe', 'pipe'] })
  if (input) worker.stdin.end(JSON.stringify(input))
  worker.pythonPty = binary === 'python3'
  commands.push(worker)
  const lines = []
  worker.stdout.on('data', chunk => lines.push(chunk.toString()))
  worker.stderr.on('data', chunk => lines.push(chunk.toString()))
  worker.lines = lines
  return worker
}
const kill = (worker) => {
  if (!worker?.pid || worker.exitCode !== null || worker.signalCode) return
  try { process.kill(-worker.pid, worker.pythonPty ? 'SIGTERM' : 'SIGKILL') } catch (error) { if (error.code !== 'ESRCH') throw error }
}
const forwarding = async (target, namespace, service, localPort) => {
  const worker = child('kubectl', ['--kubeconfig', owned[target], '--context', `kind-ok223-onboard-${target}`,
    '-n', namespace, 'port-forward', '--address', '127.0.0.1', `service/${service}`, `${localPort}:8443`])
  await waitFor('private port-forward', () => worker.lines.join('').includes('Forwarding from 127.0.0.1'), 15_000, 100)
  return worker
}

const certify = async (name, purpose, san) => {
  await run('openssl', ['req', '-new', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-pkeyopt', 'ec_param_enc:named_curve', '-sha256', '-nodes',
    '-keyout', join(root, `${name}.key`), '-out', join(root, `${name}.csr`), '-subj', `/CN=${name}`])
  const extension = await tempFile(`${name}.ext`, `basicConstraints=critical,CA:FALSE\nsubjectKeyIdentifier=hash\nauthorityKeyIdentifier=keyid,issuer\nextendedKeyUsage=${purpose}\nsubjectAltName=${san}\n`)
  await run('openssl', ['x509', '-req', '-sha256', '-in', join(root, `${name}.csr`), '-CA', join(root, 'ca.crt'), '-CAkey', join(root, 'ca.key'),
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
  await run('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-pkeyopt', 'ec_param_enc:named_curve', '-sha256', '-nodes', '-days', '1',
    '-keyout', join(root, 'ca.key'), '-out', join(root, 'ca.crt'), '-subj', '/CN=Disposable OK-223 CA',
    '-addext', 'basicConstraints=critical,CA:TRUE', '-addext', 'keyUsage=critical,keyCertSign,cRLSign', '-addext', 'subjectKeyIdentifier=hash'])
  const identity = 'spiffe://lab.openkubes.test/enrollment/reader'
  await certify('server', 'serverAuth', `IP:127.0.0.1,DNS:host.docker.internal,DNS:${receiverHost}`)
  await certify('client', 'clientAuth', `URI:${identity}`)
  const tls = { cert: await readFile(join(root, 'server.crt')), key: await readFile(join(root, 'server.key')) }
  const chart = await readFile(process.env.OK223_LAB_CHART)
  const archive = `${await listen(tls, (_request, response) => response.writeHead(200).end(chart))}/producer.tgz`
  const consolePort = await port()
  const consoleOrigin = `https://127.0.0.1:${consolePort}`
  const audit = { assertions: [], foreign: false, exchange: null }
  const { issuer, clientSecret } = localAuth ? {} : await oidcFixture(tls, consoleOrigin, audit)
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
  const runtimePassword = randomBytes(24).toString('hex')
  await database.query(`CREATE ROLE ok223_runtime LOGIN PASSWORD '${runtimePassword}';
    GRANT USAGE ON SCHEMA ok_console,ok_identity TO ok223_runtime;
    GRANT SELECT,INSERT,UPDATE,DELETE ON ok_console.sessions,ok_console.oidc_transactions,ok_console.local_access_throttle,ok_identity.login_throttle TO ok223_runtime;
    GRANT SELECT,INSERT,UPDATE ON ok_console.cluster_enrollments,ok_identity.accounts TO ok223_runtime;
    GRANT INSERT ON ok_console.cluster_deregistration_audit TO ok223_runtime;
    GRANT SELECT,UPDATE ON ok_identity.state TO ok223_runtime;
    GRANT INSERT ON ok_identity.audit,ok_console.authentication_audit,ok_console.local_access_audit TO ok223_runtime;
    GRANT USAGE ON ALL SEQUENCES IN SCHEMA ok_console,ok_identity TO ok223_runtime;`)
  const runtimeUrl = new URL(url)
  runtimeUrl.username = 'ok223_runtime'
  runtimeUrl.password = runtimePassword
  const primaryNs = `ok223-primary-${runId}`
  const environmentId = 'ok-shared'
  const primaryName = 'lab-primary'
  const primaryUid = (await k('a', 'get', 'namespace', 'kube-system', '-o', 'jsonpath={.metadata.uid}')).trim()
  const secondaryUid = (await k('b', 'get', 'namespace', 'kube-system', '-o', 'jsonpath={.metadata.uid}')).trim()
  assert.notEqual(primaryUid, secondaryUid)
  const createTlsNamespace = async (target, namespace) => {
    await k(target, 'create', 'namespace', namespace)
    await k(target, '-n', namespace, 'create', 'secret', 'generic', 'legacy-tls', `--from-file=tls.crt=${join(root, 'server.crt')}`,
      `--from-file=tls.key=${join(root, 'server.key')}`, `--from-file=client-ca.crt=${join(root, 'ca.crt')}`)
  }
  const primaryTarget = outboundLab ? 'p' : 'a'
  await createTlsNamespace(primaryTarget, primaryNs)
  await k(primaryTarget, '-n', primaryNs, 'create', 'deployment', 'hosting-application', `--image=${image}`, '--',
    'python3', '-c', 'from time import sleep; sleep(600)')
  await k(primaryTarget, '-n', primaryNs, 'rollout', 'status', 'deployment/hosting-application', '--timeout=90s')
  await k(primaryTarget, '-n', primaryNs, 'create', 'configmap', 'catalog-ownership', '--from-literal=ownership.json=' + JSON.stringify({ tenants: {
    'hosting/lab-primary': 'platform', 'management/lab-mgmt': 'platform', 'external/ok-ai': 'platform',
  } }))
  await k(primaryTarget, '-n', primaryNs, 'create', 'configmap', 'legacy-catalog', '--from-literal=observations.json=' + JSON.stringify({ clusters: [
    { name: 'ok-ai', profile: 'Console hosting cluster', readiness: 'Unknown', observedAt: '2020-01-01T00:00:00Z' },
  ] }))
  const hosting = { deployment: 'hosting-application', managementName: 'lab-mgmt', ownershipConfigMap: 'catalog-ownership',
    observationsConfigMap: 'legacy-catalog', placementDeployments: ['hosting-application'], environmentName: 'Qualification catalogue' }
  const deployLegacy = async (target, namespace, name, clusterName, additions = {}) => {
    const values = await tempFile(`${name}.json`, JSON.stringify({ image, clusterName, environmentId, tenantId: 'platform',
      tls: { existingSecret: 'legacy-tls', clientIdentity: identity }, ...additions }))
    const rendered = await run('helm', ['template', name, process.env.OK223_LAB_CHART, '-n', namespace, '-f', values])
    await k(target, '-n', namespace, 'apply', '-f', await tempFile(`${name}.yaml`, rendered))
    await k(target, '-n', namespace, 'set', 'env', `deployment/${name}`, 'OK_OBSERVER_HOSTING_PROFILE=Console hosting cluster')
    await k(target, '-n', namespace, 'rollout', 'status', `deployment/${name}`, '--timeout=90s')
  }
  await deployLegacy(primaryTarget, primaryNs, 'primary-producer', primaryName, { hosting })
  const primaryPort = await port()
  let primaryForward = await forwarding(primaryTarget, primaryNs, 'primary-producer', primaryPort)
  const oldNamespace = `ok223-legacy-${runId}`
  const oldPort = await port()
  let oldForward
  if (!outboundLab) {
    await createTlsNamespace('b', oldNamespace)
    await deployLegacy('b', oldNamespace, 'legacy-observer', 'ok-ai', { workloadInventory: { [oldNamespace]: ['legacy-observer'] } })
    oldForward = await forwarding('b', oldNamespace, 'legacy-observer', oldPort)
  }
  const routes = []
  const outboundNamespace = `ok223-outbound-${runId}`
  const receiverAddress = outboundLab
    ? (await run('docker', ['exec', 'ok223-onboard-p-control-plane', 'getent', 'ahostsv4', 'host.docker.internal'])).trim().split(/\s+/)[0]
    : undefined
  const receiverPort = await port()
  const observationPath = '/api/cluster-connection/v0alpha1/observations'
  for (const id of migrationLab ? ['b'] : outboundLab ? [] : ['a', 'b']) {
    const targetPort = await port()
    const namespace = id === 'a' ? primaryNs : `ok223-${id}-${runId}`
    routes.push({ id, namespace, clusterName: id === 'a' ? primaryName : 'ok-ai',
      expectedClusterUid: id === 'a' ? primaryUid : secondaryUid,
      ...(id === 'a' ? { hosting } : { stableEvidenceId: 'ev-ok-ai-external-observation' }),
      endpoint: `https://127.0.0.1:${targetPort}/api/console-observed-state/v0alpha2`,
      clientIdentity: identity, clientCaFile: join(root, 'ca.crt'), clientCertificateFile: join(root, 'client.crt'),
      clientKeyFile: join(root, 'client.key'), ingressPeers: [], workloadInventory: { [namespace]: ['openkubes-observer'] } })
  }
  const settings = { terminal: localAuth ? undefined : { clientId: 'lab-installer', jwks: `${issuer}/jwks` },
    chart: { archive, image, sha256: digest(chart).digest('hex') }, routes,
    ...(outboundLab ? { outbound: { url: `https://${receiverHost}:${receiverPort}${observationPath}`, receiverAddress,
      listenPort: receiverPort, namespace: outboundNamespace, caFile: join(root, 'ca.crt') } } : {}) }
  const readPermissions = ['platform.read', 'clusters.read', 'evidence.read', 'clusters.register']
  const subjects = { version: 'v1', subjects: [
    { providerSubject: 'lab-operator', identityId: 'lab-operator', displayName: 'Lab Operator', tenantIds: ['platform'], permissions: readPermissions, assurance: ['Federated'] },
    { providerSubject: 'foreign-operator', identityId: 'foreign-operator', displayName: 'Foreign Operator', tenantIds: ['foreign'], permissions: readPermissions, assurance: ['Federated'] },
  ] }
  const operatorPassword = randomBytes(24).toString('hex')
  const dryRun = await listen(tls, async (request, response) => {
    let body = ''
    for await (const chunk of request) body += chunk
    const input = JSON.parse(body)
    response.writeHead(input.dryRun === true ? 200 : 400, { 'Content-Type': 'application/json' })
    response.end(JSON.stringify({ operation: 'CreateCluster', mutationAllowed: false }))
  })
  const bootstrapSalt = randomBytes(16)
  const bootstrap = await tempFile('bootstrap.json', JSON.stringify({ version: 'v1', accounts: [{
    username: 'lab-bootstrap', enabled: true, salt: bootstrapSalt.toString('base64'),
    verifier: scryptSync(operatorPassword, bootstrapSalt, 32, { N:32768, r:8, p:1, maxmem:67108864 }).toString('base64'),
    identityId: 'lab-bootstrap', displayName: 'Lab Bootstrap', environmentId, tenantIds: ['platform'],
    permissions: ['local.users.initialize'],
  }] }))
  const env = { ...process.env, NODE_EXTRA_CA_CERTS: join(root, 'ca.crt'),
    OK_CONSOLE_BFF_HOST: '127.0.0.1', OK_CONSOLE_BFF_PORT: String(consolePort), OK_CONSOLE_ORIGIN: consoleOrigin,
    OK_CONSOLE_LOCAL_TLS_CERT_FILE: join(root, 'server.crt'), OK_CONSOLE_LOCAL_TLS_KEY_FILE: join(root, 'server.key'),
    OK_CONSOLE_SESSION_STORE_MODE: 'postgres', OK_CONSOLE_POSTGRES_URL_FILE: await tempFile('pg.url', runtimeUrl.toString()),
    OK_CONSOLE_POSTGRES_ALLOW_INSECURE_LOOPBACK: 'true', OK_CONSOLE_SESSION_EPOCH: runId, OK_CONSOLE_AUTHORIZATION_REVISION: runId,
    OK_CONSOLE_SESSION_ENVELOPE_PRIMARY_KEY_ID: 'lab', OK_CONSOLE_SESSION_ENVELOPE_KEYS_FILE: await tempFile('session-keys',
      JSON.stringify({ lab: randomBytes(32).toString('base64') })),
    OK_CONSOLE_ENVIRONMENT_ID: environmentId, OK_CONSOLE_TENANT_ID: 'platform', OK_CONSOLE_LOCAL_ACCESS_MODE: 'disabled',
    ...(localAuth ? { NODE_ENV: 'development', OK_CONSOLE_PROFILE: 'ok-local', OK_CONSOLE_LOCAL_IDENTITY_ENABLED: 'true',
      OK_CONSOLE_OIDC_ENABLED: 'false', OK_CONSOLE_LOCAL_ACCESS_MODE: 'bootstrap', OK_CONSOLE_LOCAL_ACCESS_ACCOUNTS_FILE: bootstrap,
    } : { OK_CONSOLE_OIDC_ENABLED: 'true', OK_CONSOLE_OIDC_PROVIDER_ID: 'lab-oidc', OK_CONSOLE_OIDC_ISSUER: issuer,
      OK_CONSOLE_OIDC_CLIENT_ID: 'lab-console', OK_CONSOLE_OIDC_CLIENT_SECRET_FILE: await tempFile('oidc-secret', clientSecret),
      OK_CONSOLE_OIDC_SUBJECT_MAPPINGS_FILE: await tempFile('subjects.json', JSON.stringify(subjects)),
    }),
    OK_CONSOLE_LOCAL_ACCESS_PEPPER_FILE: await tempFile('pepper', randomBytes(32).toString('base64')),
    OK_CONSOLE_OBSERVED_STATE_MODE: 'openkubes', OK_CONSOLE_OBSERVED_STATE_URL: `https://127.0.0.1:${primaryPort}/api/console-observed-state/v0alpha2`,
    ...(migrationLab ? { OK_CONSOLE_OBSERVED_STATE_CLUSTER_UID: (await k('p', 'get', 'namespace', 'kube-system', '-o', 'jsonpath={.metadata.uid}')).trim() } : {}),
    OK_CONSOLE_OBSERVED_STATE_CA_FILE: join(root, 'ca.crt'), OK_CONSOLE_OBSERVED_STATE_CLIENT_CERT_FILE: join(root, 'client.crt'),
    OK_CONSOLE_OBSERVED_STATE_CLIENT_KEY_FILE: join(root, 'client.key'), OK_CONSOLE_ENROLLMENT_FILE: await tempFile('settings.json', JSON.stringify(settings)),
    ...(!outboundLab ? { OK_CONSOLE_OK162_SECONDARY_URL: `https://127.0.0.1:${oldPort}/api/console-observed-state/v0alpha2`,
      OK_CONSOLE_OK162_SECONDARY_CA_FILE: join(root, 'ca.crt'), OK_CONSOLE_OK162_SECONDARY_CLIENT_CERT_FILE: join(root, 'client.crt'),
      OK_CONSOLE_OK162_SECONDARY_CLIENT_KEY_FILE: join(root, 'client.key') } : {}),
    OK_CONSOLE_DRY_RUN_URL: `${dryRun}/dry-run`,
  }
  browser = await chromium.launch({ headless: true })
  const session = await browser.newContext({ ignoreHTTPSErrors: true })
  if (outboundLab) await session.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: consoleOrigin })
  let bff
  const startBff = async (overrides = {}) => {
    if (bff) {
      kill(bff)
      await waitFor('BFF release of listener', () => bff.exitCode !== null || bff.signalCode, 5000, 100)
    }
    bff = child(process.execPath, ['bff/server.mjs'], { ...env, ...overrides })
    await waitFor('Console HTTPS', async () => {
      if (bff.exitCode !== null) throw new Error(`Console failed to start: ${bff.lines.join('').slice(0, 1500)}`)
      return (await session.request.get(`${consoleOrigin}/health/ready`).catch(() => undefined))?.status() === 204
    }, 20_000, 200)
  }
  await startBff()
  // Same-origin JSON POST from a browser context, with its CSRF cookie (Local sign-in and TOTP enrolment).
  const contextPost = (context) => async (path, data) => {
    const csrf = (await context.cookies()).find(cookie => cookie.name === '__Host-ok_console_csrf')?.value
    const response = await context.request.post(`${consoleOrigin}${path}`, { headers: { Origin: consoleOrigin, ...(csrf ? { 'X-CSRF-Token': csrf } : {}) }, data })
    assert.ok(response.ok(), `${path} answered ${response.status()}`)
    return response.json()
  }
  const page = await session.newPage()
  if (localAuth) {
    const bootstrapClient = new LocalIdentityClient({ origin: consoleOrigin, ca: await readFile(join(root, 'ca.crt')) })
    try {
      await bootstrapClient.request('/api/console/v0/auth/local', { username: 'lab-bootstrap', password: operatorPassword, reason: 'Disposable onboarding lab' })
      await bootstrapClient.request('/api/console/v0/local-identity/initialize', { username: 'lab-admin', password: operatorPassword })
    } finally { await bootstrapClient.close() }
    // Mandatory Local TOTP: lab-admin enrols at its first sign-in; the secret stays in a 0600 file under the lab root.
    await signInWithTotp(contextPost(session), { username: 'lab-admin', password: operatorPassword, secretFile: join(root, 'lab-admin.totp') })
  }
  await page.goto(`${consoleOrigin}/#/clusters`)
  if (!localAuth) {
    await page.getByRole('button', { name: /Continue with OpenKubes Identity/ }).click()
    await page.getByRole('button', { name: /Continue to identity provider/ }).click()
    await expect(page.getByText('Lab Operator', { exact: true })).toBeVisible()
  }
  const mutationHeaders = async () => ({ Origin: consoleOrigin,
    'X-CSRF-Token': (await session.cookies()).find(cookie => cookie.name === '__Host-ok_console_csrf').value })
  const inventory = async cluster => (await (await session.request.get(`${consoleOrigin}/api/console/v0/overview?workloadClusterId=cluster-${cluster}`,
    { headers: { 'X-OpenKubes-Workload-Inventory': 'v1' } })).json()).data.workloadInventory
  if (!outboundLab) assert.ok((await inventory('ok-ai')).deployments.some(item => item.name === 'legacy-observer'))
  await page.goto(`${consoleOrigin}/#/clusters`)
  await expect(page.getByRole('link', { name: 'Register Existing Cluster' }).first()).toBeVisible()
  const dryRunResult = await session.request.post(`${consoleOrigin}/api/console/v0/operations/create-cluster/dry-run`,
    { data: { contract: { kind: 'ClusterIntent' } } })
  assert.equal(dryRunResult.status(), 200)
  assert.equal((await dryRunResult.json()).data.mutationAllowed, false)
  console.log('PASS: existing lifecycle entry and non-mutating dry-run available before enrollment')
  const forwards = new Map()
  const proofs = new Map()
  const browserBin = join(root, 'browser-launcher')
  if (outboundLab) {
    await mkdir(browserBin, { recursive: true })
    for (const name of ['open', 'xdg-open']) {
      const file = join(browserBin, name)
      await writeFile(file, '#!/bin/sh\numask 077\nprintf "%s" "$1" > "$OK223_LAB_BROWSER_LAUNCH"\n')
      await chmod(file, 0o700)
    }
  }
  const enroll = async (route, expectDuplicate = false, pushes = outboundLab) => {
    await page.goto(`${consoleOrigin}/#/register`)
    if (pushes) {
      await expect(page.getByRole('radio', { name: /Outbound connector/ })).toBeChecked()
      await page.getByLabel('Cluster name').fill(route.clusterName)
      await expect(page.getByRole('textbox', { name: 'Environment' })).toHaveAttribute('readonly', '')
      await expect(page.getByRole('textbox', { name: 'Environment' })).toHaveValue(environmentId)
      await expect(page.getByRole('combobox', { name: 'Environment' })).toHaveCount(0)
      if (route.id === 'a') for (const [label, mode] of [['Light (Ice Blue)', 'light'], ['Midnight', 'dark'], ['Solarized Light', 'solar']]) {
        await page.locator(`.appearance-selector label[title="${label}"]`).click()
        await expect(page.locator('.app-shell')).toHaveAttribute('data-ui', mode)
        await expect(page.getByRole('button', { name: 'Get install command' })).toBeEnabled()
      }
    } else {
      if (outboundLab) await page.getByRole('radio', { name: /Private mTLS pull/ }).check()
      await page.getByLabel('Private cluster route').selectOption(route.id)
    }
    await page.getByRole('button', { name: 'Get install command' }).click()
    const installBox = page.getByRole('textbox', { name: 'Helm install command' })
    await expect(installBox).toBeVisible()
    const installCommand = await installBox.inputValue()
    if (pushes && route.id === 'a' && !expectDuplicate) {
      await page.getByRole('button', { name: 'Copy install command' }).click()
      await expect(page.getByText('Install command copied.')).toBeVisible()
      assert.equal(await page.evaluate(() => navigator.clipboard.readText()), installCommand)
    }
    const intent = /--intent '([a-f0-9-]{36})'/.exec(installCommand)?.[1]
    const hash = /'([a-f0-9]{64})'/.exec(installCommand)?.[1]
    assert.ok(intent && hash)
    const installer = await session.request.get(`${consoleOrigin}/api/console/v0/enrollment/installer`)
    assert.equal(digest(await installer.body()).digest('hex'), hash)
    const path = await tempFile(`installer-${route.id}.mjs`, await installer.body())
    const args = ['--origin', consoleOrigin, '--intent', intent, '--context', `kind-ok223-onboard-${route.id}`]
    const installerEnv = { ...process.env, NODE_EXTRA_CA_CERTS: join(root, 'ca.crt'), KUBECONFIG: owned[route.id] }
    if (migrationLab && pushes && route.clusterName === 'ok-ai') {
      const mismatched = await command('/bin/bash', ['-c', installCommand], {
        env: { ...installerEnv, KUBECONFIG: owned.a, CURL_CA_BUNDLE: join(root, 'ca.crt') }, timeout: 20_000,
      }).catch(error => error)
      assert.equal(mismatched.code, 1)
      assert.match(mismatched.stderr, /invalid identity/)
      const grant = await session.request.post(`${consoleOrigin}/api/console/v0/enrollment/terminal-grant`, {
        headers: await mutationHeaders(), data: { intent, clusterUid: primaryUid, challenge: randomBytes(32).toString('base64url'),
          peer: Array(32).fill('AA').join(':') },
      })
      assert.equal(grant.status(), 403)
    }
    const assertionStart = audit.assertions.length
    const browserTarget = join(root, `browser-${intent}`)
    const install = pushes
      ? child('/bin/bash', ['-c', installCommand], { ...installerEnv, CURL_CA_BUNDLE: join(root, 'ca.crt'),
        PATH: `${browserBin}:${installerEnv.PATH}`, OK223_LAB_BROWSER_LAUNCH: browserTarget })
      : localAuth
        ? child('python3', ['bff/fixtures/ok214_cli_pty.py'], installerEnv,
          { node: process.execPath, cli: path, args, password: operatorPassword,
            answers: ['lab-admin', operatorPassword, await freshTotp(await readTotpSecret(join(root, 'lab-admin.totp')))],
            prompts: ['Local administrator username: ', 'Local administrator password: ', 'Authenticator code: '], timeout: 125 })
        : child(process.execPath, [path, ...args], installerEnv)
    if (pushes) {
      const bridge = await waitFor('installer opens the authenticated Console browser',
        () => readFile(browserTarget, 'utf8').catch(() => undefined), 18_000, 100)
      assert.ok(bridge.startsWith(consoleOrigin + '/#/terminal-enrollment?'))
      const existingSession = await session.newPage()
      await existingSession.goto(bridge)
      await expect(existingSession.getByText('Authorization received. Continue in your terminal.')).toBeVisible()
      await existingSession.close()
      assert.doesNotMatch(install.lines.join(''), /Open this URL|administrator password|code_verifier/)
    } else if (!localAuth) {
      const auth = await waitFor('terminal authorization URL', () => install.lines.join('').match(/https:\/\/[^\s]+\/authorize\?[^\s]+/)?.[0], 15_000, 100)
      const login = await session.newPage()
      await login.goto(auth)
      await login.close()
    }
    await waitFor('helm and enrollment', () => install.exitCode !== null, 112_000, 200)
    if (expectDuplicate) {
      assert.equal(install.exitCode, 1)
      const { cluster_uid } = (await database.query('SELECT cluster_uid FROM ok_console.cluster_enrollments WHERE intent_id = $1', [intent])).rows[0]
      assert.equal(cluster_uid, null)
      return
    }
    if (install.exitCode !== 0) throw new Error('Authenticated installer or Helm failed.')
    assert.ok(install.lines.join('').includes('Producer enrolled.'))
    const binding = (await database.query(`SELECT cluster_uid, server_certificate, terminal_grant_digest IS NULL AS grant_consumed
      FROM ok_console.cluster_enrollments WHERE intent_id = $1`, [intent])).rows[0]
    if (pushes) assert.equal(binding?.grant_consumed, true)
    assert.ok(binding && audit.assertions.length === assertionStart + (pushes || localAuth ? 0 : 1))
    assert.equal(binding.cluster_uid, route.expectedClusterUid)
    proofs.set(route.id, { intent, assertion: audit.assertions[assertionStart], clusterUid: binding.cluster_uid, certificate: binding.server_certificate })
    if (pushes) {
      const details = page.getByRole('button', { name: 'Open cluster details' })
      try { await expect(details).toBeVisible({ timeout: 38_000 }) }
      catch {
        const status = (await database.query('SELECT activated_at IS NOT NULL AS active, outbound_snapshot IS NOT NULL AS received FROM ok_console.cluster_enrollments WHERE intent_id=$1', [intent])).rows[0]
        throw new Error(`The registration details did not become available. Status: ${JSON.stringify(status)}.`)
      }
      await page.getByRole('button', { name: 'Open cluster details' }).click()
      await expect(page.getByRole('heading', { name: route.clusterName, exact: true })).toBeVisible()
    } else forwards.set(route.id, await forwarding(route.id, route.namespace, 'openkubes-observer', Number(new URL(route.endpoint).port)))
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
    assert.ok(!release.includes(operatorPassword) && !bff.lines.join('').includes(operatorPassword) && !install.lines.join('').includes(operatorPassword))
    assert.ok(audit.assertions.every(assertion => !release.includes(assertion) && !installCommand.includes(assertion) && !bff.lines.join('').includes(assertion)))
    const sa = `--as=system:serviceaccount:${route.namespace}:openkubes-observer`
    assert.equal((await k(route.id, 'auth', 'can-i', 'get', 'namespace/kube-system', sa)).trim(), 'yes')
    for (const [verb, resource] of [['get', 'secrets'], ['create', 'pods/exec'], ['get', 'pods/log'], ['patch', 'deployments']]) {
      const result = await command('kubectl', ['--kubeconfig', owned[route.id], 'auth', 'can-i', verb, resource, '-n', route.namespace, sa]).catch(error => error)
      assert.equal(result.stdout.trim(), 'no')
    }
  }
  if (migrationLab) {
    const pull = routes[0]
    const other = { id: 'a', clusterName: `external-a-${runId}`, namespace: outboundNamespace, expectedClusterUid: primaryUid }
    const endpoint = `${consoleOrigin}/api/console/v0/enrollment`
    const migration = { method: 'Outbound', clusterName: pull.clusterName, environmentId }
    const clusterList = async () => (await (await session.request.get(`${consoleOrigin}/api/console/v0/clusters`)).json()).data.items
    const evidence = async id => (await (await session.request.get(`${consoleOrigin}/api/console/v0/evidence/${id}`)).json()).meta?.freshness
    await enroll(other)
    await enroll(pull, false, false)
    const previous = (await clusterList()).find(item => item.name === pull.clusterName)
    assert.equal(previous.evidenceId, pull.stableEvidenceId)
    assert.equal(await evidence(previous.evidenceId), 'Current')
    const priorIntent = proofs.get(pull.id).intent
    assert.equal((await session.request.post(endpoint, { headers: await mutationHeaders(), data: migration })).status(), 409)
    assert.equal((await session.request.post(endpoint, { headers: await mutationHeaders(), data: { ...migration, clusterName: primaryName } })).status(), 409)
    assert.equal((await session.request.post(endpoint, { headers: await mutationHeaders(), data: { ...migration, clusterName: 'lab-mgmt' } })).status(), 409)
    await page.goto(`${consoleOrigin}/#/clusters`)
    const row = page.getByRole('row').filter({ hasText: pull.clusterName })
    const revokeFromList = async () => {
      const available = await session.request.get(`${endpoint}/connections`)
      assert.equal(available.status(), 200)
      assert.ok((await available.json()).connections.some(connection => connection.clusterId === previous.id),
        'The activated connection must be eligible for deregistration.')
      await page.reload()
      await row.getByLabel(`Actions for ${pull.clusterName}`).click()
      page.once('dialog', dialog => dialog.accept())
      const revoked = page.waitForResponse(response => response.url() === endpoint && response.request().method() === 'DELETE')
      await row.getByRole('button', { name: 'Deregister Cluster' }).click()
      assert.equal((await revoked).status(), 200)
      await expect(row).toHaveCount(0)
    }
    await revokeFromList()
    assert.ok(!(await clusterList()).some(item => item.name === pull.clusterName))
    const auditRows = async () => (await database.query(`SELECT intent_id, route_id, cluster_uid, connection_method, revoked_at
      FROM ok_console.cluster_deregistration_audit WHERE route_id=$1 ORDER BY revoked_at`, [pull.id])).rows
    const pullHistory = await auditRows()
    assert.equal(pullHistory.length, 1)
    assert.equal(pullHistory[0].intent_id, priorIntent)
    assert.equal(pullHistory[0].connection_method, 'Pull')
    assert.equal(pullHistory[0].cluster_uid, secondaryUid)
    assert.equal(await evidence(`ev-${other.clusterName}-hosting-state`), 'Current')
    assert.equal(await evidence(`ev-${primaryName}-hosting-state`), 'Current')
    await enroll({ ...pull, namespace: outboundNamespace })
    assert.notEqual(proofs.get(pull.id).intent, priorIntent)
    const after = (await clusterList()).filter(item => item.name === pull.clusterName)
    assert.equal(after.length, 1)
    assert.equal(after[0].id, previous.id)
    assert.equal(after[0].evidenceId, previous.evidenceId)
    assert.equal(await evidence(previous.evidenceId), 'Current')
    assert.deepEqual(await auditRows(), pullHistory)
    assert.ok((await inventory(pull.clusterName)).deployments.some(item => item.namespace === outboundNamespace && item.pods.length === 1))
    assert.equal(await evidence(`ev-${other.clusterName}-hosting-state`), 'Current')
    assert.equal(await evidence(`ev-${primaryName}-hosting-state`), 'Current')
    assert.equal((await session.request.post(endpoint, { headers: await mutationHeaders(), data: { routeId: pull.id } })).status(), 409)
    await revokeFromList()
    const history = await auditRows()
    assert.deepEqual(history[0], pullHistory[0])
    assert.equal(history[1].connection_method, 'Outbound')
    assert.equal(history[1].cluster_uid, secondaryUid)
    await enroll({ ...pull, namespace: outboundNamespace })
    assert.deepEqual(await auditRows(), history)
    console.log(`PASS: ${localAuth ? 'local' : 'OIDC'} Pull-to-Outbound with the same UID and Evidence ID, old Pull and Outbound audit retained, wrong UID denied and primary/worker Evidence Current.`)
    return
  }
  if (outboundLab) {
    const names = ['a', 'b'].map(id => ({ id, clusterName: `external-${id}-${runId}`, namespace: outboundNamespace,
      expectedClusterUid: id === 'a' ? primaryUid : secondaryUid }))
    for (const route of names) await enroll(route)
    const [a, b] = names
    const observer = JSON.parse(await k('b', '-n', outboundNamespace, 'get', 'deployment/openkubes-observer', '-o', 'json'))
    assert.deepEqual(observer.spec.template.spec.hostAliases, [{ ip: receiverAddress, hostnames: [receiverHost] }])
    await enroll({ ...a, clusterName: `${a.clusterName}-alias` }, true)
    console.log('PASS: existing outbound cluster UID cannot enroll under a second name')
    const endpoint = `${consoleOrigin}/api/console/v0/enrollment`
    const data = (route) => ({ method: 'Outbound', clusterName: route.clusterName, environmentId })
    assert.equal((await session.request.post(endpoint, { headers: await mutationHeaders(), data: { ...data(a), environmentId: 'foreign' } })).status(), 403)
    assert.equal((await session.request.post(endpoint, { headers: await mutationHeaders(), data: { ...data(a), clusterName: primaryName } })).status(), 409)
    assert.equal((await session.request.post(endpoint, { headers: await mutationHeaders(), data: data(a) })).status(), 409)
    assert.ok((await inventory(b.clusterName)).deployments.some(item => item.name === 'openkubes-observer' && item.pods.length === 1))
    await page.goto(`${consoleOrigin}/#/workloads`)
    await page.getByRole('combobox', { name: 'Filter workloads by cluster' }).selectOption(b.clusterName)
    await expect(page.getByRole('button', { name: 'View Pods (1)' })).toBeVisible({ timeout: 20_000 })
    const evidence = async (route) => (await (await session.request.get(`${consoleOrigin}/api/console/v0/evidence/ev-${route.clusterName}-hosting-state`)).json()).meta?.freshness
    const primary = { clusterName: primaryName }
    assert.equal(await evidence(a), 'Current')
    assert.equal(await evidence(b), 'Current')
    assert.equal(await evidence(primary), 'Current')
    const credentials = JSON.parse(await k('b', '-n', outboundNamespace, 'get', 'secret', `openkubes-observer-${proofs.get('b').intent.slice(0, 12)}`, '-o', 'json')).data
    const ca = await readFile(join(root, 'ca.crt'))
    const publish = (client = {}, kubeSystemUid = primaryUid) => new Promise((resolveStatus, reject) => {
      const request = httpsRequest(`https://127.0.0.1:${receiverPort}${observationPath}`, { ca, ...client,
        method: 'POST', signal: AbortSignal.timeout(6000), headers: { 'Content-Type': 'application/json; profile="observed.openkubes.io/v0alpha2"' } }, response => {
        response.resume(); resolveStatus(response.statusCode)
      })
      request.on('error', reject)
      request.end(JSON.stringify({ data: { clusterIdentity: { schema: 'openkubes.cluster-identity/v1', kubeSystemUid } } }))
    })
    const client = { cert: Buffer.from(credentials['tls.crt'], 'base64'), key: Buffer.from(credentials['tls.key'], 'base64') }
    assert.equal(await publish(), 403)
    assert.equal(await publish(client), 403)
    if (!localAuth) {
      audit.foreign = true
      const other = await browser.newContext({ ignoreHTTPSErrors: true })
      try {
        const foreignPage = await other.newPage()
        await foreignPage.goto(`${consoleOrigin}/#/register`)
        await foreignPage.getByRole('button', { name: /Continue with OpenKubes Identity/ }).click()
        await foreignPage.getByRole('button', { name: /Continue to identity provider/ }).click()
        await expect(foreignPage.getByText('This identity cannot read the requested Console projection.')).toBeVisible()
        assert.ok((await other.cookies()).some(cookie => cookie.name === '__Host-ok_console_csrf'))
        const hidden = await other.request.get(endpoint)
        assert.equal(hidden.status(), 403)
      } finally { audit.foreign = false; await other.close() }
    }
    await k('b', '-n', outboundNamespace, 'scale', 'deployment/openkubes-observer', '--current-replicas=1', '--replicas=0')
    await k('b', '-n', outboundNamespace, 'rollout', 'status', 'deployment/openkubes-observer', '--timeout=45s')
    await database.query(`UPDATE ok_console.cluster_enrollments SET outbound_snapshot=jsonb_set(outbound_snapshot,'{observedAt}',to_jsonb($2::text)),
      outbound_observed_at=$2::timestamptz WHERE route_id=$1`, [b.clusterName, new Date(Date.now() - 6 * 60_000).toISOString()])
    assert.equal(await evidence(b), 'Stale')
    assert.equal(await evidence(a), 'Current')
    assert.equal(await evidence(primary), 'Current')
    assert.equal((await inventory(b.clusterName)).status, 'unavailable')
    await k('b', '-n', outboundNamespace, 'scale', 'deployment/openkubes-observer', '--current-replicas=0', '--replicas=1')
    await waitFor('fresh observation after producer restart', async () => await evidence(b) === 'Current', 45_000, 400)
    await page.goto(`${consoleOrigin}/#/clusters`)
    const row = page.getByRole('row').filter({ hasText: b.clusterName })
    await expect(row.getByLabel(`Actions for ${b.clusterName}`)).toBeVisible()
    await row.getByRole('button', { name: `Open ${b.clusterName}` }).click()
    await page.getByLabel(`Actions for ${b.clusterName}`).click()
    page.once('dialog', dialog => dialog.accept())
    const revoked = page.waitForResponse(response => response.url() === endpoint && response.request().method() === 'DELETE')
    await page.getByRole('button', { name: 'Deregister Cluster' }).click()
    assert.equal((await revoked).status(), 200)
    await expect(page.getByText(`${b.clusterName} was deregistered from Console observation.`)).toBeVisible()
    await expect(page.getByRole('heading', { name: 'Clusters', exact: true })).toBeVisible()
    const list = await session.request.get(`${consoleOrigin}/api/console/v0/clusters`)
    assert.equal(list.status(), 200)
    assert.ok(!(await list.json()).data.items.some(cluster => cluster.name === b.clusterName))
    await expect(row).toHaveCount(0, { timeout: 15_000 })
    assert.equal(await publish(client, secondaryUid), 403)
    assert.equal(await evidence(a), 'Current')
    assert.equal(await evidence(primary), 'Current')
    assert.notEqual(await evidence(b), 'Current')
    assert.equal((await k('b', '-n', outboundNamespace, 'get', 'deployment/openkubes-observer', '-o', 'name')).trim(), 'deployment.apps/openkubes-observer')
    const previousIntent = proofs.get('b').intent
    let history = await database.query('SELECT cluster_uid, revoked_at FROM ok_console.cluster_deregistration_audit WHERE intent_id=$1', [previousIntent])
    assert.equal(history.rows[0].cluster_uid, secondaryUid)
    assert.ok(history.rows[0].revoked_at)
    await enroll(b)
    assert.notEqual(proofs.get('b').intent, previousIntent)
    assert.equal(await evidence(b), 'Current')
    assert.equal(await publish(client, secondaryUid), 403)
    history = await database.query('SELECT cluster_uid FROM ok_console.cluster_deregistration_audit WHERE intent_id=$1', [previousIntent])
    assert.equal(history.rows[0].cluster_uid, secondaryUid)
    console.log(`PASS: one copied command reuses the authenticated ${localAuth ? 'local' : 'OIDC'} Console browser, deregisters in the cluster actions, preserves the audit and re-registers the same UID with a new peer.`)
    return
  }
  for (const route of routes) await enroll(route)
  const [a, b] = routes
  const proof = proofs.get('b')
  const terminalEndpoint = `${consoleOrigin}/api/console/v0/enrollment/terminal`
  assert.notEqual(proofs.get('a').clusterUid, proof.clusterUid)
  assert.equal((await session.request.post(terminalEndpoint, { headers: await mutationHeaders(), data: { ...proof, clusterUid: proofs.get('a').clusterUid } })).status(), 403)
  assert.equal((await session.request.post(terminalEndpoint, { headers: await mutationHeaders(), data: proof })).status(), 200)
  assert.equal((await database.query('SELECT count(*)::int AS total FROM ok_console.cluster_enrollments')).rows[0].total, 2)
  const browserState = JSON.stringify(await session.storageState())
  assert.ok(audit.assertions.every(assertion => !browserState.includes(assertion)))
  console.log('PASS: both Kubernetes identities and UID-bound terminal enrollment, safe retry and metadata-only Helm release records')
  await page.goto(`${consoleOrigin}/#/workloads`)
  await page.getByRole('combobox', { name: 'Filter workloads by cluster' }).selectOption(b.clusterName)
  await expect(page.getByRole('button', { name: 'View Pods (1)' })).toBeVisible({ timeout: 20_000 })
  const evidenceUrl = `${consoleOrigin}/api/console/v0/evidence/ev-${b.clusterName}-external-observation`
  const evidenceBefore = await (await session.request.get(evidenceUrl)).json()
  assert.equal(evidenceBefore.meta.freshness, 'Current')
  assert.equal(evidenceBefore.data.clusterId, `cluster-${b.clusterName}`)
  console.log('PASS: live Deployment and Pod inventory in the existing Workloads view and current Evidence through the Console BFF')
  const focus = name => page.getByRole('row').filter({ hasText: name })
  await page.goto(`${consoleOrigin}/#/clusters`)
  await expect(focus(b.clusterName)).toHaveCount(1)
  await expect(focus(a.clusterName)).toHaveCount(1)
  await k('b', '-n', oldNamespace, 'scale', 'deployment/legacy-observer', '--current-replicas=1', '--replicas=0')
  assert.ok((await inventory('ok-ai')).deployments.some(item => item.name === 'openkubes-observer'))
  console.log('PASS: Helm secondary serves inventory with the old deployment stopped and preserves one cluster ID and the existing Evidence address')
  const retiredForward = oldForward
  kill(retiredForward)
  await waitFor('legacy secondary forward exit', () => retiredForward.exitCode !== null || retiredForward.signalCode, 5000, 100)
  await k('b', '-n', oldNamespace, 'scale', 'deployment/legacy-observer', '--current-replicas=0', '--replicas=1')
  await k('b', '-n', oldNamespace, 'rollout', 'status', 'deployment/legacy-observer', '--timeout=90s')
  oldForward = await forwarding('b', oldNamespace, 'legacy-observer', oldPort)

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
  const revoke = async routeId => (await session.request.delete(`${consoleOrigin}/api/console/v0/enrollment`,
    { data: { routeId }, headers: await mutationHeaders() })).status()
  assert.equal(await revoke(b.id), 200)
  await page.reload()
  await expect(focus(b.clusterName)).toHaveCount(1)
  await expect(focus(b.clusterName)).toContainText('Current observation')
  assert.ok((await inventory('ok-ai')).deployments.some(item => item.name === 'legacy-observer'))
  console.log('PASS: explicit secondary rollback restores the original legacy observation, inventory and stable catalogue slot')

  const primaryProof = proofs.get('a')
  const primaryCert = await tempFile('promoted-primary.crt', primaryProof.certificate)
  await startBff({ OK_CONSOLE_OBSERVED_STATE_URL: a.endpoint, OK_CONSOLE_OBSERVED_STATE_CA_FILE: primaryCert,
    OK_CONSOLE_OBSERVED_STATE_CLUSTER_UID: primaryUid })
  await k('a', '-n', primaryNs, 'scale', 'deployment/primary-producer', '--current-replicas=1', '--replicas=0')
  await page.reload()
  await expect(focus(a.clusterName)).toHaveCount(1)
  await expect(focus(a.clusterName)).toContainText('Current observation')
  await expect(focus(b.clusterName)).toContainText('Current observation')
  await expect(focus('lab-mgmt')).toHaveCount(1)
  assert.ok((await inventory(a.clusterName)).deployments.some(item => item.name === 'openkubes-observer'))
  assert.equal(await revoke(a.id), 409)
  const ownedRole = JSON.parse(await k('a', '-n', primaryNs, 'get', 'role', 'openkubes-observer', '-o', 'json'))
  assert.deepEqual(ownedRole.rules[0].resourceNames, ['hosting-application'])
  const previousPrimary = primaryForward
  kill(previousPrimary)
  await waitFor('legacy primary forward exit', () => previousPrimary.exitCode !== null || previousPrimary.signalCode, 5000, 100)
  await k('a', '-n', primaryNs, 'scale', 'deployment/primary-producer', '--current-replicas=0', '--replicas=1')
  await k('a', '-n', primaryNs, 'rollout', 'status', 'deployment/primary-producer', '--timeout=90s')
  primaryForward = await forwarding('a', primaryNs, 'primary-producer', primaryPort)
  await startBff()
  assert.equal(await revoke(a.id), 200)
  await page.reload()
  await expect(focus(a.clusterName)).toContainText('Current observation')
  await expect(focus(b.clusterName)).toContainText('Current observation')
  console.log('PASS: promoted Helm hosting producer serves its own health, management catalogue and inventory with the old primary stopped, then restores the old primary')
  const other = await browser.newContext({ ignoreHTTPSErrors: true })
  if (localAuth) {
    const admin = new LocalIdentityClient({ origin: consoleOrigin, ca: await readFile(join(root, 'ca.crt')) })
    try {
      await signInWithTotp((path, body) => admin.request(path, body), { username: 'lab-admin', password: operatorPassword, secretFile: join(root, 'lab-admin.totp') })
      await admin.request('/api/console/v0/local-identity/create', { username: 'lab-reader', password: operatorPassword, consoleReader: true })
    } finally { await admin.close() }
    await signInWithTotp(contextPost(other), { username: 'lab-reader', password: operatorPassword, secretFile: join(root, 'lab-reader.totp') })
  } else {
    audit.foreign = true
    const otherPage = await other.newPage()
    await otherPage.goto(`${consoleOrigin}/api/console/v0/auth/oidc/start`)
  }
  assert.equal((await other.request.get(`${consoleOrigin}/api/console/v0/enrollment`)).status(), 403)
  await other.close()
  console.log(`PASS: two real Kubernetes clusters qualified with ${localAuth ? 'local administrator authentication and no IdP' : 'OIDC and terminal PKCE'}.`)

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
