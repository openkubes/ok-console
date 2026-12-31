// @vitest-environment node
// UAM-1 M1 (ADR-Platform-052), end to end over HTTPS with the real Console server, session runtime and PostgreSQL under the
// shipped runtime grants (deploy/helm/openkubes-console/files/runtime-roles.sql). The OIDC provider is a test double: the
// exchange returns the claims of the user signing in.
//
// The founder's primary use case: a Local Super Admin assigns and revokes Console resource access for a single sign-on
// user on activated clusters, all or selected namespaces, Viewer, with no Secret edit, no Console restart and no Native
// Access prerequisite. Every step runs against one server instance that is never restarted.
import { execFileSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import https from 'node:https'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createConsoleServer } from '../server.mjs'
import { SessionEnvelopeCodec } from '../security/envelope.mjs'
import { PostgresLocalAccessThrottle } from '../security/localAccess.mjs'
import { LocalIdentity, ordinaryThrottlePool } from '../security/localIdentity.mjs'
import { PostgresSessionStore } from '../security/postgresSessionStore.mjs'
import { createSessionRuntime } from '../security/runtime.mjs'
import { totpCode, totpStep } from '../security/totp.mjs'

const url = process.env.OK_CONSOLE_TEST_POSTGRES_URL
const suite = url ? describe : describe.skip
const migrations = new URL('../security/postgres/', import.meta.url)
const rolesFile = new URL('../../deploy/helm/openkubes-console/files/runtime-roles.sql', import.meta.url)
const password = 'Disposable test credential UAM-1!'
const scope = { environmentId: 'community-preview', tenantIds: ['platform'] }
const bootstrap = { subject: { id: 'named-bootstrap', method: 'Bootstrap' }, scope, permissions: ['local.users.initialize', 'local.users.recover'], authorizationRevision: 'mapping-1' }
const API = '/api/console/v0'
const OVERVIEW_HEADERS = { 'X-OpenKubes-Workload-Inventory': 'v1' }

/** The shipped runtime grants, with psql meta-commands replaced and disposable role names. */
const runtimeGrants = (sql) => sql.split('\n').filter(line => !line.startsWith("SELECT 'CREATE ROLE") && !line.startsWith('ALTER ROLE okdev_runtime'))
  .join('\n').replaceAll('okdev_identity_owner', 'uamm1_identity_owner').replaceAll('okdev_runtime', 'uamm1_runtime')

suite('UAM-1 M1: Console access for a single sign-on user, end to end without restart', () => {
  let maintenance, admin, runtime, origin, ca, directory, identity, sessions
  const database = `uam_m1_e2e_${randomBytes(6).toString('hex')}`
  const totpSecret = Buffer.alloc(20, 9)
  let now = Date.now()
  const clock = () => now
  let claims = { sub: 'sub-alice', name: 'Alice Example', email: 'alice@example.test' }

  // A cookie jar per browser and a raw HTTPS request that reports status, headers and body.
  const browser = () => ({ cookies: new Map() })
  const send = (jar, path, { method = 'GET', body, headers = {} } = {}) => new Promise((resolve, reject) => {
    const csrf = jar.cookies.get('__Host-ok_console_csrf')
    const request = https.request(new URL(path, origin), { method, ca, timeout: 10000, headers: {
      Origin: origin, Accept: 'application/json', ...(body ? { 'Content-Type': 'application/json' } : {}), ...(csrf && method !== 'GET' ? { 'X-CSRF-Token': csrf } : {}),
      Cookie: [...jar.cookies].map(([name, value]) => `${name}=${value}`).join('; '), ...headers } }, (response) => {
      const chunks = []
      response.on('data', chunk => chunks.push(chunk))
      response.on('end', () => {
        for (const header of response.headers['set-cookie'] ?? []) {
          const [pair, ...attributes] = header.split(';')
          const index = pair.indexOf('=')
          const expired = attributes.some(item => /max-age=0/i.test(item.trim()))
          if (expired) jar.cookies.delete(pair.slice(0, index)); else jar.cookies.set(pair.slice(0, index), pair.slice(index + 1))
        }
        const text = Buffer.concat(chunks).toString('utf8')
        let json
        try { json = text ? JSON.parse(text) : undefined } catch { json = undefined }
        resolve({ status: response.statusCode, headers: response.headers, body: json })
      })
    })
    request.on('error', reject)
    request.end(body ? JSON.stringify(body) : undefined)
  })
  const code = () => { now += 30_000; return totpCode(totpSecret, totpStep(now)) }
  const superAdmin = async () => {
    const jar = browser()
    const login = await send(jar, `${API}/local-identity/login`, { method: 'POST', body: { username: 'admin-one', password, code: code() } })
    expect(login.status).toBe(200)
    return jar
  }
  /** The browser side of a federated sign-in: start, then the provider redirects back to the callback. */
  const federatedSignIn = async (as) => {
    claims = as
    const jar = browser()
    const start = await send(jar, `${API}/auth/oidc/start`)
    expect(start.status).toBe(302)
    const state = new URL(start.headers.location).searchParams.get('state')
    const callback = await send(jar, `${API}/auth/oidc/callback?code=test-code&state=${state}`)
    return { jar, callback }
  }
  const clusterIds = async (jar) => {
    const response = await send(jar, `${API}/clusters`)
    return response.status === 200 ? response.body.data.items.map(item => item.id) : response.status
  }
  const grantAccess = (jar, body) => send(jar, `${API}/local-identity/grant-console-access`, { method: 'POST', body })
  const view = async (jar) => (await send(jar, `${API}/local-identity/console-access`)).body

  beforeAll(async () => {
    maintenance = new pg.Client({ connectionString: url })
    await maintenance.connect()
    await maintenance.query(`CREATE DATABASE ${database}`)
    const isolated = new URL(url)
    isolated.pathname = `/${database}`
    admin = new pg.Pool({ connectionString: isolated.toString(), max: 4 })
    for (const file of (await readdir(migrations)).filter(name => /^\d{3}_.*\.sql$/.test(name)).sort()) {
      await admin.query(await readFile(new URL(file, migrations), 'utf8'))
    }
    await admin.query(`DO $$ BEGIN
      IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname='uamm1_identity_owner') THEN CREATE ROLE uamm1_identity_owner NOLOGIN; END IF;
      IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname='uamm1_runtime') THEN CREATE ROLE uamm1_runtime LOGIN PASSWORD 'disposable-runtime-only'; END IF;
    END $$;`)
    await admin.query(runtimeGrants(await readFile(rolesFile, 'utf8')))

    // The first Super Admin, exactly as the attended bootstrap creates it, with a confirmed TOTP factor.
    sessions = new PostgresSessionStore({ allowedMethods: ['OIDC', 'Bootstrap', 'Local'], pool: admin, deploymentEpoch: 'test-epoch',
      codec: new SessionEnvelopeCodec({ primaryKeyId: 'test-key', keys: { 'test-key': Buffer.alloc(32, 1) } }), authorizationRevisionValidator: async () => true })
    identity = new LocalIdentity({ pool: admin, sessions, throttle: new PostgresLocalAccessThrottle({ pool: ordinaryThrottlePool(admin), pepper: Buffer.alloc(32, 2) }),
      scope, authorizationRevision: 'mapping-1', codec: sessions.codec, clock })
    await identity.manage('initialize', bootstrap, { username: 'admin-one', password }, 'uam-m1-init')
    const row = (await admin.query(`SELECT id FROM ok_identity.accounts WHERE username='admin-one'`)).rows[0]
    const sealed = identity.sealTotp(row, totpSecret)
    await admin.query('UPDATE ok_identity.accounts SET totp_key_id=$2,totp_secret=$3,totp_confirmed=true WHERE id=$1', [row.id, sealed.keyId, sealed.ciphertext])

    directory = await mkdtemp(`${tmpdir()}/uam-m1-`)
    const put = async (name, value) => { const path = `${directory}/${name}`; await writeFile(path, value, { mode: 0o600 }); return path }
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1',
      '-keyout', `${directory}/key.pem`, '-out', `${directory}/cert.pem`], { stdio: 'ignore' })
    ca = await readFile(`${directory}/cert.pem`)
    const port = await new Promise((resolve) => { const s = createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)) }) })
    origin = `https://127.0.0.1:${port}`
    const runtimeUrl = new URL(isolated)
    runtimeUrl.username = 'uamm1_runtime'
    runtimeUrl.password = 'disposable-runtime-only'
    const env = {
      OK_CONSOLE_LOCAL_IDENTITY_ENABLED: 'true', OK_CONSOLE_PROFILE: 'ok-local', NODE_ENV: 'development',
      OK_CONSOLE_SESSION_STORE_MODE: 'postgres', OK_CONSOLE_BFF_HOST: '127.0.0.1', OK_CONSOLE_BFF_PORT: String(port), OK_CONSOLE_ORIGIN: origin,
      OK_CONSOLE_OBSERVED_STATE_MODE: 'fixture',
      OK_CONSOLE_ENVIRONMENT_ID: scope.environmentId, OK_CONSOLE_TENANT_ID: 'platform', OK_CONSOLE_SESSION_EPOCH: 'test-epoch', OK_CONSOLE_AUTHORIZATION_REVISION: 'mapping-1',
      OK_CONSOLE_SESSION_ENVELOPE_PRIMARY_KEY_ID: 'test-key',
      OK_CONSOLE_SESSION_ENVELOPE_KEYS_FILE: await put('keys.json', JSON.stringify({ 'test-key': Buffer.alloc(32, 1).toString('base64') })),
      OK_CONSOLE_POSTGRES_URL_FILE: await put('database', runtimeUrl.toString()), OK_CONSOLE_POSTGRES_ALLOW_INSECURE_LOOPBACK: 'true',
      OK_CONSOLE_LOCAL_ACCESS_PEPPER_FILE: await put('pepper', Buffer.alloc(32, 2).toString('base64')),
      OK_CONSOLE_LOCAL_TLS_CERT_FILE: `${directory}/cert.pem`, OK_CONSOLE_LOCAL_TLS_KEY_FILE: `${directory}/key.pem`,
      // The first Super Admin was created above; no bootstrap credential is mounted (bootstrap requires OIDC off).
      OK_CONSOLE_LOCAL_ACCESS_MODE: 'disabled',
      OK_CONSOLE_OIDC_ENABLED: 'true', OK_CONSOLE_OIDC_PROVIDER_ID: 'keycloak', OK_CONSOLE_OIDC_ISSUER: 'https://idp.example.test/realms/test',
      OK_CONSOLE_OIDC_CLIENT_ID: 'ok-console', OK_CONSOLE_OIDC_CLIENT_SECRET_FILE: await put('oidc-secret', 'disposable-client-secret'),
      // A v1.2.7 mapping with one configuration-owned subject: it must keep signing in exactly as before.
      OK_CONSOLE_OIDC_SUBJECT_MAPPINGS_FILE: await put('subjects.json', JSON.stringify({ version: 'v1', subjects: [{ providerSubject: 'sub-mapped',
        identityId: 'mapped-user', displayName: 'Mapped User', assurance: ['OIDC'], tenantIds: ['platform'], permissions: ['platform.read'] }] })),
    }
    const protocol = {
      codeVerifier: () => 'v'.repeat(43), state: () => randomBytes(16).toString('hex'), nonce: () => randomBytes(16).toString('hex'),
      challenge: async () => 'c'.repeat(43), authorizationUrl: (parameters) => new URL(`https://idp.example.test/auth?state=${parameters.state}`),
      endSessionUrl: () => undefined, exchange: async () => ({ ...claims, iss: 'https://idp.example.test/realms/test' }),
    }
    runtime = await createConsoleServer({ env, sessionRuntimeFactory: options => createSessionRuntime({ ...options, clock, oidcProtocolFactory: async () => protocol }) })
    await new Promise((resolve) => runtime.server.listen(port, '127.0.0.1', resolve))
  }, 60000)

  afterAll(async () => {
    if (runtime) { await new Promise((resolve) => runtime.server.close(resolve)); await runtime.sessionRuntime.close() }
    await admin?.end()
    await maintenance?.query(`DROP DATABASE IF EXISTS ${database}`).catch(() => {})
    await maintenance?.end()
    if (directory) await rm(directory, { recursive: true, force: true })
  })

  it('assign → visible on the next request → revoke → hidden on the next request, on one running server', async () => {
    const adminJar = await superAdmin()
    const fleet = await clusterIds(adminJar)
    expect(Array.isArray(fleet) && fleet.length).toBeGreaterThan(1)
    const [first, second] = fleet

    // 1. First sign-in of an unknown user: recorded in the directory, no access, no session.
    const pending = await federatedSignIn({ sub: 'sub-alice', name: 'Alice Example', email: 'alice@example.test', email_verified: true })
    expect(pending.callback.status).toBe(303)
    expect(pending.callback.headers.location).toBe('/#/access-pending')
    expect(pending.jar.cookies.has('__Host-ok_console_session')).toBe(false)
    const listed = await view(adminJar)
    const alice = listed.users.find(user => user.displayName === 'Alice Example')
    expect(alice).toMatchObject({ source: 'Federated', origins: ['signed-in'], enabled: true })
    expect(alice).toMatchObject({ email: 'alice@example.test', emailVerified: true })
    expect(alice.key).toMatch(/^oidc:/)
    expect(JSON.stringify(listed)).not.toContain('sub-alice')

    // 2. The Super Admin assigns Viewer, all namespaces, on the first cluster.
    const granted = await grantAccess(adminJar, { user: alice.key, clusterIds: [first], namespaceScope: 'All', level: 'Viewer' })
    expect(granted.status).toBe(200)

    // 3. The user signs in and sees exactly that cluster, with full detail (all namespaces includes cluster resources).
    const { jar: aliceJar, callback } = await federatedSignIn({ sub: 'sub-alice', name: 'Alice Example', email: 'alice@example.test', email_verified: true })
    expect(callback.status).toBe(303)
    expect((await view(adminJar)).users.find(user => user.key === alice.key)).toHaveProperty('emailVerified', true)
    expect((await send(aliceJar, `${API}/local-identity/console-access`)).status).toBe(403)
    expect(aliceJar.cookies.has('__Host-ok_console_session')).toBe(true)
    const session = await send(aliceJar, `${API}/auth/session`)
    expect(session.status).toBe(200)
    expect(JSON.stringify(session.body)).toContain('clusters.read')
    expect(JSON.stringify(session.body)).not.toContain('inventory.all')
    expect(await clusterIds(aliceJar)).toEqual([first])
    const overview = await send(aliceJar, `${API}/overview`, { headers: OVERVIEW_HEADERS })
    expect(overview.status).toBe(200)
    expect(JSON.stringify([session.body, overview.body])).not.toMatch(/emailVerified|alice@example\.test/)
    expect(overview.body.data.clusters.total).toBe(1)
    // All namespaces: the full cluster record (nothing withheld); the cluster detail is readable, another cluster's is not.
    const items = (await send(aliceJar, `${API}/clusters`)).body.data.items
    expect(items[0].provider).not.toBe('Withheld')
    expect((await send(aliceJar, `${API}/clusters/${first}`)).status).toBe(200)
    expect((await send(aliceJar, `${API}/clusters/${second}`)).status).not.toBe(200)
    // Console access is not Kubernetes access: no kubeconfig, not even its availability, comes from a Console grant.
    expect((await send(aliceJar, `${API}/clusters/${first}/kubeconfig`)).status).not.toBe(200)
    expect((await send(aliceJar, `${API}/clusters/${first}/kubeconfig-availability`)).status).not.toBe(200)

    // 4. Widen to a second cluster with selected namespaces: effective on the very next request of the same session.
    expect((await grantAccess(adminJar, { user: alice.key, clusterIds: [second], namespaceScope: 'Selected', namespaces: ['team-a'], level: 'Viewer' })).status).toBe(200)
    expect((await clusterIds(aliceJar)).sort()).toEqual([first, second].sort())
    // Selected namespaces: the cluster record stays minimal (descriptive fields withheld).
    const widened = (await send(aliceJar, `${API}/clusters`)).body.data.items
    expect(widened.find(item => item.id === second).provider).toBe('Withheld')
    expect((await send(aliceJar, `${API}/clusters/${second}`)).status).toBe(200)

    // 5. Revoke both: the same session loses them on its next request; the session itself stays valid but sees nothing.
    for (const grant of (await view(adminJar)).grants.filter(item => item.state === 'Active' && item.user === alice.key)) {
      expect((await send(adminJar, `${API}/local-identity/revoke-console-access`, { method: 'POST', body: { id: grant.id } })).status).toBe(200)
    }
    expect(await clusterIds(aliceJar)).toBe(403)

    // 6. A new sign-in is refused again (pending), and the audit holds every step.
    expect((await federatedSignIn({ sub: 'sub-alice', name: 'Alice Example' })).callback.headers.location).toBe('/#/access-pending')
    expect((await view(adminJar)).users.find(user => user.key === alice.key)).not.toHaveProperty('email')
    const audit = (await admin.query(`SELECT action FROM ok_console.console_access_audit WHERE subject_id = 'sub-alice' ORDER BY id`)).rows.map(item => item.action)
    expect(audit).toEqual(['Granted', 'Granted', 'Revoked', 'Revoked'])
  }, 60000)

  it('keeps a configuration-mapped v1.2.7 subject signing in as before, and adds granted clusters to it without a restart', async () => {
    const before = await federatedSignIn({ sub: 'sub-mapped', name: 'Mapped User' })
    expect(before.callback.status).toBe(303)
    expect(before.callback.headers.location).not.toBe('/#/access-pending')
    // The v1.2.7 mapping grants platform.read only: the cluster list needs clusters.read.
    expect(await clusterIds(before.jar)).toBe(403)
    const adminJar = await superAdmin()
    const [first] = await clusterIds(adminJar)
    const mapped = (await view(adminJar)).users.find(user => user.displayName === 'Mapped User')
    expect(mapped.origins).toEqual(['configuration', 'signed-in'])
    expect((await grantAccess(adminJar, { user: mapped.key, clusterIds: [first], namespaceScope: 'All', level: 'Viewer' })).status).toBe(200)
    expect(await clusterIds(before.jar)).toEqual([first])
  }, 60000)

  // UAM-1 M2 (ADR-Platform-052 D3, D7): All clusters and See all clusters, on the same running server.
  it('All clusters: one grant covers every cluster of the fleet; See all clusters opens the status block only while it is on', async () => {
    const adminJar = await superAdmin()
    const fleet = await clusterIds(adminJar)
    await federatedSignIn({ sub: 'sub-carol', name: 'Carol Example' })
    const carol = (await view(adminJar)).users.find(user => user.displayName === 'Carol Example')
    const everywhere = await grantAccess(adminJar, { user: carol.key, allClusters: true, namespaceScope: 'Selected', namespaces: ['team-a'], level: 'Viewer' })
    expect(everywhere.status).toBe(200)
    expect(everywhere.body.grants.find(grant => grant.user === carol.key && grant.state === 'Active')).toMatchObject({ clusterId: '*', namespaceScope: 'Selected' })
    const { jar } = await federatedSignIn({ sub: 'sub-carol', name: 'Carol Example' })
    expect((await clusterIds(jar)).sort()).toEqual([...fleet].sort())
    // Selected namespaces on all clusters: every record stays minimal; the permission set gains no inventory.all.
    expect((await send(jar, `${API}/clusters`)).body.data.items.every(item => item.provider === 'Withheld')).toBe(true)
    expect(JSON.stringify((await send(jar, `${API}/auth/session`)).body)).not.toContain('inventory.all')
    // A client cannot name '*' as a cluster.
    expect((await grantAccess(adminJar, { user: carol.key, clusterIds: ['*'], namespaceScope: 'All', level: 'Viewer' })).status).toBe(400)

    // See all clusters for a user with one cluster: the ClusterList carries the status block only while the option is on.
    const [first] = fleet
    await federatedSignIn({ sub: 'sub-dave', name: 'Dave Example' })
    const dave = (await view(adminJar)).users.find(user => user.displayName === 'Dave Example')
    expect((await grantAccess(adminJar, { user: dave.key, clusterIds: [first], namespaceScope: 'All', level: 'Viewer' })).status).toBe(200)
    const daveJar = (await federatedSignIn({ sub: 'sub-dave', name: 'Dave Example' })).jar
    expect((await send(daveJar, `${API}/clusters`)).body.data.visibility).toBeUndefined()
    const on = await send(adminJar, `${API}/local-identity/set-console-access-option`, { method: 'POST', body: { user: dave.key, enabled: true } })
    expect(on.status).toBe(200)
    expect(on.body.users.find(user => user.key === dave.key).seeAllClusters).toBe(true)
    const listed = (await send(daveJar, `${API}/clusters`)).body
    expect(listed.data.visibility).toMatchObject({ status: 'available' })
    expect(listed.data.items.map(item => item.id)).toEqual([first])
    expect(listed.data.visibility.clusters.every(row => !('id' in row) && row.name !== listed.data.items[0].name)).toBe(true)
    expect((await send(adminJar, `${API}/local-identity/set-console-access-option`, { method: 'POST', body: { user: dave.key, enabled: false } })).status).toBe(200)
    expect((await send(daveJar, `${API}/clusters`)).body.data.visibility).toBeUndefined()
    // Only a Super Admin changes options.
    expect((await send(daveJar, `${API}/local-identity/set-console-access-option`, { method: 'POST', body: { user: dave.key, enabled: true } })).status).toBe(403)
    const actions = (await admin.query(`SELECT action FROM ok_console.console_access_audit WHERE action LIKE 'SeeAllClusters%' ORDER BY id`)).rows.map(item => item.action)
    expect(actions).toEqual(['SeeAllClustersOn', 'SeeAllClustersOff'])
  }, 60000)

  it('refuses grants from anyone but a Super Admin, and refuses unknown users', async () => {
    const adminJar = await superAdmin()
    const [first] = await clusterIds(adminJar)
    const mapped = (await view(adminJar)).users.find(user => user.displayName === 'Mapped User')
    const federated = (await federatedSignIn({ sub: 'sub-mapped', name: 'Mapped User' })).jar
    expect((await grantAccess(federated, { user: mapped.key, clusterIds: [first], namespaceScope: 'All', level: 'Viewer' })).status).toBe(403)
    expect((await send(federated, `${API}/local-identity/console-access`)).status).toBe(403)
    const anonymous = browser()
    expect((await send(anonymous, `${API}/local-identity/console-access`)).status).toBe(401)
    const unknown = await grantAccess(adminJar, { user: 'oidc:00000000-0000-4000-8000-000000000000', clusterIds: [first], namespaceScope: 'All', level: 'Viewer' })
    expect(unknown.status).toBe(404)
    expect((await grantAccess(adminJar, { user: mapped.key, clusterIds: [first], namespaceScope: 'All', level: 'Editor' })).status).toBe(400)
  }, 60000)
})
