// @vitest-environment node
// ADR-046 amendment (GitOps optional), I2a: Console-owned access assignments over the real profile loader, with an
// in-memory store and a fake bounded writer that records every Kubernetes request.
import { randomUUID } from 'node:crypto'
import { beforeAll, describe, expect, it } from 'vitest'
import { certificateFixture, otherUid, profile, route } from '../kubeconfig/fixtures'
import { loadKubeconfigProfiles } from '../kubeconfig/profiles.mjs'
import { nativeAssignments } from '../security/assignments.mjs'
import { federatedEntries } from '../security/directory.mjs'
import { writerProfileOf } from '../nativeAccess/issuer.mjs'
import { ASSIGNMENT_ID, createAccessAssignments, MANAGED_BY, serviceAccountName } from './service.mjs'
import { AssignmentConflict } from './store.mjs'

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`
const LOCAL_DEV = id(500)
const FILE_DEV = id(501)
const ACTOR = { id: id(900), current: async () => true }
const clusterId = `cluster-${route.clusterName}`
const foreignRoute = { ...route, id: 'foreign-pull', clusterName: 'foreign-example', expectedClusterUid: otherUid, tenantId: 'tenant-b' }
const subjects = [
  { providerSubject: 'sub-own', identityId: 'own-id', displayName: 'Own', tenantIds: [route.tenantId], permissions: ['clusters.read'], assurance: ['Federated'] },
  { providerSubject: 'sub-foreign', identityId: 'foreign-id', displayName: 'Foreign', tenantIds: ['tenant-b'], permissions: ['clusters.read'], assurance: ['Federated'] },
]
const federated = federatedEntries(subjects, { providerId: 'kc', environmentId: route.environmentId })

let target: Record<string, unknown>
const nativeIssuer = (n: number, extra: Record<string, unknown> = {}) => ({ enabled: true, enrollmentId: id(n), serviceAccount: { name: 'console-issuer', uid: id(n + 1) },
  seedFile: '/run/secrets/issuer', accounts: [{ providerId: 'installation-local', subjectId: FILE_DEV, serviceAccount: { name: 'dev-file', uid: id(n + 2) }, namespace: 'demo' }], ...extra })
const writer = (n: number) => ({ serviceAccount: { name: 'console-writer', uid: id(n + 3) }, seedFile: '/run/secrets/writer', namespaces: ['demo'] })
const load = (entries: unknown[]) => loadKubeconfigProfiles('/mounted/profiles.json', new Map([[route.id, route], [foreignRoute.id, foreignRoute]]),
  async () => Buffer.from(JSON.stringify(entries)))

beforeAll(() => {
  const { oidcIssuer, oidcClientId, oidcIssuerCa, ...rest } = profile(certificateFixture(true).cert)
  void oidcIssuer; void oidcClientId; void oidcIssuerCa
  target = rest
})

// In-memory store with the SQL store's contract (scope filter, single live record, transition guards, audit).
function memoryStore({ environmentId = route.environmentId, tenantId = route.tenantId, localEnabled = [LOCAL_DEV, FILE_DEV] } = {}) {
  const rows = new Map<string, Record<string, unknown>>()
  const audit: { action: string, id: string, state: string, actorId: string }[] = []
  const scoped = (row?: Record<string, unknown>) => row && row.environment_id === environmentId && row.tenant_id === tenantId ? row : undefined
  return {
    rows, audit,
    localAccountEnabled: async (accountId: string) => localEnabled.includes(accountId),
    list: async () => [...rows.values()].filter(row => scoped(row)),
    get: async (key: string) => scoped(rows.get(key)),
    applied: async () => [...rows.values()].filter(row => scoped(row) && row.state === 'Applied'),
    start: async (record: Record<string, unknown>, { actorId, actorCurrent }: { actorId: string, actorCurrent: () => Promise<boolean> }) => {
      if (!await actorCurrent()) throw new AssignmentConflict('ACTOR_CHANGED')
      if ([...rows.values()].some(row => scoped(row) && row.cluster_id === record.cluster_id && row.method === record.method &&
        row.identity_id === record.identity_id && row.state !== 'Revoked')) throw new AssignmentConflict('ALREADY_ASSIGNED')
      const row = { ...record, environment_id: environmentId, tenant_id: tenantId, owner: 'console', state: 'Pending', target_status: {},
        created_by: actorId, created_at: new Date(), revoked_at: null, revision: 1, service_account_uid: null }
      rows.set(record.id as string, row)
      audit.push({ action: 'AssignmentStarted', id: record.id as string, state: 'Pending', actorId })
      return row
    },
    transition: async (key: string, { from, to, serviceAccountUid, targetStatus, actorId, action }: Record<string, never>) => {
      const row = scoped(rows.get(key))
      if (!row || !(from as string[]).includes(row.state as string)) return undefined
      Object.assign(row, { state: to, service_account_uid: row.service_account_uid ?? serviceAccountUid ?? null, target_status: targetStatus,
        revoked_at: to === 'Revoked' ? new Date() : null, revision: (row.revision as number) + 1 })
      audit.push({ action, id: key, state: to, actorId })
      return row
    },
    revocationFailed: async (key: string, { targetStatus, actorId }: Record<string, never>) => {
      const row = scoped(rows.get(key))
      if (!row) return undefined
      Object.assign(row, { target_status: targetStatus, revision: (row.revision as number) + 1 })
      audit.push({ action: 'RevocationFailed', id: key, state: row.state as string, actorId })
      return row
    },
  }
}

type Call = { method: string, path: string, body?: { metadata: { name: string } } & Record<string, unknown> }
// A fake Kubernetes API as the writer sees it: ServiceAccounts in openkubes-access, RoleBindings in namespaces.
function fakeWriter({ ready = true } = {}) {
  const objects = new Map<string, string>()
  const calls: Call[] = []
  const behaviour: { refuseRoleBinding?: boolean, keepOnDelete?: boolean, failDelete?: boolean } = {}
  return {
    calls, objects, behaviour,
    ready: () => ready,
    call: async (request: Call) => {
      calls.push(request)
      if (request.method === 'POST') {
        if (request.path.endsWith('/rolebindings') && behaviour.refuseRoleBinding) return { status: 403, json: { kind: 'Status', reason: 'Forbidden' } }
        const key = `${request.path}/${request.body?.metadata.name}`
        const uid = randomUUID()
        objects.set(key, uid)
        return { status: 201, json: { metadata: { name: request.body?.metadata.name, uid } } }
      }
      if (request.method === 'DELETE') {
        if (behaviour.failDelete) throw new Error('timeout')
        const key = request.path
        if (!objects.has(key)) return { status: 404, json: { kind: 'Status', reason: 'NotFound' } }
        if (!behaviour.keepOnDelete) objects.delete(key)
        return { status: 200, json: {} }
      }
      return { status: 405 }
    },
  }
}

async function setup({ withWriter = true, writerReady = true, store = memoryStore() } = {}) {
  const profiles = await load([
    { ...target, nativeIssuer: nativeIssuer(1, withWriter ? { writer: writer(1) } : {}) },
    { ...target, routeId: foreignRoute.id, clusterUid: otherUid, nativeIssuer: nativeIssuer(10, { writer: writer(10) }) },
  ])
  const fake = fakeWriter({ ready: writerReady })
  const writers = { get: (cluster: string) => (cluster === clusterId && withWriter ? fake : undefined) }
  const access = createAccessAssignments({ store, profiles, writers, fileEntries: nativeAssignments(profiles, federated),
    federated: () => federated, environmentId: route.environmentId, tenantId: route.tenantId })
  return { access, store, fake, profiles }
}
const viewer = (overrides: Record<string, unknown> = {}) => ({ method: 'Local', identityId: LOCAL_DEV, clusterId, namespace: 'demo', preset: 'Viewer', ...overrides })
const code = (promise: Promise<unknown>) => promise.then(() => 'OK', (error: { status: number, code: string }) => `${error.status} ${error.code}`)

describe('native profile writer (optional, bounded)', () => {
  it('parses an optional writer with its own identity, seed and allowed namespaces', async () => {
    const profiles = await load([{ ...target, nativeIssuer: nativeIssuer(1, { writer: writer(1) }) }])
    const native = profiles.get(route.id)!.nativeIssuer
    expect(native.writer).toEqual({ serviceAccount: { name: 'console-writer', uid: id(4) }, seedFile: '/run/secrets/writer', namespaces: ['demo'] })
    // The writer reuses the issuer's custody and renewal code with its own ServiceAccount and seed.
    const writerProfile = writerProfileOf(profiles.get(route.id))
    expect(writerProfile.nativeIssuer.serviceAccount).toEqual(native.writer.serviceAccount)
    expect(writerProfile.nativeIssuer.seedFile).toBe('/run/secrets/writer')
    expect((await load([{ ...target, nativeIssuer: nativeIssuer(1) }])).get(route.id)!.nativeIssuer.writer).toBeUndefined()
  })

  it('rejects a writer that reuses the issuer or a Developer identity, the issuer seed, or has no bounded namespaces', async () => {
    const invalid = [
      { ...writer(1), serviceAccount: { name: 'console-issuer', uid: id(9) } },
      { ...writer(1), serviceAccount: { name: 'console-writer', uid: id(2) } },
      { ...writer(1), serviceAccount: { name: 'console-writer', uid: id(3) } },
      { ...writer(1), seedFile: '/run/secrets/issuer' },
      { ...writer(1), seedFile: 'relative' },
      { ...writer(1), namespaces: [] },
      { ...writer(1), namespaces: ['Demo'] },
      { ...writer(1), namespaces: ['demo', 'demo'] },
      { ...writer(1), extra: true },
      { serviceAccount: writer(1).serviceAccount, seedFile: '/run/secrets/writer' },
    ]
    for (const value of invalid) await expect(load([{ ...target, nativeIssuer: nativeIssuer(1, { writer: value }) }])).rejects.toThrow(/Invalid/)
  })
})

describe('direct access assignment (Console owner)', () => {
  it('creates a labelled ServiceAccount and a Viewer RoleBinding, then records Applied with the observed UID', async () => {
    const { access, store, fake } = await setup()
    const { assignment, applied } = await access.create(ACTOR, viewer(), 'corr-1')
    expect(applied).toBe(true)
    const name = serviceAccountName(assignment.id)
    expect(name).toMatch(/^ok-dev-[a-f0-9]{12}$/)
    expect(fake.calls.map(call => `${call.method} ${call.path}`)).toEqual([
      'POST /api/v1/namespaces/openkubes-access/serviceaccounts',
      'POST /apis/rbac.authorization.k8s.io/v1/namespaces/demo/rolebindings',
    ])
    const [sa, rb] = fake.calls
    expect(sa.body).toEqual({ apiVersion: 'v1', kind: 'ServiceAccount', automountServiceAccountToken: false,
      metadata: { name, namespace: 'openkubes-access', labels: { [MANAGED_BY]: 'console', [ASSIGNMENT_ID]: assignment.id } } })
    expect(rb.body).toEqual({ apiVersion: 'rbac.authorization.k8s.io/v1', kind: 'RoleBinding',
      metadata: { name, namespace: 'demo', labels: { [MANAGED_BY]: 'console', [ASSIGNMENT_ID]: assignment.id } },
      roleRef: { apiGroup: 'rbac.authorization.k8s.io', kind: 'ClusterRole', name: 'openkubes-viewer' },
      subjects: [{ kind: 'ServiceAccount', name, namespace: 'openkubes-access' }] })
    expect(assignment).toMatchObject({ state: 'Applied', owner: 'console', clusterName: route.clusterName, namespace: 'demo', preset: 'Viewer',
      method: 'Local', identityId: LOCAL_DEV, createdBy: ACTOR.id, targetStatus: { serviceAccount: 'Created', roleBinding: 'Created' } })
    expect(store.audit.map(entry => entry.action)).toEqual(['AssignmentStarted', 'AssignmentApplied'])
    // A second live record for the same identity and cluster is refused.
    expect(await code(access.create(ACTOR, viewer(), 'corr-2'))).toBe('409 ALREADY_ASSIGNED')
  })

  it('feeds R1 and native kubeconfig issuance exactly like a file account, and revoked records disappear immediately', async () => {
    const { access, fake } = await setup()
    const { assignment } = await access.create(ACTOR, viewer(), 'corr')
    const saUid = [...fake.objects.entries()].find(([key]) => key.includes('/serviceaccounts/'))![1]
    expect(await access.entries()).toEqual([{ method: 'Local', identityId: LOCAL_DEV, clusterId, namespace: 'demo',
      principal: { kind: 'ServiceAccount', name: assignment.serviceAccount, uid: saUid }, environmentId: route.environmentId, tenantId: route.tenantId, owner: 'console' }])
    const subject = { id: LOCAL_DEV, method: 'Local', providerId: 'installation-local', subjectId: LOCAL_DEV }
    expect(await access.mapping(clusterId, subject)).toMatchObject({ serviceAccount: { name: assignment.serviceAccount, uid: saUid }, namespace: 'demo' })
    expect(await access.mapping('cluster-foreign-example', subject)).toBeUndefined()
    expect(await access.mapping(clusterId, { ...subject, method: 'OIDC' })).toBeUndefined()

    const revoked = await access.revoke(ACTOR, assignment.id, 'corr-r')
    expect(revoked).toMatchObject({ revoked: true, assignment: { state: 'Revoked', targetStatus: { roleBinding: 'Absent', serviceAccount: 'Absent' } } })
    // RoleBinding first, then the ServiceAccount; each DELETE repeated until NotFound is observed.
    expect(fake.calls.slice(2).map(call => `${call.method} ${call.path.split('/').slice(-2).join('/')}`)).toEqual([
      `DELETE rolebindings/${assignment.serviceAccount}`, `DELETE rolebindings/${assignment.serviceAccount}`,
      `DELETE serviceaccounts/${assignment.serviceAccount}`, `DELETE serviceaccounts/${assignment.serviceAccount}`])
    expect(fake.calls.at(-1)?.body).toEqual({ apiVersion: 'v1', kind: 'DeleteOptions', preconditions: { uid: saUid } })
    expect(await access.entries()).toEqual([])
    expect(await access.mapping(clusterId, subject)).toBeUndefined()
    expect(await code(access.revoke(ACTOR, assignment.id, 'again'))).toBe('404 NOT_FOUND')
  })

  // One product, one security model: the bounded writer serves a cluster registered through the Outbound connector the
  // same way. Its native profile names the Outbound cluster; the issuance binding to the enrollment is in the native fence.
  it('assigns through the writer of an Outbound-registered cluster and feeds its native mapping', async () => {
    const outboundId = 'cluster-kind-okqa-native'
    const profiles = await loadKubeconfigProfiles('/mounted/profiles.json', new Map([[route.id, route]]),
      async () => Buffer.from(JSON.stringify([{ ...target, routeId: 'kind-okqa-native', clusterUid: otherUid,
        nativeIssuer: nativeIssuer(20, { writer: writer(20) }) }])),
      { outbound: { environmentId: route.environmentId, tenantId: route.tenantId } })
    expect(profiles.get('kind-okqa-native')!.nativeIssuer).toMatchObject({ clusterId: outboundId, outbound: true })
    const fake = fakeWriter()
    const writers = { get: (cluster: string) => (cluster === outboundId ? fake : undefined) }
    const access = createAccessAssignments({ store: memoryStore(), profiles, writers, fileEntries: nativeAssignments(profiles, federated),
      federated: () => federated, environmentId: route.environmentId, tenantId: route.tenantId })
    expect(access.clusters()).toEqual([expect.objectContaining({ clusterId: outboundId, clusterName: 'kind-okqa-native', writer: 'Ready' })])
    const { assignment, applied } = await access.create(ACTOR, viewer({ clusterId: outboundId }), 'corr-outbound')
    expect([applied, assignment.state, assignment.clusterName]).toEqual([true, 'Applied', 'kind-okqa-native'])
    expect(fake.calls.map(call => `${call.method} ${call.path}`)).toEqual([
      'POST /api/v1/namespaces/openkubes-access/serviceaccounts',
      'POST /apis/rbac.authorization.k8s.io/v1/namespaces/demo/rolebindings',
    ])
    const subject = { id: LOCAL_DEV, method: 'Local', providerId: 'installation-local', subjectId: LOCAL_DEV }
    expect(await access.mapping(outboundId, subject)).toMatchObject({ serviceAccount: { name: assignment.serviceAccount }, namespace: 'demo' })
  })

  it('assigns an in-scope federated identity by its Console identity ID and never one of another tenant', async () => {
    const { access } = await setup()
    const { assignment } = await access.create(ACTOR, viewer({ method: 'OIDC', identityId: 'own-id' }), 'corr')
    expect(assignment).toMatchObject({ method: 'OIDC', identityId: 'own-id', state: 'Applied' })
    // OK-163: the raw IdP subject is never stored, shown or used for the decision.
    expect(JSON.stringify(assignment)).not.toContain('sub-own')
    expect(await code(access.create(ACTOR, viewer({ method: 'OIDC', identityId: 'foreign-id' }), 'corr'))).toBe('400 UNKNOWN_IDENTITY')
    expect(await code(access.create(ACTOR, viewer({ method: 'OIDC', identityId: 'sub-own' }), 'corr'))).toBe('400 UNKNOWN_IDENTITY')
  })

  it('validates every input and refuses unknown clusters, identities, namespaces and presets', async () => {
    const { access, fake } = await setup()
    const cases: [Record<string, unknown>, string][] = [
      [viewer({ namespace: 'Demo' }), '400 INVALID'],
      [viewer({ namespace: 'demo/../kube-system' }), '400 INVALID'],
      [viewer({ namespace: 'kube-system' }), '400 NAMESPACE_NOT_ALLOWED'],
      [viewer({ preset: 'Admin' }), '400 INVALID'],
      [viewer({ preset: 'Editor' }), '400 INVALID'],
      [viewer({ method: 'BreakGlass' }), '400 INVALID'],
      [viewer({ identityId: '' }), '400 INVALID'],
      [viewer({ identityId: id(777) }), '400 UNKNOWN_IDENTITY'],
      [viewer({ clusterId: 'cluster-unknown' }), '404 UNKNOWN_CLUSTER'],
      [{ ...viewer(), owner: 'gitops' }, '400 INVALID'],
    ]
    for (const [input, expected] of cases) expect({ input, result: await code(access.create(ACTOR, input, 'c')) }).toEqual({ input, result: expected })
    expect(fake.calls).toEqual([])
  })

  it('refuses a direct record for an identity and cluster the file mapping owns (409, declarative wins)', async () => {
    const { access, fake, store } = await setup()
    expect(await code(access.create(ACTOR, viewer({ identityId: FILE_DEV }), 'c'))).toBe('409 FILE_OWNED')
    expect(fake.calls).toEqual([])
    expect(store.rows.size).toBe(0)
  })

  it('keeps direct management read-only without a configured or ready writer; listing still works', async () => {
    const none = await setup({ withWriter: false })
    expect(await code(none.access.create(ACTOR, viewer(), 'c'))).toBe('409 WRITER_NOT_CONFIGURED')
    expect((await none.access.list()).clusters.find((item: { clusterId: string }) => item.clusterId === clusterId)).toMatchObject({ writer: 'NotConfigured', namespaces: [] })
    const unready = await setup({ writerReady: false })
    expect(await code(unready.access.create(ACTOR, viewer(), 'c'))).toBe('503 WRITER_NOT_READY')
    expect((await unready.access.list()).clusters.find((item: { clusterId: string }) => item.clusterId === clusterId)).toMatchObject({ writer: 'NotReady', namespaces: ['demo'] })
    expect(unready.fake.calls).toEqual([])
  })

  it('records Failed with per-target status and leaves nothing behind when a write is refused', async () => {
    const { access, fake, store } = await setup()
    fake.behaviour.refuseRoleBinding = true
    const { assignment, applied } = await access.create(ACTOR, viewer(), 'c')
    expect(applied).toBe(false)
    expect(assignment).toMatchObject({ state: 'Failed', targetStatus: { serviceAccount: 'Absent', roleBinding: 'Refused' } })
    expect(fake.objects.size).toBe(0)
    expect(await access.entries()).toEqual([])
    expect(store.audit.map(entry => entry.action)).toEqual(['AssignmentStarted', 'AssignmentFailed'])
    // A Failed record blocks a duplicate until it is revoked; revoke then confirms absence.
    expect(await code(access.create(ACTOR, viewer(), 'c'))).toBe('409 ALREADY_ASSIGNED')
    expect((await access.revoke(ACTOR, assignment.id, 'r')).assignment.state).toBe('Revoked')
  })

  it('reports revocation only when observed: an unconfirmed deletion keeps the record and is audited', async () => {
    const { access, fake, store } = await setup()
    const { assignment } = await access.create(ACTOR, viewer(), 'c')
    fake.behaviour.keepOnDelete = true
    const stuck = await access.revoke(ACTOR, assignment.id, 'r1')
    expect(stuck).toMatchObject({ revoked: false, assignment: { state: 'Applied', targetStatus: { roleBinding: 'Present', serviceAccount: 'Present' } } })
    fake.behaviour.keepOnDelete = false
    fake.behaviour.failDelete = true
    expect((await access.revoke(ACTOR, assignment.id, 'r2')).assignment.targetStatus).toEqual({ roleBinding: 'Unknown', serviceAccount: 'Unknown' })
    fake.behaviour.failDelete = false
    expect((await access.revoke(ACTOR, assignment.id, 'r3')).revoked).toBe(true)
    expect(store.audit.map(entry => entry.action)).toEqual(['AssignmentStarted', 'AssignmentApplied', 'RevocationFailed', 'RevocationFailed', 'AssignmentRevoked'])
  })

  it('refuses a journal when the actor changed meanwhile, before any Kubernetes write', async () => {
    const { access, fake } = await setup()
    expect(await code(access.create({ id: ACTOR.id, current: async () => false }, viewer(), 'c'))).toBe('403 ACTOR_CHANGED')
    expect(fake.calls).toEqual([])
  })

  it('ignores records of another scope and a record the file mapping later owns (file wins)', async () => {
    const store = memoryStore()
    const { access } = await setup({ store })
    const { assignment } = await access.create(ACTOR, viewer(), 'c')
    store.rows.set('foreign', { ...store.rows.get(assignment.id), id: 'foreign', tenant_id: 'tenant-b' })
    expect((await access.entries()).length).toBe(1)
    expect((await access.list()).assignments.map((item: { id: string }) => item.id)).toEqual([assignment.id])
    // The file now maps the same identity on the same cluster: the Console record stops being effective.
    store.rows.get(assignment.id)!.identity_id = FILE_DEV
    expect(await access.entries()).toEqual([])
  })

  it('fails closed when the store is unavailable', async () => {
    const store = { ...memoryStore(), applied: async () => { throw new Error('down') } }
    const { access } = await setup({ store })
    expect(await access.entries()).toEqual([])
    expect(await access.mapping(clusterId, { id: LOCAL_DEV, method: 'Local' })).toBeUndefined()
  })
})
