import type { PlatformSnapshot } from './domain/contracts'
import { formatObservedAt } from './formatObservedAt'
import { DataTable } from './ui/DataTable'

type Visibility = NonNullable<PlatformSnapshot['visibility']>

// Console v1.2.7 visibility.all: the other activated clusters of this installation's tenant, for awareness only. Rows
// carry no cluster ID or evidence reference, so they cannot be opened, selected, probed or used for any operation.
export function ClusterVisibilitySection({ visibility }: { visibility?: Visibility }) {
  if (!visibility) return null
  const message = visibility.expired ? 'These clusters need a newer observation. They appear again after the next successful refresh.'
    : visibility.reason === 'signInRequired' ? 'Sign in again to see the other clusters of this installation.'
      : visibility.reason === 'notAuthorized' ? 'Cluster visibility is not available for this session.' : undefined
  return <section className="table-panel cluster-visibility" aria-labelledby="cluster-visibility-title">
    <div className="section-heading"><div><span className="eyebrow">Visibility only</span><h2 id="cluster-visibility-title">Other clusters of this installation</h2></div></div>
    <p className="cluster-visibility-note">Shown for awareness. This view grants no Kubernetes, resource or operations access to these clusters.</p>
    {message ? <p role="status">{message}</p>
      : visibility.clusters.length === 0 ? <p role="status">No other activated clusters.</p>
        : <DataTable label="Clusters visible to you" className="cluster-table" rows={visibility.clusters} rowKey={row => row.name} columns={[
          { id: 'cluster', header: 'Cluster', rowHeader: true, cell: row => <strong>{row.name}</strong> },
          { id: 'role', header: 'Role', secondary: true, cell: row => row.role },
          { id: 'version', header: 'Kubernetes', secondary: true, cell: row => row.kubernetesVersion },
          { id: 'readiness', header: 'Readiness', cell: row => row.readiness },
          { id: 'observation', header: 'Observation', cell: row => <>{row.freshness}{row.observedAt ? <small> · {formatObservedAt(row.observedAt)}</small> : null}</> },
        ]}/>}
  </section>
}
