import { createHash, randomUUID } from 'node:crypto'
import { AssignmentConflict } from './store.mjs'
import { ACCESS_NAMESPACE, POD_SECURITY_ENFORCE, PRESET_ROLES, USABLE_ANNOTATION } from './accessSetup.mjs'
import { DEFAULT_PROTECTED_NAMESPACES, isProtected } from './protectedNamespaces.mjs'

// ADR-046 amendment (final access model; builds on GitOps optional, I2a direct write path). A Super Admin assigns a
// user a Kubernetes access level (Viewer or Editor) on a cluster, in a list of namespaces or in all namespaces except
// the protected ones. One record per namespace (or one all-namespaces record); one Console-managed ServiceAccount per
// (identity, cluster) shared by that identity's records there (one kubeconfig); one RoleBinding per record and
// namespace to the preset ClusterRole. Kubernetes RBAC stays the authority (additive): R1 and native kubeconfig
// issuance read these records like the file (GitOps) mappings, and the file mapping wins every conflict.
// Kubernetes writes go through the bounded per-cluster writer (profile nativeIssuer.writer); without a ready writer,
// direct management is read-only. Removal is reported only when observed. The writer never binds anything in a
// protected namespace, for any user: a Super Admin's administrative access comes only from the cluster owner's binding.
export { ACCESS_NAMESPACE }
export const MANAGED_BY = 'access.openkubes.io/managed-by'
export const ASSIGNMENT_ID = 'access.openkubes.io/assignment-id'
export const SERVICE_ACCOUNT_LABEL = 'access.openkubes.io/service-account'
export const PRESETS = PRESET_ROLES
export const LEVELS = Object.freeze(Object.keys(PRESET_ROLES))
export const MAX_NAMESPACES_PER_REQUEST = 50
// Reasons a namespace is not bound (shown to the Super Admin as "Skipped").
export const SKIP = Object.freeze({
  protected: 'protected', terminating: 'terminating', notFound: 'namespace-not-found',
  podSecurity: 'pod-security-not-restricted', serviceAccountGrants: 'service-account-has-grants', bindingsUnreadable: 'bindings-unreadable',
})
const NAMESPACE_TTL_MS = 15_000
const LIST_PAGE = 500
const LIST_PAGES = 20
const LIST_MAX_BYTES = 8 * 1024 * 1024
const RECONCILER = 'system:access-reconciler'
const DNS_LABEL = /^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?$/
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const LOCAL_PROVIDER = 'installation-local'
const RBAC_API = '/apis/rbac.authorization.k8s.io/v1'

/** The one Console ServiceAccount of an identity on a cluster (deterministic; 022 records keep their own name). */
export const serviceAccountName = ({ environmentId, tenantId, clusterId, method, identityId }) =>
  `ok-dev-${createHash('sha256').update(JSON.stringify(['ok-access-sa:v1', environmentId, tenantId, clusterId, method, identityId])).digest('hex').slice(0, 12)}`
/** The RoleBinding name of a record in each of its namespaces (022 records: the ServiceAccount's name). */
export const bindingNameOf = row => row.binding_name ?? row.service_account
const newBindingName = (serviceAccount, id) => `${serviceAccount}-${id.replaceAll('-', '').slice(0, 8)}`

export class AssignmentError extends Error {
  constructor(status, code) { super('The access assignment request could not be completed.'); this.status = status; this.code = code }
}

const gone = result => result?.status === 404
const deleted = result => [200, 202].includes(result?.status)
const refused = status => status >= 400 && status < 500 && status !== 408

/** Per-namespace binding status of a record; 022 records carried one RoleBinding status. */
export function namespaceStatus(row) {
  const status = row.target_status ?? {}
  if (status.namespaces && typeof status.namespaces === 'object') return status.namespaces
  if (row.namespace && status.roleBinding === 'Created') return { [row.namespace]: { binding: 'Applied' } }
  return {}
}

/** Browser view of a record: no raw IdP subject (OK-163); identity is the Console identity ID. */
export const assignmentView = (row, clusterName) => ({
  id: row.id, clusterId: row.cluster_id, clusterName: clusterName ?? row.cluster_id.replace(/^cluster-/, ''), method: row.method,
  identityId: row.identity_id, scope: row.scope ?? 'Namespace', namespace: row.namespace ?? null, level: row.preset,
  serviceAccount: row.service_account, owner: row.owner, state: row.state, serviceAccountStatus: row.target_status?.serviceAccount ?? null,
  namespaces: Object.entries(namespaceStatus(row)).sort(([a], [b]) => a.localeCompare(b))
    .map(([name, value]) => ({ name, status: value.binding, ...(value.reason ? { reason: value.reason } : {}) })),
  createdBy: row.created_by, createdAt: new Date(row.created_at).toISOString(),
  ...(row.revoked_at ? { revokedAt: new Date(row.revoked_at).toISOString() } : {}), revision: Number(row.revision),
})

// Namespaces where a ServiceAccount holds any RBAC binding (a RoleBinding anywhere or a ClusterRoleBinding, to the
// ServiceAccount, to `User system:serviceaccount:<namespace>:<name>`, or to its namespace's ServiceAccount group),
// except the ones the cluster owner lists as developer-usable there (`usable`: namespace → names). Editor is skipped in
// those namespaces (OK-269 D): an Editor's workloads must never come near a ServiceAccount with grants. Cluster-wide
// groups (system:serviceaccounts, system:authenticated) apply to every identity, the Developer's own included, and are
// no escalation.
const SERVICE_ACCOUNT_USER = /^system:serviceaccount:([a-z0-9]([-a-z0-9]*[a-z0-9])?):([^:]+)$/
export function serviceAccountGrantNamespaces(bindings, usable = new Map()) {
  const found = new Set()
  const add = (namespace, name) => { if (namespace && !usable.get(namespace)?.has(name)) found.add(namespace) }
  for (const binding of bindings) {
    for (const item of binding?.subjects ?? []) {
      if (typeof item?.name !== 'string') continue
      if (item.kind === 'ServiceAccount') add(item.namespace ?? binding.metadata?.namespace, item.name)
      if (item.kind === 'Group' && item.name.startsWith('system:serviceaccounts:')) found.add(item.name.slice(23))
      const user = item.kind === 'User' && SERVICE_ACCOUNT_USER.exec(item.name)
      if (user) add(user[1], user[3])
    }
  }
  return found
}
const usableOf = annotations => new Set(String(annotations?.[USABLE_ANNOTATION] ?? '').split(',').map(name => name.trim()).filter(Boolean))

/**
 * The desired state of one record in one observed namespace: Applied, or Skipped with its reason. The protected list
 * is checked first and always: a protected namespace is never bound, whatever the record says.
 */
export function desiredBinding(row, namespace, observed, protectedNamespaces) {
  if (isProtected(namespace, protectedNamespaces)) return { binding: 'Skipped', reason: SKIP.protected }
  const item = observed.namespaces.get(namespace)
  if (!item) return { binding: 'Skipped', reason: SKIP.notFound }
  if (item.terminating) return { binding: 'Skipped', reason: SKIP.terminating }
  if (row.preset === 'Editor') {
    if (!item.restricted) return { binding: 'Skipped', reason: SKIP.podSecurity }
    if (!observed.serviceAccountGrants) return { binding: 'Skipped', reason: SKIP.bindingsUnreadable }
    if (observed.serviceAccountGrants.has(namespace)) return { binding: 'Skipped', reason: SKIP.serviceAccountGrants }
  }
  return { binding: 'Applied' }
}

/**
 * `profiles`: loaded kubeconfig profiles. `writers.get(clusterId)` → the cluster's writer ({ ready(), call() }) or none.
 * `fileEntries`: R1 entries of the file mappings (nativeAssignments) for the conflict rule. `federated()`: OIDC subject
 * runtime entries (directory.federatedEntries) for identity resolution. `protectedNamespaces`: the central list.
 * `onWithdrawn(clusterId, serviceAccount)`: called when access of a Console ServiceAccount is withdrawn (revoke, or a
 * namespace that loses its binding), so R1 drops its cached decisions (OK-269 B).
 */
export function createAccessAssignments({ store, profiles, writers, fileEntries = [], federated = () => [], environmentId, tenantId,
  protectedNamespaces = DEFAULT_PROTECTED_NAMESPACES, now = Date.now, onWithdrawn = () => {} }) {
  const withdrawn = (row) => { try { onWithdrawn(row.cluster_id, row.service_account) } catch { /* best effort; the assignment gate already denies */ } }
  const byCluster = new Map([...profiles.values()].filter(profile => profile.nativeIssuer?.enabled)
    .map(profile => [profile.nativeIssuer.clusterId, profile]))
  const fileOwned = (method, identityId, clusterId) => fileEntries.some(item => item.method === method && item.identityId === identityId &&
    item.clusterId === clusterId)
  const writerOf = (clusterId) => {
    const profile = byCluster.get(clusterId)
    if (!profile?.nativeIssuer.writer) return { profile }
    const writer = writers.get(clusterId)
    return { profile, configured: true, writer: writer?.ready() ? writer : undefined }
  }

  // One write at a time per identity and cluster (create, removal and reconcile share the ServiceAccount).
  const chains = new Map()
  const locked = (key, fn) => {
    const run = (chains.get(key) ?? Promise.resolve()).then(() => fn())
    const tail = run.then(() => {}, () => {})
    chains.set(key, tail)
    void tail.then(() => { if (chains.get(key) === tail) chains.delete(key) })
    return run
  }
  const lockKey = (clusterId, method, identityId) => JSON.stringify([clusterId, method, identityId])

  // Observed namespaces (Pod Security enforcement, terminating) and the namespaces whose default ServiceAccount holds
  // grants, per cluster, read with the writer's get/list.
  const observedCache = new Map()
  async function list(writer, path) {
    const items = []
    let token
    for (let page = 0; page < LIST_PAGES; page++) {
      const query = `?limit=${LIST_PAGE}${token ? `&continue=${encodeURIComponent(token)}` : ''}`
      const result = await writer.call({ method: 'GET', path: `${path}${query}`, maxBytes: LIST_MAX_BYTES })
      if (result?.status !== 200 || !Array.isArray(result.json?.items)) throw new Error('list refused')
      items.push(...result.json.items)
      token = result.json.metadata?.continue
      if (!token) return items
    }
    throw new Error('list too long')
  }
  async function observe(clusterId, writer, { fresh = false } = {}) {
    const cached = observedCache.get(clusterId)
    if (!fresh && cached && now() - cached.at < NAMESPACE_TTL_MS) return cached
    const namespaces = new Map((await list(writer, '/api/v1/namespaces')).filter(item => DNS_LABEL.test(item?.metadata?.name ?? ''))
      .map(item => [item.metadata.name, { restricted: item.metadata.labels?.[POD_SECURITY_ENFORCE] === 'restricted',
        terminating: item.status?.phase === 'Terminating' || Boolean(item.metadata.deletionTimestamp), usable: usableOf(item.metadata.annotations) }]))
    let serviceAccountGrants = null
    try {
      serviceAccountGrants = serviceAccountGrantNamespaces([...await list(writer, `${RBAC_API}/rolebindings`), ...await list(writer, `${RBAC_API}/clusterrolebindings`)],
        new Map([...namespaces].map(([name, item]) => [name, item.usable])))
    } catch { serviceAccountGrants = null }
    const observed = { at: now(), namespaces, serviceAccountGrants }
    observedCache.set(clusterId, observed)
    return observed
  }

  // Assignable namespaces of a cluster (never a protected one), each with whether Editor may be granted there.
  const assignable = (observed) => [...observed.namespaces.keys()].filter(name => !isProtected(name, protectedNamespaces)).sort().map(name => {
    const editor = desiredBinding({ preset: 'Editor' }, name, observed, protectedNamespaces)
    return { name, editor: editor.binding === 'Applied', ...(editor.reason ? { editorReason: editor.reason } : {}) }
  })

  const clusters = () => [...byCluster.values()].map(profile => {
    const { configured, writer } = writerOf(profile.nativeIssuer.clusterId)
    const observed = observedCache.get(profile.nativeIssuer.clusterId)
    return { clusterId: profile.nativeIssuer.clusterId, clusterName: profile.nativeIssuer.clusterName,
      writer: !configured ? 'NotConfigured' : writer ? 'Ready' : 'NotReady', namespaces: observed ? assignable(observed) : [],
      levels: [...LEVELS], fullAdministration: Boolean(profile.nativeIssuer.superAdmin) }
  })

  const resolveIdentity = async ({ method, identityId }) => {
    if (method === 'Local') return UUID.test(identityId) && await store.localAccountEnabled(identityId)
    if (method === 'OIDC') return federated().some(subject => subject.identityId === identityId && subject.environmentId === environmentId &&
      subject.providerId !== LOCAL_PROVIDER && subject.tenantIds.includes(tenantId))
    return false
  }

  // DELETE until Kubernetes answers NotFound (absence observed). Accepted is not absence: delete once more to confirm.
  async function remove(writer, path, uid) {
    const request = () => writer.call({ method: 'DELETE', path,
      body: { apiVersion: 'v1', kind: 'DeleteOptions', ...(uid ? { preconditions: { uid } } : {}) } })
    try {
      let result = await request()
      if (deleted(result)) result = await request()
      return gone(result) ? 'Absent' : 'Present'
    } catch { return 'Unknown' }
  }
  const saPath = name => `/api/v1/namespaces/${ACCESS_NAMESPACE}/serviceaccounts/${name}`
  const rbPath = (namespace, name) => `${RBAC_API}/namespaces/${namespace}/rolebindings/${name}`
  const labels = row => ({ [MANAGED_BY]: 'console', [ASSIGNMENT_ID]: row.id, [SERVICE_ACCOUNT_LABEL]: row.service_account })

  // Create the record's RoleBinding in one namespace. Never in a protected namespace (the admission guard refuses it
  // too). An existing object of the same deterministic name is replaced (deleted first), never trusted.
  async function bind(writer, row, namespace) {
    if (isProtected(namespace, protectedNamespaces)) return { binding: 'Skipped', reason: SKIP.protected }
    const name = bindingNameOf(row)
    const post = () => writer.call({ method: 'POST', path: `${RBAC_API}/namespaces/${namespace}/rolebindings`, body: {
      apiVersion: 'rbac.authorization.k8s.io/v1', kind: 'RoleBinding', metadata: { name, namespace, labels: labels(row) },
      roleRef: { apiGroup: 'rbac.authorization.k8s.io', kind: 'ClusterRole', name: PRESETS[row.preset] },
      subjects: [{ kind: 'ServiceAccount', name: row.service_account, namespace: ACCESS_NAMESPACE }] } })
    try {
      let result = await post()
      if (result?.status === 409 && await remove(writer, rbPath(namespace, name)) === 'Absent') result = await post()
      return result?.status === 201 && result.json?.metadata?.name === name ? { binding: 'Applied' } : { binding: 'Failed' }
    } catch { return { binding: 'Failed' } }
  }

  // Converge one record with the observed namespaces: bind where it should apply, remove where it no longer may (now
  // protected, not restricted, default ServiceAccount granted, terminating). A deleted namespace took its RoleBinding
  // with it. A removal that is not observed keeps the previous status and is retried.
  async function converge(writer, row, observed) {
    const current = namespaceStatus(row)
    const targets = row.scope === 'All' ? [...observed.namespaces.keys()] : [row.namespace]
    const next = {}
    for (const namespace of targets.sort()) {
      const want = desiredBinding(row, namespace, observed, protectedNamespaces)
      const had = current[namespace]?.binding
      if (want.binding === 'Applied') {
        next[namespace] = had === 'Applied' ? { binding: 'Applied' } : await bind(writer, row, namespace)
      } else if (had === 'Applied' || had === 'Failed') {
        const removed = observed.namespaces.has(namespace) ? await remove(writer, rbPath(namespace, bindingNameOf(row))) : 'Absent'
        next[namespace] = removed === 'Absent' ? want : current[namespace]
      } else next[namespace] = want
    }
    return next
  }

  function parse(input) {
    if (!input || typeof input !== 'object' || Array.isArray(input) ||
      Object.keys(input).some(key => !['method', 'identityId', 'clusterId', 'namespaces', 'allNamespaces', 'level'].includes(key))) throw new AssignmentError(400, 'INVALID')
    const { method, identityId, clusterId, namespaces, allNamespaces, level } = input
    const all = allNamespaces === true
    if (!['Local', 'OIDC'].includes(method) || typeof identityId !== 'string' || !identityId || identityId.length > 255 ||
      typeof clusterId !== 'string' || !LEVELS.includes(level) || (allNamespaces !== undefined && typeof allNamespaces !== 'boolean') ||
      (all ? namespaces !== undefined : (!Array.isArray(namespaces) || !namespaces.length || namespaces.length > MAX_NAMESPACES_PER_REQUEST ||
        namespaces.some(item => typeof item !== 'string' || !DNS_LABEL.test(item)) || new Set(namespaces).size !== namespaces.length))) {
      throw new AssignmentError(400, 'INVALID')
    }
    if (!all && namespaces.some(item => isProtected(item, protectedNamespaces))) throw new AssignmentError(400, 'PROTECTED_NAMESPACE')
    return { method, identityId, clusterId, level, namespaces: all ? null : [...namespaces].sort() }
  }

  async function create(actor, input, correlationId) {
    const { method, identityId, clusterId, level, namespaces } = parse(input)
    const { profile, configured, writer } = writerOf(clusterId)
    if (!profile) throw new AssignmentError(404, 'UNKNOWN_CLUSTER')
    if (!await resolveIdentity({ method, identityId })) throw new AssignmentError(400, 'UNKNOWN_IDENTITY')
    // Declarative (file) record wins: the direct write is refused and reported.
    if (fileOwned(method, identityId, clusterId)) throw new AssignmentError(409, 'FILE_OWNED')
    if (!configured) throw new AssignmentError(409, 'WRITER_NOT_CONFIGURED')
    if (!writer) throw new AssignmentError(503, 'WRITER_NOT_READY')
    const clusterName = profile.nativeIssuer.clusterName
    return locked(lockKey(clusterId, method, identityId), async () => {
      let observed
      try { observed = await observe(clusterId, writer, { fresh: true }) } catch { throw new AssignmentError(503, 'WRITER_NOT_READY') }
      if (namespaces) {
        if (namespaces.some(name => !observed.namespaces.has(name))) throw new AssignmentError(400, 'NAMESPACE_NOT_FOUND')
        if (level === 'Editor' && namespaces.some(name => desiredBinding({ preset: 'Editor' }, name, observed, protectedNamespaces).binding !== 'Applied')) {
          throw new AssignmentError(400, 'EDITOR_NOT_ALLOWED')
        }
      }
      const live = await store.live({ clusterId, method, identityId })
      const holder = live.find(row => row.service_account_uid && ['Applied', 'Pending'].includes(row.state))
      const serviceAccount = holder?.service_account ?? live[0]?.service_account ??
        serviceAccountName({ environmentId, tenantId, clusterId, method, identityId })
      const records = (namespaces ?? [null]).map(namespace => {
        const id = randomUUID()
        return { id, cluster_id: clusterId, method, identity_id: identityId, scope: namespace ? 'Namespace' : 'All', namespace, preset: level,
          service_account: serviceAccount, binding_name: newBindingName(serviceAccount, id) }
      })
      let rows
      try {
        rows = await store.start(records, { actorId: actor.id, correlationId, actorCurrent: actor.current })
      } catch (error) {
        if (error instanceof AssignmentConflict) throw new AssignmentError(error.code === 'ACTOR_CHANGED' ? 403 : 409, error.code)
        if (error?.code === '23505') throw new AssignmentError(409, 'ALREADY_ASSIGNED')
        throw error
      }
      // The identity's ServiceAccount: shared with its live records, or created now.
      let uid = holder?.service_account_uid
      let serviceAccountStatus = uid ? 'Shared' : 'NotCreated'
      if (!uid) {
        const post = () => writer.call({ method: 'POST', path: `/api/v1/namespaces/${ACCESS_NAMESPACE}/serviceaccounts`, body: {
          apiVersion: 'v1', kind: 'ServiceAccount', automountServiceAccountToken: false,
          metadata: { name: serviceAccount, namespace: ACCESS_NAMESPACE, labels: { [MANAGED_BY]: 'console', [ASSIGNMENT_ID]: rows[0].id } } } })
        try {
          let sa = await post()
          // A leftover of an earlier, fully removed assignment (no live record holds it): replace it.
          if (sa?.status === 409 && await remove(writer, saPath(serviceAccount)) === 'Absent') sa = await post()
          uid = sa?.json?.metadata?.uid
          if (sa?.status !== 201 || typeof uid !== 'string' || !UUID.test(uid) || sa.json?.metadata?.name !== serviceAccount) {
            serviceAccountStatus = refused(sa?.status) ? 'Refused' : 'Unknown'
            uid = undefined
          } else serviceAccountStatus = 'Created'
        } catch { serviceAccountStatus = 'Unknown'; uid = undefined }
      }
      const results = []
      if (!uid) {
        if (serviceAccountStatus === 'Unknown') serviceAccountStatus = await remove(writer, saPath(serviceAccount))
        for (const row of rows) {
          const failed = await store.transition(row.id, { from: ['Pending'], to: 'Failed', targetStatus: { serviceAccount: serviceAccountStatus, namespaces: {} },
            actorId: actor.id, action: 'AssignmentFailed', correlationId })
          results.push({ row: failed ?? row, applied: false })
        }
        return { assignments: results.map(item => assignmentView(item.row, clusterName)), applied: false }
      }
      for (const row of rows) {
        const status = await converge(writer, { ...row, target_status: {} }, observed)
        // A selected namespace that could not be bound fails its record (nothing partial stays); all-namespaces records
        // stay Applied and the reconcile retries their failed namespaces.
        const failed = row.scope === 'Namespace' && status[row.namespace]?.binding !== 'Applied'
        if (failed && status[row.namespace]?.binding === 'Failed') {
          const removed = await remove(writer, rbPath(row.namespace, bindingNameOf(row)))
          status[row.namespace] = removed === 'Absent' ? { binding: 'Failed' } : { binding: 'Failed', reason: 'removal-unconfirmed' }
        }
        const next = await store.transition(row.id, { from: ['Pending'], to: failed ? 'Failed' : 'Applied', serviceAccountUid: uid,
          targetStatus: { serviceAccount: serviceAccountStatus, namespaces: status }, actorId: actor.id,
          action: failed ? 'AssignmentFailed' : 'AssignmentApplied', correlationId })
        if (!next) {
          // Removed or changed meanwhile: never leave its objects behind.
          for (const [namespace, value] of Object.entries(status)) if (value.binding === 'Applied') await remove(writer, rbPath(namespace, bindingNameOf(row)))
          throw new AssignmentError(409, 'CHANGED')
        }
        results.push({ row: next, applied: !failed })
      }
      // Nothing applied and the ServiceAccount was created for this request only: remove it again.
      if (serviceAccountStatus === 'Created' && results.every(item => !item.applied)) await remove(writer, saPath(serviceAccount), uid)
      return { assignments: results.map(item => assignmentView(item.row, clusterName)), applied: results.every(item => item.applied) }
    })
  }

  // "Remove access": the record's RoleBindings, then the ServiceAccount when the identity holds no other live record on
  // the cluster (its native kubeconfigs die with it). Kubeconfig revocation is a separate action and never touches records.
  async function revoke(actor, id, correlationId) {
    if (typeof id !== 'string' || !UUID.test(id)) throw new AssignmentError(400, 'INVALID')
    const found = await store.get(id)
    if (!found || found.state === 'Revoked') throw new AssignmentError(404, 'NOT_FOUND')
    const { profile, configured, writer } = writerOf(found.cluster_id)
    if (!configured) throw new AssignmentError(409, 'WRITER_NOT_CONFIGURED')
    if (!writer) throw new AssignmentError(503, 'WRITER_NOT_READY')
    const clusterName = profile.nativeIssuer.clusterName
    return locked(lockKey(found.cluster_id, found.method, found.identity_id), async () => {
      const row = await store.get(id)
      if (!row || row.state === 'Revoked') throw new AssignmentError(404, 'NOT_FOUND')
      withdrawn(row)
      const targets = new Set(Object.entries(namespaceStatus(row)).filter(([, value]) => ['Applied', 'Failed'].includes(value.binding)).map(([name]) => name))
      if (row.namespace) targets.add(row.namespace)
      // An interrupted all-namespaces record may have bound anywhere: look in every observed namespace.
      if (row.scope === 'All' && row.state === 'Pending') {
        try { for (const name of (await observe(row.cluster_id, writer, { fresh: true })).namespaces.keys()) targets.add(name) } catch { /* retried */ }
      }
      const removal = {}
      for (const namespace of [...targets].sort()) removal[namespace] = await remove(writer, rbPath(namespace, bindingNameOf(row)))
      const others = (await store.live({ clusterId: row.cluster_id, method: row.method, identityId: row.identity_id }))
        .filter(item => item.id !== row.id && ['Applied', 'Pending'].includes(item.state))
      const serviceAccountDeleted = others.length === 0
      const serviceAccount = serviceAccountDeleted ? await remove(writer, saPath(row.service_account), row.service_account_uid ?? undefined) : 'Shared'
      const removed = Object.values(removal).every(value => value === 'Absent') && ['Absent', 'Shared'].includes(serviceAccount)
      const targetStatus = { serviceAccount, namespaces: Object.fromEntries(Object.entries(removal).map(([name, value]) =>
        [name, value === 'Absent' ? { binding: 'Removed' } : { binding: value === 'Present' ? 'Applied' : 'Failed', reason: 'removal-unconfirmed' }])) }
      if (!removed) {
        const failed = await store.revocationFailed(id, { targetStatus, actorId: actor.id, correlationId })
        return { assignment: assignmentView(failed ?? row, clusterName), revoked: false }
      }
      const revoked = await store.transition(id, { from: ['Pending', 'Applied', 'Failed'], to: 'Revoked', targetStatus, actorId: actor.id,
        action: 'AssignmentRevoked', correlationId, clusterUid: profile.clusterUid, serviceAccountDeleted })
      if (!revoked) throw new AssignmentError(404, 'NOT_FOUND')
      return { assignment: assignmentView(revoked, clusterName), revoked: true }
    })
  }

  // Effective Console-owned records in the file-mapping shape. A record the file also maps is ignored (file wins).
  const effective = async () => (await store.applied()).filter(row => byCluster.has(row.cluster_id) &&
    row.environment_id === environmentId && row.tenant_id === tenantId && !fileOwned(row.method, row.identity_id, row.cluster_id))
  // Namespaces where the record's RoleBinding is in place (never a protected one).
  const boundNamespaces = row => Object.entries(namespaceStatus(row)).filter(([name, value]) => value.binding === 'Applied' &&
    !isProtected(name, protectedNamespaces)).map(([name]) => name)

  // Reconcile every Applied record of a cluster with a ready writer (all-namespaces scope: new namespaces get a
  // RoleBinding; protected or no longer eligible ones lose it). One cluster never blocks another.
  async function reconcileCluster(clusterId) {
    const { writer } = writerOf(clusterId)
    if (!writer) return
    const observed = await observe(clusterId, writer, { fresh: true })
    const rows = (await store.applied()).filter(row => row.cluster_id === clusterId && row.environment_id === environmentId && row.tenant_id === tenantId)
    for (const row of rows) {
      await locked(lockKey(row.cluster_id, row.method, row.identity_id), async () => {
        const current = await store.get(row.id)
        if (current?.state !== 'Applied') return
        const namespaces = await converge(writer, current, observed)
        const before = namespaceStatus(current)
        if (Object.entries(before).some(([name, value]) => value.binding === 'Applied' && namespaces[name]?.binding !== 'Applied')) withdrawn(current)
        const { roleBinding, ...rest } = current.target_status ?? {}
        if (JSON.stringify(namespaces) !== JSON.stringify(namespaceStatus(current)) || roleBinding !== undefined) {
          await store.reconciled(row.id, { targetStatus: { ...rest, namespaces }, actorId: RECONCILER, correlationId: randomUUID() })
        }
      }).catch(() => {})
    }
  }

  return {
    clusters,
    async list() {
      await Promise.allSettled([...byCluster.keys()].map(async clusterId => {
        const { writer } = writerOf(clusterId)
        if (writer) await observe(clusterId, writer)
      }))
      const names = new Map([...byCluster.values()].map(profile => [profile.nativeIssuer.clusterId, profile.nativeIssuer.clusterName]))
      return { assignments: (await store.list()).map(row => assignmentView(row, names.get(row.cluster_id))), clusters: clusters(),
        protectedNamespaces: [...protectedNamespaces] }
    },
    create,
    revoke,
    reconcile: async () => { await Promise.allSettled([...byCluster.keys()].map(clusterId => reconcileCluster(clusterId))) },
    /** R1 entries (same shape as nativeAssignments): one per bound namespace. Fail closed: an unavailable store yields none. */
    async entries() {
      try {
        return (await effective()).flatMap(row => boundNamespaces(row).map(namespace => ({ method: row.method, identityId: row.identity_id,
          clusterId: row.cluster_id, namespace, principal: { kind: 'ServiceAccount', name: row.service_account, uid: row.service_account_uid },
          environmentId: row.environment_id, tenantId: row.tenant_id, owner: 'console' })))
      } catch { return [] }
    },
    /**
     * The native kubeconfig mapping of a session subject on a cluster, in the file account shape; none when absent. All
     * the identity's records there share one ServiceAccount; the context namespace is set only for a list scope.
     */
    async mapping(clusterId, subject) {
      if (!subject || !['Local', 'OIDC'].includes(subject.method) || typeof subject.id !== 'string') return undefined
      try {
        const rows = (await effective()).filter(item => item.cluster_id === clusterId && item.method === subject.method && item.identity_id === subject.id)
        if (!rows.length || new Set(rows.map(row => row.service_account_uid)).size !== 1) return undefined
        const [first] = rows
        const namespace = rows.some(row => row.scope === 'All') ? undefined : rows.flatMap(boundNamespaces).sort()[0]
        return Object.freeze({ providerId: subject.providerId, subjectId: subject.subjectId,
          serviceAccount: Object.freeze({ name: first.service_account, uid: first.service_account_uid }),
          ...(namespace ? { namespace } : {}), owner: 'console' })
      } catch { return undefined }
    },
  }
}
