const countReadiness = (items) => ({
  total: items.length,
  ready: items.filter((item) => item.readiness === 'Ready').length,
  pending: items.filter((item) => item.readiness === 'Pending').length,
  failed: items.filter((item) => item.readiness === 'Failed').length,
  unknown: items.filter((item) => item.readiness === 'Unknown').length,
})

export const clusterSummary = (cluster) => ({
  id: cluster.id,
  name: cluster.name,
  role: cluster.role,
  provider: cluster.provider,
  profile: cluster.profile,
  kubernetesVersion: cluster.kubernetesVersion,
  region: cluster.region,
  readiness: cluster.readiness,
  compatibility: cluster.compatibility,
  contractVersion: cluster.contractVersion,
  revision: cluster.revision,
  evidenceId: cluster.evidenceId,
  ...(cluster.lifecycleEvidenceId ? { lifecycleEvidenceId: cluster.lifecycleEvidenceId } : {}),
  capabilityCount: cluster.capabilities.length,
})

export const sessionProjection = (snapshot, identity, expiresAt) => ({
  subject: {
    id: identity.id,
    displayName: identity.displayName,
    identitySource: identity.identitySource === 'OIDC' ? 'OIDC' : 'Local',
    assurance: identity.identitySource === 'OIDC' ? 'Federated' : identity.identitySource === 'Local' ? 'Local development' : 'Break glass',
  },
  environment: {
    id: snapshot.environment.id,
    displayName: snapshot.environment.displayName,
  },
  permissions: [...identity.permissions],
  expiresAt,
})

// An authorized view may contain no management plane; report that as null rather than inventing one.
const optionalClusterSummary = (cluster) => (cluster ? clusterSummary(cluster) : null)

// Opt-in request header: the browser asks which aggregate categories a source observes.
export const METRIC_COVERAGE_HEADER = 'x-openkubes-metric-coverage'
const METRIC_CATEGORIES = ['capabilities', 'workloadClaims', 'openFindings']

// An aggregate category is configured only where a source observes it. Capabilities are configured once the
// authorized projection carries capability records; the other categories only on the Producer's declaration.
const configuredMetrics = (snapshot) => {
  const coverage = new Set(Array.isArray(snapshot.metricCoverage) ? snapshot.metricCoverage : [])
  return METRIC_CATEGORIES.filter((category) => coverage.has(category) ||
    (category === 'capabilities' && snapshot.clusters.some((cluster) => cluster.capabilities.length > 0)))
}

// The v0alpha1 shape is unchanged: every category is present. An unconfigured category carries null leaves (unknown,
// never invented zeros); only a client that asks with the coverage header also learns which categories are configured.
const unobservedMetric = (metric) => Object.fromEntries(Object.keys(metric).map((field) => [field, null]))

export const overviewProjection = (snapshot, { metricCoverage = false } = {}) => {
  const configured = configuredMetrics(snapshot)
  return {
    ...baseOverview(snapshot, configured),
    ...(metricCoverage ? { configuredMetrics: configured } : {}),
  }
}

const baseOverview = (snapshot, configured) => ({
  clusters: countReadiness(snapshot.clusters),
  ...Object.fromEntries(METRIC_CATEGORIES.map((category) => [category,
    configured.includes(category) ? { ...snapshot.metrics[category] } : unobservedMetric(snapshot.metrics[category])])),
  managementPlane: optionalClusterSummary(snapshot.clusters.find((cluster) => cluster.role === 'Management plane')),
  ...(snapshot.workloadInventory ? { workloadInventory: snapshot.workloadInventory } : {}),
  ...(snapshot.resourceInventory ? { resourceInventory: snapshot.resourceInventory } : {}),
  ...(snapshot.virtualMachineInventory ? { virtualMachineInventory: snapshot.virtualMachineInventory } : {}),
  recentPlacements: snapshot.placements.filter((placement) => snapshot.clusters.some((cluster) => cluster.id === placement.targetClusterId)).map((placement) => ({
    id: placement.id,
    name: placement.name,
    targetCluster: snapshot.clusters.find((cluster) => cluster.id === placement.targetClusterId)?.name,
    readiness: placement.readiness,
    evidenceId: placement.evidenceId,
  })),
})

export const clusterListProjection = (snapshot, visibility) => ({
  items: snapshot.clusters.map(clusterSummary),
  // v1.2.7 visibility.all (bff/clusterVisibility.mjs): present only when the gate applies.
  ...(visibility ? { visibility } : {}),
})

export const clusterDetailProjection = (cluster) => ({
  ...clusterSummary(cluster),
  capabilities: cluster.capabilities.map((capability) => ({
    id: capability.id,
    name: capability.name,
    readiness: capability.readiness,
    evidenceId: capability.evidenceId,
  })),
  lifecycle: cluster.lifecycle.map((stage) => ({
    label: stage.label,
    state: stage.state,
    detail: stage.detail,
  })),
})

export const evidenceProjection = (evidence) => ({
  id: evidence.id,
  title: evidence.title,
  type: evidence.type,
  outcome: evidence.outcome,
  clusterId: evidence.clusterId,
  contract: evidence.contract,
  revision: evidence.revision,
  observedAt: evidence.observedAt,
  source: evidence.source,
  summary: evidence.summary,
  classification: evidence.classification,
  redacted: true,
  drillDownRef: `/api/console/v0/evidence/${encodeURIComponent(evidence.id)}`,
})
