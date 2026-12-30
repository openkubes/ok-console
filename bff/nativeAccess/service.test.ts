// @vitest-environment node
// ADR-046 amendment (final access model) and the founder QA kubeconfig finding: the native kubeconfig routes without
// PostgreSQL (in-memory store with the SQL store's contract) and a small Kubernetes API that honours Secret-bound tokens.
//   - 404 NOT_PROVISIONED only for "no access"; 503 TEMPORARILY_UNAVAILABLE {reason} with Retry-After for transient states;
//   - full lifecycle: issue → use → revoke → old rejected (RevocationPending, then Revoked) → reissue → assignment unchanged;
//   - owner-authorized Super Admin mapping only when the profile carries it, and only for enabled Super Admins.
import { randomUUID } from 'node:crypto'
import { beforeAll, describe, expect, it } from 'vitest'
import { SECURITY_CONTRACT_VERSION } from '../security/authorization.mjs'
import { digestSessionValue } from '../security/session.mjs'
import { certificateFixture, profile as profileFixture, route } from '../kubeconfig/fixtures'
import { KubeconfigDenied } from '../kubeconfig/http.mjs'
import { loadKubeconfigProfiles } from '../kubeconfig/profiles.mjs'
import { createNativeAccess, RETRY_AFTER_SECONDS } from './service.mjs'

const ORIGIN = 'https://console.example'
const CSRF = 'native-csrf'
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`
const DEV = id(500)
const ROOT = id(600)
const PLAIN_ADMIN = id(601)
const clusterId = `cluster-${route.clusterName}`
const AUD = 'https://kubernetes.default.svc.cluster.local'
const SA_UID = { 'ok-dev-0123456789ab': id(70), 'ok-super-admin': id(60), 'dev-file': id(3) } as Record<string, string>

let base: Record<string, unknown>
beforeAll(() => {
  const { oidcIssuer, oidcClientId, oidcIssuerCa, ...rest } = profileFixture(certificateFixture(true).cert)
  void oidcIssuer; void oidcClientId; void oidcIssuerCa
  base = rest
})

const jwt = (claims: Record<string, unknown>) => ['e30', Buffer.from(JSON.stringify(claims)).toString('base64url'), 'sig'].join('.')
const claimsOf = (token: string) => JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString())

// A Kubernetes API for the issuer: anchor Secrets and Secret-bound TokenRequests; `authenticate` is what kubectl meets.
function fakeCluster() {
  const secrets = new Map<string, string>()
  const behaviour = { keepOnDelete: false, superAdmin: 'allowed' as 'allowed' | 'denied' | 'error' }
  const reviews: unknown[] = []
  return {
    secrets, behaviour, reviews,
    authenticate(token: string) {
      const bound = claimsOf(token)['kubernetes.io']?.secret
      return bound && secrets.get(bound.name) === bound.uid ? 200 : 401
    },
    call: async ({ method, path, body }: { method: string, path: string, body?: Record<string, never> }) => {
      if (method === 'POST' && path === '/api/v1/namespaces/openkubes-access/secrets') {
        const uid = randomUUID()
        const name = (body as unknown as { metadata: { name: string } }).metadata.name
        secrets.set(name, uid)
        return { status: 201, json: { metadata: { name, uid } } }
      }
      const minted = /^\/api\/v1\/namespaces\/openkubes-access\/serviceaccounts\/([a-z0-9-]+)\/token$/.exec(path)
      if (method === 'POST' && minted) {
        const ref = (body as unknown as { spec: { boundObjectRef: { name: string, uid: string }, expirationSeconds: number } }).spec
        const now = Math.floor(Date.now() / 1000)
        return { status: 201, json: { status: { expirationTimestamp: new Date((now + ref.expirationSeconds) * 1000).toISOString(),
          token: jwt({ sub: `system:serviceaccount:openkubes-access:${minted[1]}`, aud: [AUD], iat: now, exp: now + ref.expirationSeconds,
          'kubernetes.io': { namespace: 'openkubes-access', serviceaccount: { name: minted[1], uid: SA_UID[minted[1]] }, secret: { name: ref.boundObjectRef.name, uid: ref.boundObjectRef.uid } } }) } } }
      }
      if (method === 'POST' && path === '/apis/authorization.k8s.io/v1/namespaces/kube-system/localsubjectaccessreviews') {
        reviews.push(body)
        if (behaviour.superAdmin === 'error') throw new Error('ECONNRESET')
        return { status: 201, json: { status: { allowed: behaviour.superAdmin === 'allowed' } } }
      }
      const anchor = /^\/api\/v1\/namespaces\/openkubes-access\/secrets\/([a-z0-9-]+)$/.exec(path)
      if (method === 'DELETE' && anchor) {
        if (!secrets.has(anchor[1])) return { status: 404, json: { kind: 'Status', reason: 'NotFound' } }
        if (behaviour.keepOnDelete) return { status: 202, json: {} }
        secrets.delete(anchor[1])
        return { status: 200, json: {} }
      }
      return { status: 404, json: {} }
    },
  }
}

type Grant = Record<string, unknown> & { grant_id: string, native_state: string }
// The native store contract in memory (journal → anchored → issue | settle; revoke; reconcile helpers).
function memoryStore(accounts: Record<string, { enabled: boolean, superAdmin: boolean, revision: number }>) {
  const grants = new Map<string, Grant>()
  const locks: string[] = []
  const retired: { kind: string, keepClusterUid?: string | null, clusterUid?: string }[] = []
  const audit: { operation: string, account: string, grant: string, serviceAccount: string }[] = []
  const log = (row: Grant, operation: string) => audit.push({ operation, account: row.account_id as string, grant: row.grant_id, serviceAccount: row.service_account as string })
  return {
    grants, audit, accounts, locks, retired,
    accountEnabled: async (account: string) => accounts[account]?.enabled === true,
    superAdmin: async (account: string) => accounts[account]?.enabled === true && accounts[account].superAdmin,
    journal: async (grant: Grant) => {
      const active = [...grants.values()].filter(row => row.account_id === grant.account_id && ['Starting', 'Issued'].includes(row.native_state)).length
      if (active >= 5) return { capped: true, limit: 5 }
      const row = { ...grant, native_state: 'Starting', revoked_at: null }
      grants.set(grant.grant_id, row)
      log(row, 'native-journal')
      return { journaled: true }
    },
    anchored: async (grantId: string, anchorUid: string) => { const row = grants.get(grantId)!; row.anchor_uid = anchorUid; return row.native_state },
    issue: async (grantId: string, { expiresAt, authorized }: { expiresAt: string, authorized: (db: unknown) => Promise<boolean> }) => {
      const row = grants.get(grantId)!
      const db = { query: async (sql: string) => {
        if (sql.includes('FROM ok_identity.accounts')) {
          const account = accounts[row.account_id as string]
          return { rows: account ? [{ enabled: account.enabled, revision: account.revision, super_admin: account.superAdmin }] : [] }
        }
        if (sql.includes('native_lock_binding')) { locks.push(grantId); return { rows: [{ locked: true }] } }
        return { rowCount: 1, rows: [{}] }
      } }
      if (row.native_state !== 'Starting' || !await authorized(db)) return false
      Object.assign(row, { native_state: 'Issued', expires_at: expiresAt })
      log(row, 'native-issue')
      return true
    },
    settle: async (grantId: string, state: string) => {
      const row = grants.get(grantId)
      if (!row || !['Starting', 'Issued', 'RevokePending'].includes(row.native_state)) return 0
      row.native_state = state
      log(row, `native-${state}`)
      return 1
    },
    revoke: async (account: string, { grantId }: { grantId?: string }) => {
      const rows = [...grants.values()].filter(row => row.account_id === account && ['Starting', 'Issued'].includes(row.native_state) && (!grantId || row.grant_id === grantId))
      for (const row of rows) { row.native_state = 'RevokePending'; row.revoked_at = new Date(); log(row, 'native-revoke') }
      return rows.length
    },
    list: async (account: string) => [...grants.values()].filter(row => row.account_id === account)
      .map(row => ({ grantId: row.grant_id, state: row.native_state === 'RevokePending' ? 'RevocationPending' : row.native_state === 'Issued' ? 'Active' : row.native_state })),
    retire: async ({ clusterUid }: { clusterUid: string }) => { retired.push({ kind: 'Enrollment', clusterUid }); return 0 },
    retireLocal: async ({ keepClusterUid }: { keepClusterUid: string | null }) => {
      retired.push({ kind: 'Local', keepClusterUid })
      const rows = [...grants.values()].filter(row => row.binding === 'Local' && ['Starting', 'Issued'].includes(row.native_state) &&
        (keepClusterUid === null || row.cluster_uid !== keepClusterUid))
      for (const row of rows) { row.native_state = 'RevokePending'; log(row, 'native-local-withdrawn') }
      return rows.length
    },
    retireServiceAccount: async ({ serviceAccount, keepUid }: { serviceAccount: string, keepUid: string | null }) => {
      const rows = [...grants.values()].filter(row => row.service_account === serviceAccount && ['Starting', 'Issued'].includes(row.native_state) &&
        (keepUid === null || row.service_account_uid !== keepUid))
      for (const row of rows) { row.native_state = 'RevokePending'; log(row, 'native-serviceaccount-withdrawn') }
      return rows.length
    },
    interrupted: async () => [],
    // Per cluster, as the SQL store: pending revocations of another cluster UID are never this issuer's.
    pending: async (clusterUid: string) => [...grants.values()].filter(row => row.native_state === 'RevokePending' && row.cluster_uid === clusterUid),
  }
}

async function setup({ superAdmin = false, ready = true, prepare = 'ok' as 'ok' | 'stale' | 'revoked' | 'throws', issuance = true,
  fileAccounts = [] as unknown[], consoleMapping = async (...args: [string, unknown]) => { void args; return undefined as unknown } } = {}) {
  const profiles = await loadKubeconfigProfiles('/mounted/profiles.json', new Map([[route.id, route]]), async () => Buffer.from(JSON.stringify([{
    ...base, nativeIssuer: { enabled: true, enrollmentId: id(1), serviceAccount: { name: 'console-issuer', uid: id(2) }, seedFile: '/run/secrets/issuer',
      lifetimeSeconds: 3600, accounts: fileAccounts,
      ...(superAdmin ? { superAdmin: { serviceAccount: { name: 'ok-super-admin', uid: SA_UID['ok-super-admin'] } } } : {}) } }])))
  const profile = profiles.get(route.id)!
  const cluster = fakeCluster()
  const state = { ready }
  const issuer = { profile, ready: () => state.ready, call: cluster.call }
  const registry = { get: (cluster: string) => (cluster === clusterId ? issuer : undefined), clusters: () => [clusterId] }
  const store = memoryStore({ [DEV]: { enabled: true, superAdmin: false, revision: 1 }, [ROOT]: { enabled: true, superAdmin: true, revision: 1 },
    [PLAIN_ADMIN]: { enabled: true, superAdmin: false, revision: 1 } })
  const mode = { prepare }
  const clock = { now: Date.now() }
  const kubeconfig = { prepare: async () => {
    if (mode.prepare === 'stale') throw new KubeconfigDenied('OBSERVATION_UNVERIFIED')
    if (mode.prepare === 'revoked') throw new KubeconfigDenied('INACTIVE_ENROLLMENT')
    if (mode.prepare === 'throws') throw new Error('observer unreachable')
    return { enrollment: { intent_id: id(1), route_id: route.id, connection_method: 'Pull', server_certificate: 'pin' } }
  } }
  let who = DEV
  const grant = { permissions: ['clusters.read'] }
  const context = () => ({ apiVersion: SECURITY_CONTRACT_VERSION, kind: 'AuthorizationContext', sessionId: `sha256:${'a'.repeat(43)}`,
    authorizationRevision: `local:${who}:${store.accounts[who].revision}`,
    subject: { id: who, providerId: 'installation-local', subjectId: who, displayName: 'User', method: 'Local', assurance: [] },
    permissions: grant.permissions, scope: { environmentId: route.environmentId, tenantIds: [route.tenantId] },
    session: { idleExpiresAt: new Date(Date.now() + 600_000).toISOString(), absoluteExpiresAt: new Date(Date.now() + 600_000).toISOString() },
    csrfDigest: digestSessionValue(CSRF) })
  const access = createNativeAccess({ profiles, registry, store, kubeconfig, expectedOrigin: ORIGIN, readCatalogue: async () => ({}),
    authorize: async () => ({ allowed: true, sessionId: context().sessionId }), sessions: { resolve: async () => context() },
    environmentId: route.environmentId, tenantId: route.tenantId, issuance: () => issuance, consoleMapping, now: () => clock.now })
  const call = async (method: string, suffix = '', as = DEV) => {
    who = as
    let status = 0
    let headers: Record<string, string> = {}
    let body = ''
    const response = { headersSent: false, destroy() {}, writeHead(s: number, h: Record<string, string>) { status = s; headers = h }, end(b?: string) { body = b ?? '' } }
    await access.handler({ request: { method, url: `/api/console/v0/clusters/${clusterId}/native-kubeconfig${suffix}`, socket: {},
      headers: { cookie: 'c', origin: ORIGIN, 'x-csrf-token': CSRF } } as never, response: response as never })
    return { status, headers, body, json: (() => { try { return JSON.parse(body) } catch { return undefined } })() }
  }
  const contextOf = (as = DEV) => { who = as; return context() }
  const get = async (url: string, method = 'GET') => {
    let status = 0
    let body = ''
    const response = { headersSent: false, destroy() {}, writeHead(s: number) { status = s }, end(b?: string) { body = b ?? '' } }
    const handled = await access.handler({ request: { method, url, socket: {}, headers: { cookie: 'c', origin: ORIGIN } } as never, response: response as never })
    return { handled, status, json: (() => { try { return JSON.parse(body) } catch { return undefined } })() }
  }
  return { access, call, cluster, store, state, mode, clock, contextOf, issuer, grant, get }
}

// A Console assignment of DEV on the cluster (as accessAssignments.mapping returns it); the test checks it never changes.
const assignment = () => {
  const record = { serviceAccount: Object.freeze({ name: 'ok-dev-0123456789ab', uid: SA_UID['ok-dev-0123456789ab'] }), namespace: 'demo', owner: 'console' }
  const calls: string[] = []
  return { record, calls, consoleMapping: async (cluster: string, subject: { id: string, providerId: string, subjectId: string }) => {
    calls.push(cluster)
    return subject.id === DEV ? { providerId: subject.providerId, subjectId: subject.subjectId, ...record } : undefined
  } }
}
const tokenOf = (kubeconfig: string) => JSON.parse(kubeconfig).users[0].user.token as string

describe('native kubeconfig availability: 404 only for no access, 503 with a reason for transient states', () => {
  it('answers 404 NOT_PROVISIONED when the user has no access on the cluster', async () => {
    const { call } = await setup()
    for (const suffix of ['-availability', '']) {
      const result = await call(suffix ? 'GET' : 'POST', suffix)
      expect([result.status, result.json]).toEqual([404, { error: { code: 'NOT_PROVISIONED' } }])
    }
  })

  it('answers 503 TEMPORARILY_UNAVAILABLE issuer-starting with Retry-After while the issuer is not ready', async () => {
    const { call, state } = await setup(assignment())
    state.ready = false
    for (const suffix of ['-availability', '']) {
      const result = await call(suffix ? 'GET' : 'POST', suffix)
      expect([result.status, result.json, result.headers['Retry-After']]).toEqual([503,
        { error: { code: 'TEMPORARILY_UNAVAILABLE', reason: 'issuer-starting' } }, String(RETRY_AFTER_SECONDS)])
    }
    state.ready = true
    expect((await call('GET', '-availability')).json).toEqual({ available: true, lifetimeSeconds: 3600 })
  })

  it('answers 503 cluster-not-current while the cluster observation is not current or unreachable', async () => {
    for (const prepare of ['stale', 'throws'] as const) {
      const { call } = await setup({ ...assignment(), prepare })
      const result = await call('GET', '-availability')
      expect([result.status, result.json?.error, result.headers['Retry-After']]).toEqual([503, { code: 'TEMPORARILY_UNAVAILABLE', reason: 'cluster-not-current' }, '15'])
    }
  })

  it('answers a plain 404 when native access is not offered (registration no longer verifies, issuance not enabled)', async () => {
    const revoked = await setup({ ...assignment(), prepare: 'revoked' })
    expect([(await revoked.call('GET', '-availability')).status, (await revoked.call('POST')).body]).toEqual([404, ''])
    const locked = await setup({ ...assignment(), issuance: false })
    expect((await locked.call('POST')).status).toBe(404)
  })
})

describe('native kubeconfig lifecycle (founder QA finding)', () => {
  it('issue → use → revoke → old rejected → reissue → new works; the assignment is never touched', async () => {
    const a = assignment()
    const { access, call, cluster, store } = await setup(a)
    expect((await call('GET', '-availability')).status).toBe(200)
    const first = await call('POST')
    expect(first.status).toBe(200)
    const token = tokenOf(first.body)
    const claims = claimsOf(token)
    expect(claims.sub).toBe('system:serviceaccount:openkubes-access:ok-dev-0123456789ab')
    expect(claims['kubernetes.io'].serviceaccount.uid).toBe(SA_UID['ok-dev-0123456789ab'])
    expect(JSON.parse(first.body).contexts[0].context.namespace).toBe('demo')
    expect(cluster.authenticate(token)).toBe(200)

    // Revoke kubeconfigs: queued (202), reported RevocationPending until Kubernetes confirms the anchor deletion.
    const revoked = await call('POST', '-revoke')
    expect([revoked.status, revoked.json]).toEqual([202, { queued: 1 }])
    await access.reconcile()
    expect(cluster.authenticate(token)).toBe(401)
    expect((await call('GET', '-credentials')).json.credentials.map((item: { state: string }) => item.state)).toEqual(['Revoked'])

    // Availability right after the revoke is still "available": access (the assignment) is unchanged.
    expect((await call('GET', '-availability')).json).toEqual({ available: true, lifetimeSeconds: 3600 })
    const second = await call('POST')
    expect(second.status).toBe(200)
    const renewed = tokenOf(second.body)
    expect(renewed).not.toBe(token)
    expect(cluster.authenticate(renewed)).toBe(200)
    expect(cluster.authenticate(token)).toBe(401)
    expect(a.record).toEqual({ serviceAccount: { name: 'ok-dev-0123456789ab', uid: SA_UID['ok-dev-0123456789ab'] }, namespace: 'demo', owner: 'console' })
    expect(store.audit.map(entry => entry.operation)).toEqual(['native-journal', 'native-issue', 'native-revoke', 'native-Revoked', 'native-journal', 'native-issue'])
  })

  it('reports RevocationPending while the anchor deletion is not yet confirmed', async () => {
    const { access, call, cluster } = await setup(assignment())
    const token = tokenOf((await call('POST')).body)
    cluster.behaviour.keepOnDelete = true
    await call('POST', '-revoke')
    await access.reconcile()
    expect((await call('GET', '-credentials')).json.credentials.map((item: { state: string }) => item.state)).toEqual(['RevocationPending'])
    // Never reported Revoked while Kubernetes still accepts the token.
    expect(cluster.authenticate(token)).toBe(200)
    cluster.behaviour.keepOnDelete = false
    await access.reconcile()
    expect((await call('GET', '-credentials')).json.credentials.map((item: { state: string }) => item.state)).toEqual(['Revoked'])
    expect(cluster.authenticate(token)).toBe(401)
  })
})

describe('owner-authorized Super Admin administration', () => {
  it('without the owner switch no Super Admin mapping exists: a Super Admin without assignments is not provisioned', async () => {
    const { call } = await setup()
    expect((await call('GET', '-availability', ROOT)).json).toEqual({ error: { code: 'NOT_PROVISIONED' } })
  })

  it('with the owner switch every enabled Super Admin maps to ok-super-admin (cluster-wide), audited per user and grant', async () => {
    const { call, cluster, store } = await setup({ superAdmin: true, ...assignment() })
    expect((await call('GET', '-availability', ROOT)).json).toEqual({ available: true, lifetimeSeconds: 3600, access: 'cluster-admin' })
    const issued = await call('POST', '', ROOT)
    expect(issued.status).toBe(200)
    const config = JSON.parse(issued.body)
    expect(config.users[0].name).toBe('ok-super-admin')
    expect(config.contexts[0].context).not.toHaveProperty('namespace')
    expect(claimsOf(tokenOf(issued.body)).sub).toBe('system:serviceaccount:openkubes-access:ok-super-admin')
    expect(cluster.authenticate(tokenOf(issued.body))).toBe(200)
    expect(store.audit.filter(entry => entry.operation === 'native-issue')).toEqual([expect.objectContaining({ account: ROOT, serviceAccount: 'ok-super-admin' })])
    // A Developer and a plain Administrator never get the Super Admin mapping.
    expect(claimsOf(tokenOf((await call('POST', '', DEV)).body)).sub).toBe('system:serviceaccount:openkubes-access:ok-dev-0123456789ab')
    expect((await call('GET', '-availability', PLAIN_ADMIN)).json).toEqual({ error: { code: 'NOT_PROVISIONED' } })
  })

  it('OK-269 Q1: owner withdrawal on the cluster ends cluster-admin availability within the check interval, without a restart', async () => {
    const { call, cluster, clock } = await setup({ superAdmin: true })
    expect((await call('GET', '-availability', ROOT)).json).toMatchObject({ access: 'cluster-admin' })
    expect(cluster.reviews[0]).toMatchObject({ kind: 'LocalSubjectAccessReview', spec: { user: 'system:serviceaccount:openkubes-access:ok-super-admin',
      resourceAttributes: { namespace: 'kube-system', verb: '*', group: '*', resource: '*' } } })
    // The owner deletes the ClusterRoleBinding (and ServiceAccount): denied at the next check.
    cluster.behaviour.superAdmin = 'denied'
    expect((await call('GET', '-availability', ROOT)).json).toMatchObject({ access: 'cluster-admin' })
    clock.now += 10_001
    expect((await call('GET', '-availability', ROOT)).json).toEqual({ error: { code: 'NOT_PROVISIONED' } })
    expect((await call('POST', '', ROOT)).status).toBe(404)
    // Unknown (the review fails) never offers cluster-admin either.
    cluster.behaviour.superAdmin = 'error'
    clock.now += 10_001
    expect((await call('GET', '-availability', ROOT)).json).toEqual({ error: { code: 'NOT_PROVISIONED' } })
  })

  it('OK-269 Q1: credentials of withdrawn full administration are revoked and stop counting toward the limit; never on unknown', async () => {
    const { access, call, cluster, store, clock } = await setup({ superAdmin: true })
    for (let i = 0; i < 2; i++) expect((await call('POST', '', ROOT)).status).toBe(200)
    // Unknown: nothing is withdrawn.
    cluster.behaviour.superAdmin = 'error'
    clock.now += 10_001
    await access.reconcile()
    expect([...store.grants.values()].filter(row => row.native_state === 'Issued')).toHaveLength(2)
    // Denied: both are queued and their anchors deleted by the same pass.
    cluster.behaviour.superAdmin = 'denied'
    clock.now += 10_001
    await access.reconcile()
    expect([...store.grants.values()].map(row => row.native_state)).toEqual(['Revoked', 'Revoked'])
    expect(store.audit.filter(entry => entry.operation === 'native-serviceaccount-withdrawn')).toHaveLength(2)
    expect(cluster.secrets.size).toBe(0)
  })

  it('a demoted or disabled Super Admin loses the mapping; a demotion during issuance cancels delivery', async () => {
    const { call, store } = await setup({ superAdmin: true })
    store.accounts[ROOT].superAdmin = false
    expect((await call('GET', '-availability', ROOT)).json).toEqual({ error: { code: 'NOT_PROVISIONED' } })
    store.accounts[ROOT].superAdmin = true
    store.accounts[ROOT].enabled = false
    expect((await call('GET', '-availability', ROOT)).status).toBe(403)
    store.accounts[ROOT].enabled = true
    // Demoted between the mapping lookup and the locked issuance recheck.
    const issue = store.issue
    store.issue = async (grantId, options) => { store.accounts[ROOT].superAdmin = false; return issue(grantId, options) }
    const result = await call('POST', '', ROOT)
    expect([result.status, result.json?.error?.code]).toEqual([503, 'TEMPORARILY_UNAVAILABLE'])
    expect([...store.grants.values()].map(row => row.native_state)).toEqual(['RevokePending'])
  })
})

// The Local Cluster (hosting cluster, never enrolled): the same issuance, revocation and reconciliation as a registered
// cluster, bound to the primary UID pin; only the enrollment lock is skipped, and retireLocal withdraws its credentials.
describe('Local Cluster native access', () => {
  const PIN = '71fe8042-381c-4640-8349-79057bd64067'
  const LOCAL = 'cluster-local'
  async function setupLocal({ enabled = true, superAdmin = false, binding = 'Local' as 'Local' | 'enrollment' } = {}) {
    const profiles = await loadKubeconfigProfiles('/mounted/profiles.json', new Map(), async () => Buffer.from(JSON.stringify([{
      local: true, clusterUid: PIN, apiServer: 'https://kubernetes.default.svc:443', apiCa: certificateFixture(true).cert,
      nativeIssuer: { enabled, clusterName: 'local', serviceAccount: { name: 'console-issuer', uid: id(2) }, seedFile: '/run/secrets/issuer',
        lifetimeSeconds: 600, accounts: [],
        ...(superAdmin ? { superAdmin: { serviceAccount: { name: 'ok-super-admin', uid: SA_UID['ok-super-admin'] } } } : {}) } }])),
    { local: { clusterUid: PIN, environmentId: 'local', tenantId: 'platform' } })
    const profile = profiles.get('local:local')!
    const cluster = fakeCluster()
    const issuer = { profile, ready: () => true, call: cluster.call }
    const registry = { get: (name: string) => (name === LOCAL && enabled ? issuer : undefined), clusters: () => (enabled ? [LOCAL] : []) }
    const store = memoryStore({ [DEV]: { enabled: true, superAdmin: false, revision: 1 }, [ROOT]: { enabled: true, superAdmin: true, revision: 1 } })
    const kubeconfig = { prepare: async () => binding === 'Local' ? { binding: { kind: 'Local', clusterUid: PIN } }
      : { enrollment: { intent_id: id(1), route_id: 'x', connection_method: 'Pull', server_certificate: 'pin' } } }
    const { consoleMapping, calls } = assignment()
    let who = DEV
    const context = () => ({ apiVersion: SECURITY_CONTRACT_VERSION, kind: 'AuthorizationContext', sessionId: `sha256:${'a'.repeat(43)}`,
      authorizationRevision: `local:${who}:1`,
      subject: { id: who, providerId: 'installation-local', subjectId: who, displayName: 'User', method: 'Local', assurance: [] },
      permissions: ['clusters.read'], scope: { environmentId: 'local', tenantIds: ['platform'] },
      session: { idleExpiresAt: new Date(Date.now() + 600_000).toISOString(), absoluteExpiresAt: new Date(Date.now() + 600_000).toISOString() },
      csrfDigest: digestSessionValue(CSRF) })
    const access = createNativeAccess({ profiles, registry, store, kubeconfig, expectedOrigin: ORIGIN, readCatalogue: async () => ({}),
      authorize: async () => ({ allowed: true, sessionId: context().sessionId }), sessions: { resolve: async () => context() },
      environmentId: 'local', tenantId: 'platform', issuance: () => true, consoleMapping })
    const call = async (method: string, suffix = '', as = DEV) => {
      who = as
      let status = 0
      let body = ''
      const response = { headersSent: false, destroy() {}, writeHead(s: number) { status = s }, end(b?: string) { body = b ?? '' } }
      await access.handler({ request: { method, url: `/api/console/v0/clusters/${LOCAL}/native-kubeconfig${suffix}`, socket: {},
        headers: { cookie: 'c', origin: ORIGIN, 'x-csrf-token': CSRF } } as never, response: response as never })
      return { status, body, json: (() => { try { return JSON.parse(body) } catch { return undefined } })() }
    }
    return { access, call, cluster, store, calls }
  }

  it('issue → use → revoke → old rejected → reissue: a Local binding, no enrollment, no enrollment lock', async () => {
    const { access, call, cluster, store, calls } = await setupLocal()
    const first = await call('POST')
    expect(first.status).toBe(200)
    expect(cluster.authenticate(tokenOf(first.body))).toBe(200)
    const [grant] = [...store.grants.values()]
    expect(grant).toMatchObject({ binding: 'Local', route_id: null, enrollment_id: null, cluster_uid: PIN, native_state: 'Issued', lifetime_seconds: 600 })
    expect(store.locks).toEqual([])
    expect((await call('POST', '-revoke')).status).toBe(202)
    await access.reconcile()
    expect(cluster.authenticate(tokenOf(first.body))).toBe(401)
    expect(grant.native_state).toBe('Revoked')
    const second = await call('POST')
    expect(cluster.authenticate(tokenOf(second.body))).toBe(200)
    // The Local grant is never withdrawn as an enrollment grant; retireLocal keeps the current pin.
    expect(store.retired).toContainEqual({ kind: 'Local', keepClusterUid: PIN })
    expect(store.retired.some(item => item.kind === 'Enrollment')).toBe(false)
    expect(calls.every(cluster => cluster === LOCAL)).toBe(true)
  })
  it('withdraws Local credentials of another UID (pin changed, or the hosting cluster replaced and re-pinned)', async () => {
    const { access, store } = await setupLocal()
    store.grants.set('old', { grant_id: 'old', account_id: DEV, binding: 'Local', cluster_uid: id(99), native_state: 'Issued', service_account: 'ok-dev-0123456789ab' })
    store.grants.set('enrolled', { grant_id: 'enrolled', account_id: DEV, binding: 'Enrollment', cluster_uid: id(98), native_state: 'Issued', service_account: 'ok-dev-x' })
    await access.reconcile()
    expect(store.grants.get('old')!.native_state).toBe('RevokePending')
    expect(store.grants.get('enrolled')!.native_state).toBe('Issued')
  })
  it('withdraws every Local credential while the Local profile is disabled, and offers nothing', async () => {
    const { access, call, store } = await setupLocal({ enabled: false })
    store.grants.set('live', { grant_id: 'live', account_id: DEV, binding: 'Local', cluster_uid: PIN, native_state: 'Issued', service_account: 'ok-dev-0123456789ab' })
    await access.reconcile()
    expect(store.retired).toContainEqual({ kind: 'Local', keepClusterUid: null })
    expect(store.grants.get('live')!.native_state).toBe('RevokePending')
    expect((await call('POST')).status).toBe(404)
  })
  it('never delivers when the fence did not bind the Local Cluster', async () => {
    const { call, store } = await setupLocal({ binding: 'enrollment' })
    expect((await call('POST')).status).toBe(503)
    expect(store.grants.size).toBe(0)
  })
  it('keeps full administration opt-in: a Super Admin without an assignment gets nothing unless the owner enabled it', async () => {
    expect((await (await setupLocal()).call('GET', '-availability', ROOT)).json).toEqual({ error: { code: 'NOT_PROVISIONED' } })
    const enabled = await setupLocal({ superAdmin: true })
    expect((await enabled.call('GET', '-availability', ROOT)).json).toMatchObject({ available: true, access: 'cluster-admin' })
  })
})

// App Catalog M2 §6: the personal Developer mapping and the per-operation token (fake API server).
describe('catalog personal access', () => {
  const incoming = { headers: { cookie: 'c' } } as never
  it('resolves the personal Console mapping; the shared Super Admin mapping is skipped', async () => {
    const { consoleMapping } = assignment()
    const { access, contextOf } = await setup({ superAdmin: true, consoleMapping })
    const dev = await access.personal.resolve(clusterId, incoming, contextOf(DEV))
    expect(dev.mapping.serviceAccount).toEqual({ name: 'ok-dev-0123456789ab', uid: SA_UID['ok-dev-0123456789ab'] })
    expect(dev.target.profile.clusterUid).toBeTruthy()
    // ROOT is an enabled Super Admin with the owner switch on: kubeconfig issuance would map it, the catalog never does.
    expect(await access.personal.resolve(clusterId, incoming, contextOf(ROOT))).toEqual({ refused: 'no-mapping' })
  })
  it('refuses ambiguous (file and Console) and missing mappings', async () => {
    const { consoleMapping } = assignment()
    const file = { providerId: 'installation-local', subjectId: DEV, serviceAccount: { name: 'ok-dev-file', uid: id(3) } }
    const both = await setup({ fileAccounts: [file], consoleMapping })
    expect(await both.access.personal.resolve(clusterId, incoming, both.contextOf(DEV))).toEqual({ refused: 'ambiguous' })
    const none = await setup()
    expect(await none.access.personal.resolve(clusterId, incoming, none.contextOf(DEV))).toEqual({ refused: 'no-mapping' })
    const fileOnly = await setup({ fileAccounts: [file] })
    expect((await fileOnly.access.personal.resolve(clusterId, incoming, fileOnly.contextOf(DEV))).mapping.serviceAccount.name).toBe('ok-dev-file')
  })
  it('follows the kubeconfig fence (stale observation, unready issuer)', async () => {
    const { consoleMapping } = assignment()
    const stale = await setup({ prepare: 'stale', consoleMapping })
    expect(await stale.access.personal.resolve(clusterId, incoming, stale.contextOf(DEV))).toEqual({ refused: 'cluster-not-current' })
    const starting = await setup({ ready: false, consoleMapping })
    expect(await starting.access.personal.resolve(clusterId, incoming, starting.contextOf(DEV))).toEqual({ refused: 'issuer-starting' })
  })
  it('mints a 600 s token bound to the journaled anchor; onAnchor runs before the TokenRequest', async () => {
    const { consoleMapping } = assignment()
    const { access, contextOf, cluster } = await setup({ consoleMapping })
    const { target, mapping } = await access.personal.resolve(clusterId, incoming, contextOf(DEV))
    const order: string[] = []
    const original = cluster.call
    const anchorName = `ok-dev-0123456789ab-cred-${'a'.repeat(32)}`
    const issuer = { ...target.issuer, call: async (req: { method: string, path: string, body?: never }) => { order.push(`${req.method} ${req.path.split('/').pop()}`); return original(req) } }
    const minted = await access.personal.mint({ ...target, issuer }, mapping, { anchorName, operationId: id(9), minRemainingSeconds: 450,
      onAnchor: async (uid: string) => { order.push(`anchor ${uid === cluster.secrets.get(anchorName)}`) } })
    expect(order).toEqual(['POST secrets', 'anchor true', 'POST token'])
    expect(minted.requestedSeconds).toBe(600)
    expect(minted.actualSeconds).toBe(600)
    expect(cluster.authenticate(minted.token)).toBe(200)
    expect(await access.personal.deleteAnchor(clusterId, anchorName, minted.anchorUid)).toBe('absent')
    expect(cluster.authenticate(minted.token)).toBe(401)
    // An unknown UID is never deleted by name: the precondition fails (conflict) and the Secret stays.
    cluster.secrets.set(anchorName, id(77))
    const conflicting = { ...target.issuer, call: async (req: { method: string, path: string, body?: { preconditions?: { uid: string } } }) =>
      req.method === 'DELETE' && req.body?.preconditions?.uid !== cluster.secrets.get(anchorName) ? { status: 409, json: { kind: 'Status', reason: 'Conflict' } } : original(req as never) }
    const { deleteAnchorByUid } = await import('./service.mjs')
    expect(await deleteAnchorByUid(conflicting, anchorName, id(78))).toBe('conflict')
    expect(cluster.secrets.get(anchorName)).toBe(id(77))
  })
  it('refuses overlong, insufficient-lifetime and mismatched tokens; reports lost and refused anchors', async () => {
    const { consoleMapping } = assignment()
    const { access, contextOf, cluster } = await setup({ consoleMapping })
    const { target, mapping } = await access.personal.resolve(clusterId, incoming, contextOf(DEV))
    const anchorName = `ok-dev-0123456789ab-cred-${'b'.repeat(32)}`
    const withToken = (mutate: (claims: Record<string, unknown>, status: Record<string, unknown>) => void) => ({ ...target.issuer, call: async (req: { method: string, path: string, body?: never }) => {
      const result = await cluster.call(req)
      if (req.path.endsWith('/token')) {
        const claims = claimsOf(result.json.status.token)
        const status: Record<string, unknown> = {}
        mutate(claims, status)
        status.expirationTimestamp ??= new Date(claims.exp * 1000).toISOString()
        return { status: 201, json: { status: { token: jwt(claims), ...status } } }
      }
      return result
    } })
    const mint = (issuer: unknown, minRemainingSeconds = 450) => access.personal.mint({ ...target, issuer }, mapping, { anchorName, operationId: id(9), minRemainingSeconds, onAnchor: async () => {} })
    await expect(mint(withToken(() => {}))).resolves.toMatchObject({ actualSeconds: 600 })
    await expect(mint(withToken(claims => { claims.exp = (claims.iat as number) + 3600 }))).rejects.toMatchObject({ reason: 'overlong' })
    await expect(mint(withToken(claims => { claims.exp = claims.iat }))).rejects.toMatchObject({ reason: 'overlong' })
    await expect(mint(withToken(claims => { claims.iat = (claims.iat as number) - 300; claims.exp = (claims.exp as number) - 300 }))).rejects.toMatchObject({ reason: 'insufficient-lifetime' })
    await expect(mint(withToken((claims, status) => { status.expirationTimestamp = new Date((claims.exp as number) * 1000 + 60_000).toISOString() }))).rejects.toMatchObject({ reason: 'claims-mismatch' })
    await expect(mint(withToken(claims => { (claims['kubernetes.io'] as { serviceaccount: { uid: string } }).serviceaccount.uid = id(99) }))).rejects.toMatchObject({ reason: 'claims-mismatch' })
    await expect(mint({ ...target.issuer, call: async () => { throw new Error('ECONNRESET') } })).rejects.toMatchObject({ reason: 'anchor-unknown' })
    await expect(mint({ ...target.issuer, call: async () => ({ status: 403, json: {} }) })).rejects.toMatchObject({ reason: 'anchor-refused' })
    await expect(mint({ ...target.issuer, call: async () => ({ status: 500, json: {} }) })).rejects.toMatchObject({ reason: 'anchor-unknown' })
  })
})

describe('UAM-3a D1: Native-only sessions and the own-clusters list', () => {
  it('lists only the enabled clusters where the caller has Native Access, names only', async () => {
    const { get } = await setup(assignment())
    expect(await get('/api/console/v0/native-access/mine')).toEqual({ handled: true, status: 200, json: { clusters: [{ clusterId, clusterName: route.clusterName }] } })
    const none = await setup()
    expect((await none.get('/api/console/v0/native-access/mine')).json).toEqual({ clusters: [] })
    expect((await none.get('/api/console/v0/native-access/mine', 'POST')).status).toBe(404)
    expect((await none.get('/api/console/v0/native-access/mine?all=1')).status).toBe(404)
  })

  it('a session holding only native.kubeconfig may list, check and download its own kubeconfig; no other permission does', async () => {
    const { get, call, grant } = await setup(assignment())
    grant.permissions = ['native.kubeconfig']
    expect((await get('/api/console/v0/native-access/mine')).json.clusters).toHaveLength(1)
    expect((await call('GET', '-availability')).status).toBe(200)
    expect((await call('POST')).status).toBe(200)
    grant.permissions = ['platform.read']
    expect((await get('/api/console/v0/native-access/mine')).status).toBe(403)
    expect((await call('GET', '-availability')).status).toBe(403)
  })
})
