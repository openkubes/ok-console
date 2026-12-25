import { randomUUID } from 'node:crypto'
import { AssignmentConflict } from './store.mjs'

// ADR-046 amendment (GitOps optional), I2a direct write path. One contract, two management paths: a Console-owned record
// has exactly the shape of a file (GitOps) native issuer mapping (identity → ServiceAccount in openkubes-access, one
// namespace), so R1 and native kubeconfig issuance treat both alike. The file mapping wins every conflict.
// Kubernetes writes go through the bounded per-cluster writer (profile nativeIssuer.writer); without a ready writer,
// direct management is read-only. Revocation is reported only when observed.
export const ACCESS_NAMESPACE = 'openkubes-access'
export const MANAGED_BY = 'access.openkubes.io/managed-by'
export const ASSIGNMENT_ID = 'access.openkubes.io/assignment-id'
// ADR-046 §4 presets. First slice: Viewer only.
export const PRESETS = Object.freeze({ Viewer: 'openkubes-viewer' })
const DNS_LABEL = /^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?$/
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const LOCAL_PROVIDER = 'installation-local'

export const serviceAccountName = id => `ok-dev-${id.replaceAll('-', '').slice(0, 12)}`

export class AssignmentError extends Error {
  constructor(status, code) { super('The access assignment request could not be completed.'); this.status = status; this.code = code }
}

const labels = id => ({ [MANAGED_BY]: 'console', [ASSIGNMENT_ID]: id })
const gone = result => result?.status === 404
const deleted = result => [200, 202].includes(result?.status)

/** Browser view of a record: no raw IdP subject (OK-163); identity is the Console identity ID. */
export const assignmentView = (row, clusterName) => ({
  id: row.id, clusterId: row.cluster_id, clusterName: clusterName ?? row.cluster_id.replace(/^cluster-/, ''), method: row.method,
  identityId: row.identity_id, namespace: row.namespace, preset: row.preset, serviceAccount: row.service_account, owner: row.owner,
  state: row.state, targetStatus: row.target_status ?? {}, createdBy: row.created_by,
  createdAt: new Date(row.created_at).toISOString(), ...(row.revoked_at ? { revokedAt: new Date(row.revoked_at).toISOString() } : {}),
  revision: Number(row.revision),
})

/**
 * `profiles`: loaded kubeconfig profiles. `writers.get(clusterId)` → the cluster's writer ({ ready(), call() }) or none.
 * `fileEntries`: R1 entries of the file mappings (nativeAssignments) for the conflict rule. `federated()`: OIDC subject
 * runtime entries (directory.federatedEntries) for identity resolution.
 */
export function createAccessAssignments({ store, profiles, writers, fileEntries = [], federated = () => [], environmentId, tenantId }) {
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

  const clusters = () => [...byCluster.values()].map(profile => {
    const { configured, writer } = writerOf(profile.nativeIssuer.clusterId)
    return { clusterId: profile.nativeIssuer.clusterId, clusterName: profile.nativeIssuer.clusterName,
      writer: !configured ? 'NotConfigured' : writer ? 'Ready' : 'NotReady', namespaces: [...(profile.nativeIssuer.writer?.namespaces ?? [])],
      presets: Object.keys(PRESETS) }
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
  const rbPath = (namespace, name) => `/apis/rbac.authorization.k8s.io/v1/namespaces/${namespace}/rolebindings/${name}`

  async function create(actor, input, correlationId) {
    if (!input || typeof input !== 'object' || Array.isArray(input) ||
      Object.keys(input).some(key => !['method', 'identityId', 'clusterId', 'namespace', 'preset'].includes(key))) throw new AssignmentError(400, 'INVALID')
    const { method, identityId, clusterId, namespace, preset } = input
    if (!['Local', 'OIDC'].includes(method) || typeof identityId !== 'string' || !identityId || identityId.length > 255 ||
      typeof clusterId !== 'string' || typeof namespace !== 'string' || !DNS_LABEL.test(namespace) || !Object.hasOwn(PRESETS, preset)) {
      throw new AssignmentError(400, 'INVALID')
    }
    const { profile, configured, writer } = writerOf(clusterId)
    if (!profile) throw new AssignmentError(404, 'UNKNOWN_CLUSTER')
    if (!await resolveIdentity({ method, identityId })) throw new AssignmentError(400, 'UNKNOWN_IDENTITY')
    // Declarative (file) record wins: the direct write is refused and reported.
    if (fileOwned(method, identityId, clusterId)) throw new AssignmentError(409, 'FILE_OWNED')
    if (!configured) throw new AssignmentError(409, 'WRITER_NOT_CONFIGURED')
    if (!profile.nativeIssuer.writer.namespaces.includes(namespace)) throw new AssignmentError(400, 'NAMESPACE_NOT_ALLOWED')
    if (!writer) throw new AssignmentError(503, 'WRITER_NOT_READY')

    const id = randomUUID()
    const name = serviceAccountName(id)
    let row
    try {
      row = await store.start({ id, cluster_id: clusterId, method, identity_id: identityId, namespace, preset, service_account: name },
        { actorId: actor.id, correlationId, actorCurrent: actor.current })
    } catch (error) {
      if (error instanceof AssignmentConflict) throw new AssignmentError(error.code === 'ACTOR_CHANGED' ? 403 : 409, error.code)
      if (error?.code === '23505') throw new AssignmentError(409, 'ALREADY_ASSIGNED')
      throw error
    }
    const status = { serviceAccount: 'NotCreated', roleBinding: 'NotCreated' }
    let uid
    try {
      const sa = await writer.call({ method: 'POST', path: `/api/v1/namespaces/${ACCESS_NAMESPACE}/serviceaccounts`, body: {
        apiVersion: 'v1', kind: 'ServiceAccount', automountServiceAccountToken: false,
        metadata: { name, namespace: ACCESS_NAMESPACE, labels: labels(id) } } })
      uid = sa.json?.metadata?.uid
      if (sa.status !== 201 || typeof uid !== 'string' || !UUID.test(uid) || sa.json?.metadata?.name !== name) {
        status.serviceAccount = sa.status >= 400 && sa.status < 500 && sa.status !== 408 ? 'Refused' : 'Unknown'
        throw new Error('ServiceAccount not created')
      }
      status.serviceAccount = 'Created'
      const rb = await writer.call({ method: 'POST', path: `/apis/rbac.authorization.k8s.io/v1/namespaces/${namespace}/rolebindings`, body: {
        apiVersion: 'rbac.authorization.k8s.io/v1', kind: 'RoleBinding', metadata: { name, namespace, labels: labels(id) },
        roleRef: { apiGroup: 'rbac.authorization.k8s.io', kind: 'ClusterRole', name: PRESETS[preset] },
        subjects: [{ kind: 'ServiceAccount', name, namespace: ACCESS_NAMESPACE }] } })
      if (rb.status !== 201 || rb.json?.metadata?.name !== name) {
        status.roleBinding = rb.status >= 400 && rb.status < 500 && rb.status !== 408 ? 'Refused' : 'Unknown'
        throw new Error('RoleBinding not created')
      }
      status.roleBinding = 'Created'
    } catch {
      // Compensate: nothing partial may stay. Each object's observed state is recorded on the Failed record.
      if (status.roleBinding !== 'NotCreated' && status.roleBinding !== 'Refused') status.roleBinding = await remove(writer, rbPath(namespace, name))
      if (status.serviceAccount !== 'NotCreated' && status.serviceAccount !== 'Refused') status.serviceAccount = await remove(writer, saPath(name), uid)
      const failed = await store.transition(id, { from: ['Pending'], to: 'Failed', serviceAccountUid: uid && UUID.test(uid) ? uid : null,
        targetStatus: status, actorId: actor.id, action: 'AssignmentFailed', correlationId })
      return { assignment: assignmentView(failed ?? row, profile.nativeIssuer.clusterName), applied: false }
    }
    const applied = await store.transition(id, { from: ['Pending'], to: 'Applied', serviceAccountUid: uid, targetStatus: status,
      actorId: actor.id, action: 'AssignmentApplied', correlationId })
    if (!applied) {
      // Revoked or changed meanwhile: never leave its objects behind.
      await remove(writer, rbPath(namespace, name))
      await remove(writer, saPath(name), uid)
      throw new AssignmentError(409, 'CHANGED')
    }
    return { assignment: assignmentView(applied, profile.nativeIssuer.clusterName), applied: true }
  }

  async function revoke(actor, id, correlationId) {
    if (typeof id !== 'string' || !UUID.test(id)) throw new AssignmentError(400, 'INVALID')
    const row = await store.get(id)
    if (!row || row.state === 'Revoked') throw new AssignmentError(404, 'NOT_FOUND')
    const { profile, configured, writer } = writerOf(row.cluster_id)
    if (!configured) throw new AssignmentError(409, 'WRITER_NOT_CONFIGURED')
    if (!writer) throw new AssignmentError(503, 'WRITER_NOT_READY')
    // RoleBinding first (access ends), then the ServiceAccount (its bound tokens die with it).
    const status = { roleBinding: await remove(writer, rbPath(row.namespace, row.service_account)) }
    status.serviceAccount = await remove(writer, saPath(row.service_account), row.service_account_uid ?? undefined)
    const name = profile.nativeIssuer.clusterName
    if (status.roleBinding !== 'Absent' || status.serviceAccount !== 'Absent') {
      const failed = await store.revocationFailed(id, { targetStatus: status, actorId: actor.id, correlationId })
      return { assignment: assignmentView(failed ?? row, name), revoked: false }
    }
    const revoked = await store.transition(id, { from: ['Pending', 'Applied', 'Failed'], to: 'Revoked', targetStatus: status,
      actorId: actor.id, action: 'AssignmentRevoked', correlationId, clusterUid: profile.clusterUid })
    if (!revoked) throw new AssignmentError(404, 'NOT_FOUND')
    return { assignment: assignmentView(revoked, name), revoked: true }
  }

  // Effective Console-owned records in the file-mapping shape. A record the file also maps is ignored (file wins).
  const effective = async () => (await store.applied()).filter(row => byCluster.has(row.cluster_id) &&
    row.environment_id === environmentId && row.tenant_id === tenantId && !fileOwned(row.method, row.identity_id, row.cluster_id))

  return {
    clusters,
    async list() {
      const names = new Map([...byCluster.values()].map(profile => [profile.nativeIssuer.clusterId, profile.nativeIssuer.clusterName]))
      return { assignments: (await store.list()).map(row => assignmentView(row, names.get(row.cluster_id))), clusters: clusters() }
    },
    create,
    revoke,
    /** R1 entries (same shape as nativeAssignments). Fail closed: an unavailable store yields none. */
    async entries() {
      try {
        return (await effective()).map(row => ({ method: row.method, identityId: row.identity_id, clusterId: row.cluster_id, namespace: row.namespace,
          principal: { kind: 'ServiceAccount', name: row.service_account, uid: row.service_account_uid }, environmentId: row.environment_id,
          tenantId: row.tenant_id, owner: 'console' }))
      } catch { return [] }
    },
    /** The native kubeconfig mapping of a session subject on a cluster, in the file account shape; none when absent. */
    async mapping(clusterId, subject) {
      if (!subject || !['Local', 'OIDC'].includes(subject.method) || typeof subject.id !== 'string') return undefined
      try {
        const row = (await effective()).find(item => item.cluster_id === clusterId && item.method === subject.method && item.identity_id === subject.id)
        return row ? Object.freeze({ providerId: subject.providerId, subjectId: subject.subjectId,
          serviceAccount: Object.freeze({ name: row.service_account, uid: row.service_account_uid }), namespace: row.namespace, owner: 'console' }) : undefined
      } catch { return undefined }
    },
  }
}
