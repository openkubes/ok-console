import { ConsoleBffError } from './contract.mjs'

const METRICS = {
  capabilities: ['total', 'ready', 'pending', 'failed', 'unknown'],
  workloadClaims: ['total', 'ready', 'pending', 'failed', 'unknown'],
  openFindings: ['total', 'critical'],
}

// The Producer chart's reserved name when no management plane is configured. That entry describes no
// infrastructure, so it is not presented. A configured management plane is always presented, also when
// its readiness is Unknown or its observation is stale, so genuine observation gaps stay visible.
export const PLACEHOLDER_MANAGEMENT_NAME = 'unobserved-management'
const placeholderManagement = (cluster) => cluster.role === 'Management plane' &&
  cluster.name === PLACEHOLDER_MANAGEMENT_NAME && cluster.revision === 'not-observed-by-hosting-source'

// Work exclusively on the adapter's validated graph, before any presentation lookup or aggregate.
export const authorizedSnapshot = (snapshot, scope, { includeWorkloadInventory = false, includeResourceInventory = false, includeVMInventory = false } = {}) => {
  if (!scope || scope.environmentId !== snapshot.environment.id || !Array.isArray(scope.tenantIds)) {
    throw new ConsoleBffError(403, 'FORBIDDEN', 'This identity cannot read the requested Console projection.')
  }
  const tenants = new Set(scope.tenantIds)
  const placeholders = new Set(snapshot.clusters.filter(placeholderManagement).map((cluster) => cluster.id))
  const visible = (item) => item.ownership.environmentId === scope.environmentId && tenants.has(item.ownership.tenantId)
  const evidence = snapshot.evidence.filter((item) => visible(item) && !placeholders.has(item.clusterId))
  const clusters = snapshot.clusters.filter((cluster) => visible(cluster) && !placeholders.has(cluster.id))
  const buckets = snapshot.metrics.filter(visible)
  const metrics = Object.fromEntries(Object.entries(METRICS).map(([category, fields]) => [
    category,
    Object.fromEntries(fields.map((field) => [field, buckets.reduce((sum, bucket) => {
      const value = bucket[category][field]
      // A partial sum would imply completeness. Unknown coverage wins for each metric leaf.
      return sum === null || value === null ? null : sum + value
    }, 0)])),
  ]))
  const authorized = {
    ...snapshot,
    // The validated graph requires every capability to share its parent cluster's owner.
    clusters,
    workloadInventory: includeWorkloadInventory && clusters.some(cluster => cluster.id === snapshot.workloadInventory?.clusterId)
      ? snapshot.workloadInventory : undefined,
    resourceInventory: includeResourceInventory && clusters.some(cluster => cluster.id === snapshot.resourceInventory?.clusterId)
      ? snapshot.resourceInventory : undefined,
    virtualMachineInventory: includeVMInventory && clusters.some(cluster => cluster.id === snapshot.virtualMachineInventory?.clusterId)
      ? snapshot.virtualMachineInventory : undefined,
    placements: snapshot.placements.filter(visible),
    evidence,
    sourceHealth: {
      ...snapshot.sourceHealth,
      warnings: (snapshot.sourceHealth?.warnings ?? []).filter((warning) => (
        warning.code !== 'REDACTED' || evidence.some((item) => item.redacted)
      )),
    },
    metrics,
  }
  // Lifecycle authority is attached only by the authenticated enrollment projection.
  delete authorized.clusterApiLifecycle
  return authorized
}
