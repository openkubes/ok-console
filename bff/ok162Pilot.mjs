import { ConsoleBffError } from './contract.mjs'
import { WORKLOAD_INVENTORY_SCHEMA } from './workloadInventory.mjs'

export const PILOT_CLUSTER_ID = 'cluster-ok-ai'
const environmentId = 'ok-shared'
const tenantId = 'platform'
const hostingEvidenceId = 'ev-ok-ai-hosting-state'

const owned = (item, environment = environmentId, tenant = tenantId) =>
  item?.ownership?.environmentId === environment && item.ownership.tenantId === tenant

const unavailableInventory = { schema: WORKLOAD_INVENTORY_SCHEMA, clusterId: PILOT_CLUSTER_ID, status: 'unavailable' }

export async function readHostingObservation(source, primary, catalog, includeWorkloadInventory, {
  clusterId = PILOT_CLUSTER_ID, clusterName = 'ok-ai', environment = environmentId, tenant = tenantId,
  evidenceId = hostingEvidenceId, profile = 'Console hosting cluster', includeVMInventory = false, includeResourceInventory = false,
} = {}) {
  let snapshot
  try {
    snapshot = await source.readSnapshot({ includeWorkloadInventory, ...(includeResourceInventory ? { includeResourceInventory } : {}),
      ...(includeVMInventory ? { includeVMInventory } : {}) })
  } catch {
    return undefined
  }

  const host = snapshot.clusters.find(item => item.id === clusterId)
  const evidence = snapshot.evidence.find(item => item.id === evidenceId)
  if (snapshot.environment.id !== environment || !owned(host, environment, tenant) || host.name !== clusterName ||
    host.role !== 'Workload cluster' || host.profile !== profile || host.evidenceId !== evidenceId ||
    !owned(evidence, environment, tenant) || evidence.clusterId !== clusterId ||
    primary.evidence.some(item => item.id === evidenceId && (item.id !== catalog.evidenceId || item.clusterId !== clusterId))) return undefined

  const sourceFreshness = snapshot.sourceHealth.freshness
  const freshness = sourceFreshness === 'Current' ? evidence.freshness : sourceFreshness
  const inventory = snapshot.workloadInventory
  const vmInventory = snapshot.virtualMachineInventory
  return {
    cluster: { ...host, evidenceId: catalog.evidenceId, capabilities: [] },
    evidence: { ...evidence, id: catalog.evidenceId, freshness },
    observedAt: snapshot.observedAt,
    sourceRevision: snapshot.sourceRevision,
    freshness,
    workloadInventory: inventory?.clusterId === clusterId ? inventory : undefined,
    resourceInventory: snapshot.resourceInventory?.clusterId === clusterId ? snapshot.resourceInventory : undefined,
    virtualMachineInventory: includeVMInventory && vmInventory?.clusterId === clusterId ? vmInventory : undefined,
    clusterApiLifecycle: snapshot.clusterApiLifecycle,
  }
}

export async function projectOk162Pilot({ primary, source, resource, selectInventory, includeResourceInventory = false }) {
  // The already-authorized primary catalog grants the slot and takes precedence over remote self-assertions.
  const catalog = primary.clusters.find(item => item.id === PILOT_CLUSTER_ID)
  if (!source || primary.environment.id !== environmentId || !owned(catalog) || catalog.name !== 'ok-ai' ||
    catalog.role !== 'Workload cluster' ||
    primary.evidence.some(item => item.id === catalog.evidenceId && item.clusterId !== PILOT_CLUSTER_ID)) return primary

  const list = resource === '/clusters'
  const scope = /^\/(clusters|evidence)\/([^/]+)$/.exec(resource)
  const detail = scope?.[1] === 'clusters' && decodeURIComponent(scope[2]) === PILOT_CLUSTER_ID
  const evidenceRoute = scope?.[1] === 'evidence' && decodeURIComponent(scope[2]) === catalog.evidenceId
  if (!list && !detail && !evidenceRoute && !selectInventory) return primary

  const observed = await readHostingObservation(source, primary, catalog, selectInventory,
    selectInventory && includeResourceInventory ? { includeResourceInventory } : {})
  const freshness = observed?.freshness ?? 'Unknown'
  if (selectInventory) {
    const resources = observed?.resourceInventory
    return {
      ...primary,
      workloadInventory: freshness === 'Current' ? observed.workloadInventory ?? unavailableInventory : unavailableInventory,
      ...(includeResourceInventory && resources ? { resourceInventory: freshness === 'Current' ? resources
        : { schema: resources.schema, clusterId: resources.clusterId, status: 'unavailable' } } : {}),
    }
  }

  const summary = observed?.cluster ?? catalog
  const cluster = freshness === 'Current' ? summary : {
    ...summary, readiness: 'Unknown', capabilities: [], lifecycle: summary.lifecycle.map(stage => ({ ...stage, state: 'Unknown' })),
  }
  const evidence = observed ? [observed.evidence] : []
  if (list) {
    return {
      ...primary,
      clusters: primary.clusters.map(item => item.id === PILOT_CLUSTER_ID ? cluster : item),
      evidence: [...primary.evidence.filter(item => item.clusterId !== PILOT_CLUSTER_ID), ...evidence],
    }
  }

  if (evidenceRoute && !observed) {
    throw new ConsoleBffError(503, 'SOURCE_UNAVAILABLE', 'The cluster Evidence source is unavailable.', true)
  }
  return {
    ...primary,
    clusters: [cluster],
    evidence,
    observedAt: observed?.observedAt ?? primary.observedAt,
    sourceRevision: observed?.sourceRevision ?? primary.sourceRevision,
    sourceHealth: { freshness, warnings: freshness === 'Unknown'
      ? [{ code: 'PARTIAL_DATA', message: 'A current observation for this cluster is unavailable.' }]
      : [] },
  }
}
