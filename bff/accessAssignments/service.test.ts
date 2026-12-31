// @vitest-environment node
// ADR-046 amendment (final access model; GitOps optional I2a): Console-owned access assignments over the real profile
// loader, with an in-memory store and a fake bounded writer (a small Kubernetes API) that records every request.
import { randomUUID } from 'node:crypto'
import { beforeAll, describe, expect, it, vi } from 'vitest'
import { certificateFixture, otherUid, profile, route } from '../kubeconfig/fixtures'
import { loadKubeconfigProfiles } from '../kubeconfig/profiles.mjs'
import { nativeAssignments } from '../security/assignments.mjs'
import { federatedEntries } from '../security/directory.mjs'
import { writerProfileOf } from '../nativeAccess/issuer.mjs'
import { CLUSTER_VIEWER_RULES, renderAccessSetup } from './accessSetup.mjs'
import { ASSIGNMENT_ID, createAccessAssignments, MANAGED_BY, PENDING_STALE_MS, serviceAccountGrantNamespaces, SERVICE_ACCOUNT_LABEL, serviceAccountName } from './service.mjs'
import { AssignmentConflict } from './store.mjs'

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`
const LOCAL_DEV = id(500)
const FILE_DEV = id(501)
const OTHER_DEV = id(502)
const ACTOR = { id: id(900), current: async () => true }
const clusterId = `cluster-${route.clusterName}`
const foreignRoute = { ...route, id: 'foreign-pull', clusterName: 'foreign-example', expectedClusterUid: otherUid, tenantId: 'tenant-b' }
const subjects = [
  { providerSubject: 'sub-own', identityId: 'own-id', displayName: 'Own', tenantIds: [route.tenantId], permissions: ['clusters.read'], assurance: ['Federated'] },
  { providerSubject: 'sub-foreign', identityId: 'foreign-id', displayName: 'Foreign', tenantIds: ['tenant-b'], permissions: ['clusters.read'], assurance: ['Federated'] },
]
const federated = federatedEntries(subjects, { providerId: 'kc', environmentId: route.environmentId })
const RB = '/apis/rbac.authorization.k8s.io/v1'

let target: Record<string, unknown>
const nativeIssuer = (n: number, extra: Record<string, unknown> = {}) => ({ enabled: true, enrollmentId: id(n), serviceAccount: { name: 'console-issuer', uid: id(n + 1) },
  seedFile: '/run/secrets/issuer', accounts: [{ providerId: 'installation-local', subjectId: FILE_DEV, serviceAccount: { name: 'ok-dev-file', uid: id(n + 2) }, namespace: 'demo' }], ...extra })
const writer = (n: number) => ({ serviceAccount: { name: 'console-writer', uid: id(n + 3) }, seedFile: '/run/secrets/writer' })
const load = (entries: unknown[]) => loadKubeconfigProfiles('/mounted/profiles.json', new Map([[route.id, route], [foreignRoute.id, foreignRoute]]),
  async () => Buffer.from(JSON.stringify(entries)))

beforeAll(() => {
  const { oidcIssuer, oidcClientId, oidcIssuerCa, ...rest } = profile(certificateFixture(true).cert)
  void oidcIssuer; void oidcClientId; void oidcIssuerCa
  target = rest
})

type Row = Record<string, unknown>
// In-memory store with the SQL store's contract (scope filter, live uniqueness per scope, transition guards, audit).
function memoryStore({ environmentId = route.environmentId, tenantId = route.tenantId, localEnabled = [LOCAL_DEV, FILE_DEV, OTHER_DEV] } = {}) {
  const rows = new Map<string, Row>()
  const audit: { action: string, id: string, state: string, actorId: string }[] = []
  const credentialsRetired: string[] = []
  const scoped = (row?: Row) => row && row.environment_id === environmentId && row.tenant_id === tenantId ? row : undefined
  const copy = (row?: Row) => row && structuredClone(row)
  // The SQL store queues a ServiceAccount's credentials idempotently (only Starting/Issued ones change).
  const retire = (uid: unknown) => { if (uid && !credentialsRetired.includes(uid as string)) credentialsRetired.push(uid as string) }
  return {
    rows, audit, credentialsRetired,
    localAccountEnabled: async (accountId: string) => localEnabled.includes(accountId),
    list: async () => [...rows.values()].filter(row => scoped(row)).map(copy),
    get: async (key: string) => copy(scoped(rows.get(key))),
    applied: async () => [...rows.values()].filter(row => scoped(row) && row.state === 'Applied').map(copy),
    live: async ({ clusterId: cluster, method, identityId }: Record<string, string>) => [...rows.values()].filter(row => scoped(row) &&
      row.cluster_id === cluster && row.method === method && row.identity_id === identityId && row.state !== 'Revoked').map(copy),
    start: async (records: Row[], { actorId, actorCurrent }: { actorId: string, actorCurrent: () => Promise<boolean> }) => {
      if (!await actorCurrent()) throw new AssignmentConflict('ACTOR_CHANGED')
      const [first] = records
      const taken = new Set([...rows.values()].filter(row => scoped(row) && row.cluster_id === first.cluster_id && row.method === first.method &&
        row.identity_id === first.identity_id && row.state !== 'Revoked').map(row => row.namespace ?? '*'))
      if (records.some(record => taken.has(record.namespace ?? '*'))) throw new AssignmentConflict('ALREADY_ASSIGNED')
      // As the SQL store (B1): another subject among the identity's live records refuses; records without one are adopted.
      const want = first.method === 'OIDC' ? (first as Row & { subject?: Record<string, string> }).subject : undefined
      const mine = [...rows.values()].filter(row => scoped(row) && row.cluster_id === first.cluster_id && row.method === first.method &&
        row.identity_id === first.identity_id && row.state !== 'Revoked')
      if (mine.some(row => row.subject_id && (!want || row.provider_id !== want.providerId || row.issuer !== want.issuer || row.subject_id !== want.subjectId))) {
        throw new AssignmentConflict('IDENTITY_REASSIGNED')
      }
      if (want) for (const row of mine.filter(item => !item.subject_id)) {
        Object.assign(row, { provider_id: want.providerId, issuer: want.issuer, subject_id: want.subjectId, revision: (row.revision as number) + 1 })
        audit.push({ action: 'AssignmentReconciled', id: row.id as string, state: row.state as string, actorId })
      }
      return records.map(record => {
        const { subject, ...fields } = record as Row & { subject?: { providerId: string, issuer: string, subjectId: string } }
        const row = { ...fields, environment_id: environmentId, tenant_id: tenantId, owner: 'console', state: 'Pending', target_status: {},
          created_by: actorId, created_at: new Date(), revoked_at: null, revision: 1, service_account_uid: null,
          provider_id: subject?.providerId ?? null, issuer: subject?.issuer ?? null, subject_id: subject?.subjectId ?? null,
          revocation_requested_at: null, revocation_requested_by: null }
        rows.set(record.id as string, row)
        audit.push({ action: 'AssignmentStarted', id: record.id as string, state: 'Pending', actorId })
        return copy(row)
      })
    },
    transition: async (key: string, { from, to, serviceAccountUid, targetStatus, actorId, action, clusterUid, serviceAccountDeleted = true }: Record<string, never>) => {
      const row = scoped(rows.get(key))
      if (!row || !(from as string[]).includes(row.state as string)) return undefined
      Object.assign(row, { state: to, service_account_uid: row.service_account_uid ?? serviceAccountUid ?? null, target_status: targetStatus,
        revoked_at: to === 'Revoked' ? new Date() : null, revision: (row.revision as number) + 1 })
      audit.push({ action, id: key, state: to, actorId })
      if ((to === 'Revoked' || (to === 'Failed' && clusterUid)) && serviceAccountDeleted) retire(row.service_account_uid)
      return copy(row)
    },
    liveBySubject: async ({ clusterId: cluster, providerId, issuer, subjectId }: Record<string, string>) => [...rows.values()].filter(row => scoped(row) &&
      row.cluster_id === cluster && row.method === 'OIDC' && row.provider_id === providerId && row.issuer === issuer && row.subject_id === subjectId &&
      row.state !== 'Revoked').map(copy),
    requestRevocation: async (key: string, { from = ['Pending', 'Applied', 'Failed'], actorId, serviceAccountDeleted = true }: { from?: string[], actorId: string, serviceAccountDeleted?: boolean }) => {
      const row = scoped(rows.get(key))
      if (!row || !from.includes(row.state as string)) return undefined
      Object.assign(row, { state: 'Revoking', revocation_requested_at: new Date(), revocation_requested_by: actorId, revision: (row.revision as number) + 1 })
      audit.push({ action: 'RevocationRequested', id: key, state: 'Revoking', actorId })
      if (serviceAccountDeleted) retire(row.service_account_uid)
      return copy(row)
    },
    reconciled: async (key: string, { targetStatus, actorId }: Record<string, never>) => {
      const row = scoped(rows.get(key))
      if (!row || row.state !== 'Applied' || JSON.stringify(row.target_status) === JSON.stringify(targetStatus)) return undefined
      Object.assign(row, { target_status: targetStatus, revision: (row.revision as number) + 1 })
      audit.push({ action: 'AssignmentReconciled', id: key, state: 'Applied', actorId })
      return copy(row)
    },
    forCluster: async (cluster: string) => [...rows.values()].filter(row => scoped(row) && row.cluster_id === cluster).map(copy),
    swept: async (key: string, { serviceAccountUid, actorId }: { serviceAccountUid?: string | null, actorId: string }) => {
      const row = scoped(rows.get(key))
      if (!row) return undefined
      audit.push({ action: 'AssignmentReconciled', id: key, state: row.state as string, actorId })
      if (serviceAccountUid) credentialsRetired.push(serviceAccountUid)
      return copy(row)
    },
    revocationFailed: async (key: string, { targetStatus, actorId }: Record<string, never>) => {
      const row = scoped(rows.get(key))
      if (!row) return undefined
      Object.assign(row, { target_status: targetStatus, revision: (row.revision as number) + 1 })
      audit.push({ action: 'RevocationFailed', id: key, state: row.state as string, actorId })
      return copy(row)
    },
  }
}

type Call = { method: string, path: string, body?: { metadata: { name: string } } & Record<string, unknown> }
type Namespace = { labels?: Record<string, string>, terminating?: boolean, uid?: string }
// A fake Kubernetes API as the writer sees it: namespaces and bindings to list, ServiceAccounts in openkubes-access,
// RoleBindings in namespaces. It does not apply the admission guard: the service must never even try a protected write.
// UAM-3b: `clusterViewer` is the cluster's access setup: 'absent' (before UAM-3b; the default, as every 1.4 cluster),
// 'ready' (the rendered cluster viewer) or 'changed' (altered by someone else).
// `guard`: the writer guard and its binding as rendered (the default), missing, or narrowed by someone else.
function fakeWriter({ ready = true, clusterViewer = 'absent' as 'absent' | 'ready' | 'changed' | 'forbidden' | 'error', protectedNamespaces = undefined as string[] | undefined } = {}) {
  const guardObjects = new Map(renderAccessSetup(protectedNamespaces ? { protectedNamespaces } : {}).filter(object => object.metadata.name === 'openkubes-access-writer-guard')
    .map(object => [`/apis/admissionregistration.k8s.io/v1/${object.kind === 'ValidatingAdmissionPolicy' ? 'validatingadmissionpolicies' : 'validatingadmissionpolicybindings'}/${object.metadata.name}`, object]))
  const objects = new Map<string, { uid: string, body: Call['body'] }>()
  const calls: Call[] = []
  const namespaces = new Map<string, Namespace>([
    ['default', {}], ['demo', { labels: { 'pod-security.kubernetes.io/enforce': 'restricted' } }],
    ['team-a', { labels: { 'pod-security.kubernetes.io/enforce': 'restricted' } }], ['legacy', {}],
    ['kube-system', {}], ['openkubes-system', {}], ['argocd', {}],
  ])
  const clusterBindings: unknown[] = [{ metadata: { name: 'discovery' }, subjects: [{ kind: 'Group', name: 'system:serviceaccounts' }] }]
  const externalBindings: unknown[] = []
  const behaviour: { refuseRoleBinding?: boolean, keepOnDelete?: boolean, failDelete?: boolean, forbidBindingsList?: boolean, forbidServiceAccountList?: boolean,
    unavailable?: boolean, forbidNamespacesList?: boolean, clusterViewer: string, refuseClusterBinding?: boolean, guard?: 'missing' | 'narrowed' } = { clusterViewer }
  return {
    calls, objects, behaviour, namespaces, clusterBindings, externalBindings,
    ready: () => ready && !behaviour.unavailable,
    writes: () => calls.filter(call => call.method !== 'GET'),
    call: async (request: Call) => {
      calls.push(request)
      const path = request.path.split('?')[0]
      if (request.method === 'GET') {
        if (path === '/api/v1/namespaces' && behaviour.forbidNamespacesList) return { status: 403, json: { kind: 'Status' } }
        if (path === '/api/v1/namespaces') return { status: 200, json: { items: [...namespaces].map(([name, value]) => ({ metadata: { name, uid: value.uid ?? `uid-${name}`, labels: value.labels ?? {},
          ...(value.terminating ? { deletionTimestamp: '2026-12-26T00:00:00Z' } : {}) }, status: { phase: value.terminating ? 'Terminating' : 'Active' } })), metadata: {} } }
        if (path === `${RB}/rolebindings`) {
          if (behaviour.forbidBindingsList) return { status: 403, json: { kind: 'Status' } }
          return { status: 200, json: { items: [...externalBindings, ...[...objects].filter(([key]) => key.includes('/rolebindings/'))
            .map(([, value]) => ({ ...value.body, metadata: { ...value.body?.metadata, uid: value.uid } }))], metadata: {} } }
        }
        if (path === '/api/v1/namespaces/openkubes-access/serviceaccounts') {
          if (behaviour.forbidServiceAccountList) return { status: 403, json: { kind: 'Status' } }
          return { status: 200, json: { items: [...objects].filter(([key]) => key.startsWith("/api/v1/namespaces/openkubes-access/serviceaccounts/"))
            .map(([, value]) => ({ ...value.body, metadata: { ...value.body?.metadata, uid: value.uid } })), metadata: {} } }
        }
        if (path === `${RB}/clusterrolebindings`) return { status: 200, json: { items: [...clusterBindings, ...[...objects].filter(([key]) => key.startsWith(`${RB}/clusterrolebindings/`))
          .map(([, value]) => ({ ...value.body, metadata: { ...value.body?.metadata, uid: value.uid } }))], metadata: {} } }
        if (path === `${RB}/clusterroles/openkubes-access-cluster-viewer`) {
          if (behaviour.clusterViewer === 'error') throw new Error('timeout')
          if (behaviour.clusterViewer === 'forbidden') return { status: 403, json: { kind: 'Status' } }
          if (behaviour.clusterViewer === 'absent') return { status: 404, json: { kind: 'Status' } }
          const rules = structuredClone(CLUSTER_VIEWER_RULES) as { resources: string[] }[]
          if (behaviour.clusterViewer === 'changed') rules[0].resources.push('secrets')
          return { status: 200, json: { metadata: { name: 'openkubes-access-cluster-viewer', uid: 'uid-cv' }, rules } }
        }
        if (guardObjects.has(path)) {
          if (behaviour.guard === 'missing') return { status: 404, json: { kind: 'Status' } }
          const object = structuredClone(guardObjects.get(path)) as { kind: string, spec: Record<string, unknown> }
          if (behaviour.guard === 'narrowed' && object.kind === 'ValidatingAdmissionPolicyBinding') object.spec.matchResources = { excludeResourceRules: [{ resources: ['clusterrolebindings'] }] }
          return { status: 200, json: { ...object, spec: { ...object.spec, matchPolicy: 'Equivalent' } } }
        }
        return { status: 404 }
      }
      if (request.method === 'POST') {
        if (path.endsWith('/rolebindings') && behaviour.refuseRoleBinding) return { status: 403, json: { kind: 'Status', reason: 'Forbidden' } }
        if (path === `${RB}/clusterrolebindings` && (behaviour.refuseClusterBinding || behaviour.clusterViewer !== 'ready')) return { status: 403, json: { kind: 'Status', reason: 'Forbidden' } }
        const key = `${path}/${request.body?.metadata.name}`
        if (objects.has(key)) return { status: 409, json: { kind: 'Status', reason: 'AlreadyExists' } }
        const uid = randomUUID()
        objects.set(key, { uid, body: request.body })
        return { status: 201, json: { metadata: { name: request.body?.metadata.name, uid } } }
      }
      if (request.method === 'DELETE') {
        if (behaviour.failDelete) throw new Error('timeout')
        if (!objects.has(path)) return { status: 404, json: { kind: 'Status', reason: 'NotFound' } }
        if (!behaviour.keepOnDelete) objects.delete(path)
        return { status: 200, json: {} }
      }
      return { status: 405 }
    },
  }
}

async function setup({ withWriter = true, writerReady = true, store = memoryStore(), superAdmin = false, onWithdrawn = (() => {}) as (cluster: string, serviceAccount: string) => void,
  now = Date.now, clusterViewer = 'absent' as 'absent' | 'ready' | 'changed' | 'forbidden' | 'error', protectedNamespaces = undefined as string[] | undefined } = {}) {
  const profiles = await load([
    { ...target, nativeIssuer: nativeIssuer(1, { ...(withWriter ? { writer: writer(1) } : {}),
      ...(superAdmin ? { superAdmin: { serviceAccount: { name: 'ok-super-admin', uid: id(60) } } } : {}) }) },
    { ...target, routeId: foreignRoute.id, clusterUid: otherUid, nativeIssuer: nativeIssuer(10, { writer: writer(10) }) },
  ])
  const fake = fakeWriter({ ready: writerReady, clusterViewer, protectedNamespaces })
  const writers = { get: (cluster: string) => (cluster === clusterId && withWriter ? fake : undefined) }
  const access = createAccessAssignments({ store, profiles, writers, fileEntries: nativeAssignments(profiles, federated),
    federated: () => federated, environmentId: route.environmentId, tenantId: route.tenantId, onWithdrawn, now, ...(protectedNamespaces ? { protectedNamespaces } : {}) })
  return { access, store, fake, profiles }
}
const assign = (overrides: Record<string, unknown> = {}) => ({ method: 'Local', identityId: LOCAL_DEV, clusterId, namespaces: ['demo'], level: 'Viewer', ...overrides })
const code = (promise: Promise<unknown>) => promise.then(() => 'OK', (error: { status: number, code: string }) => `${error.status} ${error.code}`)
const subject = { id: LOCAL_DEV, method: 'Local', providerId: 'installation-local', subjectId: LOCAL_DEV }
const bindings = (fake: ReturnType<typeof fakeWriter>) => [...fake.objects.keys()].filter(key => key.includes('/rolebindings/')).map(key => key.split('/').slice(-3).join('/')).sort()
const saKey = (name: string) => `/api/v1/namespaces/openkubes-access/serviceaccounts/${name}`
type View = { id: string, scope: string, namespace: string | null, level: string, state: string, serviceAccount: string,
  namespaces: { name: string, status: string, reason?: string }[] }

describe('native profile writer and owner-authorized Super Admin mapping', () => {
  it('parses an optional writer with its own identity and seed; the old namespaces list is accepted and no longer narrows', async () => {
    const profiles = await load([{ ...target, nativeIssuer: nativeIssuer(1, { writer: { ...writer(1), namespaces: ['demo'] } }) }])
    const native = profiles.get(route.id)!.nativeIssuer
    expect(native.writer).toEqual({ serviceAccount: { name: 'console-writer', uid: id(4) }, seedFile: '/run/secrets/writer' })
    const writerProfile = writerProfileOf(profiles.get(route.id))
    expect(writerProfile.nativeIssuer.serviceAccount).toEqual(native.writer.serviceAccount)
    expect(writerProfile.nativeIssuer.seedFile).toBe('/run/secrets/writer')
    expect((await load([{ ...target, nativeIssuer: nativeIssuer(1) }])).get(route.id)!.nativeIssuer.writer).toBeUndefined()
  })

  it('rejects a writer that reuses the issuer or a Developer identity or the issuer seed', async () => {
    const invalid = [
      { ...writer(1), serviceAccount: { name: 'console-issuer', uid: id(9) } },
      { ...writer(1), serviceAccount: { name: 'console-writer', uid: id(2) } },
      { ...writer(1), serviceAccount: { name: 'console-writer', uid: id(3) } },
      { ...writer(1), seedFile: '/run/secrets/issuer' },
      { ...writer(1), seedFile: 'relative' },
      { ...writer(1), namespaces: ['Demo'] },
      { ...writer(1), namespaces: ['demo', 'demo'] },
      { ...writer(1), extra: true },
      { serviceAccount: writer(1).serviceAccount },
    ]
    for (const value of invalid) await expect(load([{ ...target, nativeIssuer: nativeIssuer(1, { writer: value }) }])).rejects.toThrow(/Invalid/)
  })

  it('parses the Super Admin mapping only as the owner-bound ok-super-admin with its own UID', async () => {
    const enabled = await load([{ ...target, nativeIssuer: nativeIssuer(1, { superAdmin: { serviceAccount: { name: 'ok-super-admin', uid: id(60) } } }) }])
    expect(enabled.get(route.id)!.nativeIssuer.superAdmin).toEqual({ serviceAccount: { name: 'ok-super-admin', uid: id(60) } })
    expect((await load([{ ...target, nativeIssuer: nativeIssuer(1) }])).get(route.id)!.nativeIssuer.superAdmin).toBeUndefined()
    for (const value of [{ serviceAccount: { name: 'cluster-admin', uid: id(60) } }, { serviceAccount: { name: 'ok-super-admin', uid: id(2) } },
      { serviceAccount: { name: 'ok-super-admin', uid: id(60) }, extra: true }]) {
      await expect(load([{ ...target, nativeIssuer: nativeIssuer(1, { superAdmin: value }) }])).rejects.toThrow(/Invalid/)
    }
  })
})

describe('direct access assignment: scopes and levels', () => {
  it('creates one shared ServiceAccount and one labelled RoleBinding per selected namespace (Viewer preset)', async () => {
    const { access, store, fake } = await setup()
    const { assignments, applied } = await access.create(ACTOR, assign({ namespaces: ['team-a', 'demo'] }), 'corr-1')
    expect(applied).toBe(true)
    const sa = serviceAccountName({ environmentId: route.environmentId, tenantId: route.tenantId, clusterId, method: 'Local', identityId: LOCAL_DEV })
    expect(sa).toMatch(/^ok-dev-[a-f0-9]{12}$/)
    expect(assignments.map((item: View) => [item.namespace, item.scope, item.level, item.state, item.serviceAccount]))
      .toEqual([['demo', 'Namespace', 'Viewer', 'Applied', sa], ['team-a', 'Namespace', 'Viewer', 'Applied', sa]])
    expect(fake.writes().map(call => `${call.method} ${call.path}`)).toEqual([
      'POST /api/v1/namespaces/openkubes-access/serviceaccounts',
      `POST ${RB}/namespaces/demo/rolebindings`, `POST ${RB}/namespaces/team-a/rolebindings`])
    const [saCall, rb] = fake.writes()
    expect(saCall.body).toMatchObject({ kind: 'ServiceAccount', automountServiceAccountToken: false, metadata: { name: sa, namespace: 'openkubes-access' } })
    expect(rb.body).toEqual({ apiVersion: 'rbac.authorization.k8s.io/v1', kind: 'RoleBinding',
      metadata: { name: `${sa}-${assignments[0].id.replaceAll('-', '').slice(0, 8)}`, namespace: 'demo',
        labels: { [MANAGED_BY]: 'console', [ASSIGNMENT_ID]: assignments[0].id, [SERVICE_ACCOUNT_LABEL]: sa } },
      roleRef: { apiGroup: 'rbac.authorization.k8s.io', kind: 'ClusterRole', name: 'openkubes-access-viewer' },
      subjects: [{ kind: 'ServiceAccount', name: sa, namespace: 'openkubes-access' }] })
    expect(store.audit.map(entry => entry.action)).toEqual(['AssignmentStarted', 'AssignmentStarted', 'AssignmentApplied', 'AssignmentApplied'])
    // Uniqueness per (identity, cluster, scope): the same namespace again is refused; another namespace shares the SA.
    expect(await code(access.create(ACTOR, assign({ namespaces: ['demo'] }), 'corr-2'))).toBe('409 ALREADY_ASSIGNED')
    const more = await access.create(ACTOR, assign({ namespaces: ['default'] }), 'corr-3')
    expect(more.assignments[0]).toMatchObject({ serviceAccount: sa, state: 'Applied' })
    expect(fake.writes().filter(call => call.path.endsWith('/serviceaccounts'))).toHaveLength(1)
  })

  it('grants Editor only where Pod Security restricted is enforced and the default ServiceAccount holds no grants', async () => {
    const { access, fake } = await setup()
    expect(await code(access.create(ACTOR, assign({ level: 'Editor', namespaces: ['legacy'] }), 'c'))).toBe('400 EDITOR_NOT_ALLOWED')
    fake.externalBindings.push({ metadata: { name: 'risky', namespace: 'team-a' }, subjects: [{ kind: 'ServiceAccount', name: 'default', namespace: 'team-a' }] })
    expect(await code(access.create(ACTOR, assign({ level: 'Editor', namespaces: ['team-a'] }), 'c'))).toBe('400 EDITOR_NOT_ALLOWED')
    expect(fake.writes()).toEqual([])
    const { assignments } = await access.create(ACTOR, assign({ level: 'Editor', namespaces: ['demo'] }), 'c')
    expect(assignments[0]).toMatchObject({ level: 'Editor', state: 'Applied', namespaces: [{ name: 'demo', status: 'Applied' }] })
    expect((fake.writes().at(-1)?.body as { roleRef: { name: string } }).roleRef.name).toBe('openkubes-access-editor')
    // Several assignments combine levels per namespace (RBAC is additive): Viewer elsewhere on the same SA.
    expect((await access.create(ACTOR, assign({ namespaces: ['legacy'] }), 'c')).applied).toBe(true)
  })

  it('refuses protected namespaces as targets (400 PROTECTED_NAMESPACE) and validates every input', async () => {
    const { access, fake } = await setup()
    const cases: [Record<string, unknown>, string][] = [
      [assign({ namespaces: ['kube-system'] }), '400 PROTECTED_NAMESPACE'],
      [assign({ namespaces: ['demo', 'openkubes-system'] }), '400 PROTECTED_NAMESPACE'],
      [assign({ namespaces: ['argocd'], level: 'Editor' }), '400 PROTECTED_NAMESPACE'],
      [assign({ namespaces: ['kube-node-lease'] }), '400 PROTECTED_NAMESPACE'],
      [assign({ namespaces: ['missing'] }), '400 NAMESPACE_NOT_FOUND'],
      [assign({ namespaces: ['Demo'] }), '400 INVALID'],
      [assign({ namespaces: ['demo/../kube-system'] }), '400 INVALID'],
      [assign({ namespaces: [] }), '400 INVALID'],
      [assign({ namespaces: ['demo', 'demo'] }), '400 INVALID'],
      [assign({ allNamespaces: true }), '400 INVALID'],
      [assign({ namespaces: undefined }), '400 INVALID'],
      [assign({ level: 'Admin' }), '400 INVALID'],
      [assign({ level: 'ProjectAdmin' }), '400 INVALID'],
      [{ ...assign(), preset: 'Viewer' }, '400 INVALID'],
      [assign({ method: 'BreakGlass' }), '400 INVALID'],
      [assign({ identityId: '' }), '400 INVALID'],
      [assign({ identityId: id(777) }), '400 UNKNOWN_IDENTITY'],
      [assign({ clusterId: 'cluster-unknown' }), '404 UNKNOWN_CLUSTER'],
      [{ ...assign(), owner: 'gitops' }, '400 INVALID'],
    ]
    for (const [input, expected] of cases) expect({ input, result: await code(access.create(ACTOR, input, 'c')) }).toEqual({ input, result: expected })
    expect(fake.writes()).toEqual([])
  })

  it('all namespaces: binds every eligible namespace, skips protected ones, and reports Skipped(reason) per namespace', async () => {
    const { access, fake } = await setup()
    const { assignments } = await access.create(ACTOR, assign({ namespaces: undefined, allNamespaces: true, level: 'Editor' }), 'c')
    const [record] = assignments as View[]
    expect(record).toMatchObject({ scope: 'All', namespace: null, level: 'Editor', state: 'Applied' })
    expect(record.namespaces).toEqual([
      { name: 'argocd', status: 'Skipped', reason: 'protected' },
      { name: 'default', status: 'Skipped', reason: 'pod-security-not-restricted' },
      { name: 'demo', status: 'Applied' },
      { name: 'kube-system', status: 'Skipped', reason: 'protected' },
      { name: 'legacy', status: 'Skipped', reason: 'pod-security-not-restricted' },
      { name: 'openkubes-system', status: 'Skipped', reason: 'protected' },
      { name: 'team-a', status: 'Applied' },
    ])
    // Never a write in a protected namespace.
    expect(fake.writes().some(call => /namespaces\/(kube-|openkubes-system|argocd)/.test(call.path))).toBe(false)
    expect(bindings(fake).map(key => key.split('/')[0])).toEqual(['demo', 'team-a'])
    // R1 rows: exactly the bound namespaces.
    expect((await access.entries()).map((entry: { namespace: string }) => entry.namespace)).toEqual(['demo', 'team-a'])
    // The kubeconfig has no context namespace for an all-namespaces assignment.
    expect(await access.mapping(clusterId, subject)).not.toHaveProperty('namespace')
  })

  it('reconcile: adds new namespaces, removes now-ineligible ones, never touches protected ones, and audits each change', async () => {
    const { access, fake, store } = await setup()
    const { assignments: [viewerAll] } = await access.create(ACTOR, assign({ namespaces: undefined, allNamespaces: true }), 'c')
    expect(bindings(fake).map(key => key.split('/')[0])).toEqual(['default', 'demo', 'legacy', 'team-a'])
    const auditBefore = store.audit.length
    await access.reconcile()
    expect(store.audit.length).toBe(auditBefore)
    // A new namespace appears; another one is deleted; a third is protected by name prefix.
    fake.namespaces.set('team-b', {})
    fake.namespaces.delete('legacy')
    // Kubernetes deletes a namespace's RoleBindings with it.
    for (const key of [...fake.objects.keys()]) if (key.includes('/namespaces/legacy/')) fake.objects.delete(key)
    fake.namespaces.set('openkubes-extra', {})
    await access.reconcile()
    expect(bindings(fake).map(key => key.split('/')[0])).toEqual(['default', 'demo', 'team-a', 'team-b'])
    const row = (await store.get(viewerAll.id))!
    expect((row.target_status as { namespaces: Record<string, unknown> }).namespaces).toMatchObject({
      'team-b': { binding: 'Applied' }, 'openkubes-extra': { binding: 'Skipped', reason: 'protected' } })
    expect((row.target_status as { namespaces: Record<string, unknown> }).namespaces).not.toHaveProperty('legacy')
    expect(store.audit.at(-1)).toMatchObject({ action: 'AssignmentReconciled', actorId: 'system:access-reconciler' })
    // Editor reconcile: the namespace loses `restricted` → its RoleBinding is removed and the namespace reported.
    const { assignments: [editor] } = await access.create(ACTOR, assign({ identityId: OTHER_DEV, namespaces: undefined, allNamespaces: true, level: 'Editor' }), 'c')
    expect((editor as View).namespaces.filter(item => item.status === 'Applied').map(item => item.name)).toEqual(['demo', 'team-a'])
    fake.namespaces.set('team-a', {})
    await access.reconcile()
    const after = (await access.list()).assignments.find((item: View) => item.id === editor.id) as View
    expect(after.namespaces.find(item => item.name === 'team-a')).toEqual({ name: 'team-a', status: 'Skipped', reason: 'pod-security-not-restricted' })
    expect(bindings(fake).filter(key => key.includes(editor.serviceAccount)).map(key => key.split('/')[0])).toEqual(['demo'])
    // A ServiceAccount of the namespace that gains a grant (here: the namespace group) also ends Editor there.
    fake.clusterBindings.push({ metadata: { name: 'ns-sa' }, subjects: [{ kind: 'Group', name: 'system:serviceaccounts:demo' }] })
    await access.reconcile()
    expect(((await access.list()).assignments.find((item: View) => item.id === editor.id) as View).namespaces.find(item => item.name === 'demo'))
      .toEqual({ name: 'demo', status: 'Skipped', reason: 'service-account-has-grants' })
  })

  it('skips Editor (bindings-unreadable) when the writer cannot list bindings: fail closed', async () => {
    const { access, fake } = await setup()
    fake.behaviour.forbidBindingsList = true
    expect(await code(access.create(ACTOR, assign({ level: 'Editor', namespaces: ['demo'] }), 'c'))).toBe('400 EDITOR_NOT_ALLOWED')
    const { assignments: [all] } = await access.create(ACTOR, assign({ namespaces: undefined, allNamespaces: true, level: 'Editor' }), 'c')
    expect((all as View).namespaces.find(item => item.name === 'demo')).toEqual({ name: 'demo', status: 'Skipped', reason: 'bindings-unreadable' })
  })

  it('all namespaces: refuses a record that would bind no namespace before any write (OK-294)', async () => {
    const store = memoryStore()
    const profiles = await load([{ ...target, nativeIssuer: nativeIssuer(1, { writer: writer(1) }) }])
    const fake = fakeWriter()
    // Every namespace but the unrestricted `default` and `legacy` is protected: Editor qualifies nowhere, Viewer does.
    const access = createAccessAssignments({ store, profiles, writers: { get: () => fake }, environmentId: route.environmentId, tenantId: route.tenantId,
      protectedNamespaces: ['kube-*', 'openkubes-*', 'argocd', 'demo', 'team-*'] })
    expect(await code(access.create(ACTOR, assign({ namespaces: undefined, allNamespaces: true, level: 'Editor' }), 'c'))).toBe('409 NO_EFFECTIVE_NAMESPACE')
    expect(fake.writes()).toEqual([])
    expect(store.audit).toEqual([])
    expect((await access.list()).assignments).toEqual([])
    const { assignments: [viewer] } = await access.create(ACTOR, assign({ namespaces: undefined, allNamespaces: true }), 'c')
    expect((viewer as View).namespaces.filter(item => item.status === 'Applied').map(item => item.name)).toEqual(['default', 'legacy'])
    // Viewer with everything protected is refused too.
    const none = createAccessAssignments({ store: memoryStore(), profiles, writers: { get: () => fakeWriter() }, environmentId: route.environmentId,
      tenantId: route.tenantId, protectedNamespaces: ['kube-*', 'openkubes-*', 'argocd', 'demo', 'team-*', 'default', 'legacy'] })
    expect(await code(none.create(ACTOR, assign({ namespaces: undefined, allNamespaces: true }), 'c'))).toBe('409 NO_EFFECTIVE_NAMESPACE')
  })

  it('a central list replaces the default: configured names and prefixes are refused and skipped', async () => {
    const store = memoryStore()
    const profiles = await load([{ ...target, nativeIssuer: nativeIssuer(1, { writer: writer(1) }) }])
    const fake = fakeWriter()
    const access = createAccessAssignments({ store, profiles, writers: { get: () => fake }, environmentId: route.environmentId, tenantId: route.tenantId,
      protectedNamespaces: ['kube-*', 'team-*'] })
    expect(await code(access.create(ACTOR, assign({ namespaces: ['team-a'] }), 'c'))).toBe('400 PROTECTED_NAMESPACE')
    const { assignments: [all] } = await access.create(ACTOR, assign({ namespaces: undefined, allNamespaces: true }), 'c')
    expect((all as View).namespaces.filter(item => item.status === 'Applied').map(item => item.name)).toEqual(['argocd', 'default', 'demo', 'legacy', 'openkubes-system'])
    expect((await access.list()).clusters[0].namespaces.map((item: { name: string }) => item.name)).toEqual(['argocd', 'default', 'demo', 'legacy', 'openkubes-system'])
  })
})

describe('direct access assignment: removal, ServiceAccount sharing and lifecycle', () => {
  it('removes one assignment: its RoleBindings go, the shared ServiceAccount stays while another assignment remains', async () => {
    const { access, fake, store } = await setup()
    const { assignments: [demo, teamA] } = await access.create(ACTOR, assign({ namespaces: ['demo', 'team-a'] }), 'c')
    const sa = demo.serviceAccount
    const first = await access.revoke(ACTOR, demo.id, 'r1')
    expect(first).toMatchObject({ revoked: true, assignment: { state: 'Revoked', serviceAccountStatus: 'Shared', namespaces: [{ name: 'demo', status: 'Removed' }] } })
    expect(fake.objects.has(saKey(sa))).toBe(true)
    expect(bindings(fake).map(key => key.split('/')[0])).toEqual(['team-a'])
    expect(store.credentialsRetired).toEqual([])
    // The kubeconfig mapping keeps working with the remaining rights.
    expect(await access.mapping(clusterId, subject)).toMatchObject({ serviceAccount: { name: sa }, namespace: 'team-a' })
    const saUid = fake.objects.get(saKey(sa))!.uid
    const last = await access.revoke(ACTOR, teamA.id, 'r2')
    expect(last).toMatchObject({ revoked: true, assignment: { serviceAccountStatus: 'Absent' } })
    expect(fake.objects.size).toBe(0)
    expect(fake.writes().at(-1)?.body).toEqual({ apiVersion: 'v1', kind: 'DeleteOptions', preconditions: { uid: saUid } })
    // Only the last removal retires the native credentials minted for the deleted ServiceAccount.
    expect(store.credentialsRetired).toEqual([saUid])
    expect(await access.entries()).toEqual([])
    expect(await access.mapping(clusterId, subject)).toBeUndefined()
    expect(await code(access.revoke(ACTOR, teamA.id, 'again'))).toBe('404 NOT_FOUND')
    // Assigning again recreates the same deterministic ServiceAccount with a new UID (old tokens stay dead).
    await access.create(ACTOR, assign(), 'c')
    expect(fake.objects.get(saKey(sa))!.uid).not.toBe(saUid)
  })

  it('OK-269 B: reports every withdrawal (revoke, namespace no longer bound) so R1 drops cached decisions; entries end at once', async () => {
    const withdrawn: string[] = []
    const { access, fake } = await setup({ onWithdrawn: (cluster: string, sa: string) => { withdrawn.push(`${cluster}/${sa}`) } })
    const { assignments: [all] } = await access.create(ACTOR, assign({ namespaces: undefined, allNamespaces: true }), 'c')
    await access.reconcile()
    expect(withdrawn).toEqual([])
    // A namespace that disappears from the cluster loses its binding: a withdrawal.
    fake.namespaces.delete('legacy')
    for (const key of [...fake.objects.keys()]) if (key.includes('/namespaces/legacy/')) fake.objects.delete(key)
    await access.reconcile()
    expect(withdrawn).toEqual([`${clusterId}/${all.serviceAccount}`])
    expect((await access.entries()).map((item: { namespace: string }) => item.namespace)).not.toContain('legacy')
    // Revoke withdraws before any Kubernetes call, and the R1 entries are empty right after.
    await access.revoke(ACTOR, all.id, 'r')
    expect(withdrawn).toEqual([`${clusterId}/${all.serviceAccount}`, `${clusterId}/${all.serviceAccount}`])
    expect(await access.entries()).toEqual([])
  })

  it('removes an all-namespaces assignment from every bound namespace', async () => {
    const { access, fake } = await setup()
    const { assignments: [all] } = await access.create(ACTOR, assign({ namespaces: undefined, allNamespaces: true }), 'c')
    expect(bindings(fake)).toHaveLength(4)
    expect((await access.revoke(ACTOR, all.id, 'r')).revoked).toBe(true)
    expect(fake.objects.size).toBe(0)
  })

  it('reports removal only when observed: an unconfirmed deletion is a pending request (UAM-3a), audited, never Revoked', async () => {
    const { access, fake, store } = await setup()
    const { assignments: [record] } = await access.create(ACTOR, assign(), 'c')
    fake.behaviour.keepOnDelete = true
    const stuck = await access.revoke(ACTOR, record.id, 'r1')
    expect(stuck).toMatchObject({ revoked: false, requested: true, pending: 'removal-unconfirmed', assignment: { state: 'Revoking', serviceAccountStatus: 'Present',
      namespaces: [{ name: 'demo', status: 'Applied', reason: 'removal-unconfirmed' }] } })
    expect(stuck.assignment.revocationRequestedAt).toEqual(expect.any(String))
    // Requested: the Console stops granting it at once (R1), although Kubernetes still holds the objects.
    expect(await access.entries()).toEqual([])
    fake.behaviour.keepOnDelete = false
    fake.behaviour.failDelete = true
    expect((await access.revoke(ACTOR, record.id, 'r2')).assignment).toMatchObject({ serviceAccountStatus: 'Unknown',
      namespaces: [{ name: 'demo', status: 'Failed', reason: 'removal-unconfirmed' }] })
    fake.behaviour.failDelete = false
    expect((await access.revoke(ACTOR, record.id, 'r3')).revoked).toBe(true)
    expect(store.audit.map(entry => entry.action)).toEqual(['AssignmentStarted', 'AssignmentApplied', 'RevocationRequested', 'RevocationFailed', 'RevocationFailed', 'AssignmentRevoked'])
  })

  it('m6: never confirms a removal of an interrupted all-namespaces record when the cluster could not be observed', async () => {
    const { access, fake, store } = await setup()
    const { assignments: [record] } = await access.create(ACTOR, assign({ namespaces: undefined, allNamespaces: true }), 'c')
    // As left by an interrupted create: no per-namespace status.
    Object.assign(store.rows.get(record.id)!, { target_status: {} })
    fake.behaviour.forbidNamespacesList = true
    fake.behaviour.forbidBindingsList = true
    expect(await access.revoke(ACTOR, record.id, 'r1')).toMatchObject({ revoked: false, requested: true, pending: 'removal-unconfirmed' })
    expect((await store.get(record.id))!.state).toBe('Revoking')
    fake.behaviour.forbidNamespacesList = false
    fake.behaviour.forbidBindingsList = false
    expect((await access.revoke(ACTOR, record.id, 'r2')).revoked).toBe(true)
    expect([...fake.objects.keys()].filter(key => key.includes('/rolebindings/'))).toEqual([])
  })

  it('UAM-3a: a removal requested while the writer is unavailable is recorded, reported pending and completed by the reconcile', async () => {
    const { access, fake, store } = await setup()
    const { assignments: [record] } = await access.create(ACTOR, assign(), 'c')
    const uid = (await store.get(record.id))!.service_account_uid
    fake.behaviour.unavailable = true
    const pending = await access.revoke(ACTOR, record.id, 'r1')
    expect(pending).toMatchObject({ revoked: false, requested: true, assignment: { state: 'Revoking' } })
    expect(['writer-not-ready', 'removal-unconfirmed']).toContain(pending.pending)
    expect(await access.entries()).toEqual([])
    // The ServiceAccount goes with the record: its kubeconfigs are queued for revocation with the request.
    expect(store.credentialsRetired).toContain(uid)
    expect(fake.objects.size).toBeGreaterThan(0)
    fake.behaviour.unavailable = false
    await access.reconcile()
    expect((await store.get(record.id))!.state).toBe('Revoked')
    expect([...fake.objects.keys()].filter(key => key.includes('rolebindings') || key.includes('serviceaccounts'))).toEqual([])
    expect(store.audit.map(entry => entry.action).slice(-1)).toEqual(['AssignmentRevoked'])
  })

  it('records Failed and leaves nothing behind when a RoleBinding is refused', async () => {
    const { access, fake, store } = await setup()
    fake.behaviour.refuseRoleBinding = true
    const { assignments: [record], applied } = await access.create(ACTOR, assign(), 'c')
    expect(applied).toBe(false)
    expect(record).toMatchObject({ state: 'Failed', namespaces: [{ name: 'demo', status: 'Failed' }] })
    expect(fake.objects.size).toBe(0)
    expect(await access.entries()).toEqual([])
    expect(store.audit.map(entry => entry.action)).toEqual(['AssignmentStarted', 'AssignmentFailed'])
    expect(await code(access.create(ACTOR, assign(), 'c'))).toBe('409 ALREADY_ASSIGNED')
    fake.behaviour.refuseRoleBinding = false
    expect((await access.revoke(ACTOR, record.id, 'r')).assignment.state).toBe('Revoked')
  })

  it('replaces a leftover ServiceAccount of an earlier, fully removed assignment instead of trusting it', async () => {
    const { access, fake } = await setup()
    const sa = serviceAccountName({ environmentId: route.environmentId, tenantId: route.tenantId, clusterId, method: 'Local', identityId: LOCAL_DEV })
    fake.objects.set(saKey(sa), { uid: 'stale', body: undefined })
    const { applied } = await access.create(ACTOR, assign(), 'c')
    expect(applied).toBe(true)
    expect(fake.objects.get(saKey(sa))!.uid).not.toBe('stale')
  })
})

describe('direct access assignment: ownership, scope and read-only cases', () => {
  it('assigns an in-scope federated identity by its Console identity ID and never one of another tenant', async () => {
    const { access } = await setup()
    const { assignments: [record] } = await access.create(ACTOR, assign({ method: 'OIDC', identityId: 'own-id' }), 'corr')
    expect(record).toMatchObject({ method: 'OIDC', identityId: 'own-id', state: 'Applied' })
    expect(JSON.stringify(record)).not.toContain('sub-own')
    expect(await code(access.create(ACTOR, assign({ method: 'OIDC', identityId: 'foreign-id' }), 'corr'))).toBe('400 UNKNOWN_IDENTITY')
    expect(await code(access.create(ACTOR, assign({ method: 'OIDC', identityId: 'sub-own' }), 'corr'))).toBe('400 UNKNOWN_IDENTITY')
  })

  it('assigns through the writer of an Outbound-registered cluster and feeds its native mapping', async () => {
    const outboundId = 'cluster-kind-okqa-native'
    const profiles = await loadKubeconfigProfiles('/mounted/profiles.json', new Map([[route.id, route]]),
      async () => Buffer.from(JSON.stringify([{ ...target, routeId: 'kind-okqa-native', clusterUid: otherUid,
        nativeIssuer: nativeIssuer(20, { writer: writer(20) }) }])),
      { outbound: { environmentId: route.environmentId, tenantId: route.tenantId } })
    expect(profiles.get('kind-okqa-native')!.nativeIssuer).toMatchObject({ clusterId: outboundId, outbound: true })
    const fake = fakeWriter()
    const access = createAccessAssignments({ store: memoryStore(), profiles, writers: { get: (cluster: string) => (cluster === outboundId ? fake : undefined) },
      fileEntries: nativeAssignments(profiles, federated), federated: () => federated, environmentId: route.environmentId, tenantId: route.tenantId })
    const { assignments: [record], applied } = await access.create(ACTOR, assign({ clusterId: outboundId }), 'corr-outbound')
    expect([applied, record.state, record.clusterName]).toEqual([true, 'Applied', 'kind-okqa-native'])
    expect(await access.mapping(outboundId, subject)).toMatchObject({ serviceAccount: { name: record.serviceAccount }, namespace: 'demo' })
  })

  it('refuses a direct record for an identity and cluster the file mapping owns (409, declarative wins)', async () => {
    const { access, fake, store } = await setup()
    expect(await code(access.create(ACTOR, assign({ identityId: FILE_DEV }), 'c'))).toBe('409 FILE_OWNED')
    expect(fake.calls).toEqual([])
    expect(store.rows.size).toBe(0)
  })

  it('keeps direct management read-only without a configured or ready writer; listing still works', async () => {
    const none = await setup({ withWriter: false })
    expect(await code(none.access.create(ACTOR, assign(), 'c'))).toBe('409 WRITER_NOT_CONFIGURED')
    expect((await none.access.list()).clusters.find((item: { clusterId: string }) => item.clusterId === clusterId)).toMatchObject({ writer: 'NotConfigured', namespaces: [] })
    const unready = await setup({ writerReady: false })
    expect(await code(unready.access.create(ACTOR, assign(), 'c'))).toBe('503 WRITER_NOT_READY')
    expect((await unready.access.list()).clusters.find((item: { clusterId: string }) => item.clusterId === clusterId)).toMatchObject({ writer: 'NotReady' })
    expect(unready.fake.calls).toEqual([])
  })

  it('lists assignable namespaces (never protected) with Editor eligibility, and the owner switch per cluster', async () => {
    const off = await setup()
    const list = await off.access.list()
    const cluster = list.clusters.find((item: { clusterId: string }) => item.clusterId === clusterId)
    expect(cluster).toMatchObject({ writer: 'Ready', fullAdministration: false, levels: ['Viewer', 'Editor'] })
    expect(cluster.namespaces).toEqual([
      { name: 'default', editor: false, editorReason: 'pod-security-not-restricted' }, { name: 'demo', editor: true },
      { name: 'legacy', editor: false, editorReason: 'pod-security-not-restricted' }, { name: 'team-a', editor: true }])
    expect(list.protectedNamespaces).toContain('kube-system')
    const on = await setup({ superAdmin: true })
    expect((await on.access.list()).clusters.find((item: { clusterId: string }) => item.clusterId === clusterId).fullAdministration).toBe(true)
  })

  it('never binds anything in a protected namespace or to cluster-admin, for any request, with or without the owner switch', async () => {
    for (const superAdmin of [false, true]) {
      const { access, fake } = await setup({ superAdmin })
      await access.create(ACTOR, assign({ namespaces: undefined, allNamespaces: true, level: 'Editor' }), 'c')
      await access.create(ACTOR, assign({ identityId: OTHER_DEV, namespaces: undefined, allNamespaces: true }), 'c')
      await access.reconcile()
      const posted = fake.writes().filter(call => call.method === 'POST')
      expect(posted.some(call => /\/namespaces\/(kube-system|openkubes-system|argocd)\//.test(call.path))).toBe(false)
      expect(posted.some(call => call.path.includes('clusterrolebindings'))).toBe(false)
      expect(posted.map(call => (call.body as { roleRef?: { name: string } }).roleRef?.name).filter(Boolean).every(name => /^openkubes-access-(viewer|editor)$/.test(name!))).toBe(true)
    }
  })

  it('refuses a journal when the actor changed meanwhile, before any Kubernetes write', async () => {
    const { access, fake } = await setup()
    expect(await code(access.create({ id: ACTOR.id, current: async () => false }, assign(), 'c'))).toBe('403 ACTOR_CHANGED')
    expect(fake.writes()).toEqual([])
  })

  it('ignores records of another scope and a record the file mapping later owns (file wins)', async () => {
    const store = memoryStore()
    const { access } = await setup({ store })
    const { assignments: [record] } = await access.create(ACTOR, assign(), 'c')
    store.rows.set('foreign', { ...store.rows.get(record.id), id: 'foreign', tenant_id: 'tenant-b' })
    expect((await access.entries()).length).toBe(1)
    expect((await access.list()).assignments.map((item: { id: string }) => item.id)).toEqual([record.id])
    store.rows.get(record.id)!.identity_id = FILE_DEV
    expect(await access.entries()).toEqual([])
  })

  it('fails closed when the store is unavailable', async () => {
    const store = { ...memoryStore(), applied: async () => { throw new Error('down') } }
    const { access } = await setup({ store })
    expect(await access.entries()).toEqual([])
    expect(await access.mapping(clusterId, { id: LOCAL_DEV, method: 'Local' })).toBeUndefined()
  })

  it('reads 022 records (one namespace, Viewer, RoleBinding named like the ServiceAccount) and removes them', async () => {
    const store = memoryStore()
    const { access, fake } = await setup({ store })
    const legacy = 'ok-dev-0123456789ab'
    const uid = randomUUID()
    fake.objects.set(saKey(legacy), { uid, body: { metadata: { name: legacy, labels: { [MANAGED_BY]: 'console' } } } })
    fake.objects.set(`${RB}/namespaces/demo/rolebindings/${legacy}`, { uid: randomUUID(), body: undefined })
    store.rows.set(id(1000), { id: id(1000), environment_id: route.environmentId, tenant_id: route.tenantId, cluster_id: clusterId, method: 'Local',
      identity_id: LOCAL_DEV, namespace: 'demo', preset: 'Viewer', service_account: legacy, service_account_uid: uid, owner: 'console', state: 'Applied',
      target_status: { serviceAccount: 'Created', roleBinding: 'Created' }, created_by: ACTOR.id, created_at: new Date(), revoked_at: null, revision: 2 })
    expect((await access.entries()).map((entry: { namespace: string }) => entry.namespace)).toEqual(['demo'])
    // New assignments of the same identity share the legacy ServiceAccount.
    const { assignments: [added] } = await access.create(ACTOR, assign({ namespaces: ['team-a'] }), 'c')
    expect(added.serviceAccount).toBe(legacy)
    expect((await access.revoke(ACTOR, id(1000), 'r')).revoked).toBe(true)
    expect(fake.objects.has(`${RB}/namespaces/demo/rolebindings/${legacy}`)).toBe(false)
    expect(fake.objects.has(saKey(legacy))).toBe(true)
  })
})

describe('reconciliation against what Kubernetes holds (OK-269 C)', () => {
  const rbKey = (namespace: string, name: string) => `${RB}/namespaces/${namespace}/rolebindings/${name}`
  const statusOf = async (store: ReturnType<typeof memoryStore>, key: string) => ((await store.get(key))!.target_status as { namespaces: Record<string, Record<string, string>> }).namespaces
  const nsOf = (entries: { identityId: string, namespace: string }[], who: string) => entries.filter(entry => entry.identityId === who).map(entry => entry.namespace).sort()
  // A record journaled by a create that never finished (process interrupted after the Kubernetes write).
  function interrupted(store: ReturnType<typeof memoryStore>, fake: ReturnType<typeof fakeWriter>, { key, who, namespace, serviceAccount, age = PENDING_STALE_MS + 1 }:
    { key: string, who: string, namespace: string, serviceAccount: string, age?: number }) {
    const bindingName = `${serviceAccount}-${key.replaceAll('-', '').slice(0, 8)}`
    store.rows.set(key, { id: key, environment_id: route.environmentId, tenant_id: route.tenantId, cluster_id: clusterId, method: 'Local', identity_id: who,
      scope: 'Namespace', namespace, preset: 'Viewer', service_account: serviceAccount, binding_name: bindingName, service_account_uid: null, owner: 'console',
      state: 'Pending', target_status: {}, created_by: ACTOR.id, created_at: new Date(Date.now() - age), revoked_at: null, revision: 1 })
    fake.objects.set(rbKey(namespace, bindingName), { uid: randomUUID(), body: { metadata: { name: bindingName, namespace,
      labels: { [MANAGED_BY]: 'console', [ASSIGNMENT_ID]: key, [SERVICE_ACCOUNT_LABEL]: serviceAccount } },
      roleRef: { apiGroup: 'rbac.authorization.k8s.io', kind: 'ClusterRole', name: 'openkubes-access-viewer' },
      subjects: [{ kind: 'ServiceAccount', name: serviceAccount, namespace: 'openkubes-access' }] } as unknown as Call['body'] })
    return bindingName
  }

  it('replaces a removed or altered RoleBinding (repairedAt, audited) instead of trusting the recorded status', async () => {
    const { access, fake, store } = await setup()
    const { assignments: [viewer] } = await access.create(ACTOR, assign(), 'c')
    const key = rbKey('demo', bindings(fake).find(item => item.startsWith('demo/'))!.split('/')[2])
    fake.objects.delete(key)
    await access.reconcile()
    expect(fake.objects.has(key)).toBe(true)
    expect((await statusOf(store, viewer.id)).demo).toMatchObject({ binding: 'Applied', repairedAt: expect.any(String), uid: 'uid-demo' })
    expect(store.audit.at(-1)).toMatchObject({ action: 'AssignmentReconciled', id: viewer.id })
    // Altered (another preset, an extra subject): replaced with the record's own binding.
    const tampered = fake.objects.get(key)!
    const body = tampered.body as unknown as { roleRef: { name: string }, subjects: unknown[] }
    body.roleRef.name = 'openkubes-access-editor'
    body.subjects.push({ kind: 'User', name: 'mallory' })
    await access.reconcile()
    const repaired = fake.objects.get(key)!
    expect(repaired.uid).not.toBe(tampered.uid)
    expect(repaired.body).toMatchObject({ roleRef: { name: 'openkubes-access-viewer' }, subjects: [{ kind: 'ServiceAccount', name: viewer.serviceAccount }] })
    expect((repaired.body as unknown as { subjects: unknown[] }).subjects).toHaveLength(1)
    // Intact: nothing written, nothing audited.
    const writes = fake.writes().length
    const audits = store.audit.length
    await access.reconcile()
    expect([fake.writes().length, store.audit.length]).toEqual([writes, audits])
  })

  it('a namespace-scoped record never follows a same-name namespace replacement; an all-namespaces record binds the new one', async () => {
    const { access, fake, store } = await setup()
    const { assignments: [one] } = await access.create(ACTOR, assign(), 'c')
    const { assignments: [all] } = await access.create(ACTOR, assign({ identityId: OTHER_DEV, namespaces: undefined, allNamespaces: true }), 'c')
    expect((await statusOf(store, one.id)).demo).toEqual({ binding: 'Applied', uid: 'uid-demo' })
    // demo is deleted (its RoleBindings with it) and created again under the same name.
    for (const key of [...fake.objects.keys()]) if (key.includes('/namespaces/demo/')) fake.objects.delete(key)
    fake.namespaces.set('demo', { labels: { 'pod-security.kubernetes.io/enforce': 'restricted' }, uid: 'uid-demo-2' })
    await access.reconcile()
    expect((await statusOf(store, one.id)).demo).toEqual({ binding: 'Skipped', reason: 'namespace-replaced', uid: 'uid-demo' })
    expect(bindings(fake).filter(item => item.startsWith('demo/')).map(item => item.split('/')[2])).toEqual([expect.stringMatching(new RegExp(`^${all.serviceAccount}-`))])
    expect((await statusOf(store, all.id)).demo).toMatchObject({ binding: 'Applied', uid: 'uid-demo-2' })
    expect(nsOf(await access.entries(), LOCAL_DEV)).toEqual([])
    // Stays so on later passes.
    await access.reconcile()
    expect((await statusOf(store, one.id)).demo).toMatchObject({ reason: 'namespace-replaced' })
  })

  it('request path: a replaced or deleted namespace stops R1 and the mapping at once, before any reconcile pass', async () => {
    let clock = Date.now()
    const { access, fake } = await setup({ now: () => clock })
    await access.create(ACTOR, assign(), 'c')
    await access.create(ACTOR, assign({ identityId: OTHER_DEV, namespaces: undefined, allNamespaces: true }), 'c')
    expect(nsOf(await access.entries(), LOCAL_DEV)).toEqual(['demo'])
    expect(await access.mapping(clusterId, subject)).toMatchObject({ namespace: 'demo' })
    const allBefore = nsOf(await access.entries(), OTHER_DEV)
    expect(allBefore).toEqual(expect.arrayContaining(['demo', 'team-a']))
    // demo is replaced under the same name (its RoleBindings went with it); team-a is deleted. No reconcile runs.
    for (const key of [...fake.objects.keys()]) if (key.includes('/namespaces/demo/') || key.includes('/namespaces/team-a/')) fake.objects.delete(key)
    fake.namespaces.set('demo', { labels: { 'pod-security.kubernetes.io/enforce': 'restricted' }, uid: 'uid-demo-2' })
    fake.namespaces.delete('team-a')
    clock += 10_001
    expect(nsOf(await access.entries(), LOCAL_DEV)).toEqual([])
    expect(await access.mapping(clusterId, subject)).toBeUndefined()
    // The all-namespaces record covers every namespace that exists, including the new demo; never the deleted team-a.
    expect(nsOf(await access.entries(), OTHER_DEV)).toEqual(allBefore.filter(name => name !== 'team-a'))
  })

  it('upgrade path: a namespace-scoped record without a recorded namespace UID counts only after the reconcile records it', async () => {
    let clock = Date.now()
    const { access, store } = await setup({ now: () => clock })
    const { assignments: [one] } = await access.create(ACTOR, assign(), 'c')
    // As written before OK-269 C: no namespace UID in the status.
    const row = store.rows.get(one.id)!
    const status = row.target_status as { namespaces: Record<string, Record<string, string>> }
    delete status.namespaces.demo.uid
    clock += 10_001
    expect(nsOf(await access.entries(), LOCAL_DEV)).toEqual([])
    expect(await access.mapping(clusterId, subject)).toBeUndefined()
    await access.reconcile()
    expect((await statusOf(store, one.id)).demo).toEqual({ binding: 'Applied', uid: 'uid-demo' })
    expect(nsOf(await access.entries(), LOCAL_DEV)).toEqual(['demo'])
    expect(await access.mapping(clusterId, subject)).toMatchObject({ namespace: 'demo' })
  })

  it('rolls back an interrupted create: its RoleBinding goes, a ServiceAccount shared with an existing assignment stays; a fresh one waits', async () => {
    const { access, fake, store } = await setup()
    const { assignments: [existing] } = await access.create(ACTOR, assign(), 'c')
    const sa = existing.serviceAccount
    const binding = interrupted(store, fake, { key: id(2001), who: LOCAL_DEV, namespace: 'team-a', serviceAccount: sa })
    const fresh = interrupted(store, fake, { key: id(2002), who: LOCAL_DEV, namespace: 'default', serviceAccount: sa, age: 1_000 })
    await access.reconcile()
    expect(fake.objects.has(rbKey('team-a', binding))).toBe(false)
    expect((await store.get(id(2001)))!).toMatchObject({ state: 'Failed', target_status: { reason: 'interrupted', serviceAccount: 'Shared',
      namespaces: { 'team-a': { binding: 'Removed' } } } })
    expect(fake.objects.has(saKey(sa))).toBe(true)
    expect(fake.objects.has(rbKey('demo', bindings(fake).find(item => item.startsWith('demo/'))!.split('/')[2]))).toBe(true)
    expect(store.audit.filter(entry => entry.id === id(2001)).map(entry => entry.action)).toEqual(['AssignmentFailed'])
    expect((await store.get(id(2002)))!.state).toBe('Pending')
    expect(fake.objects.has(rbKey('default', fresh))).toBe(true)
    expect(nsOf(await access.entries(), LOCAL_DEV)).toEqual(['demo'])
  })

  it('rolls back an interrupted first create with its own ServiceAccount, and queues its kubeconfigs', async () => {
    const { access, fake, store } = await setup()
    const sa = serviceAccountName({ environmentId: route.environmentId, tenantId: route.tenantId, clusterId, method: 'Local', identityId: OTHER_DEV })
    const saUid = randomUUID()
    fake.objects.set(saKey(sa), { uid: saUid, body: { metadata: { name: sa, labels: { [MANAGED_BY]: 'console', [ASSIGNMENT_ID]: id(2003) } } } })
    const binding = interrupted(store, fake, { key: id(2003), who: OTHER_DEV, namespace: 'demo', serviceAccount: sa })
    await access.reconcile()
    expect([fake.objects.has(rbKey('demo', binding)), fake.objects.has(saKey(sa))]).toEqual([false, false])
    expect((await store.get(id(2003)))!).toMatchObject({ state: 'Failed', service_account_uid: saUid, target_status: { serviceAccount: 'Absent' } })
    expect(store.credentialsRetired).toContain(saUid)
  })

  it('sweeps leftovers of this installation\'s records (Failed, Revoked, copies); never an object it cannot attribute', async () => {
    const { access, fake, store } = await setup()
    const { assignments: [kept] } = await access.create(ACTOR, assign(), 'c')
    const { assignments: [gone] } = await access.create(ACTOR, assign({ identityId: OTHER_DEV }), 'c')
    const goneBinding = bindings(fake).find(item => item.includes(gone.serviceAccount))!.split('/')[2]
    const goneSa = fake.objects.get(saKey(gone.serviceAccount))!
    // Revoked in the database while Kubernetes kept its objects (for example a restored backup).
    Object.assign(store.rows.get(gone.id)!, { state: 'Revoked' })
    // A copy of the kept record's binding under its label in another namespace.
    const keptBinding = bindings(fake).find(item => item.includes(kept.serviceAccount))!.split('/')[2]
    const copy = structuredClone(fake.objects.get(rbKey('demo', keptBinding))!)
    ;(copy.body as unknown as { metadata: { namespace: string } }).metadata.namespace = 'team-a'
    fake.objects.set(rbKey('team-a', keptBinding), copy)
    // Console-labelled, but no record of this installation.
    fake.objects.set(rbKey('team-a', 'ok-dev-ffffffffffff-12345678'), { uid: randomUUID(), body: { metadata: { name: 'ok-dev-ffffffffffff-12345678', namespace: 'team-a',
      labels: { [MANAGED_BY]: 'console', [ASSIGNMENT_ID]: id(3999) } } } as unknown as Call['body'] })
    await access.reconcile()
    expect(fake.objects.has(rbKey('demo', goneBinding))).toBe(false)
    expect(fake.objects.has(saKey(gone.serviceAccount))).toBe(false)
    expect(store.credentialsRetired).toContain(goneSa.uid)
    expect(fake.objects.has(rbKey('team-a', keptBinding))).toBe(false)
    expect(fake.objects.has(rbKey('demo', keptBinding))).toBe(true)
    expect(fake.objects.has(rbKey('team-a', 'ok-dev-ffffffffffff-12345678'))).toBe(true)
    // UID-confirmed deletes.
    expect(fake.calls.filter(call => call.method === 'DELETE' && call.path.endsWith(goneBinding)).every(call =>
      (call.body as unknown as { preconditions?: { uid: string } }).preconditions?.uid)).toBe(true)
  })

  it('a ServiceAccount deleted or replaced outside the Console: R1 and issuance stop at once; the reconcile fences it (Missing)', async () => {
    let clock = Date.now()
    const { access, fake, store } = await setup({ now: () => clock })
    const { assignments: [viewer] } = await access.create(ACTOR, assign(), 'c')
    const sa = viewer.serviceAccount
    const first = fake.objects.get(saKey(sa))!.uid
    const binding = bindings(fake).find(item => item.includes(sa))!
    expect(nsOf(await access.entries(), LOCAL_DEV)).toEqual(['demo'])
    // Replaced: same name and labels, another instance (it would inherit the RoleBinding by name).
    fake.objects.set(saKey(sa), { uid: randomUUID(), body: fake.objects.get(saKey(sa))!.body })
    clock += 10_001
    expect(nsOf(await access.entries(), LOCAL_DEV)).toEqual([])
    expect(await access.mapping(clusterId, subject)).toBeUndefined()
    await access.reconcile()
    expect(fake.objects.has(saKey(sa))).toBe(false)
    expect(bindings(fake)).not.toContain(binding)
    const row = (await store.get(viewer.id))!
    expect(row).toMatchObject({ state: 'Applied', service_account_uid: first, target_status: { serviceAccount: 'Missing',
      namespaces: { demo: { binding: 'Skipped', reason: 'service-account-missing' } } } })
    expect(store.credentialsRetired).toContain(first)
    // Stable: nothing re-created, nothing written on the next pass.
    const writes = fake.writes().length
    await access.reconcile()
    expect([fake.writes().length, fake.objects.has(saKey(sa))]).toEqual([writes, false])
    // The broken access is never extended; removing it and assigning again works.
    expect(await code(access.create(ACTOR, assign({ namespaces: ['team-a'] }), 'c'))).toBe('409 SERVICE_ACCOUNT_MISSING')
    expect((await access.revoke(ACTOR, viewer.id, 'r')).revoked).toBe(true)
    const { assignments: [again] } = await access.create(ACTOR, assign(), 'c')
    expect(again.state).toBe('Applied')
    expect(nsOf(await access.entries(), LOCAL_DEV)).toEqual(['demo'])
  })

  it('fails closed without the readback: no R1 entries or mapping, nothing restored, rolled back or swept', async () => {
    const { access, fake, store } = await setup()
    await access.create(ACTOR, assign(), 'c')
    fake.behaviour.forbidServiceAccountList = true
    fake.behaviour.forbidBindingsList = true
    interrupted(store, fake, { key: id(2004), who: OTHER_DEV, namespace: 'team-a', serviceAccount: 'ok-dev-aaaaaaaaaaaa' })
    const deletes = fake.calls.filter(call => call.method === 'DELETE').length
    await access.reconcile()
    expect(fake.calls.filter(call => call.method === 'DELETE').length).toBe(deletes)
    expect((await store.get(id(2004)))!.state).toBe('Pending')
    expect(await access.entries()).toEqual([])
    expect(await access.mapping(clusterId, subject)).toBeUndefined()
  })
})

describe('ServiceAccount grants (OK-269 D)', () => {
  it('finds any ServiceAccount with a RoleBinding or ClusterRoleBinding (as ServiceAccount, User or namespace group), not cluster-wide groups', () => {
    expect([...serviceAccountGrantNamespaces([
      { metadata: { name: 'a', namespace: 'x' }, subjects: [{ kind: 'ServiceAccount', name: 'default' }] },
      { metadata: { name: 'b', namespace: 'y' }, subjects: [{ kind: 'ServiceAccount', name: 'default', namespace: 'z' }] },
      { metadata: { name: 'c' }, subjects: [{ kind: 'Group', name: 'system:serviceaccounts:w' }] },
      { metadata: { name: 'd' }, subjects: [{ kind: 'Group', name: 'system:serviceaccounts' }, { kind: 'Group', name: 'system:authenticated' }] },
      { metadata: { name: 'e', namespace: 'v' }, subjects: [{ kind: 'ServiceAccount', name: 'builder' }] },
      { metadata: { name: 'g' }, subjects: [{ kind: 'User', name: 'system:serviceaccount:u:deployer' }, { kind: 'User', name: 'alice' }] },
      { metadata: { name: 'f' } },
    ])].sort()).toEqual(['u', 'v', 'w', 'x', 'z'])
  })

  it('ignores ServiceAccounts the cluster owner lists as developer-usable there, never the namespace group', () => {
    const usable = new Map([['v', new Set(['builder'])], ['w', new Set(['default'])]])
    expect([...serviceAccountGrantNamespaces([
      { metadata: { name: 'e', namespace: 'v' }, subjects: [{ kind: 'ServiceAccount', name: 'builder' }] },
      { metadata: { name: 'h' }, subjects: [{ kind: 'User', name: 'system:serviceaccount:v:builder' }] },
      { metadata: { name: 'c' }, subjects: [{ kind: 'Group', name: 'system:serviceaccounts:w' }] },
      { metadata: { name: 'i', namespace: 'x' }, subjects: [{ kind: 'ServiceAccount', name: 'builder', namespace: 'w' }] },
    ], usable)].sort()).toEqual(['w'])
  })
})

describe('Native Access readiness in the Cluster access list (UAM-3a)', () => {
  it('lists every activated cluster, Not set up ones included, and offers only Ready clusters with a ready writer', async () => {
    const profiles = await load([{ ...target, nativeIssuer: nativeIssuer(1, { writer: writer(1) }) }])
    const fake = fakeWriter()
    const ready = { ready: true, expiresAt: '2030-01-01T00:00:00.000Z' }
    const access = createAccessAssignments({ store: memoryStore(), profiles, writers: { get: (cluster: string) => (cluster === clusterId ? { ...fake, health: () => ready } : undefined) },
      environmentId: route.environmentId, tenantId: route.tenantId, issuerHealth: () => ready,
      catalogue: async () => [{ clusterId, clusterName: route.clusterName, binding: 'Pull', clusterUid: target.clusterUid },
        { clusterId: 'cluster-later', clusterName: 'later', binding: 'Outbound', clusterUid: id(99) }] })
    const { clusters } = await access.list()
    expect(clusters.map((item: { clusterId: string, state: string, assignable: boolean }) => [item.clusterId, item.state, item.assignable]))
      .toEqual([[clusterId, 'Ready', true], ['cluster-later', 'NotSetUp', false]].sort((a, b) => String(a[0]).localeCompare(String(b[0]))))
    expect(clusters.find((item: { clusterId: string }) => item.clusterId === 'cluster-later')).toMatchObject({ action: 'setup', writer: 'NotConfigured', namespaces: [] })
  })
  it('falls back to the configured clusters when the catalogue cannot be read', async () => {
    const profiles = await load([{ ...target, nativeIssuer: nativeIssuer(1, { writer: writer(1) }) }])
    const access = createAccessAssignments({ store: memoryStore(), profiles, writers: { get: () => undefined },
      environmentId: route.environmentId, tenantId: route.tenantId, catalogue: async () => { throw new Error('down') } })
    const { clusters } = await access.list()
    expect(clusters).toHaveLength(1)
    expect(clusters[0]).toMatchObject({ clusterId, state: 'Degraded', assignable: false })
  })
})

describe('UAM-3a: federated identities bound to provider, issuer and immutable subject', () => {
  const ISSUER = 'https://idp.example.test/realms/ok'
  const DIR = '77777777-7777-4777-8777-777777777777'
  const OWN_DIR = '88888888-8888-4888-8888-888888888888'
  async function directorySetup({ issuer = ISSUER, store = memoryStore(), clock = { t: Date.now() } } = {}) {
    const entries = new Map<string, Record<string, string>>([
      [DIR, { id: DIR, provider_id: 'kc', subject_id: 'sub-dir', state: 'Active', display_name: 'Dana' }],
      [OWN_DIR, { id: OWN_DIR, provider_id: 'kc', subject_id: 'sub-own', state: 'Active', display_name: 'Own (signed in)' }],
    ])
    const directory = {
      byId: async (key: string) => entries.get(key),
      bySubject: async ({ providerId, subjectId }: Record<string, string>) => [...entries.values()].find(row => row.provider_id === providerId && row.subject_id === subjectId),
      list: async () => [...entries.values()],
    }
    const base = await setup({ store, now: () => clock.t })
    const access = createAccessAssignments({ store, profiles: base.profiles, writers: { get: (cluster: string) => (cluster === clusterId ? base.fake : undefined) },
      fileEntries: nativeAssignments(base.profiles, federated), federated: () => federated, environmentId: route.environmentId, tenantId: route.tenantId,
      now: () => clock.t, providerId: 'kc', oidcIssuer: issuer, directory })
    return { ...base, access, entries, clock }
  }
  const dana = { id: `oidc-user-${DIR}`, method: 'OIDC', providerId: 'kc', subjectId: 'sub-dir' }

  it('assigns a directory user without subjects.json; the record carries provider, issuer and subject, never a name or email', async () => {
    const { access, store } = await directorySetup()
    const { assignments: [record] } = await access.create(ACTOR, assign({ method: 'OIDC', identityId: `oidc-user-${DIR}` }), 'c')
    expect(record).toMatchObject({ identityId: `oidc-user-${DIR}`, subjectBound: true, state: 'Applied' })
    expect(record).not.toHaveProperty('subjectId')
    expect(await store.get(record.id)).toMatchObject({ provider_id: 'kc', issuer: ISSUER, subject_id: 'sub-dir' })
    expect((await access.entries()).map(entry => entry.identityId)).toEqual([`oidc-user-${DIR}`])
    expect(await access.mapping(clusterId, dana)).toMatchObject({ owner: 'console', namespace: 'demo' })
    expect(await access.holdsNativeAccess({ providerId: 'kc', subjectId: 'sub-dir', identityId: dana.id })).toBe(true)
    // The Console identity alone never matches: another subject presenting the same id gets nothing.
    expect(await access.mapping(clusterId, { ...dana, subjectId: 'sub-other' })).toBeUndefined()
    expect(await access.mapping(clusterId, { ...dana, providerId: 'other-idp' })).toBeUndefined()
    expect((await access.list()).federatedUsers).toEqual(expect.arrayContaining([{ identityId: `oidc-user-${DIR}`, displayName: 'Dana', source: 'directory' }]))
  })

  it('a subjects.json user is keyed by its configured identity and also serves its directory sign-in; one ServiceAccount per person', async () => {
    const { access, store } = await directorySetup()
    const { assignments: [first] } = await access.create(ACTOR, assign({ method: 'OIDC', identityId: `oidc-user-${OWN_DIR}` }), 'c')
    expect(first.identityId).toBe('own-id')
    expect(await store.get(first.id)).toMatchObject({ subject_id: 'sub-own', issuer: ISSUER })
    const { assignments: [second] } = await access.create(ACTOR, assign({ method: 'OIDC', identityId: 'own-id', namespaces: ['team-a'] }), 'c')
    expect(second.serviceAccount).toBe(first.serviceAccount)
    expect(new Set((await access.entries()).map(entry => entry.identityId))).toEqual(new Set(['own-id', `oidc-user-${OWN_DIR}`]))
    // Listed once, under the identity it signs in as.
    expect((await access.list()).federatedUsers?.filter((user: { displayName: string }) => user.displayName.startsWith('Own'))).toEqual([{ identityId: 'own-id', displayName: 'Own', source: 'configuration' }])
  })

  it('a disabled directory entry, an unknown entry or a changed issuer grants nothing (fail closed)', async () => {
    const store = memoryStore()
    const { access, entries, clock } = await directorySetup({ store })
    await access.create(ACTOR, assign({ method: 'OIDC', identityId: `oidc-user-${DIR}` }), 'c')
    expect(await code(access.create(ACTOR, assign({ method: 'OIDC', identityId: 'oidc-user-99999999-9999-4999-8999-999999999999' }), 'c'))).toBe('400 UNKNOWN_IDENTITY')
    expect(await code(access.create(ACTOR, assign({ method: 'OIDC', identityId: 'dana@example.test' }), 'c'))).toBe('400 UNKNOWN_IDENTITY')
    entries.get(DIR)!.state = 'Disabled'
    clock.t += 11_000
    expect(await access.entries()).toEqual([])
    expect(await access.mapping(clusterId, dana)).toBeUndefined()
    expect(await access.holdsNativeAccess({ providerId: 'kc', subjectId: 'sub-dir', identityId: dana.id })).toBe(false)
    expect(await code(access.create(ACTOR, assign({ method: 'OIDC', identityId: `oidc-user-${DIR}`, namespaces: ['team-a'] }), 'c'))).toBe('400 UNKNOWN_IDENTITY')
    entries.get(DIR)!.state = 'Active'
    const moved = await directorySetup({ store, issuer: 'https://other-idp.example.test/realms/ok' })
    expect(await moved.access.entries()).toEqual([])
    expect(await moved.access.mapping(clusterId, dana)).toBeUndefined()
  })

  it('without a configured issuer only the unchanged subjects.json path remains (legacy records keep matching by identity)', async () => {
    const { access, store } = await directorySetup({ issuer: '' })
    expect(await code(access.create(ACTOR, assign({ method: 'OIDC', identityId: `oidc-user-${DIR}` }), 'c'))).toBe('400 UNKNOWN_IDENTITY')
    const { assignments: [record] } = await access.create(ACTOR, assign({ method: 'OIDC', identityId: 'own-id' }), 'c')
    expect(await store.get(record.id)).toMatchObject({ subject_id: null })
    expect((await access.entries()).map(entry => entry.identityId)).toEqual(['own-id'])
  })
})

describe('UAM-3a D5: explicitly named clusters', () => {
  it('applies one assignment per named cluster and reports each cluster on its own', async () => {
    const { access, fake } = await setup()
    const { clusterId: _single, ...rest } = assign()
    void _single
    const { results } = await access.createMany(ACTOR, { ...rest, clusterIds: [clusterId, 'cluster-unknown'] }, 'corr')
    expect(results).toHaveLength(2)
    expect(results[0]).toMatchObject({ clusterId, applied: true })
    expect(results[0].assignments[0]).toMatchObject({ clusterId, namespace: 'demo', level: 'Viewer' })
    expect(results[1]).toEqual({ clusterId: 'cluster-unknown', error: 'UNKNOWN_CLUSTER', status: 404 })
    expect(bindings(fake)).toHaveLength(1)
  })

  it('m4: reports an unexpected error on one cluster as that cluster\'s result and still attempts the others', async () => {
    const store = memoryStore()
    const { access } = await setup({ store })
    const { clusterId: _single, ...rest } = assign()
    void _single
    store.live = async () => { throw new Error('database unavailable') }
    const quiet = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const { results } = await access.createMany(ACTOR, { ...rest, clusterIds: [clusterId, 'cluster-unknown'] }, 'corr')
      expect(results).toEqual([{ clusterId, error: 'FAILED', status: 500 }, { clusterId: 'cluster-unknown', error: 'UNKNOWN_CLUSTER', status: 404 }])
      expect(quiet).toHaveBeenCalledWith(expect.stringContaining('access-assignment-failed'))
    } finally { quiet.mockRestore() }
  })

  it.each([
    ['no cluster', { clusterIds: [] }],
    ['a duplicate cluster', { clusterIds: [clusterId, clusterId] }],
    ['a single and a list', { clusterIds: [clusterId], clusterId }],
    ['more than 20 clusters', { clusterIds: Array.from({ length: 21 }, (_, n) => `cluster-${n}`) }],
    ['a wildcard-like value', { clusterIds: [''] }],
    ['an invalid shape for every cluster', { clusterIds: [clusterId], namespaces: ['Not_A_Label'] }],
  ])('refuses %s before any write', async (_, overrides) => {
    const { access, fake } = await setup()
    const { clusterId: _single, ...rest } = assign()
    void _single
    expect(await code(access.createMany(ACTOR, { ...rest, ...overrides }, 'corr'))).toBe('400 INVALID')
    expect(bindings(fake)).toEqual([])
  })
})

describe('UAM-3a independent qualification B1: one ServiceAccount per person', () => {
  const ISSUER = 'https://idp.example.test/realms/ok'
  const X = '11111111-1111-4111-8111-111111111111'
  const Y = '22222222-2222-4222-8222-222222222222'
  const entries = new Map<string, Record<string, string>>([
    [X, { id: X, provider_id: 'kc', subject_id: 'sub-x', state: 'Active', display_name: 'Alice (old)' }],
    [Y, { id: Y, provider_id: 'kc', subject_id: 'sub-y', state: 'Active', display_name: 'Alice (new)' }],
  ])
  const directory = {
    byId: async (key: string) => entries.get(key),
    bySubject: async ({ providerId, subjectId }: Record<string, string>) => [...entries.values()].find(row => row.provider_id === providerId && row.subject_id === subjectId),
    list: async () => [...entries.values()],
  }
  const mk = (sub: string) => federatedEntries([{ providerSubject: sub, identityId: 'alice', displayName: 'Alice', tenantIds: [route.tenantId], permissions: ['clusters.read'], assurance: ['Federated'] }],
    { providerId: 'kc', environmentId: route.environmentId })
  const oldPerson = { id: `oidc-user-${X}`, method: 'OIDC', providerId: 'kc', subjectId: 'sub-x' }
  const newPerson = { id: 'alice', method: 'OIDC', providerId: 'kc', subjectId: 'sub-y' }

  async function world() {
    const state = { fed: mk('sub-x'), t: Date.now() }
    const store = memoryStore()
    const base = await setup({ store, now: () => state.t })
    const access = createAccessAssignments({ store, profiles: base.profiles, writers: { get: (cluster: string) => (cluster === clusterId ? base.fake : undefined) },
      fileEntries: [], federated: () => state.fed, environmentId: route.environmentId, tenantId: route.tenantId,
      now: () => state.t, providerId: 'kc', oidcIssuer: ISSUER, directory })
    return { state, store, access }
  }

  it('refuses an assignment for an identity re-pointed at another person while the earlier person has access', async () => {
    const { state, store, access } = await world()
    const { assignments: [r1] } = await access.create(ACTOR, assign({ method: 'OIDC', identityId: 'alice', namespaces: ['demo'] }), 'c')
    expect(await store.get(r1.id)).toMatchObject({ subject_id: 'sub-x' })
    state.fed = mk('sub-y')
    state.t += 11_000
    expect(await code(access.create(ACTOR, assign({ method: 'OIDC', identityId: 'alice', namespaces: ['team-a'], level: 'Editor' }), 'c'))).toBe('409 IDENTITY_REASSIGNED')
    // The earlier person keeps exactly their own access; the new person gets nothing of it.
    expect((await access.mapping(clusterId, oldPerson))?.serviceAccount?.name).toBe(r1.serviceAccount)
    expect(await access.mapping(clusterId, newPerson)).toBeUndefined()
    // Once the earlier access is removed, the new person's ServiceAccount is a different one.
    await access.revoke(ACTOR, r1.id, 'r')
    state.t += 11_000
    const { assignments: [r2] } = await access.create(ACTOR, assign({ method: 'OIDC', identityId: 'alice', namespaces: ['team-a'] }), 'c')
    expect(r2.serviceAccount).not.toBe(r1.serviceAccount)
    expect(await access.mapping(clusterId, oldPerson)).toBeUndefined()
  })

  it('binds records from before 1.4.0 to their person at the first 1.4.0 assignment (adoption), so they never follow a re-pointed entry', async () => {
    const { state, store, access } = await world()
    const { assignments: [legacy] } = await access.create(ACTOR, assign({ method: 'OIDC', identityId: 'alice', namespaces: ['demo'] }), 'c')
    // As written by 1.3.0: no subject.
    Object.assign(store.rows.get(legacy.id)!, { provider_id: null, issuer: null, subject_id: null })
    state.t += 11_000
    const { assignments: [fresh] } = await access.create(ACTOR, assign({ method: 'OIDC', identityId: 'alice', namespaces: ['team-a'] }), 'c')
    expect(fresh.serviceAccount).toBe(legacy.serviceAccount)
    expect(await store.get(legacy.id)).toMatchObject({ provider_id: 'kc', issuer: ISSUER, subject_id: 'sub-x' })
    expect(store.audit.some(item => item.action === 'AssignmentReconciled' && item.id === legacy.id)).toBe(true)
    state.fed = mk('sub-y')
    state.t += 11_000
    expect(await access.mapping(clusterId, newPerson)).toBeUndefined()
    expect((await access.mapping(clusterId, oldPerson))?.serviceAccount?.name).toBe(legacy.serviceAccount)
  })
})

describe('UAM-3b: cluster-wide read for all-namespaces assignments (ADR-052 §6)', () => {
  const crbKey = (name: string) => `${RB}/clusterrolebindings/${name}`
  const crbs = (fake: ReturnType<typeof fakeWriter>) => [...fake.objects.keys()].filter(key => key.startsWith(`${RB}/clusterrolebindings/`)).map(key => key.split('/').at(-1)!).sort()
  const all = (overrides: Record<string, unknown> = {}) => assign({ namespaces: undefined, allNamespaces: true, ...overrides })
  type ClusterView = View & { clusterRead?: { status: string, reason?: string } }
  const clusterOf = async (store: ReturnType<typeof memoryStore>, key: string) => ((await store.get(key))!.target_status as { cluster?: Record<string, string> }).cluster
  // Everything but `default` and `legacy` (neither enforces Pod Security restricted) is protected; with them, nothing is assignable.
  const MOST = ['kube-*', 'openkubes-*', 'argocd', 'demo', 'team-*']
  const EVERY = [...MOST, 'default', 'legacy']

  it('Viewer, all namespaces: one ClusterRoleBinding of its own ServiceAccount to the cluster viewer, plus the namespace bindings', async () => {
    const { access, fake, store } = await setup({ clusterViewer: 'ready' })
    const { assignments: [viewer], applied } = await access.create(ACTOR, all(), 'c')
    expect(applied).toBe(true)
    const name = bindings(fake).find(item => item.startsWith('demo/'))!.split('/')[2]
    expect(crbs(fake)).toEqual([name])
    expect(fake.objects.get(crbKey(name))!.body).toEqual({ apiVersion: 'rbac.authorization.k8s.io/v1', kind: 'ClusterRoleBinding',
      metadata: { name, labels: { [MANAGED_BY]: 'console', [ASSIGNMENT_ID]: viewer.id, [SERVICE_ACCOUNT_LABEL]: viewer.serviceAccount } },
      roleRef: { apiGroup: 'rbac.authorization.k8s.io', kind: 'ClusterRole', name: 'openkubes-access-cluster-viewer' },
      subjects: [{ kind: 'ServiceAccount', name: viewer.serviceAccount, namespace: 'openkubes-access' }] })
    expect((viewer as ClusterView).clusterRead).toEqual({ status: 'Applied' })
    expect((viewer as View).namespaces.filter(item => item.status === 'Applied').map(item => item.name)).toEqual(['default', 'demo', 'legacy', 'team-a'])
    expect(await access.mapping(clusterId, subject)).toMatchObject({ serviceAccount: { name: viewer.serviceAccount } })
    expect((await access.mapping(clusterId, subject))!.namespace).toBeUndefined()
    expect((await access.list()).clusters[0].clusterRead).toBe('Ready')
    // Stable: an intact binding is neither rewritten nor audited.
    const [writes, audits] = [fake.writes().length, store.audit.length]
    await access.reconcile()
    expect([fake.writes().length, store.audit.length]).toEqual([writes, audits])
  })

  it('namespace-scoped records never get cluster-wide read', async () => {
    const { access, fake } = await setup({ clusterViewer: 'ready' })
    const { assignments } = await access.create(ACTOR, assign({ namespaces: ['demo', 'team-a'], level: 'Editor' }), 'c')
    expect(crbs(fake)).toEqual([])
    expect(assignments.every((item: ClusterView) => item.clusterRead === undefined)).toBe(true)
    expect(fake.writes().some(call => call.path.includes('clusterrolebindings'))).toBe(false)
  })

  it('OK-294 adjusted: Viewer for all namespaces is effective with every namespace protected (cluster-wide read only)', async () => {
    const { access, fake } = await setup({ clusterViewer: 'ready', protectedNamespaces: EVERY })
    const { assignments: [viewer], applied } = await access.create(ACTOR, all(), 'c')
    expect(applied).toBe(true)
    expect((viewer as View).namespaces.every(item => item.status === 'Skipped')).toBe(true)
    expect((viewer as ClusterView).clusterRead).toEqual({ status: 'Applied' })
    expect(crbs(fake)).toHaveLength(1)
    // The kubeconfig can be issued (cluster-wide read); R1 gets no entry (Console views follow Console access).
    expect(await access.mapping(clusterId, subject)).toMatchObject({ serviceAccount: { name: viewer.serviceAccount } })
    expect(await access.entries()).toEqual([])
  })

  it('OK-294 adjusted: Editor for all namespaces needs a namespace that qualifies for Editor (409 NO_EDITOR_NAMESPACE, nothing written)', async () => {
    const { access, fake, store } = await setup({ clusterViewer: 'ready', protectedNamespaces: MOST })
    expect(await code(access.create(ACTOR, all({ level: 'Editor' }), 'c'))).toBe('409 NO_EDITOR_NAMESPACE')
    expect([fake.writes(), store.audit]).toEqual([[], []])
    // With a restricted namespace: cluster-wide read plus Editor only there.
    const second = await setup({ clusterViewer: 'ready' })
    const { assignments: [editor] } = await second.access.create(ACTOR, all({ level: 'Editor' }), 'c')
    expect((editor as View).namespaces.filter(item => item.status === 'Applied').map(item => item.name)).toEqual(['demo', 'team-a'])
    expect((editor as ClusterView).clusterRead).toEqual({ status: 'Applied' })
    expect(crbs(second.fake)).toHaveLength(1)
    expect(second.fake.objects.get(crbKey(crbs(second.fake)[0]))!.body).toMatchObject({ roleRef: { name: 'openkubes-access-cluster-viewer' } })
  })

  it('upgrade compatibility: on a 1.4 access setup, all namespaces behaves as before and never tries a ClusterRoleBinding', async () => {
    for (const setupState of ['absent', 'forbidden'] as const) {
      const { access, fake, store } = await setup({ clusterViewer: setupState })
      const { assignments: [viewer] } = await access.create(ACTOR, all(), 'c')
      expect((viewer as ClusterView).clusterRead).toEqual({ status: 'Skipped', reason: 'access-setup-update-required' })
      expect(fake.writes().some(call => call.path.includes('clusterrolebindings'))).toBe(false)
      expect((await access.list()).clusters[0].clusterRead).toBe('UpdateRequired')
      // OK-294 as in 1.4: nothing bindable is still refused there.
      const blocked = await setup({ clusterViewer: setupState, protectedNamespaces: EVERY })
      expect(await code(blocked.access.create(ACTOR, all(), 'c'))).toBe('409 NO_EFFECTIVE_NAMESPACE')
      // Removal never needs ClusterRoleBinding verbs the 1.4 writer lacks.
      expect((await access.revoke(ACTOR, viewer.id, 'r')).revoked).toBe(true)
      expect(fake.calls.some(call => call.method === 'DELETE' && call.path.includes('clusterrolebindings'))).toBe(false)
      expect((await store.get(viewer.id))!.state).toBe('Revoked')
    }
  })

  it('upgrade: once the owner applies the current setup, the reconcile adds cluster-wide read to existing all-namespaces records (audited)', async () => {
    const { access, fake, store } = await setup()
    const { assignments: [viewer] } = await access.create(ACTOR, all(), 'c')
    const { assignments: [scoped] } = await access.create(ACTOR, assign({ identityId: OTHER_DEV }), 'c')
    fake.behaviour.clusterViewer = 'ready'
    await access.reconcile()
    expect(crbs(fake)).toEqual([`${viewer.serviceAccount}-${viewer.id.replaceAll('-', '').slice(0, 8)}`])
    expect(await clusterOf(store, viewer.id)).toEqual({ binding: 'Applied' })
    expect(await clusterOf(store, scoped.id)).toBeUndefined()
    expect(store.audit.at(-1)).toMatchObject({ action: 'AssignmentReconciled', id: viewer.id })
  })

  it('an altered cluster viewer is never bound to: the binding is removed (fail closed) and the withdrawal reported', async () => {
    const withdrawn: string[] = []
    const { access, fake, store } = await setup({ clusterViewer: 'ready', protectedNamespaces: EVERY, onWithdrawn: (_c, sa) => withdrawn.push(sa) })
    const { assignments: [viewer] } = await access.create(ACTOR, all(), 'c')
    fake.behaviour.clusterViewer = 'changed'
    await access.reconcile()
    expect(crbs(fake)).toEqual([])
    expect(await clusterOf(store, viewer.id)).toEqual({ binding: 'Skipped', reason: 'access-setup-changed' })
    expect(withdrawn).toContain(viewer.serviceAccount)
    // Nothing left to issue for (every namespace is protected).
    expect(await access.mapping(clusterId, subject)).toBeUndefined()
    expect((await access.list()).clusters[0].clusterRead).toBe('Changed')
    // Restored: bound again.
    fake.behaviour.clusterViewer = 'ready'
    await access.reconcile()
    expect(crbs(fake)).toHaveLength(1)
  })

  it('an unobservable setup keeps the recorded status: nothing bound or removed on a guess', async () => {
    const { access, fake, store } = await setup({ clusterViewer: 'ready' })
    const { assignments: [viewer] } = await access.create(ACTOR, all(), 'c')
    fake.behaviour.clusterViewer = 'error'
    const writes = fake.writes().length
    await access.reconcile()
    expect(fake.writes().length).toBe(writes)
    expect(await clusterOf(store, viewer.id)).toEqual({ binding: 'Applied' })
    // But nothing is issued on the cluster-wide read alone once the setup cannot be confirmed (after the 10 s window).
    let clock = Date.now()
    const viewerOnly = await setup({ clusterViewer: 'ready', protectedNamespaces: EVERY, now: () => clock })
    await viewerOnly.access.create(ACTOR, all(), 'c')
    viewerOnly.fake.behaviour.clusterViewer = 'error'
    expect(await viewerOnly.access.mapping(clusterId, subject)).toBeDefined()
    clock += 10_001
    expect(await viewerOnly.access.mapping(clusterId, subject)).toBeUndefined()
  })

  it('removal: the ClusterRoleBinding is deleted with the record; Revoked only once Kubernetes confirmed it', async () => {
    const withdrawn: string[] = []
    const { access, fake, store } = await setup({ clusterViewer: 'ready', onWithdrawn: (_c, sa) => withdrawn.push(sa) })
    const { assignments: [viewer] } = await access.create(ACTOR, all(), 'c')
    const [name] = crbs(fake)
    fake.behaviour.keepOnDelete = true
    const pending = await access.revoke(ACTOR, viewer.id, 'r')
    expect(pending).toMatchObject({ revoked: false, pending: 'removal-unconfirmed' })
    expect((await store.get(viewer.id))!.target_status).toMatchObject({ cluster: { binding: 'Applied', reason: 'removal-unconfirmed' } })
    expect(withdrawn).toContain(viewer.serviceAccount)
    expect(await access.mapping(clusterId, subject)).toBeUndefined()
    fake.behaviour.keepOnDelete = false
    await access.reconcile()
    expect(crbs(fake)).toEqual([])
    expect((await store.get(viewer.id))!).toMatchObject({ state: 'Revoked', target_status: { cluster: { binding: 'Removed' } } })
    expect(fake.calls.filter(call => call.method === 'DELETE' && call.path === crbKey(name)).length).toBeGreaterThan(0)
  })

  it('removing the all-namespaces record keeps the person\'s namespace access and drops only the cluster-wide read', async () => {
    const { access, fake } = await setup({ clusterViewer: 'ready', protectedNamespaces: ['kube-*', 'openkubes-*', 'argocd', 'default', 'legacy', 'demo'] })
    const { assignments: [scoped] } = await access.create(ACTOR, assign({ namespaces: ['team-a'], level: 'Editor' }), 'c')
    const { assignments: [wide] } = await access.create(ACTOR, all(), 'c')
    expect(wide.serviceAccount).toBe(scoped.serviceAccount)
    expect(crbs(fake)).toHaveLength(1)
    expect((await access.mapping(clusterId, subject))!.namespace).toBeUndefined()
    expect((await access.revoke(ACTOR, wide.id, 'r')).revoked).toBe(true)
    expect(crbs(fake)).toEqual([])
    expect(fake.objects.has(saKey(wide.serviceAccount))).toBe(true)
    expect((await access.mapping(clusterId, subject))!.namespace).toBe('team-a')
  })

  it('reconcile replaces a deleted or altered ClusterRoleBinding (repairedAt) instead of trusting the recorded status', async () => {
    const { access, fake, store } = await setup({ clusterViewer: 'ready' })
    const { assignments: [viewer] } = await access.create(ACTOR, all(), 'c')
    const [name] = crbs(fake)
    fake.objects.delete(crbKey(name))
    await access.reconcile()
    expect(crbs(fake)).toEqual([name])
    expect(await clusterOf(store, viewer.id)).toMatchObject({ binding: 'Applied', repairedAt: expect.any(String) })
    const tampered = fake.objects.get(crbKey(name))!
    ;(tampered.body as unknown as { roleRef: { name: string } }).roleRef.name = 'cluster-admin'
    await access.reconcile()
    const repaired = fake.objects.get(crbKey(name))!
    expect(repaired.uid).not.toBe(tampered.uid)
    expect(repaired.body).toMatchObject({ roleRef: { name: 'openkubes-access-cluster-viewer' } })
  })

  it('a refused ClusterRoleBinding is reported Failed and retried by the reconcile; the record keeps its namespace access', async () => {
    const { access, fake, store } = await setup({ clusterViewer: 'ready' })
    fake.behaviour.refuseClusterBinding = true
    const { assignments: [viewer], applied } = await access.create(ACTOR, all(), 'c')
    expect(applied).toBe(true)
    expect((viewer as ClusterView).clusterRead).toEqual({ status: 'Failed' })
    fake.behaviour.refuseClusterBinding = false
    await access.reconcile()
    expect(await clusterOf(store, viewer.id)).toEqual({ binding: 'Applied' })
  })

  it('a ServiceAccount replaced outside the Console: the ClusterRoleBinding goes too (no inherited cluster-wide read)', async () => {
    let clock = Date.now()
    const { access, fake, store } = await setup({ clusterViewer: 'ready', now: () => clock })
    const { assignments: [viewer] } = await access.create(ACTOR, all(), 'c')
    const sa = viewer.serviceAccount
    fake.objects.set(saKey(sa), { uid: randomUUID(), body: fake.objects.get(saKey(sa))!.body })
    clock += 10_001
    expect(await access.mapping(clusterId, subject)).toBeUndefined()
    await access.reconcile()
    expect(crbs(fake)).toEqual([])
    expect(await clusterOf(store, viewer.id)).toEqual({ binding: 'Skipped', reason: 'service-account-missing' })
  })

  it('sweeps a ClusterRoleBinding no record holds (revoked, interrupted, renamed); never one it cannot attribute', async () => {
    const { access, fake, store } = await setup({ clusterViewer: 'ready' })
    const { assignments: [gone] } = await access.create(ACTOR, all({ identityId: OTHER_DEV }), 'c')
    const { assignments: [kept] } = await access.create(ACTOR, all(), 'c')
    const goneName = crbs(fake).find(item => item.startsWith(gone.serviceAccount))!
    const keptName = crbs(fake).find(item => item.startsWith(kept.serviceAccount))!
    Object.assign(store.rows.get(gone.id)!, { state: 'Revoked' })
    // A copy of the kept record's binding under another name, and a foreign Console-labelled one.
    const copy = structuredClone(fake.objects.get(crbKey(keptName))!)
    ;(copy.body as unknown as { metadata: { name: string } }).metadata.name = `${kept.serviceAccount}-copy`
    fake.objects.set(crbKey(`${kept.serviceAccount}-copy`), copy)
    fake.objects.set(crbKey('ok-dev-ffffffffffff-12345678'), { uid: randomUUID(), body: { metadata: { name: 'ok-dev-ffffffffffff-12345678',
      labels: { [MANAGED_BY]: 'console', [ASSIGNMENT_ID]: id(3998) } } } as unknown as Call['body'] })
    await access.reconcile()
    expect(crbs(fake)).toEqual([keptName, 'ok-dev-ffffffffffff-12345678'].sort())
    expect(fake.calls.filter(call => call.method === 'DELETE' && call.path === crbKey(goneName)).every(call =>
      (call.body as unknown as { preconditions?: { uid: string } }).preconditions?.uid)).toBe(true)
  })

  it('rolls back an interrupted all-namespaces create: its ClusterRoleBinding goes', async () => {
    const { access, fake, store } = await setup({ clusterViewer: 'ready' })
    const key = id(2101)
    const sa = 'ok-dev-bbbbbbbbbbbb'
    const name = `${sa}-${key.replaceAll('-', '').slice(0, 8)}`
    store.rows.set(key, { id: key, environment_id: route.environmentId, tenant_id: route.tenantId, cluster_id: clusterId, method: 'Local', identity_id: OTHER_DEV,
      scope: 'All', namespace: null, preset: 'Viewer', service_account: sa, binding_name: name, service_account_uid: null, owner: 'console',
      state: 'Pending', target_status: {}, created_by: ACTOR.id, created_at: new Date(Date.now() - PENDING_STALE_MS - 1), revoked_at: null, revision: 1 })
    fake.objects.set(crbKey(name), { uid: randomUUID(), body: { metadata: { name, labels: { [MANAGED_BY]: 'console', [ASSIGNMENT_ID]: key, [SERVICE_ACCOUNT_LABEL]: sa } },
      roleRef: { apiGroup: 'rbac.authorization.k8s.io', kind: 'ClusterRole', name: 'openkubes-access-cluster-viewer' },
      subjects: [{ kind: 'ServiceAccount', name: sa, namespace: 'openkubes-access' }] } as unknown as Call['body'] })
    await access.reconcile()
    expect(crbs(fake)).toEqual([])
    expect((await store.get(key))!.state).toBe('Failed')
  })

  it('the writer guard is part of the setup: missing or narrowed, cluster-wide read is Changed and nothing is bound', async () => {
    for (const guard of ['missing', 'narrowed'] as const) {
      const { access, fake, store } = await setup({ clusterViewer: 'ready' })
      fake.behaviour.guard = guard
      const { assignments: [viewer] } = await access.create(ACTOR, all(), 'c')
      expect((viewer as ClusterView).clusterRead).toEqual({ status: 'Skipped', reason: 'access-setup-changed' })
      expect(fake.writes().some(call => call.path.includes('clusterrolebindings'))).toBe(false)
      expect((await access.list()).clusters[0].clusterRead).toBe('Changed')
      // Restored by the owner: the reconcile binds.
      delete fake.behaviour.guard
      await new Promise(resolve => setTimeout(resolve, 0))
      await access.reconcile()
      expect(await clusterOf(store, viewer.id)).toEqual({ binding: 'Applied' })
      expect(crbs(fake)).toHaveLength(1)
    }
  })

  it('a setup that cannot be observed is reported as unknown, never as "update required"', async () => {
    const { access, fake } = await setup({ clusterViewer: 'error' })
    const { assignments: [viewer] } = await access.create(ACTOR, all(), 'c')
    expect((viewer as ClusterView).clusterRead).toEqual({ status: 'Skipped', reason: 'cluster-read-unknown' })
    expect(fake.writes().some(call => call.path.includes('clusterrolebindings'))).toBe(false)
  })

  it('removal without any readback of bindings or setup is not confirmed: Revoking until Kubernetes can be read', async () => {
    let clock = Date.now()
    const { access, fake, store } = await setup({ clusterViewer: 'error', now: () => clock })
    const { assignments: [viewer] } = await access.create(ACTOR, all(), 'c')
    fake.behaviour.forbidBindingsList = true
    clock += 10_001
    const pending = await access.revoke(ACTOR, viewer.id, 'r')
    expect(pending.revoked).toBe(false)
    expect((await store.get(viewer.id))!.state).toBe('Revoking')
    // A 1.4 setup (no cluster viewer: the writer could never have created a ClusterRoleBinding): confirmable.
    fake.behaviour.clusterViewer = 'absent'
    clock += 10_001
    await access.reconcile()
    expect((await store.get(viewer.id))!.state).toBe('Revoked')
    expect(fake.writes().some(call => call.path.includes('clusterrolebindings'))).toBe(false)
  })

  it('a Console ClusterRoleBinding of the ServiceAccount that no counting record holds blocks kubeconfig issuance', async () => {
    const { access, fake } = await setup({ clusterViewer: 'ready' })
    const { assignments: [record] } = await access.create(ACTOR, assign({ namespaces: ['demo'] }), 'c')
    expect(await access.mapping(clusterId, subject)).toBeDefined()
    // Left by an earlier version (or a removal still pending): same ServiceAccount, cluster viewer.
    const stray = `${record.serviceAccount}-left`
    fake.objects.set(crbKey(stray), { uid: randomUUID(), body: { apiVersion: 'rbac.authorization.k8s.io/v1', kind: 'ClusterRoleBinding',
      metadata: { name: stray, labels: { [MANAGED_BY]: 'console', [SERVICE_ACCOUNT_LABEL]: record.serviceAccount } },
      roleRef: { apiGroup: 'rbac.authorization.k8s.io', kind: 'ClusterRole', name: 'openkubes-access-cluster-viewer' },
      subjects: [{ kind: 'ServiceAccount', name: record.serviceAccount, namespace: 'openkubes-access' }] } as never })
    // Not attributable to a record (no assignment label): the sweep leaves it to the owner; until then nothing is
    // issued, while the namespace view (R1) is unaffected.
    await new Promise(resolve => setTimeout(resolve, 0))
    await access.reconcile()
    expect(crbs(fake)).toEqual([stray])
    expect(await access.mapping(clusterId, subject)).toBeUndefined()
    expect((await access.entries()).some(entry => entry.namespace === 'demo')).toBe(true)
    fake.objects.delete(crbKey(stray))
    await new Promise(resolve => setTimeout(resolve, 0))
    await access.reconcile()
    expect(await access.mapping(clusterId, subject)).toBeDefined()
  })

  it('Local and OIDC users alike: a subject-bound OIDC record gets the same cluster-wide read', async () => {
    const { access, fake } = await setup({ clusterViewer: 'ready' })
    const { assignments: [federatedViewer] } = await access.create(ACTOR, all({ method: 'OIDC', identityId: 'own-id' }), 'c')
    expect((federatedViewer as ClusterView).clusterRead).toEqual({ status: 'Applied' })
    expect(fake.objects.get(crbKey(crbs(fake)[0]))!.body).toMatchObject({ subjects: [{ name: federatedViewer.serviceAccount }] })
  })

  it('multi-cluster (D5): each named cluster gets its own cluster-wide read where its setup provides it', async () => {
    const { access, fake } = await setup({ clusterViewer: 'ready' })
    const { results } = await access.createMany(ACTOR, { method: 'Local', identityId: LOCAL_DEV, clusterIds: [clusterId], allNamespaces: true, level: 'Viewer' }, 'c')
    expect(results.map((item: { clusterId: string, applied: boolean }) => [item.clusterId, item.applied])).toEqual([[clusterId, true]])
    expect(crbs(fake)).toHaveLength(1)
  })
})
