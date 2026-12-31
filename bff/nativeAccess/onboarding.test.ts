// @vitest-environment node
// UAM-3a (ADR-052 §16.3, §16.5, §16.6): attended onboarding against a fake Kubernetes API, an in-memory store with the
// SQL store's contract, and the real profile parser (live profile set).
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { beforeAll, describe, expect, it } from 'vitest'
import { renderAccessSetup } from '../accessAssignments/accessSetup.mjs'
import { certificateFixture, ownership, uid as CLUSTER_UID } from '../kubeconfig/fixtures'
import { createLiveProfiles } from './liveProfiles.mjs'
import { codeHash, contains, createOnboarding, MIN_BOOTSTRAP_SECONDS, narrowsGuard } from './onboarding.mjs'
import { OnboardingConflict } from './onboardingStore.mjs'
import { onboardingScript } from './onboardingScript.mjs'

const AUD = 'https://kubernetes.default.svc.cluster.local'
const ENROLLMENT = '00000000-0000-4000-8000-000000000001'
const ISSUER_UID = '00000000-0000-4000-8000-000000000002'
const WRITER_UID = '00000000-0000-4000-8000-000000000003'
const route = { id: 'pull-a', clusterName: 'pull-a', expectedClusterUid: CLUSTER_UID, ...ownership }
const entry = { clusterId: 'cluster-pull-a', clusterName: 'pull-a', binding: 'Pull', clusterUid: CLUSTER_UID, enrollmentId: ENROLLMENT, routeId: 'pull-a' }
const ACTOR = { id: 'admin-1', current: async () => true }
let CA: string
beforeAll(() => { CA = certificateFixture(true).cert })

const b64 = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url')
const jwt = (name: string, saUid: string, { aud = [AUD], lifetime = 3600, age = 0 } = {}) => {
  const iat = Math.floor(Date.now() / 1000) - age
  return [b64({ alg: 'RS256' }), b64({ sub: `system:serviceaccount:openkubes-system:${name}`, aud, iat, exp: iat + lifetime,
    'kubernetes.io': { namespace: 'openkubes-system', serviceaccount: { name, uid: saUid } } }), 'sig'].join('.')
}

type Options = { method: string, path: string, bearer: string, body?: Record<string, unknown> }
// A cluster where the access setup is applied as rendered: who each token is, what it may do, what it may read.
function fakeCluster({ superAdmin = false } = {}) {
  const identities = new Map<string, { name: string, uid: string }>()
  const mint = (name: string, saUid: string, options = {}) => { const token = jwt(name, saUid, options); identities.set(token, { name, uid: saUid }); return token }
  const setup = new Map(renderAccessSetup({ superAdminClusterAdmin: superAdmin }).map(object => [`${object.kind}/${object.metadata.name}/${object.metadata.namespace ?? ''}`, object]))
  const state = { kubeSystemUid: CLUSTER_UID, extra: undefined as undefined | ((name: string, a: Record<string, string>) => boolean), missing: false,
    drift: false, unreachable: false, rejectAll: false, renewRefused: false, superAdminUid: '00000000-0000-4000-8000-000000000004',
    superAdminLeft: false as false | 'binding' | 'account', missingClusterViewer: false }
  const calls: Options[] = []
  const allowed = (name: string, a: Record<string, string>) => {
    if (state.extra?.(name, a)) return true
    if (state.missing) return false
    if (state.missingClusterViewer && (a.resource === 'clusterrolebindings' || a.name === 'openkubes-access-cluster-viewer')) return false
    if (name === 'console-issuer') return (a.resource === 'serviceaccounts' && a.subresource === 'token' && a.namespace === 'openkubes-access') || a.resource === 'localsubjectaccessreviews'
    return (a.resource === 'rolebindings' && a.verb === 'list') || (a.resource === 'serviceaccounts' && a.verb === 'create' && a.namespace === 'openkubes-access')
      // UAM-3b: ClusterRoleBindings to the cluster viewer only.
      || (a.resource === 'clusterrolebindings' && a.verb === 'create')
      || (a.resource === 'clusterroles' && a.verb === 'bind' && a.name === 'openkubes-access-cluster-viewer')
  }
  const request = async (_target: unknown, options: Options) => {
    calls.push(options)
    if (state.unreachable) throw Object.assign(new Error('connect'), { code: 'ECONNREFUSED' })
    const who = identities.get(options.bearer)
    if (!who || state.rejectAll) return { status: 401 }
    if (options.path === '/apis/authentication.k8s.io/v1/selfsubjectreviews') {
      return { status: 201, json: { status: { userInfo: { username: `system:serviceaccount:openkubes-system:${who.name}`, uid: who.uid } } } }
    }
    if (options.path === '/api/v1/namespaces/kube-system') return { status: 200, json: { metadata: { uid: state.kubeSystemUid } } }
    if (options.path === '/apis/authorization.k8s.io/v1/selfsubjectaccessreviews') {
      const a = (options.body as { spec: { resourceAttributes: Record<string, string> } }).spec.resourceAttributes
      return { status: 201, json: { status: { allowed: allowed(who.name, a) } } }
    }
    if (options.path === '/api/v1/namespaces/openkubes-access/serviceaccounts') {
      return { status: 200, json: { items: superAdmin || state.superAdminLeft === 'account' ? [{ metadata: { name: 'ok-super-admin', uid: state.superAdminUid } }] : [] } }
    }
    if (options.path === '/apis/rbac.authorization.k8s.io/v1/clusterrolebindings/openkubes-super-admin' && !superAdmin && state.superAdminLeft === 'binding') {
      return { status: 200, json: { metadata: { name: 'openkubes-super-admin' }, roleRef: { name: 'cluster-admin' } } }
    }
    const token = /^\/api\/v1\/namespaces\/openkubes-system\/serviceaccounts\/(console-issuer|console-writer)\/token$/.exec(options.path)
    if (token && options.method === 'POST') {
      if (state.renewRefused || token[1] !== who.name) return { status: 403 }
      return { status: 201, json: { status: { token: mint(who.name, who.uid) } } }
    }
    if (options.method === 'GET') {
      const parts = options.path.split('/')
      const name = parts.at(-1)!
      const namespace = parts.includes('namespaces') ? parts[parts.indexOf('namespaces') + 1] : ''
      const kind = { roles: 'Role', rolebindings: 'RoleBinding', clusterroles: 'ClusterRole', clusterrolebindings: 'ClusterRoleBinding', serviceaccounts: 'ServiceAccount',
        validatingadmissionpolicies: 'ValidatingAdmissionPolicy', validatingadmissionpolicybindings: 'ValidatingAdmissionPolicyBinding' }[parts.at(-2)!]
      const object = setup.get(`${kind}/${name}/${namespace}`)
      if (!object) return { status: 404 }
      const served = structuredClone(object) as Record<string, unknown>
      // The API server adds defaults; the comparison must tolerate them.
      served.metadata = { ...(served.metadata as object), uid: randomUUID(), resourceVersion: '1' }
      if (kind === 'ValidatingAdmissionPolicy') (served.spec as Record<string, unknown>).matchConstraints = { ...(served.spec as { matchConstraints: object }).matchConstraints, matchPolicy: 'Equivalent' }
      if (state.drift && kind === 'ClusterRole' && name === 'openkubes-access-editor') served.rules = [{ apiGroups: ['*'], resources: ['*'], verbs: ['*'] }]
      return { status: 200, json: served }
    }
    return { status: 404 }
  }
  return { request, mint, state, calls }
}

// In-memory onboarding store with the SQL store's contract.
function memoryStore() {
  const requests = new Map<string, Record<string, unknown>>()
  const profiles: Record<string, unknown>[] = []
  const audit: string[] = []
  const now = () => new Date()
  const expire = () => {
    for (const row of requests.values()) if (['Open', 'Submitted'].includes(row.state as string) && (row.expires_at as Date) <= now()) { row.state = 'Expired'; audit.push('OnboardingExpired') }
  }
  const live = () => profiles.filter(row => ['Active', 'DisablePending'].includes(row.state as string))
  return {
    requests, profiles, audit,
    liveProfiles: async () => live().map(row => ({ ...row })),
    profile: async (clusterId: string) => live().find(row => row.cluster_id === clusterId),
    pending: async () => { expire(); return [...requests.values()].filter(row => ['Open', 'Submitted'].includes(row.state as string)) },
    request: async (id: string) => requests.get(id),
    start: async (record: Record<string, unknown>, { actorId }: { actorId: string }) => {
      expire()
      if ([...requests.values()].some(row => row.cluster_id === record.clusterId && ['Open', 'Submitted'].includes(row.state as string))) throw new OnboardingConflict('ONBOARDING_PENDING')
      const row = { id: record.id, cluster_id: record.clusterId, kind: record.kind, binding: record.binding, cluster_uid: record.clusterUid,
        enrollment_id: record.enrollmentId ?? null, audience: record.audience, super_admin_cluster_admin: record.superAdminClusterAdmin, code_hash: record.codeHash,
        state: 'Open', created_by: actorId, created_at: now(), expires_at: new Date(Date.now() + (record.windowSeconds as number) * 1000), submission: null }
      requests.set(row.id as string, row)
      audit.push('OnboardingStarted')
      return { ...row }
    },
    consume: async (hash: string, verify: (row: Record<string, unknown>) => Promise<Record<string, unknown>>) => {
      expire()
      const row = [...requests.values()].find(item => item.code_hash === hash && item.state === 'Open')
      if (!row) return undefined
      const outcome = await verify({ ...row })
      if (outcome.refusal) { Object.assign(row, { state: 'Refused', refusal: outcome.refusal }); audit.push(`SubmissionRefused:${outcome.refusal}`); return { row, refusal: outcome.refusal } }
      Object.assign(row, { state: 'Submitted', submission: structuredClone(outcome.submission),
        expires_at: new Date(Math.min(Date.now() + 1_800_000, (outcome.approveBy as number) * 1000)) })
      audit.push('SubmissionAccepted')
      return { row: { ...row } }
    },
    approve: async (id: string, profile: Record<string, string>, { actorId, activate }: { actorId: string, activate: (created: unknown, previous: unknown) => Promise<void> }) => {
      expire()
      const request = requests.get(id)
      if (request?.state !== 'Submitted') throw new OnboardingConflict('NOT_PENDING')
      const previous = live().find(row => row.cluster_id === request.cluster_id)
      if (request.kind === 'Renew' ? previous?.state !== 'Active' : previous) throw new OnboardingConflict('PROFILE_CHANGED')
      const created = { id: profile.id, cluster_id: request.cluster_id, cluster_name: profile.clusterName, binding: request.binding, route_id: profile.routeId,
        cluster_uid: request.cluster_uid, enrollment_id: request.enrollment_id, api_server: profile.apiServer, api_ca: profile.apiCa, audience: request.audience,
        issuer_sa_uid: profile.issuerUid, writer_sa_uid: profile.writerUid, super_admin_sa_uid: profile.superAdminUid ?? null,
        generation: profiles.filter(row => row.cluster_id === request.cluster_id).length + 1, state: 'Active', approved_by: actorId, approved_at: now() }
      await activate(created, previous)
      if (previous) previous.state = 'Replaced'
      profiles.push(created)
      request.state = 'Approved'
      audit.push('OnboardingApproved')
      return { request, profile: created, previous }
    },
    reject: async (id: string) => {
      const row = requests.get(id)
      if (!row || !['Open', 'Submitted'].includes(row.state as string)) throw new OnboardingConflict('NOT_PENDING')
      row.state = 'Rejected'
      audit.push('OnboardingRejected')
      return row
    },
    approvalFailed: async (_id: string, { reason }: { reason: string }) => { audit.push(`ApprovalFailed:${reason}`) },
    requestDisable: async (clusterId: string, { actorId }: { actorId: string }) => {
      const row = live().find(item => item.cluster_id === clusterId && item.state === 'Active')
      if (!row) throw new OnboardingConflict('NOT_ACTIVE')
      Object.assign(row, { state: 'DisablePending', disable_requested_by: actorId, disable_requested_at: now() })
      audit.push('DisableRequested')
      return { ...row }
    },
    completeDisable: async (id: string) => {
      const row = profiles.find(item => item.id === id && item.state === 'DisablePending')
      if (!row) return undefined
      row.state = 'Disabled'
      audit.push('ClusterDisabled')
      return row
    },
  }
}

function setup({ superAdmin = false, fileDocument = [] as unknown[] } = {}) {
  const cluster = fakeCluster({ superAdmin })
  const store = memoryStore()
  const saved: { identity: string, sa: string }[] = []
  const custody = { save: async (profile: { nativeIssuer: { serviceAccount: { uid: string }, generation: string } }) => {
    saved.push({ identity: profile.nativeIssuer.generation, sa: profile.nativeIssuer.serviceAccount.uid }); return true }, load: async () => undefined, forget: async () => {} }
  const synced: number[] = []
  const live = createLiveProfiles({ fileDocument, routes: new Map([[route.id, route]]), loadManaged: () => store.liveProfiles(),
    onChange: async map => { synced.push(map.size) } })
  const removal = { requested: [] as string[], settled: false, unconfirmed: 1, retired: [] as string[] }
  const onboarding = createOnboarding({ store, live, catalogue: async () => [entry], custody, origin: 'https://console.example.test', request: cluster.request,
    assignments: { revokeCluster: async (_actor: unknown, clusterId: string) => { removal.requested.push(clusterId); return 2 }, settled: async () => removal.settled },
    credentials: { retireCluster: async ({ clusterUid }: { clusterUid: string }) => { removal.retired.push(clusterUid); return 1 }, unconfirmed: async () => removal.unconfirmed } })
  const body = (overrides: Record<string, string> = {}) => new URLSearchParams({ issuerToken: cluster.mint('console-issuer', ISSUER_UID),
    writerToken: cluster.mint('console-writer', WRITER_UID), issuerUid: ISSUER_UID, writerUid: WRITER_UID, superAdminUid: '',
    apiServer: 'https://192.0.2.20:6443', apiCa: CA, audience: AUD, ...overrides }).toString()
  return { cluster, store, onboarding, live, saved, synced, removal, body }
}
const code = async (promise: Promise<unknown>) => promise.then(() => 'OK', (error: { status: number, code: string }) => `${error.status} ${error.code}`)

describe('onboarding: start, submit, approve (D3)', () => {
  it('starts with a single-use code bound to the cluster, stores only its hash, and returns a reviewable owner script', async () => {
    const { onboarding, store } = setup()
    const started = await onboarding.start(ACTOR, { clusterId: 'cluster-pull-a' }, 'c1')
    expect(started.code).toMatch(/^okon_[A-Za-z0-9_-]{43}$/)
    expect(started.request).toMatchObject({ clusterId: 'cluster-pull-a', kind: 'Setup', state: 'Open', audience: AUD })
    const [row] = store.requests.values()
    expect(row).toMatchObject({ code_hash: codeHash(started.code), cluster_uid: CLUSTER_UID, enrollment_id: ENROLLMENT, binding: 'Pull' })
    expect(JSON.stringify(row)).not.toContain(started.code)
    expect(started.script).toContain(`EXPECTED_UID='${CLUSTER_UID}'`)
    expect(started.script).toContain('"name": "openkubes-issuer-token-guard"')
    expect(await code(onboarding.start(ACTOR, { clusterId: 'cluster-pull-a' }, 'c2'))).toBe('409 ONBOARDING_PENDING')
    expect(await code(onboarding.start(ACTOR, { clusterId: 'cluster-unknown' }, 'c3'))).toBe('404 UNKNOWN_CLUSTER')
    expect(await code(onboarding.start(ACTOR, { clusterId: 'cluster-pull-a', audience: 'a b' }, 'c4'))).toBe('400 INVALID_AUDIENCE')
    expect(await code(onboarding.start(ACTOR, { clusterId: 'cluster-pull-a', kubeconfig: 'x' } as never, 'c5'))).toBe('400 INVALID')
  })

  it('accepts a verified submission, then approval renews both identities once, seals the renewed tokens and activates without a restart', async () => {
    const { onboarding, store, cluster, saved, live, body } = setup()
    const { code: secret, request } = await onboarding.start(ACTOR, { clusterId: 'cluster-pull-a' }, 'c')
    const submitted = await onboarding.submit(secret, body())
    expect(submitted).toMatchObject({ status: 202, body: { state: 'Submitted' } })
    const pending = (await onboarding.view()).requests[0]
    expect(pending).toMatchObject({ state: 'Submitted', submission: { apiServer: 'https://192.0.2.20:6443', issuerUid: ISSUER_UID, writerUid: WRITER_UID,
      checks: ['claims', 'authenticated', 'cluster-uid', 'least-privilege', 'setup-matches'] } })
    expect(JSON.stringify(pending)).not.toMatch(/eyJ|sig/)
    expect(onboarding.pendingOf('cluster-pull-a')).toMatchObject({ state: 'WaitingForApproval' })
    // The code is single-use.
    expect((await onboarding.submit(secret, body())).status).toBe(404)
    const bootstrap = cluster.calls.length
    const approved = await onboarding.approve(ACTOR, request.id, 'a')
    expect(approved).toMatchObject({ clusterId: 'cluster-pull-a', generation: 1, state: 'Active', replaced: false })
    // Exactly two renewals with the bootstrap tokens, nothing else.
    expect(cluster.calls.slice(bootstrap).map(call => call.path)).toEqual(['/api/v1/namespaces/openkubes-system/serviceaccounts/console-issuer/token',
      '/api/v1/namespaces/openkubes-system/serviceaccounts/console-writer/token'])
    expect(saved.map(item => item.sa)).toEqual([ISSUER_UID, WRITER_UID])
    const profile = live.get().get('pull-a')!
    expect(profile.nativeIssuer).toMatchObject({ source: 'Console', clusterId: 'cluster-pull-a', enabled: true, audience: AUD,
      serviceAccount: { name: 'console-issuer', uid: ISSUER_UID }, writer: { serviceAccount: { name: 'console-writer', uid: WRITER_UID } } })
    // The custody binding is the live profile's generation (the issuer finds its sealed token on start).
    expect(saved[0].identity).toBe(profile.nativeIssuer.generation)
    expect(onboarding.sourceOf('cluster-pull-a')).toBe('Console')
    expect(store.audit).toEqual(['OnboardingStarted', 'SubmissionAccepted', 'OnboardingApproved'])
    // The bootstrap tokens are gone: a second approval has nothing to use.
    expect(await code(onboarding.approve(ACTOR, request.id, 'a2'))).toBe('409 NOT_PENDING')
  })

  it.each([
    ['token claims for another ServiceAccount UID', (s: ReturnType<typeof setup>) => s.body({ issuerUid: '00000000-0000-4000-8000-000000000009' }), 'token-claims-mismatch'],
    ['a token for another audience', (s: ReturnType<typeof setup>) => s.body({ issuerToken: s.cluster.mint('console-issuer', ISSUER_UID, { aud: ['vault'] }) }), 'token-claims-mismatch'],
    ['a token over one hour', (s: ReturnType<typeof setup>) => s.body({ writerToken: s.cluster.mint('console-writer', WRITER_UID, { lifetime: 7200 }) }), 'token-claims-mismatch'],
    ['a token with less than 45 minutes left', (s: ReturnType<typeof setup>) => s.body({ issuerToken: s.cluster.mint('console-issuer', ISSUER_UID, { age: 3600 - MIN_BOOTSTRAP_SECONDS + 60 }) }), 'token-lifetime-short'],
    ['another audience than the request', (s: ReturnType<typeof setup>) => s.body({ audience: 'https://kubernetes.default.svc' }), 'audience-mismatch'],
    ['a malformed submission', () => 'issuerToken=x', 'invalid-submission'],
    ['an unknown field', (s: ReturnType<typeof setup>) => `${s.body()}&kubeconfig=x`, 'invalid-submission'],
    ['a super-admin UID without the owner switch', (s: ReturnType<typeof setup>) => s.body({ superAdminUid: '00000000-0000-4000-8000-000000000004' }), 'super-admin-mismatch'],
  ])('refuses %s, storing nothing but the reason; the code is consumed', async (_, make, reason) => {
    const s = setup()
    const { code: secret } = await s.onboarding.start(ACTOR, { clusterId: 'cluster-pull-a' }, 'c')
    expect(await s.onboarding.submit(secret, make(s))).toEqual({ status: 400, body: { error: { code: 'REFUSED', reason } } })
    expect([...s.store.requests.values()][0]).toMatchObject({ state: 'Refused', refusal: reason, submission: null })
    expect((await s.onboarding.submit(secret, s.body())).status).toBe(404)
    expect(s.live.get().size).toBe(0)
  })

  it.each([
    ['the wrong cluster (kube-system UID)', (c: ReturnType<typeof fakeCluster>) => { c.state.kubeSystemUid = '00000000-0000-4000-8000-0000000000ff' }, 'cluster-uid-mismatch'],
    ['an identity with more than the access setup grants', (c: ReturnType<typeof fakeCluster>) => { c.state.extra = (name, a) => name === 'console-writer' && a.resource === 'secrets' }, 'excess-privilege'],
    ['an identity bound to cluster-admin', (c: ReturnType<typeof fakeCluster>) => { c.state.extra = (name) => name === 'console-issuer' }, 'excess-privilege'],
    ['a setup that is not applied', (c: ReturnType<typeof fakeCluster>) => { c.state.missing = true }, 'setup-incomplete'],
    // UAM-3b: the issuer never creates ClusterRoleBindings; the writer binds no ClusterRole but the presets and the cluster viewer.
    ['an issuer that may create ClusterRoleBindings', (c: ReturnType<typeof fakeCluster>) => { c.state.extra = (name, a) => name === 'console-issuer' && a.resource === 'clusterrolebindings' && a.verb === 'create' }, 'excess-privilege'],
    ['a writer that may bind admin', (c: ReturnType<typeof fakeCluster>) => { c.state.extra = (name, a) => name === 'console-writer' && a.verb === 'bind' && a.name === 'admin' }, 'excess-privilege'],
    ['a writer that may update ClusterRoleBindings', (c: ReturnType<typeof fakeCluster>) => { c.state.extra = (name, a) => name === 'console-writer' && a.resource === 'clusterrolebindings' && a.verb === 'update' }, 'excess-privilege'],
    ['an issuer that may delete ClusterRoleBindings', (c: ReturnType<typeof fakeCluster>) => { c.state.extra = (name, a) => name === 'console-issuer' && a.resource === 'clusterrolebindings' && a.verb === 'delete' }, 'excess-privilege'],
    ['a writer that may patch ClusterRoleBindings', (c: ReturnType<typeof fakeCluster>) => { c.state.extra = (name, a) => name === 'console-writer' && a.resource === 'clusterrolebindings' && a.verb === 'patch' }, 'excess-privilege'],
    ['a writer that may bind view', (c: ReturnType<typeof fakeCluster>) => { c.state.extra = (name, a) => name === 'console-writer' && a.verb === 'bind' && a.name === 'view' }, 'excess-privilege'],
    ['a 1.4 setup without the cluster viewer (Renew applies it)', (c: ReturnType<typeof fakeCluster>) => {
      c.state.missingClusterViewer = true
    }, 'setup-incomplete'],
    ['a setup that differs from the rendered one (D4)', (c: ReturnType<typeof fakeCluster>) => { c.state.drift = true }, 'setup-drift'],
    ['full administration left from an earlier setup with the switch off (M2): binding', (c: ReturnType<typeof fakeCluster>) => { c.state.superAdminLeft = 'binding' }, 'super-admin-present'],
    ['full administration left from an earlier setup with the switch off (M2): ServiceAccount', (c: ReturnType<typeof fakeCluster>) => { c.state.superAdminLeft = 'account' }, 'super-admin-present'],
    ['tokens the API server rejects', (c: ReturnType<typeof fakeCluster>) => { c.state.rejectAll = true }, 'token-rejected'],
    ['an API server the Console cannot reach', (c: ReturnType<typeof fakeCluster>) => { c.state.unreachable = true }, 'api-unreachable'],
  ])('refuses %s', async (_, arrange, reason) => {
    const s = setup()
    const { code: secret } = await s.onboarding.start(ACTOR, { clusterId: 'cluster-pull-a' }, 'c')
    arrange(s.cluster)
    expect((await s.onboarding.submit(secret, s.body())).body).toEqual({ error: { code: 'REFUSED', reason } })
    expect(s.store.audit).toEqual(['OnboardingStarted', `SubmissionRefused:${reason}`])
  })

  it('an approval whose first renewal fails activates nothing and keeps the submission for a retry within its window', async () => {
    const s = setup()
    const { code: secret, request } = await s.onboarding.start(ACTOR, { clusterId: 'cluster-pull-a' }, 'c')
    await s.onboarding.submit(secret, s.body())
    s.cluster.state.renewRefused = true
    expect(await code(s.onboarding.approve(ACTOR, request.id, 'a'))).toBe('409 RENEWAL_RENEWAL_FAILED')
    expect(s.live.get().size).toBe(0)
    expect(s.saved).toEqual([])
    s.cluster.state.renewRefused = false
    expect(await s.onboarding.approve(ACTOR, request.id, 'a2')).toMatchObject({ state: 'Active' })
    expect(s.store.audit).toContain('ApprovalFailed:renewal-renewal-failed')
  })

  it('a profile-file cluster is not onboarded (one credential source per cluster, D8)', async () => {
    const s = setup()
    const fileProfile = { nativeIssuer: { clusterId: 'cluster-pull-a', source: undefined } }
    const onboarding = createOnboarding({ store: s.store, live: { get: () => new Map([['pull-a', fileProfile]]), candidate: () => undefined, refresh: async () => new Map() } as never,
      catalogue: async () => [entry], custody: {} as never, origin: 'https://console.example.test', request: s.cluster.request })
    expect(await code(onboarding.start(ACTOR, { clusterId: 'cluster-pull-a' }, 'c'))).toBe('409 FILE_PROFILE')
    expect(await code(onboarding.disable(ACTOR, { clusterId: 'cluster-pull-a' }, 'c'))).toBe('409 FILE_PROFILE')
  })

  it('renewal: the next generation replaces the previous one; changed identities are listed for the approver', async () => {
    const s = setup()
    const first = await s.onboarding.start(ACTOR, { clusterId: 'cluster-pull-a' }, 'c')
    await s.onboarding.submit(first.code, s.body())
    await s.onboarding.approve(ACTOR, first.request.id, 'a')
    const renewal = await s.onboarding.start(ACTOR, { clusterId: 'cluster-pull-a' }, 'r')
    expect(renewal.request.kind).toBe('Renew')
    const rotated = '00000000-0000-4000-8000-000000000012'
    await s.onboarding.submit(renewal.code, s.body({ writerUid: rotated, writerToken: s.cluster.mint('console-writer', rotated) }))
    expect((await s.onboarding.view()).requests[0].submission.changes).toEqual(['writerUid'])
    expect(await s.onboarding.approve(ACTOR, renewal.request.id, 'a2')).toMatchObject({ generation: 2, replaced: true })
    expect(s.store.profiles.map(row => row.state)).toEqual(['Replaced', 'Active'])
    expect(s.live.get().get('pull-a')!.nativeIssuer.writer!.serviceAccount.uid).toBe(rotated)
  })
})

describe('disable: requested, pending, confirmed (§16.6)', () => {
  it('stops issuance at once, requests every removal, and reports Disabled only once every removal is confirmed', async () => {
    const s = setup()
    const { code: secret, request } = await s.onboarding.start(ACTOR, { clusterId: 'cluster-pull-a' }, 'c')
    await s.onboarding.submit(secret, s.body())
    await s.onboarding.approve(ACTOR, request.id, 'a')
    expect(await s.onboarding.disable(ACTOR, { clusterId: 'cluster-pull-a' }, 'd')).toEqual({ clusterId: 'cluster-pull-a', state: 'DisablePending',
      removalsRequested: 2, kubeconfigsQueued: 1 })
    expect(s.live.get().get('pull-a')!.nativeIssuer.disabling).toBe(true)
    expect(s.removal.retired).toEqual([CLUSTER_UID])
    await s.onboarding.reconcile()
    expect(s.store.profiles[0].state).toBe('DisablePending')
    s.removal.settled = true
    await s.onboarding.reconcile()
    expect(s.store.profiles[0].state).toBe('DisablePending')
    s.removal.unconfirmed = 0
    await s.onboarding.reconcile()
    expect(s.store.profiles[0].state).toBe('Disabled')
    expect(s.live.get().size).toBe(0)
    expect(s.store.audit.slice(-2)).toEqual(['DisableRequested', 'ClusterDisabled'])
  })
})

describe('owner script', () => {
  it('is valid POSIX sh, checks the cluster first, never passes a token or the code as a command argument', () => {
    const script = onboardingScript({ origin: 'https://console.example.test', code: 'okon_' + 'A'.repeat(43), cluster: { name: 'pull-a', uid: CLUSTER_UID },
      audience: AUD, expiresAt: '2026-12-30T12:00:00.000Z', accessSetup: renderAccessSetup().map(object => JSON.stringify(object, null, 2)).join('\n---\n') })
    const dir = mkdtempSync(join(tmpdir(), 'okon-'))
    try {
      writeFileSync(join(dir, 'onboard.sh'), script)
      execFileSync('sh', ['-n', join(dir, 'onboard.sh')], { timeout: 5000 })
    } finally { rmSync(dir, { recursive: true, force: true }) }
    expect(script.indexOf('kube-system -o jsonpath')).toBeLessThan(script.indexOf('kubectl apply'))
    expect(script).toContain('-H @"$WORK/header"')
    expect(script).toContain('${CONSOLE_CA_FILE:+--cacert "$CONSOLE_CA_FILE"}')
    expect(script).toContain('if [ "$status" != 202 ]; then')
    expect(script).toContain('--data-urlencode "issuerToken@$WORK/issuer"')
    expect(script).not.toMatch(/Bearer \$\(/)
    expect(script).toContain("trap 'rm -rf \"$WORK\"' EXIT INT TERM")
    expect(script).not.toContain('cluster-admin')
    // m7: a cluster name never reaches the shell unquoted, nor breaks out of a comment line.
    const odd = onboardingScript({ origin: 'https://console.example.test', code: 'okon_' + 'A'.repeat(43), cluster: { name: 'a$(id)\nrm -rf "x"', uid: CLUSTER_UID },
      audience: AUD, expiresAt: '2026-12-30T12:00:00.000Z', accessSetup: '{}' })
    expect(odd.split('\n').filter(line => line.includes('(id)'))).toEqual(["CLUSTER='a$(id)"])
    expect(odd).toContain(`CLUSTER='a$(id)\nrm -rf "x"'\n`)
    expect(odd).toContain('for cluster a__id__rm_-rf__x_\n')
    // M2: with the switch off, Renew removes full administration from an earlier setup, after applying the setup.
    expect(script.indexOf('kubectl delete clusterrolebinding openkubes-super-admin --ignore-not-found')).toBeGreaterThan(script.indexOf('kubectl apply'))
    expect(script).toContain('kubectl -n openkubes-access delete serviceaccount ok-super-admin --ignore-not-found')
    const on = onboardingScript({ origin: 'https://console.example.test', code: 'okon_' + 'A'.repeat(43), cluster: { name: 'pull-a', uid: CLUSTER_UID },
      audience: AUD, expiresAt: '2026-12-30T12:00:00.000Z', superAdmin: true, accessSetup: '{}' })
    expect(on).not.toContain('delete clusterrolebinding')
    expect(on).not.toContain('delete serviceaccount')
  })
})

describe('owner script audience probe', () => {
  it('reads only the aud claim (the default audience usually equals iss) and retries token creation', () => {
    const script = onboardingScript({ origin: 'https://console.example.test', code: 'okon_' + 'A'.repeat(43), cluster: { name: 'late', uid: CLUSTER_UID },
      audience: AUD, expiresAt: '2026-12-30T12:00:00.000Z', accessSetup: '{}' })
    const parse = script.split('\n').filter(line => /^(aud=|\[ -n "\$aud" \])/.test(line)).join('\n')
    const audOf = (claims: string) => execFileSync('sh', ['-c', `claims='${claims}'\n${parse}\nprintf '%s' "$aud"`], { encoding: 'utf8', timeout: 5000 })
    expect(audOf(`{"aud":["https://late.example"],"iss":"${AUD}"}`)).toBe('"https://late.example"')
    expect(audOf(`{"iss":"${AUD}","aud":["${AUD}","k3s"]}`)).toBe(`"${AUD}","k3s"`)
    expect(audOf(`{"aud":"${AUD}","iss":"x"}`)).toBe(`"${AUD}"`)
    expect(script).toContain('case "$aud" in')
    expect(script).toMatch(/until kubectl -n openkubes-system create token "\$1"/)
  })
})

describe('setup comparison: guards never narrowed (m8)', () => {
  const guards = renderAccessSetup().filter(object => object.kind.startsWith('ValidatingAdmission'))
  const policy = (name: string) => guards.find(object => object.kind === 'ValidatingAdmissionPolicy' && object.metadata.name === name)!
  const binding = guards.find(object => object.kind === 'ValidatingAdmissionPolicyBinding')!
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mutations of rendered Kubernetes objects
  type Loose = any
  const served = (object: Record<string, unknown>, change: (copy: Loose) => void) => { const copy = structuredClone(object); change(copy); return copy }
  it('tolerates API defaults (empty selectors, match policy)', () => {
    for (const object of guards) {
      const defaults = served(object, copy => {
        const key = copy.kind === 'ValidatingAdmissionPolicy' ? 'matchConstraints' : 'matchResources'
        copy.spec[key] = { ...(copy.spec[key] ?? {}), matchPolicy: 'Equivalent', namespaceSelector: copy.spec[key]?.namespaceSelector ?? {}, objectSelector: {} }
      })
      expect(narrowsGuard(object.kind, defaults, object)).toBe(false)
    }
  })
  it('detects an added selector, exclusion or match condition', () => {
    expect(narrowsGuard(binding.kind, served(binding, copy => { copy.spec.matchResources = { namespaceSelector: { matchLabels: { team: 'x' } } } }), binding)).toBe(true)
    expect(narrowsGuard(binding.kind, served(binding, copy => { copy.spec.matchResources = { objectSelector: { matchExpressions: [{ key: 'a', operator: 'Exists' }] } } }), binding)).toBe(true)
    const noConditions = policy('openkubes-access-no-token-secrets')
    expect(narrowsGuard(noConditions.kind, served(noConditions, copy => { copy.spec.matchConditions = [{ name: 'never', expression: 'false' }] }), noConditions)).toBe(true)
    const issuer = policy('openkubes-access-issuer-guard')
    expect(narrowsGuard(issuer.kind, served(issuer, copy => { copy.spec.matchConstraints.namespaceSelector.matchLabels = { x: 'y' } }), issuer)).toBe(true)
    expect(narrowsGuard(issuer.kind, served(issuer, copy => { copy.spec.matchConstraints.excludeResourceRules = [{ apiGroups: [''], apiVersions: ['*'], operations: ['*'], resources: ['secrets'] }] }), issuer)).toBe(true)
  })
})

describe('setup comparison', () => {
  it('tolerates server defaults, never a changed or missing rendered value', () => {
    expect(contains({ a: 1, b: { c: [1, 2], d: 'x' }, extra: true }, { a: 1, b: { c: [1, 2] } })).toBe(true)
    expect(contains({ a: 1, b: { c: [1, 2, 3] } }, { a: 1, b: { c: [1, 2] } })).toBe(false)
    expect(contains({ a: 2 }, { a: 1 })).toBe(false)
    expect(contains({}, { a: undefined })).toBe(true)
  })
})
