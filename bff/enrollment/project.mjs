import { OpenKubesObservedStateAdapter } from '../adapters/openKubesObservedState.mjs'
import { ConsoleBffError } from '../contract.mjs'
import { readHostingObservation } from '../ok162Pilot.mjs'
import { WORKLOAD_INVENTORY_SCHEMA } from '../workloadInventory.mjs'
import { createEnrolledRouteFetch } from './clientTls.mjs'
import { outboundSource } from './outbound.mjs'
import { hasManagedLifecycle, outboundRoute } from './settings.mjs'
import { boundLifecycleTargets, lifecycleEvidenceId, projectBoundLifecycle } from './lifecycle.mjs'

const unavailableInventory = (clusterId) => ({ schema: WORKLOAD_INVENTORY_SCHEMA, clusterId, status: 'unavailable' })
const MAX_REMEMBERED_VM_INVENTORIES = 64
const sourceFor = (route, row) => new OpenKubesObservedStateAdapter({
  url: route.endpoint, expectedClusterUid: row.cluster_uid, timeoutMs: 1800,
  fetchImpl: createEnrolledRouteFetch(route, row),
})

export function retiredCatalogueIds(primary, scope, retired, routes, primaryEndpoint, primaryClusterUid) {
  return new Set(retired.flatMap(row => {
    const route = routes.get(row.route_id)
    const name = row.outbound_cluster_name ?? route?.clusterName
    if (!name || !scope.tenantIds.includes(row.tenant_id) ||
      (primaryClusterUid && primaryClusterUid === row.cluster_uid) ||
      (route && (route.environmentId !== scope.environmentId || route.tenantId !== row.tenant_id || primaryEndpoint === route.endpoint.href))) return []
    const cluster = primary.clusters.find(item => item.id === `cluster-${name}`)
    return cluster && cluster.ownership?.tenantId === row.tenant_id &&
      cluster.ownership?.environmentId === scope.environmentId && !hasManagedLifecycle(cluster) ? [cluster.id] : []
  }))
}

export function resolveCatalogueConnection({ primary, catalogue = primary.clusters, hidden, routes, outbound, row, primaryEndpoint, primaryClusterUid }) {
  const pushes = row.connection_method === 'Outbound'
  const pull = routes.get(row.route_id)
  const route = pushes ? outbound && outboundRoute(outbound, row) : pull
  if (!route || route.environmentId !== row.environment_id || route.tenantId !== row.tenant_id) return null
  const stableEvidenceId = pushes && row.outbound_cluster_name
    ? (pull?.clusterName === route.clusterName && pull.environmentId === route.environmentId && pull.tenantId === route.tenantId
        ? pull.stableEvidenceId : undefined)
    : route.stableEvidenceId
  // The promoted hosting producer is already queried as the primary catalogue.
  if (primaryClusterUid === row.cluster_uid && (pushes || primaryEndpoint === route.endpoint.href)) return null
  const clusterId = `cluster-${route.clusterName}`
  const evidenceId = `ev-${route.clusterName}-hosting-state`
  const previous = catalogue.find(item => item.id === clusterId)
  if (pushes && previous && (!row.outbound_cluster_name || !hidden.has(clusterId))) return null
  if (route.expectedClusterUid && row.cluster_uid !== route.expectedClusterUid) return null
  if (previous && (!route.expectedClusterUid || previous.ownership?.environmentId !== route.environmentId ||
    previous.ownership?.tenantId !== route.tenantId)) return null
  const managed = hasManagedLifecycle(previous)
  if (previous && stableEvidenceId && previous.evidenceId !== stableEvidenceId) return null
  // An explicitly pinned catalogue observation can be refreshed without taking over lifecycle authority.
  const pinnedObservation = stableEvidenceId && primary.evidence.some(item => item.id === stableEvidenceId &&
    item.clusterId === clusterId && item.type === 'Observation' && item.classification !== 'Immutable')
  const reference = managed && !pinnedObservation ? evidenceId : previous?.evidenceId ?? stableEvidenceId ?? evidenceId
  if (primary.evidence.some(item => item.id === reference && (item.clusterId !== clusterId ||
    item.classification === 'Immutable' || item.type !== 'Observation'))) return null
  return { pushes, route, clusterId, evidenceId, previous, managed, reference }
}

export const createEnrollmentProjection = ({ store, routes, outbound, lifecycleBindings = new Map(), createSource = sourceFor, primaryEndpoint, primaryClusterUid, activatePull = true }) => {
  // The last current VM inventory per enrollment and cluster, held in this process only and bounded. It lets a
  // temporarily stale or unreachable source keep its rows visible as stale; a restart forgets it (tab hidden).
  const lastVMInventory = new Map()
  const remember = (key, inventory) => {
    lastVMInventory.delete(key)
    lastVMInventory.set(key, inventory)
    if (lastVMInventory.size > MAX_REMEMBERED_VM_INVENTORIES) lastVMInventory.delete(lastVMInventory.keys().next().value)
  }
  return async ({ primary, scope, resource, inventoryClusterId: workloadClusterId, vmClusterId, includeResourceInventory = false }) => {
  // One selected cluster per request: either its workload inventory or its VM inventory.
  const inventoryClusterId = workloadClusterId ?? vmClusterId
  const list = resource === '/clusters' || resource === '/overview'
  const detail = /^\/clusters\/([a-zA-Z0-9._:-]+)$/.exec(resource)?.[1]
  const evidence = /^\/evidence\/([a-zA-Z0-9._:-]+)$/.exec(resource)?.[1]
  if (!list && !detail && !evidence && !inventoryClusterId) return primary
  const catalogue = primary.clusters
  const retired = await store.revokedPullRoutes?.(scope) ?? []
  const hidden = retiredCatalogueIds(primary, scope, retired, routes, primaryEndpoint, primaryClusterUid)
  if (hidden.size) primary = { ...primary, clusters: primary.clusters.filter(cluster => !hidden.has(cluster.id)),
    placements: primary.placements.filter(item => !hidden.has(item.targetClusterId)) }
  const rows = await store.eligible(scope)
  const bindings = inventoryClusterId ? [] : boundLifecycleTargets(lifecycleBindings, primary, rows, scope, { list, detail, evidence })
  const authorityRoutes = new Set(bindings.map(binding => binding.source.id))
  const lifecycleTarget = bindings.find(binding => evidence && lifecycleEvidenceId(binding) === evidence)?.target.id
  const views = await Promise.all(rows.map(async (row) => {
    const resolved = resolveCatalogueConnection({ primary, catalogue, hidden, routes, outbound, row, primaryEndpoint, primaryClusterUid })
    if (!resolved) return null
    const { pushes, route, clusterId, evidenceId, previous, managed, reference } = resolved
    if (!pushes && !activatePull && !row.activated_at) return null
    if (inventoryClusterId && inventoryClusterId !== clusterId) return null
    if (!list && detail !== clusterId && inventoryClusterId !== clusterId && evidence !== reference &&
      (pushes || (!authorityRoutes.has(row.route_id) && row.route_id !== lifecycleTarget))) return null
    const observed = await readHostingObservation(pushes ? outboundSource(row) : createSource(route, row), primary, { evidenceId: reference }, Boolean(workloadClusterId), {
      clusterId, clusterName: route.clusterName, environment: route.environmentId, tenant: route.tenantId, evidenceId,
      profile: 'Kubernetes observation', includeVMInventory: Boolean(vmClusterId),
      ...(workloadClusterId && includeResourceInventory ? { includeResourceInventory } : {}),
    })
    const current = observed?.freshness === 'Current'
    if (current && !pushes && activatePull && !await store.activate(row.intent_id)) return null
    if (!current && !row.activated_at) return null
    const cluster = managed ? previous : {
      id: clusterId, name: route.clusterName, role: previous?.role ?? 'Workload cluster',
      profile: previous?.profile ?? 'Kubernetes observation', provider: previous?.provider ?? 'Kubernetes',
      region: previous?.region ?? 'unknown', kubernetesVersion: observed?.cluster.kubernetesVersion ?? previous?.kubernetesVersion ?? 'unknown',
      readiness: current ? observed.cluster.readiness : 'Unknown',
      compatibility: 'Read only', contractVersion: observed?.cluster.contractVersion ?? 'unknown',
      revision: observed?.cluster.revision ?? 'unknown', evidenceId: reference, capabilities: previous?.capabilities ?? [],
      lifecycle: current ? observed.cluster.lifecycle : [],
    }
    // Activated: recorded on the row, or a Pull row whose first current observation was just activated above. A pending
    // row presented only through a current observation is not activated (v1.2.7 visibility.all eligibility).
    const activated = Boolean(row.activated_at) || (current && !pushes && activatePull)
    return { cluster, reference, observed, current, activated, pullRouteId: pushes ? undefined : row.route_id, activatedPull: !pushes && Boolean(row.activated_at),
      vmKey: `${row.intent_id}/${clusterId}` }
  }))
  const allowed = views.filter(Boolean)
  if (!allowed.length) return primary
  for (const binding of bindings) projectBoundLifecycle(binding, allowed)
  const enrolledClusterIds = allowed.map(view => view.cluster.id)
  if (vmClusterId) {
    // Absent from a current source means not configured or no KubeVirt: hidden. A Producer-reported unavailable
    // stays unavailable. A stale or unreachable source shows the last observed rows as stale, or nothing at all.
    const selected = allowed[0]
    const reported = selected.observed?.virtualMachineInventory
    if (selected.current && !reported) lastVMInventory.delete(selected.vmKey)
    if (selected.current && reported?.status === 'observed' && !reported.stale) remember(selected.vmKey, reported)
    const last = reported ?? lastVMInventory.get(selected.vmKey)
    return { ...primary, enrolledClusterIds, virtualMachineInventory: selected.current ? reported
      : last?.status === 'observed' ? { ...last, stale: true } : last }
  }
  if (inventoryClusterId) {
    const selected = allowed[0]
    // The default resource inventory travels with the selected workload inventory when the client negotiated it.
    // Absent stays absent (a released Producer does not report it); a stale source reports it unavailable.
    const resources = includeResourceInventory ? selected.observed?.resourceInventory : undefined
    return { ...primary, enrolledClusterIds, workloadInventory: selected.current && selected.observed.workloadInventory
      ? selected.observed.workloadInventory : unavailableInventory(inventoryClusterId),
    ...(resources ? { resourceInventory: selected.current ? resources
      : { schema: resources.schema, clusterId: resources.clusterId, status: 'unavailable' } } : {}) }
  }
  if (list) {
    const byId = new Map(allowed.map(view => [view.cluster.id, view]))
    const known = new Set(primary.clusters.map(item => item.id))
    const replacedEvidence = new Set(allowed.map(view => view.reference))
    return {
      ...primary, enrolledClusterIds,
      // Internal (never serialized): the activated registrations of this list view.
      activatedClusterIds: allowed.filter(view => view.activated).map(view => view.cluster.id),
      clusters: [...primary.clusters.map(item => byId.get(item.id)?.cluster ?? item),
        ...allowed.filter(view => !known.has(view.cluster.id)).map(view => view.cluster)],
      evidence: [...primary.evidence.filter(item => !replacedEvidence.has(item.id)),
        ...allowed.flatMap(view => [view.observed?.evidence, view.lifecycleEvidence].filter(Boolean))],
    }
  }
  if (evidence && lifecycleTarget) {
    const proof = allowed.find(item => item.pullRouteId === lifecycleTarget)?.lifecycleEvidence
    if (!proof) return primary
    return { ...primary, evidence: [proof], observedAt: proof.observedAt, sourceRevision: proof.revision,
      sourceHealth: { freshness: proof.freshness, warnings: [] } }
  }
  const view = allowed.find(item => detail === item.cluster.id || evidence === item.reference)
  if (!view) return primary
  if (evidence && !view.observed) throw new ConsoleBffError(503, 'SOURCE_UNAVAILABLE', 'The cluster Evidence source is unavailable.', true)
  return {
    ...primary, enrolledClusterIds, clusters: [view.cluster], evidence: [
      ...primary.evidence.filter(item => item.clusterId === view.cluster.id && item.id !== view.reference),
      ...([view.observed?.evidence, view.lifecycleEvidence].filter(Boolean)),
    ],
    observedAt: view.observed?.observedAt ?? primary.observedAt, sourceRevision: view.observed?.sourceRevision ?? primary.sourceRevision,
    sourceHealth: { freshness: view.observed?.freshness ?? 'Unknown', warnings: [] },
  }
}
}
