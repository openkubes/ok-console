// Console v1.2.7 visibility.all: a display-only list of the installation tenant's activated clusters for an OIDC
// session that holds visibility.all without inventory.all. The runtime gate (security/runtime.mjs) decides whether a
// ClusterList response carries the block; this module only derives its rows. Rows carry no cluster or evidence ID, no
// route and no selection authority, so no client request can target them, and they never enter data.items, the
// overview, detail, evidence or any authorization input.

export const VISIBILITY_PERMISSION = 'visibility.all'

const HOSTING_SOURCE = 'Bounded Kubernetes API projection'
const ROLES = new Set(['Management plane', 'Infrastructure plane', 'Workload cluster'])
const READINESS = new Set(['Ready', 'Pending', 'Failed', 'Unknown'])
const NAME = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/
const VERSION = /^v?[0-9]{1,4}\.[0-9]{1,4}(?:\.[0-9]{1,6})?(?:[-+][0-9A-Za-z.+-]{1,64})?$/
const TIMESTAMP = /^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(?:\.[0-9]{1,9})?(?:Z|[+-][0-9]{2}:[0-9]{2})$/
const REASONS = new Set(['signInRequired', 'notAuthorized'])

const ownObservation = (snapshot, cluster) => snapshot.evidence.find(item =>
  item.id === cluster.evidenceId && item.clusterId === cluster.id && item.type === 'Observation')

// The Local Cluster: the one tenant record the UID-pinned primary source observes as its hosting cluster. A record the
// primary source only names (an unobserved management plane, an operator bundle, management-plane claims) is not it.
export const localHostClusterId = (primary) => {
  const hosts = primary.clusters.filter(cluster => ownObservation(primary, cluster)?.source === HOSTING_SOURCE)
  return hosts.length === 1 ? hosts[0].id : null
}

// The eligible set: the verified Local Cluster and the activated registrations the enrollment projection presented.
// Catalogue-only records, pending or failed registrations and the OK-162 pilot fallback are never eligible.
export const eligibleClusterIds = ({ primary, projected, localPrimaryPinned }) => {
  const ids = new Set(Array.isArray(projected.activatedClusterIds) ? projected.activatedClusterIds : [])
  const host = localPrimaryPinned ? localHostClusterId(primary) : null
  if (host) ids.add(host)
  return ids
}

const freshnessOf = (snapshot, observation) => {
  if (!observation) return 'Unknown'
  const source = snapshot.sourceHealth?.freshness
  if (source === 'Stale' || observation.freshness === 'Stale') return 'Stale'
  return source === 'Current' && observation.freshness === 'Current' ? 'Current' : 'Unknown'
}

const displayRow = (snapshot, cluster) => {
  const observation = ownObservation(snapshot, cluster)
  const freshness = freshnessOf(snapshot, observation)
  const observedAt = typeof observation?.observedAt === 'string' && TIMESTAMP.test(observation.observedAt) &&
    Number.isFinite(Date.parse(observation.observedAt)) ? observation.observedAt : null
  return {
    name: cluster.name,
    role: cluster.role,
    // Readiness is shown only from a current observation; anything else is Unknown, never an invented status.
    readiness: freshness === 'Current' && READINESS.has(cluster.readiness) ? cluster.readiness : 'Unknown',
    kubernetesVersion: typeof cluster.kubernetesVersion === 'string' && VERSION.test(cluster.kubernetesVersion) ? cluster.kubernetesVersion : 'unknown',
    freshness,
    observedAt,
  }
}

/**
 * The ClusterList `visibility` block, or undefined when the gate does not apply (the response stays v1.2.6).
 * `tenant` is the tenant-authorized view before the R1 release filter, `primary` the authorized primary source, and
 * `items` the clusters the response already lists; rows exclude those by internal ID.
 */
export const visibilityBlock = (gate, { tenant, primary, items, localPrimaryPinned = false }) => {
  if (!gate) return undefined
  if (gate.status !== 'available') {
    return { status: 'unavailable', reason: REASONS.has(gate.reason) ? gate.reason : 'notAuthorized', clusters: [] }
  }
  const eligible = eligibleClusterIds({ primary, projected: tenant, localPrimaryPinned })
  const listedIds = new Set(items.map(cluster => cluster.id))
  const listedNames = new Set(items.map(cluster => cluster.name))
  const candidates = tenant.clusters.filter(cluster => eligible.has(cluster.id) && !listedIds.has(cluster.id) &&
    typeof cluster.name === 'string' && NAME.test(cluster.name) && ROLES.has(cluster.role))
  // Two records under one displayed name (or a name the response already lists) are ambiguous: show neither.
  const counts = new Map()
  for (const cluster of tenant.clusters) counts.set(cluster.name, (counts.get(cluster.name) ?? 0) + 1)
  const clusters = candidates
    .filter(cluster => counts.get(cluster.name) === 1 && !listedNames.has(cluster.name))
    .map(cluster => displayRow(tenant, cluster))
    .sort((left, right) => left.name.localeCompare(right.name))
  return { status: 'available', clusters }
}
