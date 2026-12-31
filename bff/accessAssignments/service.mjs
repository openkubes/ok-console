import { createHash, randomUUID } from 'node:crypto'
import { AssignmentConflict } from './store.mjs'
import { ACCESS_NAMESPACE, CLUSTER_VIEWER, CLUSTER_VIEWER_RULES, POD_SECURITY_ENFORCE, PRESET_ROLES, renderAccessSetup, USABLE_ANNOTATION } from './accessSetup.mjs'
import { setupDrift } from '../nativeAccess/onboarding.mjs'
import { DEFAULT_PROTECTED_NAMESPACES, isProtected } from './protectedNamespaces.mjs'
import { READINESS, clusterReadiness } from './readiness.mjs'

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
// UAM-3a (D5): explicitly named clusters per multi-cluster assignment.
export const MAX_CLUSTERS_PER_REQUEST = 20
// Reasons a namespace is not bound (shown to the Super Admin as "Skipped").
export const SKIP = Object.freeze({
  protected: 'protected', terminating: 'terminating', notFound: 'namespace-not-found',
  podSecurity: 'pod-security-not-restricted', serviceAccountGrants: 'service-account-has-grants', bindingsUnreadable: 'bindings-unreadable',
  replaced: 'namespace-replaced', serviceAccountMissing: 'service-account-missing',
})
// UAM-3b (ADR-052 §6): the cluster-wide read of an all-namespaces record, one ClusterRoleBinding to the read-only cluster
// viewer. Whether the cluster's access setup provides it (observed with the writer's read of the role by name):
//   Ready          the cluster viewer exists with exactly the rules the Console renders;
//   UpdateRequired an access setup from before UAM-3b (the writer may not read it, or it is absent): the cluster owner
//                  applies the current setup (Renew, or the profile-file setup); namespace access is unaffected;
//   Changed        the role differs from the rendered one: nothing is bound to it (fail closed).
export const CLUSTER_READ = Object.freeze({ ready: 'Ready', updateRequired: 'UpdateRequired', changed: 'Changed' })
export const CLUSTER_SKIP = Object.freeze({ updateRequired: 'access-setup-update-required', changed: 'access-setup-changed', unknown: 'cluster-read-unknown' })
// The freshness window of observed Kubernetes state (namespaces, Console RoleBindings and ServiceAccounts): the same
// 10 s as R1 decisions (OK-269 B).
const NAMESPACE_TTL_MS = 10_000
// A Pending record older than this is not in flight any more (an interrupted create): the reconcile rolls it back.
export const PENDING_STALE_MS = 120_000
const LIST_PAGE = 500
const LIST_PAGES = 20
const LIST_MAX_BYTES = 8 * 1024 * 1024
const RECONCILER = 'system:access-reconciler'
const DNS_LABEL = /^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?$/
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const LOCAL_PROVIDER = 'installation-local'
const RBAC_API = '/apis/rbac.authorization.k8s.io/v1'
const ruleKey = rules => JSON.stringify((Array.isArray(rules) ? rules : []).map(rule => [rule?.apiGroups ?? [], rule?.resources ?? [], rule?.verbs ?? [],
  rule?.resourceNames ?? [], rule?.nonResourceURLs ?? []]))
const CLUSTER_VIEWER_KEY = ruleKey(CLUSTER_VIEWER_RULES)

/**
 * The one Console ServiceAccount of an identity on a cluster (deterministic; 022 records keep their own name). UAM-3a:
 * a subject-bound record's ServiceAccount is named from the identity provider subject, never from the Console identity
 * alone, so an identity pointed at another person can never land on the earlier person's ServiceAccount.
 */
export const serviceAccountName = ({ environmentId, tenantId, clusterId, method, identityId, subject }) =>
  `ok-dev-${createHash('sha256').update(JSON.stringify(subject
    ? ['ok-access-sa:v2', environmentId, tenantId, clusterId, method, subject.providerId, subject.issuer, subject.subjectId]
    : ['ok-access-sa:v1', environmentId, tenantId, clusterId, method, identityId])).digest('hex').slice(0, 12)}`
const sameSubject = (row, subject) => row.provider_id === subject.providerId && row.issuer === subject.issuer && row.subject_id === subject.subjectId
/** The RoleBinding name of a record in each of its namespaces (022 records: the ServiceAccount's name). */
export const bindingNameOf = row => row.binding_name ?? row.service_account
const newBindingName = (serviceAccount, id) => `${serviceAccount}-${id.replaceAll('-', '').slice(0, 8)}`

// UAM-3a directory (1.3.0 federated_users): entries by ID and by (provider, subject). None: directory users are not offered.
const NO_DIRECTORY = Object.freeze({ byId: async () => undefined, bySubject: async () => undefined, list: async () => [] })
export const DIRECTORY_IDENTITY = /^oidc-user-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/
const SUBJECT_TTL_MS = 10_000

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
  // UAM-3a: when removal was requested (Revoking: Kubernetes removal not yet confirmed), and whether the record is bound
  // to the identity provider's subject. The subject itself is never sent to the browser.
  ...(row.revocation_requested_at ? { revocationRequestedAt: new Date(row.revocation_requested_at).toISOString() } : {}),
  ...(row.subject_id ? { subjectBound: true } : {}),
  // UAM-3b: the cluster-wide read of an all-namespaces record.
  ...(row.scope === 'All' && row.target_status?.cluster ? { clusterRead: { status: row.target_status.cluster.binding,
    ...(row.target_status.cluster.reason ? { reason: row.target_status.cluster.reason } : {}) } } : {}),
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
  protectedNamespaces = DEFAULT_PROTECTED_NAMESPACES, now = Date.now, onWithdrawn = () => {},
  catalogue = async () => [], issuerHealth = () => undefined, sourceOf = profile => (profile?.nativeIssuer?.source === 'Console' ? 'Console' : 'ProfileFile'), pendingOf = () => undefined,
  providerId, oidcIssuer, directory = NO_DIRECTORY, onboarding = () => undefined }) {
  const withdrawn = (row) => { try { onWithdrawn(row.cluster_id, row.service_account) } catch { /* best effort; the assignment gate already denies */ } }
  // UAM-3a: profiles may change at runtime (Console-managed onboarding), so every use reads the current set.
  const currentProfiles = typeof profiles === 'function' ? profiles : () => profiles
  const enabledOf = (map) => new Map([...map.values()].filter(profile => profile.nativeIssuer?.enabled)
    .map(profile => [profile.nativeIssuer.clusterId, profile]))
  const byCluster = () => enabledOf(currentProfiles())
  const fileOwned = (method, identityId, clusterId) => fileEntries.some(item => item.method === method && item.identityId === identityId &&
    item.clusterId === clusterId)
  const writerOf = (clusterId) => {
    const profile = byCluster().get(clusterId)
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
  // UAM-3b: the writer guard and its binding as this installation renders them (its protected namespaces).
  const writerGuardObjects = renderAccessSetup({ protectedNamespaces }).filter(object => object.metadata.name === 'openkubes-access-writer-guard')
  async function list(writer, path) {
    const items = []
    let token
    for (let page = 0; page < LIST_PAGES; page++) {
      const query = `${path.includes('?') ? '&' : '?'}limit=${LIST_PAGE}${token ? `&continue=${encodeURIComponent(token)}` : ''}`
      const result = await writer.call({ method: 'GET', path: `${path}${query}`, maxBytes: LIST_MAX_BYTES })
      if (result?.status !== 200 || !Array.isArray(result.json?.items)) throw new Error('list refused')
      items.push(...result.json.items)
      token = result.json.metadata?.continue
      if (!token) return items
    }
    throw new Error('list too long')
  }
  // OK-269 C: the observation also reads back what Kubernetes actually holds, so the reconcile never trusts a recorded
  // status: the namespace instances (UID), the Console-labelled RoleBindings and the Console ServiceAccounts (UID).
  // `bindings` or `serviceAccounts` is null when unreadable: nothing is repaired or swept from a partial view.
  const inflight = new Map()
  function observe(clusterId, writer, { fresh = false } = {}) {
    const cached = observedCache.get(clusterId)
    if (!fresh && cached && now() - cached.at < NAMESPACE_TTL_MS) return Promise.resolve(cached)
    if (!fresh && inflight.has(clusterId)) return inflight.get(clusterId)
    const run = read(clusterId, writer).finally(() => { if (inflight.get(clusterId) === run) inflight.delete(clusterId) })
    inflight.set(clusterId, run)
    return run
  }
  async function read(clusterId, writer) {
    const at = now()
    const namespaces = new Map((await list(writer, '/api/v1/namespaces')).filter(item => DNS_LABEL.test(item?.metadata?.name ?? ''))
      .map(item => [item.metadata.name, { uid: typeof item.metadata.uid === 'string' ? item.metadata.uid : undefined,
        restricted: item.metadata.labels?.[POD_SECURITY_ENFORCE] === 'restricted',
        terminating: item.status?.phase === 'Terminating' || Boolean(item.metadata.deletionTimestamp), usable: usableOf(item.metadata.annotations) }]))
    let serviceAccountGrants = null
    let bindings = null
    let clusterBindings = null
    try {
      const roleBindings = await list(writer, `${RBAC_API}/rolebindings`)
      const clusterRoleBindings = await list(writer, `${RBAC_API}/clusterrolebindings`)
      bindings = new Map(roleBindings.filter(item => item?.metadata?.labels?.[MANAGED_BY] === 'console' && typeof item.metadata.namespace === 'string' &&
        typeof item.metadata.name === 'string').map(item => [`${item.metadata.namespace}/${item.metadata.name}`, item]))
      // UAM-3b: the Console's own ClusterRoleBindings (cluster-wide read), read back like its RoleBindings.
      clusterBindings = new Map(clusterRoleBindings.filter(item => item?.metadata?.labels?.[MANAGED_BY] === 'console' && typeof item.metadata.name === 'string' &&
        item.metadata.name.startsWith('ok-dev-')).map(item => [item.metadata.name, item]))
      serviceAccountGrants = serviceAccountGrantNamespaces([...roleBindings, ...clusterRoleBindings],
        new Map([...namespaces].map(([name, item]) => [name, item.usable])))
    } catch { serviceAccountGrants = null; bindings = null; clusterBindings = null }
    let clusterRead = null
    try {
      const role = await writer.call({ method: 'GET', path: `${RBAC_API}/clusterroles/${CLUSTER_VIEWER}` })
      clusterRead = role?.status === 200 ? (ruleKey(role.json?.rules) === CLUSTER_VIEWER_KEY && !role.json?.aggregationRule ? CLUSTER_READ.ready : CLUSTER_READ.changed)
        : [403, 404].includes(role?.status) ? CLUSTER_READ.updateRequired : null
      // The writer may create and delete ClusterRoleBindings only because its guard confines them to the cluster viewer:
      // cluster-wide read is Ready only while that guard and its binding are exactly the rendered ones (D4 drift check).
      if (clusterRead === CLUSTER_READ.ready && (await setupDrift(request => writer.call(request), writerGuardObjects)).length) clusterRead = CLUSTER_READ.changed
    } catch { clusterRead = null }
    let serviceAccounts = null
    try {
      serviceAccounts = new Map((await list(writer, `/api/v1/namespaces/${ACCESS_NAMESPACE}/serviceaccounts?labelSelector=${encodeURIComponent(`${MANAGED_BY}=console`)}`))
        .filter(item => typeof item?.metadata?.name === 'string' && UUID.test(item.metadata.uid ?? '')).map(item => [item.metadata.name, item.metadata.uid]))
    } catch { serviceAccounts = null }
    const observed = { at, namespaces, serviceAccountGrants, bindings, serviceAccounts, clusterBindings, clusterRead }
    observedCache.set(clusterId, observed)
    return observed
  }

  // Assignable namespaces of a cluster (never a protected one), each with whether Editor may be granted there.
  const assignable = (observed) => [...observed.namespaces.keys()].filter(name => !isProtected(name, protectedNamespaces)).sort().map(name => {
    const editor = desiredBinding({ preset: 'Editor' }, name, observed, protectedNamespaces)
    return { name, editor: editor.binding === 'Applied', ...(editor.reason ? { editorReason: editor.reason } : {}) }
  })

  const clusters = () => [...byCluster().values()].map(profile => {
    const { configured, writer } = writerOf(profile.nativeIssuer.clusterId)
    const observed = observedCache.get(profile.nativeIssuer.clusterId)
    return { clusterId: profile.nativeIssuer.clusterId, clusterName: profile.nativeIssuer.clusterName,
      writer: !configured ? 'NotConfigured' : writer ? 'Ready' : 'NotReady', namespaces: observed ? assignable(observed) : [],
      levels: [...LEVELS], fullAdministration: Boolean(profile.nativeIssuer.superAdmin), clusterRead: observed?.clusterRead ?? 'Unknown' }
  })

  // UAM-3a readiness: every activated cluster (and every profile-configured one), with its state, reasons and next
  // action. A catalogue failure lists the configured clusters only. Management (assign) needs Ready.
  async function readiness() {
    let entries = []
    try { entries = await catalogue() } catch { entries = [] }
    const writerHealth = (clusterId) => writers.get(clusterId)?.health?.()
    const all = currentProfiles()
    return clusterReadiness({ catalogue: entries, profiles: all, sourceOf, issuerHealth, writerHealth, pendingOf })
  }

  const resolveIdentity = async ({ method, identityId }) => {
    if (method === 'Local') return UUID.test(identityId) && await store.localAccountEnabled(identityId)
    if (method === 'OIDC') return federated().some(subject => subject.identityId === identityId && subject.environmentId === environmentId &&
      subject.providerId !== LOCAL_PROVIDER && subject.tenantIds.includes(tenantId))
    return false
  }
  // subjects.json entries of this installation's provider, environment and tenant.
  const mappedSubjects = () => federated().filter(subject => subject.providerId !== LOCAL_PROVIDER && subject.environmentId === environmentId &&
    subject.tenantIds.includes(tenantId) && (!providerId || subject.providerId === providerId))

  /**
   * UAM-3a (ADR-052 §16, founder requirement 2026-12-30): the Native Access target of an assignment request. A Local
   * account by its enabled account row. A federated user by the identity provider's immutable subject (provider, issuer,
   * subject; never an email or a username), named either by a subjects.json identity or by a directory entry
   * (`oidc-user-<id>`). The record is keyed by the identity the subject signs in as (its subjects.json entry if one
   * exists, else its directory entry) and carries the subject. A directory entry that is not Active refuses.
   */
  async function resolveTarget({ method, identityId }) {
    if (method === 'Local') return await resolveIdentity({ method, identityId }) ? { method, identityId } : undefined
    if (method !== 'OIDC') return undefined
    let subject
    const configured = mappedSubjects().find(item => item.identityId === identityId)
    if (configured) subject = { providerId: configured.providerId, subjectId: configured.subjectId }
    else {
      const id = DIRECTORY_IDENTITY.exec(identityId)?.[1]
      const row = id ? await directory.byId(id) : undefined
      if (!row || row.state !== 'Active' || (providerId && row.provider_id !== providerId)) return undefined
      subject = { providerId: row.provider_id, subjectId: row.subject_id }
    }
    // Without a configured issuer the subject cannot be bound: only the unchanged subjects.json path remains.
    if (!oidcIssuer || typeof subject.subjectId !== 'string' || !subject.subjectId) return configured ? { method, identityId } : undefined
    const entry = await directory.bySubject(subject)
    if (entry && entry.state !== 'Active') return undefined
    const mapped = mappedSubjects().find(item => item.providerId === subject.providerId && item.subjectId === subject.subjectId)
    const signsInAs = mapped?.identityId ?? (entry ? `oidc-user-${entry.id}` : undefined)
    return signsInAs ? { method, identityId: signsInAs, subject: { ...subject, issuer: oidcIssuer } } : undefined
  }

  // UAM-3a: the single sign-on users a Super Admin can assign: every subjects.json entry and every Active directory
  // entry (signed in at least once), once each, under the identity they sign in as. Display names are never keys.
  async function federatedUsers() {
    const users = new Map()
    for (const item of mappedSubjects()) {
      users.set(JSON.stringify([item.providerId, item.subjectId]), { identityId: item.identityId, displayName: item.displayName ?? item.identityId, source: 'configuration' })
    }
    if (oidcIssuer) {
      let rows = []
      try { rows = await directory.list() } catch { rows = [] }
      for (const row of rows) {
        const key = JSON.stringify([row.provider_id, row.subject_id])
        if (row.state !== 'Active' || users.has(key) || (providerId && row.provider_id !== providerId)) continue
        users.set(key, { identityId: `oidc-user-${row.id}`, displayName: row.display_name, source: 'directory' })
      }
    }
    return [...users.values()].sort((a, b) => a.displayName.localeCompare(b.displayName))
  }

  // The Console identities a subject-bound record serves now: the subject's subjects.json identity and its Active
  // directory entry, only while the configured issuer is the record's. Cached for 10 s (the R1 freshness window).
  const subjectCache = new Map()
  async function identitiesOf(row) {
    if (!row.subject_id) return [row.identity_id]
    if (!oidcIssuer || row.issuer !== oidcIssuer || (providerId && row.provider_id !== providerId)) return []
    const key = JSON.stringify([row.provider_id, row.subject_id])
    const cached = subjectCache.get(key)
    if (cached && now() - cached.at < SUBJECT_TTL_MS) return cached.ids
    let ids = []
    try {
      const entry = await directory.bySubject({ providerId: row.provider_id, subjectId: row.subject_id })
      if (!entry || entry.state === 'Active') {
        const mapped = mappedSubjects().find(item => item.providerId === row.provider_id && item.subjectId === row.subject_id)
        ids = [...new Set([mapped?.identityId, entry ? `oidc-user-${entry.id}` : undefined].filter(Boolean))]
      }
    } catch { ids = [] }
    subjectCache.set(key, { at: now(), ids })
    return ids
  }
  // Whether a record serves a session subject: a subject-bound record by provider, issuer and subject (and an Active
  // directory state); an earlier record by its identity, exactly as before.
  async function serves(row, subject) {
    if (row.method !== subject.method) return false
    if (!row.subject_id) return row.identity_id === subject.id
    return subject.method === 'OIDC' && row.provider_id === subject.providerId && row.subject_id === subject.subjectId &&
      (await identitiesOf(row)).includes(subject.id)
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

  // The RoleBinding Kubernetes holds is exactly the record's: its preset, its one ServiceAccount, its assignment label.
  const intact = (actual, row) => actual?.roleRef?.apiGroup === 'rbac.authorization.k8s.io' && actual.roleRef.kind === 'ClusterRole' &&
    actual.roleRef.name === PRESETS[row.preset] && Array.isArray(actual.subjects) && actual.subjects.length === 1 &&
    actual.subjects[0].kind === 'ServiceAccount' && actual.subjects[0].name === row.service_account && actual.subjects[0].namespace === ACCESS_NAMESPACE &&
    actual.metadata?.labels?.[ASSIGNMENT_ID] === row.id

  // Converge one record with the observed namespaces: bind where it should apply, remove where it no longer may (now
  // protected, not restricted, a ServiceAccount granted, terminating). A deleted namespace took its RoleBinding with it.
  // A removal that is not observed keeps the previous status and is retried. With the readback (OK-269 C), a missing or
  // altered RoleBinding is replaced (repairedAt), and a namespace-scoped record stays with the namespace instance it was
  // applied in: a same-name replacement is reported (namespace-replaced), never bound.
  async function converge(writer, row, observed, { broken = false } = {}) {
    const current = namespaceStatus(row)
    const targets = row.scope === 'All' ? [...observed.namespaces.keys()] : [row.namespace]
    const readback = observed.bindings
    const name = bindingNameOf(row)
    const next = {}
    for (const namespace of targets.sort()) {
      const item = observed.namespaces.get(namespace)
      const was = current[namespace] ?? {}
      const recorded = row.scope === 'Namespace' && typeof was.uid === 'string' ? was.uid : undefined
      const keep = recorded ? { uid: recorded } : {}
      let want = desiredBinding(row, namespace, observed, protectedNamespaces)
      if (want.binding === 'Applied' && recorded && item?.uid && item.uid !== recorded) want = { binding: 'Skipped', reason: SKIP.replaced }
      if (want.binding === 'Applied' && broken) want = { binding: 'Skipped', reason: SKIP.serviceAccountMissing }
      const actual = readback?.get(`${namespace}/${name}`)
      const present = readback ? Boolean(actual) : ['Applied', 'Failed'].includes(was.binding)
      if (want.binding === 'Applied') {
        const kept = readback ? intact(actual, row) : was.binding === 'Applied'
        const result = kept ? { binding: 'Applied', ...(was.repairedAt ? { repairedAt: was.repairedAt } : {}) } : await bind(writer, row, namespace)
        if (!kept && result.binding === 'Applied' && was.binding === 'Applied') result.repairedAt = new Date(now()).toISOString()
        next[namespace] = result.binding === 'Applied' && item?.uid ? { ...result, uid: item.uid } : { ...result, ...keep }
      } else if (present && item) {
        const removed = await remove(writer, rbPath(namespace, name))
        next[namespace] = removed === 'Absent' ? { ...want, ...keep } : was
      } else next[namespace] = { ...want, ...keep }
    }
    return next
  }

  // UAM-3b: the record's ClusterRoleBinding to the read-only cluster viewer (same name, labels and subject as its
  // RoleBindings; the writer guard admits nothing else). An existing object of that name is replaced, never trusted.
  const crbPath = name => `${RBAC_API}/clusterrolebindings/${name}`
  async function bindCluster(writer, row, observed) {
    const name = bindingNameOf(row)
    const post = () => writer.call({ method: 'POST', path: `${RBAC_API}/clusterrolebindings`, body: {
      apiVersion: 'rbac.authorization.k8s.io/v1', kind: 'ClusterRoleBinding', metadata: { name, labels: labels(row) },
      roleRef: { apiGroup: 'rbac.authorization.k8s.io', kind: 'ClusterRole', name: CLUSTER_VIEWER },
      subjects: [{ kind: 'ServiceAccount', name: row.service_account, namespace: ACCESS_NAMESPACE }] } })
    try {
      let result = await post()
      if (result?.status === 409 && await remove(writer, crbPath(name)) === 'Absent') result = await post()
      if (result?.status === 201 && result.json?.metadata?.name === name) {
        observed?.clusterBindings?.set(name, result.json)
        return { binding: 'Applied' }
      }
      return { binding: 'Failed' }
    } catch { return { binding: 'Failed' } }
  }
  const intactCluster = (actual, row) => actual?.roleRef?.apiGroup === 'rbac.authorization.k8s.io' && actual.roleRef.kind === 'ClusterRole' &&
    actual.roleRef.name === CLUSTER_VIEWER && Array.isArray(actual.subjects) && actual.subjects.length === 1 &&
    actual.subjects[0].kind === 'ServiceAccount' && actual.subjects[0].name === row.service_account && actual.subjects[0].namespace === ACCESS_NAMESPACE &&
    actual.metadata?.labels?.[ASSIGNMENT_ID] === row.id

  // Converge the cluster-wide read of an all-namespaces record: bound while the record is Applied, its ServiceAccount is
  // the instance it names and the cluster's setup provides the cluster viewer unchanged; removed otherwise. Readback as
  // for RoleBindings: a missing or altered binding is replaced (repairedAt); a removal that is not observed keeps the
  // previous status and is retried. Without an observation of the setup, the previous status is kept.
  async function convergeCluster(writer, row, observed, { broken = false } = {}) {
    if (row.scope !== 'All') return undefined
    const was = row.target_status?.cluster ?? {}
    const name = bindingNameOf(row)
    const readback = observed.clusterBindings
    const actual = readback?.get(name)
    const present = readback ? Boolean(actual) : ['Applied', 'Failed'].includes(was.binding)
    let want
    if (broken) want = { binding: 'Skipped', reason: SKIP.serviceAccountMissing }
    else if (observed.clusterRead === CLUSTER_READ.ready) want = { binding: 'Applied' }
    else if (observed.clusterRead === CLUSTER_READ.changed) want = { binding: 'Skipped', reason: CLUSTER_SKIP.changed }
    else if (observed.clusterRead === CLUSTER_READ.updateRequired) want = { binding: 'Skipped', reason: CLUSTER_SKIP.updateRequired }
    else return was.binding ? was : { binding: 'Skipped', reason: CLUSTER_SKIP.unknown }
    if (want.binding === 'Applied') {
      const kept = readback ? intactCluster(actual, row) : was.binding === 'Applied'
      if (kept) return { binding: 'Applied', ...(was.repairedAt ? { repairedAt: was.repairedAt } : {}) }
      const result = await bindCluster(writer, row, observed)
      if (result.binding === 'Applied' && was.binding === 'Applied') result.repairedAt = new Date(now()).toISOString()
      return result
    }
    if (!present) return want
    const removed = await remove(writer, crbPath(name), actual?.metadata?.uid)
    if (removed === 'Absent') { observed.clusterBindings?.delete(name); return want }
    return { ...was, reason: 'removal-unconfirmed' }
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

  // UAM-3a (D5): one assignment on several explicitly named clusters. No wildcard and no "all clusters": every cluster
  // is named by the Super Admin. Each cluster is applied independently with the same rules as a single assignment
  // and reported on its own; one refused cluster never hides or undoes another.
  async function createMany(actor, input, correlationId) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw new AssignmentError(400, 'INVALID')
    const { clusterIds, ...rest } = input
    if ('clusterId' in rest || !Array.isArray(clusterIds) || !clusterIds.length || clusterIds.length > MAX_CLUSTERS_PER_REQUEST ||
      clusterIds.some(id => typeof id !== 'string' || !id || id.length > 255) || new Set(clusterIds).size !== clusterIds.length) {
      throw new AssignmentError(400, 'INVALID')
    }
    // Shape errors are the same for every cluster: refuse before any write.
    parse({ ...rest, clusterId: clusterIds[0] })
    const results = []
    for (const clusterId of clusterIds) {
      try {
        const created = await create(actor, { ...rest, clusterId }, correlationId)
        results.push({ clusterId, ...created })
      } catch (error) {
        // Independent qualification m4: an unexpected error on one cluster is that cluster's result; the clusters
        // already done stay reported (their objects exist), the rest are still attempted.
        if (!(error instanceof AssignmentError)) {
          console.error(JSON.stringify({ level: 'error', msg: 'access-assignment-failed', clusterId, correlationId, error: String(error?.message ?? error) }))
          results.push({ clusterId, error: 'FAILED', status: 500 })
          continue
        }
        results.push({ clusterId, error: error.code, status: error.status })
      }
    }
    return { results }
  }

  async function create(actor, input, correlationId) {
    const parsed = parse(input)
    const { clusterId, level, namespaces } = parsed
    const { profile, configured, writer } = writerOf(clusterId)
    if (!profile) throw new AssignmentError(404, 'UNKNOWN_CLUSTER')
    if (profile.nativeIssuer.disabling) throw new AssignmentError(409, 'CLUSTER_DISABLING')
    const target = await resolveTarget(parsed)
    if (!target) throw new AssignmentError(400, 'UNKNOWN_IDENTITY')
    const { method, subject } = target
    // An existing subject-bound record on this cluster keeps the person's identity and ServiceAccount.
    const bound = subject ? (await store.liveBySubject({ clusterId, ...subject }))[0] : undefined
    const identityId = bound?.identity_id ?? target.identityId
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
      } else if (!(level === 'Viewer' && observed.clusterRead === CLUSTER_READ.ready) && ![...observed.namespaces.keys()].some(name => {
        const want = desiredBinding({ preset: level }, name, observed, protectedNamespaces)
        return want.binding === 'Applied' || want.reason === SKIP.bindingsUnreadable
      })) {
        // OK-294 (adjusted for UAM-3b, founder decision 2026-12-31): an all-namespaces record that would grant nothing is
        // refused before anything is written. Viewer always has an effect where the cluster provides cluster-wide read.
        // Editor needs at least one namespace that qualifies for Editor (otherwise it is only Viewer: assign Viewer); on a
        // setup without cluster-wide read, as before, any bindable namespace. Unreadable bindings are transient: that
        // record is kept and the reconcile binds once they can be checked.
        throw new AssignmentError(409, level === 'Editor' && observed.clusterRead === CLUSTER_READ.ready ? 'NO_EDITOR_NAMESPACE' : 'NO_EFFECTIVE_NAMESPACE')
      }
      const live = await store.live({ clusterId, method, identityId })
      // UAM-3a (independent qualification B1): one ServiceAccount belongs to one person. A live record of this identity
      // bound to another subject means the identity now names someone else (a re-pointed subjects.json entry, a reused
      // email or username): refuse until the earlier person's access is removed, never share their ServiceAccount.
      if (live.some(row => row.subject_id && !(subject && sameSubject(row, subject)))) throw new AssignmentError(409, 'IDENTITY_REASSIGNED')
      const holder = live.find(row => row.service_account_uid && ['Applied', 'Pending'].includes(row.state))
      // Never extend access of a ServiceAccount instance that is gone (OK-269 C): remove the broken access first.
      if (holder && brokenOf(holder, observed)) throw new AssignmentError(409, 'SERVICE_ACCOUNT_MISSING')
      const serviceAccount = holder?.service_account ?? live[0]?.service_account ??
        serviceAccountName({ environmentId, tenantId, clusterId, method, identityId, subject })
      const records = (namespaces ?? [null]).map(namespace => {
        const id = randomUUID()
        return { id, cluster_id: clusterId, method, identity_id: identityId, scope: namespace ? 'Namespace' : 'All', namespace, preset: level,
          service_account: serviceAccount, binding_name: newBindingName(serviceAccount, id), ...(subject ? { subject } : {}) }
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
      // The observation (shared with R1 and issuance) knows the identity's ServiceAccount instance at once.
      if (uid) observed.serviceAccounts?.set(serviceAccount, uid)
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
        const cluster = await convergeCluster(writer, { ...row, target_status: {} }, observed)
        // A selected namespace that could not be bound fails its record (nothing partial stays); all-namespaces records
        // stay Applied and the reconcile retries their failed namespaces.
        const failed = row.scope === 'Namespace' && status[row.namespace]?.binding !== 'Applied'
        if (failed && status[row.namespace]?.binding === 'Failed') {
          const removed = await remove(writer, rbPath(row.namespace, bindingNameOf(row)))
          status[row.namespace] = removed === 'Absent' ? { binding: 'Failed' } : { binding: 'Failed', reason: 'removal-unconfirmed' }
        }
        const next = await store.transition(row.id, { from: ['Pending'], to: failed ? 'Failed' : 'Applied', serviceAccountUid: uid,
          targetStatus: { serviceAccount: serviceAccountStatus, namespaces: status, ...(cluster ? { cluster } : {}) }, actorId: actor.id,
          action: failed ? 'AssignmentFailed' : 'AssignmentApplied', correlationId })
        if (!next) {
          // Removed or changed meanwhile: never leave its objects behind.
          for (const [namespace, value] of Object.entries(status)) if (value.binding === 'Applied') await remove(writer, rbPath(namespace, bindingNameOf(row)))
          if (cluster && cluster.binding !== 'Skipped') await remove(writer, crbPath(bindingNameOf(row)))
          throw new AssignmentError(409, 'CHANGED')
        }
        results.push({ row: next, applied: !failed })
      }
      // Nothing applied and the ServiceAccount was created for this request only: remove it again.
      if (serviceAccountStatus === 'Created' && results.every(item => !item.applied)) await remove(writer, saPath(serviceAccount), uid)
      return { assignments: results.map(item => assignmentView(item.row, clusterName)), applied: results.every(item => item.applied) }
    })
  }

  // "Remove access" (UAM-3a, ADR-052 §16: requested, pending and confirmed are distinct). First a durable request: the
  // record stops counting for the Console at once (R1, kubeconfig issuance) and, when its ServiceAccount goes with it,
  // the identity's kubeconfigs on the cluster are queued for revocation. Then the record's RoleBindings, and the
  // ServiceAccount when the identity holds no other live record there, are deleted. Revoked is reported only once every
  // object was observed absent; otherwise the request stays pending (Revoking) and the reconcile completes it when the
  // cluster's writer is ready. Kubeconfig revocation alone is a separate action and never touches records.
  async function removeObjects(writer, row, observed) {
    const targets = new Set(Object.entries(namespaceStatus(row)).filter(([, value]) => ['Applied', 'Failed'].includes(value.binding)).map(([name]) => name))
    if (row.namespace) targets.add(row.namespace)
    const name = bindingNameOf(row)
    // Bindings as Kubernetes holds them (by assignment label or name), and for an all-namespaces record whose create may
    // have been interrupted, every observed namespace.
    if (observed?.bindings) {
      for (const [, item] of observed.bindings) {
        if (item.metadata?.labels?.[ASSIGNMENT_ID] === row.id || (item.metadata?.name === name && (row.scope === 'All' || item.metadata.namespace === row.namespace))) {
          targets.add(item.metadata.namespace)
        }
      }
    }
    if (row.scope === 'All' && (row.state === 'Pending' || (row.state === 'Revoking' && !observed?.bindings)) && observed?.namespaces) {
      for (const namespace of observed.namespaces.keys()) targets.add(namespace)
    }
    const removal = {}
    for (const namespace of [...targets].sort()) {
      removal[namespace] = await remove(writer, rbPath(namespace, name))
      if (removal[namespace] === 'Absent') observed?.bindings?.delete(`${namespace}/${name}`)
    }
    // UAM-3b: the record's ClusterRoleBinding (by name, or by its assignment label), where it was applied or is observed;
    // for an interrupted create without a readback, by name. Never attempted on a setup without cluster-wide read.
    const clusterTargets = new Set()
    if (row.scope === 'All') {
      if (['Applied', 'Failed'].includes(row.target_status?.cluster?.binding)) clusterTargets.add(name)
      for (const [key, item] of observed?.clusterBindings ?? []) if (item.metadata?.labels?.[ASSIGNMENT_ID] === row.id || key === name) clusterTargets.add(key)
      // Without a readback a binding may exist wherever the setup could have admitted it (Ready or Changed); on a setup
      // without cluster-wide read the writer could never create one. Unknown setup: not confirmable, stays pending.
      if (!observed?.clusterBindings && [CLUSTER_READ.ready, CLUSTER_READ.changed].includes(observed?.clusterRead)) clusterTargets.add(name)
    }
    const clusterUnconfirmed = row.scope === 'All' && !observed?.clusterBindings && !clusterTargets.size && observed?.clusterRead !== CLUSTER_READ.updateRequired
    const clusterRemoval = {}
    for (const key of [...clusterTargets].sort()) {
      clusterRemoval[key] = await remove(writer, crbPath(key))
      if (clusterRemoval[key] === 'Absent') observed?.clusterBindings?.delete(key)
    }
    const others = (await store.live({ clusterId: row.cluster_id, method: row.method, identityId: row.identity_id }))
      .filter(item => item.id !== row.id && item.service_account === row.service_account && holds(item))
    const serviceAccountDeleted = others.length === 0
    const serviceAccount = serviceAccountDeleted ? await remove(writer, saPath(row.service_account), row.service_account_uid ?? undefined) : 'Shared'
    if (serviceAccount === 'Absent') {
      observedCache.get(row.cluster_id)?.serviceAccounts?.delete(row.service_account)
      observed?.serviceAccounts?.delete(row.service_account)
    }
    // Independent qualification m6: nothing to check and nothing observed is not a confirmation.
    const blind = targets.size === 0 && !observed?.bindings && !observed?.namespaces
    const removed = !blind && !clusterUnconfirmed && Object.values(removal).every(value => value === 'Absent') && Object.values(clusterRemoval).every(value => value === 'Absent') &&
      ['Absent', 'Shared'].includes(serviceAccount)
    const clusterValues = Object.values(clusterRemoval)
    const targetStatus = { serviceAccount, namespaces: Object.fromEntries(Object.entries(removal).map(([namespace, value]) =>
      [namespace, value === 'Absent' ? { binding: 'Removed' } : { binding: value === 'Present' ? 'Applied' : 'Failed', reason: 'removal-unconfirmed' }])),
    ...(clusterValues.length ? { cluster: clusterValues.every(value => value === 'Absent') ? { binding: 'Removed' }
      : { binding: clusterValues.includes('Present') ? 'Applied' : 'Failed', reason: 'removal-unconfirmed' } } : {}) }
    return { removed, targetStatus, serviceAccountDeleted }
  }

  // Confirm a pending removal: Revoked with the observed per-target status, or the attempt audited (still Revoking).
  async function confirmRemoval(writer, row, actorId, correlationId, observed) {
    const { removed, targetStatus, serviceAccountDeleted } = await removeObjects(writer, row, observed)
    if (!removed) return { row: await store.revocationFailed(row.id, { targetStatus, actorId, correlationId }) ?? row, revoked: false }
    const revoked = await store.transition(row.id, { from: ['Revoking'], to: 'Revoked', targetStatus, actorId, action: 'AssignmentRevoked',
      correlationId, clusterUid: byCluster().get(row.cluster_id)?.clusterUid, serviceAccountDeleted })
    return { row: revoked ?? row, revoked: Boolean(revoked) }
  }

  // UAM-3a Disable Native Access: a removal request for every live record on the cluster (each completes like any other
  // removal, confirmed by Kubernetes). Returns the number requested.
  async function revokeCluster(actor, clusterId, correlationId) {
    let requested = 0
    for (const row of await store.forCluster(clusterId)) {
      if (['Revoking', 'Revoked'].includes(row.state)) continue
      await locked(lockKey(row.cluster_id, row.method, row.identity_id), async () => {
        const current = await store.get(row.id)
        if (!current || ['Revoking', 'Revoked'].includes(current.state)) return
        withdrawn(current)
        const others = (await store.live({ clusterId, method: current.method, identityId: current.identity_id }))
          .filter(item => item.id !== current.id && item.service_account === current.service_account && holds(item))
        if (await store.requestRevocation(current.id, { actorId: actor.id, correlationId, clusterUid: byCluster().get(clusterId)?.clusterUid,
          serviceAccountDeleted: others.length === 0 })) requested += 1
      })
    }
    return requested
  }

  async function revoke(actor, id, correlationId) {
    if (typeof id !== 'string' || !UUID.test(id)) throw new AssignmentError(400, 'INVALID')
    const found = await store.get(id)
    if (!found || found.state === 'Revoked') throw new AssignmentError(404, 'NOT_FOUND')
    const { profile, configured, writer } = writerOf(found.cluster_id)
    const clusterName = profile?.nativeIssuer.clusterName
    return locked(lockKey(found.cluster_id, found.method, found.identity_id), async () => {
      let row = await store.get(id)
      if (!row || row.state === 'Revoked') throw new AssignmentError(404, 'NOT_FOUND')
      withdrawn(row)
      if (row.state !== 'Revoking') {
        const others = (await store.live({ clusterId: row.cluster_id, method: row.method, identityId: row.identity_id }))
          .filter(item => item.id !== row.id && item.service_account === row.service_account && holds(item))
        const requested = await store.requestRevocation(id, { actorId: actor.id, correlationId, clusterUid: profile?.clusterUid,
          serviceAccountDeleted: others.length === 0 })
        if (!requested) throw new AssignmentError(404, 'NOT_FOUND')
        row = requested
      }
      // Pending: the cluster cannot be written now. The request stays durable; nothing is reported as removed.
      if (!writer) {
        return { assignment: assignmentView(row, clusterName), revoked: false, requested: true,
          pending: !profile ? 'cluster-not-configured' : !configured ? 'writer-not-configured' : 'writer-not-ready' }
      }
      let observed
      try { observed = await observe(row.cluster_id, writer, { fresh: true }) } catch { observed = undefined }
      const result = await confirmRemoval(writer, row, actor.id, correlationId, observed)
      return { assignment: assignmentView(result.row, clusterName), revoked: result.revoked, requested: true,
        ...(result.revoked ? {} : { pending: 'removal-unconfirmed' }) }
    })
  }

  // Effective Console-owned records in the file-mapping shape. A record the file also maps is ignored (file wins).
  const effective = async () => (await store.applied()).filter(row => byCluster().has(row.cluster_id) &&
    row.environment_id === environmentId && row.tenant_id === tenantId && !fileOwned(row.method, row.identity_id, row.cluster_id))
  // Namespaces where the record's RoleBinding is in place (never a protected one).
  const boundNamespaces = row => Object.entries(namespaceStatus(row)).filter(([name, value]) => value.binding === 'Applied' &&
    !isProtected(name, protectedNamespaces)).map(([name]) => name)

  const stale = row => row.state === 'Pending' && now() - new Date(row.created_at).getTime() > PENDING_STALE_MS
  // A record that holds its objects: Applied, or Pending while its create may still be running.
  const holds = row => row.state === 'Applied' || (row.state === 'Pending' && !stale(row))
  // OK-269 C: the identity's ServiceAccount must be the instance its records name (UID, immutable in the record).
  // Deleted or replaced outside the Console, the records are broken: R1 and kubeconfig issuance ignore them (see
  // `current`), the reconcile removes a replacement (UID-confirmed: it would inherit the grants by name), removes the
  // records' RoleBindings (no grant to a name the Console no longer owns) and reports serviceAccount Missing. The old
  // instance's kubeconfigs are queued for cleanup. A Super Admin removes and reassigns the access.
  const brokenOf = (row, observed) => Boolean(observed.serviceAccounts) && observed.serviceAccounts.get(row.service_account) !== row.service_account_uid
  async function fenceServiceAccount(writer, rows, observed) {
    const [first] = rows
    const actual = observed.serviceAccounts.get(first.service_account)
    if (!actual || rows.every(row => row.service_account_uid === actual)) return
    if (await remove(writer, saPath(first.service_account), actual) === 'Absent') observed.serviceAccounts.delete(first.service_account)
  }

  // OK-269 C: an interrupted create (Pending, not in flight any more) is rolled back: its RoleBindings as Kubernetes
  // holds them, then its ServiceAccount when no other record holds it. Failed only once every removal is observed;
  // otherwise it stays Pending (visible) and is retried.
  async function rollBack(writer, row, observed) {
    const name = bindingNameOf(row)
    const targets = new Set([...observed.bindings.entries()].filter(([, item]) => item.metadata?.labels?.[ASSIGNMENT_ID] === row.id ||
      (item.metadata.name === name && (row.scope === 'All' || item.metadata.namespace === row.namespace))).map(([, item]) => item.metadata.namespace))
    if (row.namespace && observed.namespaces.has(row.namespace)) targets.add(row.namespace)
    const removal = {}
    for (const namespace of [...targets].sort()) {
      removal[namespace] = await remove(writer, rbPath(namespace, name))
      if (removal[namespace] === 'Absent') observed.bindings.delete(`${namespace}/${name}`)
    }
    // UAM-3b: its ClusterRoleBinding as Kubernetes holds it.
    for (const [key, item] of [...(observed.clusterBindings ?? [])]) {
      if (item.metadata?.labels?.[ASSIGNMENT_ID] !== row.id && !(row.scope === 'All' && key === name)) continue
      const result = await remove(writer, crbPath(key), item.metadata?.uid)
      if (result === 'Absent') observed.clusterBindings.delete(key)
      else removal[`cluster:${key}`] = result
    }
    const others = (await store.live({ clusterId: row.cluster_id, method: row.method, identityId: row.identity_id }))
      .filter(item => item.id !== row.id && item.service_account === row.service_account && holds(item))
    const actual = observed.serviceAccounts?.get(row.service_account)
    const serviceAccount = others.length ? 'Shared' : actual ? await remove(writer, saPath(row.service_account), actual) : 'Absent'
    if (serviceAccount === 'Absent') observed.serviceAccounts?.delete(row.service_account)
    if (!Object.values(removal).every(value => value === 'Absent') || !['Absent', 'Shared'].includes(serviceAccount)) return
    await store.transition(row.id, { from: ['Pending'], to: 'Failed', targetStatus: { serviceAccount, reason: 'interrupted',
      namespaces: Object.fromEntries(Object.keys(removal).map(namespace => [namespace, { binding: 'Removed' }])) },
    serviceAccountUid: actual ?? null, actorId: RECONCILER, action: 'AssignmentFailed', correlationId: randomUUID(),
    clusterUid: byCluster().get(row.cluster_id)?.clusterUid, serviceAccountDeleted: serviceAccount === 'Absent' })
    withdrawn(row)
  }

  // OK-269 C: Console-labelled objects of this installation's records that no record holds any more (a Failed create
  // whose removal was not confirmed, a revoked record's leftover, a copy in another namespace or under another name).
  // Only objects attributable to a record of this environment and tenant are touched; removal is UID-confirmed.
  async function sweep(writer, clusterId, rows, observed) {
    const byId = new Map(rows.map(row => [row.id, row]))
    for (const [, item] of observed.bindings) {
      const row = byId.get(item.metadata.labels?.[ASSIGNMENT_ID])
      if (!row) continue
      await locked(lockKey(row.cluster_id, row.method, row.identity_id), async () => {
        const current = await store.get(row.id)
        if (!current || (holds(current) && item.metadata.name === bindingNameOf(current) &&
          (current.scope === 'All' || item.metadata.namespace === current.namespace))) return
        const removed = await remove(writer, rbPath(item.metadata.namespace, item.metadata.name), item.metadata.uid)
        await store.swept(current.id, { swept: { kind: 'RoleBinding', namespace: item.metadata.namespace, name: item.metadata.name, result: removed },
          actorId: RECONCILER, correlationId: randomUUID() })
        if (holds(current)) withdrawn(current)
      }).catch(() => {})
    }
    // UAM-3b: the Console's ClusterRoleBindings: kept only for a record that holds its objects, all namespaces, by its
    // name. A broken ServiceAccount is handled by the record's converge (removed there).
    for (const [, item] of observed.clusterBindings ?? []) {
      const row = byId.get(item.metadata.labels?.[ASSIGNMENT_ID])
      if (!row) continue
      await locked(lockKey(row.cluster_id, row.method, row.identity_id), async () => {
        const current = await store.get(row.id)
        if (!current || (holds(current) && current.scope === 'All' && item.metadata.name === bindingNameOf(current))) return
        const removed = await remove(writer, crbPath(item.metadata.name), item.metadata.uid)
        if (removed === 'Absent') observed.clusterBindings.delete(item.metadata.name)
        await store.swept(current.id, { swept: { kind: 'ClusterRoleBinding', name: item.metadata.name, result: removed },
          actorId: RECONCILER, correlationId: randomUUID() })
        if (holds(current)) withdrawn(current)
      }).catch(() => {})
    }
    if (!observed.serviceAccounts) return
    for (const [name, uid] of observed.serviceAccounts) {
      const owners = rows.filter(row => row.service_account === name)
      if (!owners.length) continue
      const [owner] = owners
      await locked(lockKey(owner.cluster_id, owner.method, owner.identity_id), async () => {
        const live = await store.live({ clusterId: owner.cluster_id, method: owner.method, identityId: owner.identity_id })
        if (live.some(row => row.service_account === name && holds(row))) return
        const removed = await remove(writer, saPath(name), uid)
        if (removed === 'Absent') observed.serviceAccounts.delete(name)
        await store.swept(owners.at(-1).id, { swept: { kind: 'ServiceAccount', name, result: removed }, serviceAccountUid: removed === 'Absent' ? uid : null,
          clusterUid: byCluster().get(clusterId)?.clusterUid, actorId: RECONCILER, correlationId: randomUUID() })
      }).catch(() => {})
    }
  }

  // Reconcile a cluster with a ready writer against what Kubernetes holds (OK-269 C): every Applied record (its
  // ServiceAccount instance, then its RoleBindings: all-namespaces scope gets new namespaces, protected or no longer
  // eligible ones lose it, missing or altered ones are replaced), interrupted Pending records (rolled back), and
  // leftovers (swept). Records are read after the observation, so an object a create writes meanwhile is never swept.
  // One cluster never blocks another.
  async function reconcileCluster(clusterId) {
    const { writer } = writerOf(clusterId)
    if (!writer) return
    const observed = await observe(clusterId, writer, { fresh: true })
    const rows = await store.forCluster(clusterId)
    // UAM-3a: complete pending removals first (requested while the cluster could not be written, or unconfirmed).
    for (const row of rows.filter(item => item.state === 'Revoking')) {
      await locked(lockKey(row.cluster_id, row.method, row.identity_id), async () => {
        const current = await store.get(row.id)
        if (current?.state === 'Revoking') await confirmRemoval(writer, current, RECONCILER, randomUUID(), observed)
      }).catch(() => {})
    }
    const applied = rows.filter(row => row.state === 'Applied')
    if (observed.serviceAccounts) {
      const byServiceAccount = new Map()
      for (const row of applied) byServiceAccount.set(row.service_account, [...byServiceAccount.get(row.service_account) ?? [], row])
      for (const group of byServiceAccount.values()) {
        const [first] = group
        await locked(lockKey(first.cluster_id, first.method, first.identity_id), async () => {
          const current = (await Promise.all(group.map(row => store.get(row.id)))).filter(row => row?.state === 'Applied')
          if (current.length) await fenceServiceAccount(writer, current, observed)
        }).catch(() => {})
      }
    }
    for (const row of applied) {
      await locked(lockKey(row.cluster_id, row.method, row.identity_id), async () => {
        const current = await store.get(row.id)
        if (current?.state !== 'Applied') return
        const broken = brokenOf(current, observed)
        const namespaces = await converge(writer, current, observed, { broken })
        const cluster = await convergeCluster(writer, current, observed, { broken })
        const before = namespaceStatus(current)
        const clusterBefore = current.target_status?.cluster
        if (broken || Object.entries(before).some(([name, value]) => value.binding === 'Applied' && namespaces[name]?.binding !== 'Applied') ||
          (clusterBefore?.binding === 'Applied' && cluster?.binding !== 'Applied')) withdrawn(current)
        const { roleBinding, ...rest } = current.target_status ?? {}
        const withCluster = cluster ? { ...rest, cluster } : rest
        const next = broken ? { ...withCluster, serviceAccount: 'Missing', namespaces } : { ...withCluster, namespaces }
        if (broken && rest.serviceAccount !== 'Missing') {
          await store.swept(current.id, { swept: { kind: 'ServiceAccount', name: current.service_account, result: 'Missing' },
            serviceAccountUid: current.service_account_uid, clusterUid: byCluster().get(clusterId)?.clusterUid, actorId: RECONCILER, correlationId: randomUUID() })
        }
        if (JSON.stringify(namespaces) !== JSON.stringify(before) || JSON.stringify(cluster ?? null) !== JSON.stringify(clusterBefore ?? null) ||
          roleBinding !== undefined || (broken && rest.serviceAccount !== 'Missing')) {
          await store.reconciled(row.id, { targetStatus: next, actorId: RECONCILER, correlationId: randomUUID() })
        }
      }).catch(() => {})
    }
    if (!observed.bindings) return
    for (const row of rows.filter(stale)) {
      await locked(lockKey(row.cluster_id, row.method, row.identity_id), async () => {
        const current = await store.get(row.id)
        if (current && stale(current)) await rollBack(writer, current, observed)
      }).catch(() => {})
    }
    await sweep(writer, clusterId, await store.forCluster(clusterId), observed)
  }

  // OK-269 C: R1 and kubeconfig issuance use a record only while its ServiceAccount is the instance it names (UID), and
  // only in the namespaces observed now: a namespace-scoped record only in the namespace instance (UID) it was applied
  // in. This is the reconcile's namespace-instance fence on the request path, so a deleted or same-name replaced
  // namespace stops counting before the next reconcile pass. A namespace-scoped record without a recorded namespace UID
  // (applied before OK-269 C) counts once the reconcile has recorded it (within one pass). Without an observation
  // (writer not ready, list refused): none (fail closed). Returns [{ row, namespaces, clusterRead, stray }] with at least
  // one namespace or the cluster-wide read (UAM-3b).
  async function current(rows) {
    const observedFor = new Map()
    for (const clusterId of new Set(rows.map(row => row.cluster_id))) {
      const { writer } = writerOf(clusterId)
      let observed
      try {
        if (writer) observed = await observe(clusterId, writer)
      } catch { observed = undefined }
      const cached = observedCache.get(clusterId)
      observed ??= cached && now() - cached.at < NAMESPACE_TTL_MS ? cached : undefined
      observedFor.set(clusterId, observed?.serviceAccounts && observed.namespaces ? observed : null)
    }
    return rows.flatMap(row => {
      const observed = observedFor.get(row.cluster_id)
      if (!observed || observed.serviceAccounts.get(row.service_account) !== row.service_account_uid) return []
      const status = namespaceStatus(row)
      const namespaces = boundNamespaces(row).filter(namespace => {
        const item = observed.namespaces.get(namespace)
        if (!item?.uid) return false
        return row.scope !== 'Namespace' || status[namespace]?.uid === item.uid
      })
      // UAM-3b: the cluster-wide read counts while it is Applied, the setup provides it, and (when readable) Kubernetes
      // holds the binding.
      const clusterRead = row.scope === 'All' && row.target_status?.cluster?.binding === 'Applied' && observed.clusterRead === CLUSTER_READ.ready &&
        (!observed.clusterBindings || observed.clusterBindings.has(bindingNameOf(row)))
      // A Console ClusterRoleBinding of this ServiceAccount that no counting all-namespaces record holds (removal pending,
      // or left by an earlier version) would widen a kubeconfig of it: `stray`, and issuance refuses (fail closed).
      const held = new Set(rows.filter(item => item.cluster_id === row.cluster_id && item.service_account === row.service_account && item.scope === 'All' &&
        item.target_status?.cluster?.binding === 'Applied').map(bindingNameOf))
      const stray = [...observed.clusterBindings?.values() ?? []].some(item => item.subjects?.some(subject => subject?.name === row.service_account &&
        subject?.namespace === ACCESS_NAMESPACE) && !held.has(item.metadata.name))
      return namespaces.length || clusterRead ? [{ row, namespaces, clusterRead, stray }] : []
    })
  }

  return {
    clusters,
    async list() {
      await Promise.allSettled([...byCluster().keys()].map(async clusterId => {
        const { writer } = writerOf(clusterId)
        if (writer) await observe(clusterId, writer)
      }))
      const names = new Map([...byCluster().values()].map(profile => [profile.nativeIssuer.clusterId, profile.nativeIssuer.clusterName]))
      // UAM-3a: the onboarding view first (it refreshes the pending requests readiness reads).
      let onboardingView
      try { onboardingView = await onboarding()?.view() } catch { onboardingView = undefined }
      const rows = await readiness()
      for (const row of rows) if (!names.has(row.clusterId) && row.clusterName) names.set(row.clusterId, row.clusterName)
      const managed = new Map(clusters().map(item => [item.clusterId, item]))
      return { assignments: (await store.list()).map(row => assignmentView(row, names.get(row.cluster_id))), federatedUsers: await federatedUsers(),
        clusters: rows.map(row => ({ ...row, ...(managed.get(row.clusterId) ?? { writer: 'NotConfigured', namespaces: [], levels: [...LEVELS], fullAdministration: false }),
          // Assignment needs a Ready cluster with a ready writer.
          assignable: row.state === READINESS.ready && managed.get(row.clusterId)?.writer === 'Ready' })),
        protectedNamespaces: [...protectedNamespaces], ...(onboardingView ? { onboarding: onboardingView } : {}) }
    },
    create,
    createMany,
    revoke,
    revokeCluster,
    /** Whether every record on the cluster is confirmed removed (none live, none pending). */
    settled: async clusterId => (await store.forCluster(clusterId)).every(row => row.state === 'Revoked'),
    reconcile: async () => { await Promise.allSettled([...byCluster().keys()].map(clusterId => reconcileCluster(clusterId))) },
    /**
     * R1 entries (same shape as nativeAssignments): one per bound namespace. Fail closed: an unavailable store yields none.
     * The cluster-wide read (UAM-3b) adds no entry: Console views follow Console access (ADR-052 D4).
     */
    async entries() {
      try {
        const usable = await current(await effective())
        const out = []
        for (const { row, namespaces } of usable) {
          for (const identityId of await identitiesOf(row)) {
            for (const namespace of namespaces) out.push({ method: row.method, identityId, clusterId: row.cluster_id, namespace,
              principal: { kind: 'ServiceAccount', name: row.service_account, uid: row.service_account_uid },
              environmentId: row.environment_id, tenantId: row.tenant_id, owner: 'console' })
          }
        }
        return out
      } catch { return [] }
    },
    /**
     * UAM-3a D1: whether a federated subject holds effective Console-owned Native Access (a subject-bound Applied record
     * whose issuer is the configured one and that serves the directory identity it signs in as). Fail closed.
     */
    async holdsNativeAccess({ providerId: provider, subjectId, identityId }) {
      try {
        for (const row of await effective()) {
          if (row.method === 'OIDC' && row.subject_id && await serves(row, { method: 'OIDC', id: identityId, providerId: provider, subjectId })) return true
        }
        return false
      } catch { return false }
    },
    /**
     * The native kubeconfig mapping of a session subject on a cluster, in the file account shape; none when absent. All
     * the identity's records there share one ServiceAccount; the context namespace is set only for a list scope.
     */
    async mapping(clusterId, subject) {
      if (!subject || !['Local', 'OIDC'].includes(subject.method) || typeof subject.id !== 'string') return undefined
      try {
        const candidates = []
        for (const item of await effective()) if (item.cluster_id === clusterId && await serves(item, subject)) candidates.push(item)
        const usable = await current(candidates)
        const rows = usable.map(({ row }) => row)
        if (usable.some(item => item.stray)) return undefined
        if (!rows.length || new Set(rows.map(row => row.service_account_uid)).size !== 1) return undefined
        const [first] = rows
        const namespace = rows.some(row => row.scope === 'All') ? undefined : usable.flatMap(({ namespaces }) => namespaces).sort()[0]
        return Object.freeze({ providerId: subject.providerId, subjectId: subject.subjectId,
          serviceAccount: Object.freeze({ name: first.service_account, uid: first.service_account_uid }),
          ...(namespace ? { namespace } : {}), owner: 'console' })
      } catch { return undefined }
    },
  }
}
