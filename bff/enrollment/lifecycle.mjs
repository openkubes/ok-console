import { hasManagedLifecycle } from './settings.mjs'

export const lifecycleEvidenceId = (binding) => `ev-${binding.target.clusterName}-cluster-api-lifecycle`

export function boundLifecycleTargets(bindings, primary, rows, scope, { list, detail, evidence }) {
  const eligible = rows.filter(row => row.activated_at && row.connection_method !== 'Outbound' &&
    row.environment_id === scope.environmentId && scope.tenantIds.includes(row.tenant_id))
  const visible = (route) => primary.clusters.find(item => item.id === `cluster-${route.clusterName}` &&
    item.ownership?.environmentId === scope.environmentId && item.ownership?.tenantId === route.tenantId)
  const active = (route) => eligible.some(row => row.route_id === route.id &&
    row.tenant_id === route.tenantId && row.cluster_uid === route.expectedClusterUid)

  return [...bindings.values()].filter(binding => {
    const { source, target } = binding
    const cluster = visible(target)
    const reference = lifecycleEvidenceId(binding)
    return (list || detail === cluster?.id || evidence === reference) && hasManagedLifecycle(cluster) &&
      cluster.evidenceId === target.stableEvidenceId &&
      source.environmentId === scope.environmentId && target.environmentId === scope.environmentId &&
      source.tenantId === target.tenantId && scope.tenantIds.includes(target.tenantId) &&
      active(target) && !primary.evidence.some(item => item.id === reference)
  })
}

export function projectBoundLifecycle(binding, views) {
  const source = views.find(view => view.pullRouteId === binding.source.id && view.activatedPull)
  const target = views.find(view => view.pullRouteId === binding.target.id)
  if (!target) return
  const { cluster } = target
  const matches = (source?.observed?.clusterApiLifecycle ?? []).filter(item =>
    item.namespace === binding.namespace && item.name === binding.name)
  // A fresh target snapshot rechecks its Kubernetes UID. Its health outcome is
  // independent of the Cluster API condition used for lifecycle readiness.
  const match = target.current && matches.length === 1 && matches[0].uid === binding.uid ? matches[0] : undefined
  const reference = lifecycleEvidenceId(binding)
  const observedOutcome = match?.available === 'True' ? 'Ready' : match?.available === 'False' ? 'Pending' : 'Unknown'
  const readiness = match?.freshness === 'Current' ? observedOutcome : 'Unknown'
  const detail = readiness === 'Ready' ? 'Cluster API confirms availability for the current generation.'
    : readiness === 'Pending' ? 'Cluster API reports the current generation as unavailable.'
      : 'Current Cluster API availability is unverified.'
  target.cluster = {
    ...cluster, readiness, lifecycleEvidenceId: reference,
    lifecycle: [{ label: 'Cluster API availability', state: readiness, detail }],
  }
  if (match) target.lifecycleEvidence = {
    id: reference, title: 'Cluster API lifecycle availability', type: 'Observation',
    outcome: observedOutcome, clusterId: cluster.id, contract: 'cluster.x-k8s.io/v1beta2',
    source: 'Authorized Cluster API observation',
    revision: `generation:${match.generation};resourceVersion:${match.resourceVersion}`,
    observedAt: match.observedAt, freshness: match.freshness, classification: 'Current',
    summary: detail, redacted: true, ownership: cluster.ownership,
  }
}
