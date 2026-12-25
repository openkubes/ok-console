// R1 (founder decision 2026-12-25, one authorization model in every environment): GitOps mappings define which
// clusters and namespaces a session without `inventory.all` is assigned to; Kubernetes authorization (SAR/LSAR)
// verifies each namespaced resource. Missing, ambiguous, denied or unavailable decisions release nothing.
// No new store: assignments come from the existing native issuer profiles (nativeIssuer.accounts) and the Local
// Gateway profile (operator + namespace). kubectl access is unaffected: Kubernetes RBAC stays the authority there.

export const UNRESTRICTED_INVENTORY = 'inventory.all'
export const WITHHELD = 'Withheld'

const LOCAL_PROVIDER = 'installation-local'
const entry = (value) => typeof value?.clusterId === 'string' && ['Local', 'OIDC'].includes(value.method) && typeof value.identityId === 'string' &&
  typeof value.environmentId === 'string' && typeof value.tenantId === 'string' && (value.namespace === null || typeof value.namespace === 'string')

/**
 * Assignment entries from loaded kubeconfig profiles, keyed by Console identity (never by raw IdP subject, OK-163):
 * a Local account by its account ID; an OIDC subject by the identityId of its subject mapping. A mapping whose subject
 * is neither resolves to nothing (fail closed). The ServiceAccount is kept for the Kubernetes authorization check.
 */
export const nativeAssignments = (profiles, oidcSubjects = []) => [...profiles.values()].flatMap(profile => (profile.nativeIssuer?.accounts ?? []).flatMap(account => {
  const federated = oidcSubjects.find(subject => subject.providerId === account.providerId && subject.subjectId === account.subjectId)
  const who = account.providerId === LOCAL_PROVIDER ? { method: 'Local', identityId: account.subjectId }
    : federated ? { method: 'OIDC', identityId: federated.identityId } : null
  return who ? [{ ...who, clusterId: profile.nativeIssuer.clusterId, namespace: account.namespace ?? null,
    principal: { kind: 'ServiceAccount', name: account.serviceAccount.name, uid: account.serviceAccount.uid },
    environmentId: profile.nativeIssuer.environmentId, tenantId: profile.nativeIssuer.tenantId }] : []
}))

/** The Local Gateway operator's assignment (one cluster, one namespace; Kubernetes principal: the impersonated user). */
export const gatewayAssignment = (profile) => profile.operator.issuer === LOCAL_PROVIDER ? [{
  method: 'Local', identityId: profile.operator.subject, clusterId: profile.clusterId, namespace: profile.namespace ?? null,
  principal: { kind: 'User', name: profile.username }, environmentId: profile.environmentId, tenantId: profile.tenantId,
}] : []

/**
 * Assigned clusters → namespaces for one identity in its scope. Fail closed: malformed entries and entries of another
 * environment or tenant resolve to nothing. A cluster assignment without a namespace makes the cluster visible with no
 * namespaced rows.
 */
export const ownEntries = (entries, identity, scope) =>
  typeof identity?.id !== 'string' || !['Local', 'OIDC'].includes(identity.identitySource) || !scope ? []
    : (entries ?? []).filter(item => entry(item) && item.method === identity.identitySource && item.identityId === identity.id &&
      item.environmentId === scope.environmentId && scope.tenantIds.includes(item.tenantId))

export function assignedScope(entries, identity, scope) {
  const assigned = new Map()
  for (const item of ownEntries(entries, identity, scope)) {
    const namespaces = assigned.get(item.clusterId) ?? new Set()
    if (item.namespace) namespaces.add(item.namespace)
    assigned.set(item.clusterId, namespaces)
  }
  return assigned
}

// D-R5 minimal cluster projection: identity, role, readiness and Kubernetes version stay; capability, lifecycle (node
// detail), placement, provenance and Evidence detail are withheld. Contract-required strings carry WITHHELD.
// D-R5: a visible cluster keeps its own observation record with outcome, freshness and time only, so readiness can
// still be proven; titles, contracts, revisions, sources and summaries are withheld.
const minimalObservation = (item) => ({
  id: item.id, type: item.type, outcome: item.outcome, clusterId: item.clusterId, observedAt: item.observedAt,
  freshness: item.freshness, classification: item.classification, ownership: item.ownership,
  ...(item.immutable === undefined ? {} : { immutable: item.immutable }), redacted: true,
  title: WITHHELD, contract: WITHHELD, revision: WITHHELD, source: WITHHELD, summary: WITHHELD,
})

const minimalCluster = (cluster) => ({
  ...cluster,
  provider: WITHHELD, profile: WITHHELD, region: WITHHELD, contractVersion: WITHHELD, revision: WITHHELD,
  capabilities: [], lifecycle: [],
})

// Kubernetes resources a namespaced Console row needs a `list` decision for.
export const RESOURCES = Object.freeze({
  deployments: { group: 'apps', resource: 'deployments' },
  replicasets: { group: 'apps', resource: 'replicasets' },
  pods: { group: '', resource: 'pods' },
  events: { group: '', resource: 'events' },
  virtualmachines: { group: 'kubevirt.io', resource: 'virtualmachines' },
})

/**
 * The single release filter for restricted sessions, applied to the fully composed snapshot right before the response.
 * `permitted(clusterId, namespace, resourceKey)` answers from verified Kubernetes authorization decisions; the default
 * denies. Sessions holding `inventory.all` are returned unchanged (tenant and Console permission checks ran earlier).
 */
export function restrictSnapshot(snapshot, identity, scope, entries, permitted = () => false) {
  if (identity?.permissions?.includes(UNRESTRICTED_INVENTORY)) return snapshot
  const assigned = assignedScope(entries, identity, scope)
  const visible = (clusterId) => assigned.has(clusterId)
  // Both conditions: the namespace is assigned (GitOps) and Kubernetes allows the resource there.
  const allows = (clusterId, namespace, key) => assigned.get(clusterId)?.has(namespace) === true && permitted(clusterId, namespace, key) === true
  const workload = snapshot.workloadInventory
  const vms = snapshot.virtualMachineInventory
  const deployment = (clusterId) => (item) => ({
    ...item,
    // D-R4: an unauthorized relationship or child is omitted, never shown in part.
    replicaSets: allows(clusterId, item.namespace, 'replicasets') ? item.replicaSets : [],
    pods: allows(clusterId, item.namespace, 'pods') && allows(clusterId, item.namespace, 'replicasets') ? item.pods : [],
    events: allows(clusterId, item.namespace, 'events') ? item.events : null,
  })
  return {
    ...snapshot,
    clusters: snapshot.clusters.filter(cluster => visible(cluster.id)).map(minimalCluster),
    enrolledClusterIds: snapshot.enrolledClusterIds?.filter(visible),
    placements: [],
    evidence: snapshot.evidence.filter(item => item.type === 'Observation' && snapshot.clusters.some(cluster =>
      visible(cluster.id) && cluster.id === item.clusterId && cluster.evidenceId === item.id)).map(minimalObservation),
    // Totals over unassigned clusters would disclose them: every metric leaf is unknown for restricted sessions.
    metrics: Object.fromEntries(Object.entries(snapshot.metrics ?? {}).map(([category, fields]) => [category,
      Object.fromEntries(Object.keys(fields).map(field => [field, null]))])),
    workloadInventory: workload && visible(workload.clusterId)
      ? (workload.status === 'observed'
        ? { ...workload, deployments: workload.deployments.filter(item => allows(workload.clusterId, item.namespace, 'deployments')).map(deployment(workload.clusterId)) }
        : workload)
      : undefined,
    virtualMachineInventory: vms && visible(vms.clusterId)
      ? (vms.status === 'observed'
        // Explicit fields: the truncation hint would point at VMs outside the assigned namespaces.
        ? { schema: vms.schema, clusterId: vms.clusterId, status: vms.status, observedAt: vms.observedAt,
          virtualMachines: vms.virtualMachines.filter(item => allows(vms.clusterId, item.namespace, 'virtualmachines')) }
        : vms)
      : undefined,
    clusterApiLifecycle: undefined,
  }
}
