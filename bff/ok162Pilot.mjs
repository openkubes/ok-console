import { ConsoleBffError } from './contract.mjs'
import { WORKLOAD_INVENTORY_SCHEMA } from './workloadInventory.mjs'

export const PILOT_CLUSTER_ID = 'cluster-ok-ai'
const environmentId = 'ok-shared'
const tenantId = 'platform'
const hostingEvidenceId = 'ev-ok-ai-hosting-state'

const owned = (item) => item?.ownership?.environmentId === environmentId && item.ownership.tenantId === tenantId

const unavailableInventory = { schema: WORKLOAD_INVENTORY_SCHEMA, clusterId: PILOT_CLUSTER_ID, status: 'unavailable' }

async function readHostingObservation(source, primary, catalog, includeWorkloadInventory) {
  let snapshot
  try {
    snapshot = await source.readSnapshot({ includeWorkloadInventory })
  } catch {
    return undefined
  }

  const host = snapshot.clusters.find(item => item.id === PILOT_CLUSTER_ID)
  const evidence = snapshot.evidence.find(item => item.id === hostingEvidenceId)
  if (snapshot.environment.id !== environmentId || !owned(host) || host.name !== 'ok-ai' ||
    host.role !== 'Workload cluster' || host.profile !== 'Console hosting cluster' || host.evidenceId !== hostingEvidenceId ||
    !owned(evidence) || evidence.clusterId !== PILOT_CLUSTER_ID ||
    primary.evidence.some(item => item.id === hostingEvidenceId && item.id !== catalog.evidenceId)) return undefined

  const sourceFreshness = snapshot.sourceHealth.freshness
  const freshness = sourceFreshness === 'Current' ? evidence.freshness : sourceFreshness
  const inventory = snapshot.workloadInventory
  return {
    cluster: { ...host, evidenceId: catalog.evidenceId, capabilities: [] },
    evidence: { ...evidence, id: catalog.evidenceId, freshness },
    observedAt: snapshot.observedAt,
    sourceRevision: snapshot.sourceRevision,
    freshness,
    workloadInventory: inventory?.clusterId === PILOT_CLUSTER_ID ? inventory : undefined,
  }
}

export async function projectOk162Pilot({ primary, source, resource, selectInventory }) {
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

  const observed = await readHostingObservation(source, primary, catalog, selectInventory)
  const freshness = observed?.freshness ?? 'Unknown'
  if (selectInventory) {
    return {
      ...primary,
      workloadInventory: freshness === 'Current' ? observed.workloadInventory ?? unavailableInventory : unavailableInventory,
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
