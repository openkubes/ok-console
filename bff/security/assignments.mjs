// R1 (founder decision 2026-12-25, one authorization model in every environment): GitOps mappings define which
// clusters and namespaces a session without `inventory.all` is assigned to; Kubernetes authorization (SAR/LSAR)
// verifies each namespaced resource. Missing, ambiguous, denied or unavailable decisions release nothing.
// No new store: assignments come from the existing native issuer profiles (nativeIssuer.accounts) and the Local
// Gateway profile (operator + namespace). kubectl access is unaffected: Kubernetes RBAC stays the authority there.
// UAM-1 (ADR-Platform-052) adds Console access grants: stored and decided by the Console (PostgreSQL, audited), released
// without SAR, and never a source of Kubernetes access. See restrictSnapshot.

import { CLUSTER_KINDS, NAMESPACED_KINDS, withoutHiddenReferences } from '../resourceInventory.mjs'
// UAM-1 M2: the cluster of an All-clusters Console access grant (consoleAccess/store.mjs, migration 034).
const ALL_CLUSTERS = '*'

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

// Kubernetes resources a namespaced Console row needs a `list` decision for: every namespaced kind of
// openkubes.resource-inventory/v1 plus KubeVirt VirtualMachines. Kept identical to access-gateway/operations.mjs
// REVIEW_RESOURCES (a test pins the equality).
export const RESOURCES = Object.freeze({
  pods: { group: '', resource: 'pods' },
  deployments: { group: 'apps', resource: 'deployments' },
  replicasets: { group: 'apps', resource: 'replicasets' },
  statefulsets: { group: 'apps', resource: 'statefulsets' },
  daemonsets: { group: 'apps', resource: 'daemonsets' },
  services: { group: '', resource: 'services' },
  jobs: { group: 'batch', resource: 'jobs' },
  cronjobs: { group: 'batch', resource: 'cronjobs' },
  persistentvolumeclaims: { group: '', resource: 'persistentvolumeclaims' },
  events: { group: '', resource: 'events' },
  ingresses: { group: 'networking.k8s.io', resource: 'ingresses' },
  networkpolicies: { group: 'networking.k8s.io', resource: 'networkpolicies' },
  horizontalpodautoscalers: { group: 'autoscaling', resource: 'horizontalpodautoscalers' },
  poddisruptionbudgets: { group: 'policy', resource: 'poddisruptionbudgets' },
  serviceaccounts: { group: '', resource: 'serviceaccounts' },
  virtualmachines: { group: 'kubevirt.io', resource: 'virtualmachines' },
})

const withheldKind = () => ({ status: 'withheld', truncated: false, items: [] })

/**
 * R1 over the default resource inventory. Namespaced kinds: only items whose namespace is assigned AND where Kubernetes
 * allows `list` on that resource; a kind with no such namespace is `withheld` (never an empty list that would read as
 * "nothing exists"). Namespaces: only assigned ones. Nodes, PersistentVolumes and StorageClasses: withheld (cluster-scoped;
 * no namespace grant covers them). A kind missing from an older snapshot (stored before the kind existed) is unavailable.
 * Truncation hints are cleared (they describe the whole cluster, including namespaces outside the assignment), except for
 * NetworkPolicies, where an incomplete list must not read as confirmed absence.
 * A kind the Producer could not list keeps its honest forbidden/unavailable status.
 * Each released namespaced kind lists its `releasedNamespaces`, so "none in this namespace" is never confused with
 * "not visible in this namespace". Nested references (owners, Node, Service, StorageClass, Ingress backends, scale
 * target, Event object) follow the hidden-target rule (withoutHiddenReferences).
 */
export function restrictResourceInventory(inventory, namespaces, allows) {
  if (inventory.status !== 'observed') return inventory
  const assigned = namespaces ?? new Set()
  const kindOf = kind => inventory.kinds[kind] ?? { status: 'unavailable', truncated: false, items: [] }
  const namespaceKind = kindOf('namespaces')
  // Hidden-target rule at the response boundary: a released row names another object only where this session may list
  // that object's kind in that namespace. Cluster-scoped kinds and kinds outside the inventory are never confirmed.
  const visible = (key, namespace) => Boolean(key) && namespace !== null && !CLUSTER_KINDS.includes(key) && allows(namespace, key)
  const release = (kind, items) => items.map(item => withoutHiddenReferences(kind, item, visible))
  const clusterScoped = Object.fromEntries(CLUSTER_KINDS.filter(kind => kind !== 'namespaces').map(kind => {
    const entry = kindOf(kind)
    return [kind, entry.status === 'observed' ? withheldKind() : entry]
  }))
  const namespaced = Object.fromEntries(NAMESPACED_KINDS.map(kind => {
    const entry = kindOf(kind)
    if (entry.status !== 'observed') return [kind, entry]
    const permittedNamespaces = [...assigned].filter(namespace => allows(namespace, kind))
    if (!permittedNamespaces.length) return [kind, withheldKind()]
    // NetworkPolicies keep the Producer's truncation hint: Security Posture reads a namespace without a listed policy
    // as "none" only when the list is complete, so an incomplete list must never reach it as complete. The hint says
    // only that the cluster-wide list reached its bound; other kinds keep clearing it.
    return [kind, { status: 'observed', truncated: kind === 'networkpolicies' && entry.truncated, releasedNamespaces: [...permittedNamespaces].sort(),
      items: release(kind, entry.items.filter(item => permittedNamespaces.includes(item.namespace))) }]
  }))
  return {
    schema: inventory.schema, clusterId: inventory.clusterId, status: inventory.status, observedAt: inventory.observedAt,
    kinds: {
      ...clusterScoped,
      namespaces: namespaceKind.status === 'observed'
        ? { status: 'observed', truncated: false, items: release('namespaces', namespaceKind.items.filter(item => assigned.has(item.name))) }
        : namespaceKind,
      ...namespaced,
    },
  }
}

/**
/**
 * UAM-1 (ADR-Platform-052): Console access grants of this session (decision.consoleAccess) as cluster → scope. Fail
 * closed: anything malformed or of an unknown level grants nothing. Several grants of one cluster are merged.
 */
export function consoleGrantScope(grants) {
  const scope = new Map()
  for (const grant of Array.isArray(grants) ? grants : []) {
    if (typeof grant?.clusterId !== 'string' || grant.level !== 'Viewer' || !['All', 'Selected'].includes(grant.namespaceScope)) continue
    if (grant.namespaceScope === 'Selected' && !(Array.isArray(grant.namespaces) && grant.namespaces.every(name => typeof name === 'string'))) continue
    const current = scope.get(grant.clusterId) ?? { all: false, namespaces: new Set() }
    if (grant.namespaceScope === 'All') current.all = true
    else for (const name of grant.namespaces) current.namespaces.add(name)
    scope.set(grant.clusterId, current)
  }
  return scope
}

/**
 * The single release filter for restricted sessions, applied to the fully composed snapshot right before the response.
 * `permitted(clusterId, namespace, resourceKey)` answers from verified Kubernetes authorization decisions; the default
 * denies. Sessions holding `inventory.all` are returned unchanged (tenant and Console permission checks ran earlier).
 *
 * UAM-1 (ADR-Platform-052): `grants` are the session's Console access grants, decided by the Console alone (no SAR):
 * - a grant with selected namespaces releases every observed kind in those namespaces;
 * - a grant with all namespaces releases that cluster's whole observed view, cluster-scoped kinds and the full cluster
 *   record included, exactly as `inventory.all` would for that one cluster.
 * Cross-cluster metric totals stay unknown, and native (SAR-verified) assignments keep working alongside.
 */
export function restrictSnapshot(snapshot, identity, scope, entries, permitted = () => false, grants = []) {
  if (identity?.permissions?.includes(UNRESTRICTED_INVENTORY)) return snapshot
  const assigned = assignedScope(entries, identity, scope)
  const byCluster = consoleGrantScope(grants)
  // UAM-1 M2: an All-clusters grant ('*') applies to every cluster of this tenant-authorized snapshot, including clusters
  // activated after the grant, exactly as a grant on each of them would: with all namespaces every cluster's whole
  // observed view, but never the cross-cluster totals, placements, non-observation evidence or Cluster API lifecycle
  // that only inventory.all releases (ADR-052 §8: inventory.all is never derived).
  const everywhere = byCluster.get(ALL_CLUSTERS)
  const granted = { get: (clusterId) => {
    const own = byCluster.get(clusterId)
    if (!everywhere || clusterId === ALL_CLUSTERS) return own
    return { all: own?.all === true || everywhere.all === true, namespaces: new Set([...(own?.namespaces ?? []), ...everywhere.namespaces]) }
  } }
  const clusterWide = (clusterId) => granted.get(clusterId)?.all === true
  const visible = (clusterId) => clusterId !== ALL_CLUSTERS && (assigned.has(clusterId) || Boolean(everywhere) || byCluster.has(clusterId))
  // A Console grant covers the namespace, or both native conditions hold: the namespace is assigned (GitOps) and
  // Kubernetes allows the resource there.
  const allows = (clusterId, namespace, key) => (typeof namespace === 'string' &&
    (clusterWide(clusterId) || granted.get(clusterId)?.namespaces.has(namespace) === true)) ||
    (assigned.get(clusterId)?.has(namespace) === true && permitted(clusterId, namespace, key) === true)
  const namespacesOf = (clusterId) => new Set([...(assigned.get(clusterId) ?? []), ...(granted.get(clusterId)?.namespaces ?? [])])
  const workload = snapshot.workloadInventory
  const resources = snapshot.resourceInventory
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
    clusters: snapshot.clusters.filter(cluster => visible(cluster.id)).map(cluster => clusterWide(cluster.id) ? cluster : minimalCluster(cluster)),
    enrolledClusterIds: snapshot.enrolledClusterIds?.filter(visible),
    placements: [],
    evidence: snapshot.evidence.filter(item => item.type === 'Observation' && snapshot.clusters.some(cluster =>
      visible(cluster.id) && cluster.id === item.clusterId && cluster.evidenceId === item.id)).map(minimalObservation),
    // Totals over unassigned clusters would disclose them: every metric leaf is unknown for restricted sessions.
    metrics: Object.fromEntries(Object.entries(snapshot.metrics ?? {}).map(([category, fields]) => [category,
      Object.fromEntries(Object.keys(fields).map(field => [field, null]))])),
    workloadInventory: workload && visible(workload.clusterId)
      ? (workload.status === 'observed' && !clusterWide(workload.clusterId)
        ? { ...workload, deployments: workload.deployments.filter(item => allows(workload.clusterId, item.namespace, 'deployments')).map(deployment(workload.clusterId)) }
        : workload)
      : undefined,
    resourceInventory: resources && visible(resources.clusterId)
      ? (clusterWide(resources.clusterId) ? resources
        : restrictResourceInventory(resources, namespacesOf(resources.clusterId), (namespace, kind) => allows(resources.clusterId, namespace, kind)))
      : undefined,
    virtualMachineInventory: vms && visible(vms.clusterId)
      ? (vms.status === 'observed' && !clusterWide(vms.clusterId)
        // Explicit fields: the truncation hint would point at VMs outside the assigned namespaces.
        ? { schema: vms.schema, clusterId: vms.clusterId, status: vms.status, observedAt: vms.observedAt,
          virtualMachines: vms.virtualMachines.filter(item => allows(vms.clusterId, item.namespace, 'virtualmachines')) }
        : vms)
      : undefined,
    clusterApiLifecycle: undefined,
  }
}
