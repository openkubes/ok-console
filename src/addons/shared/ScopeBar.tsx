import type { ReactNode } from 'react'
import type { PlatformSnapshot } from '../../domain/contracts'
import { formatObservedAt } from '../../formatObservedAt'
import { ScopeSelect } from '../../ui/ScopeSelect'
import type { InventoryScope } from './useInventoryScope'
import '../../workloadInventory.css'
import './shared.css'

/** Cluster and namespace selectors, the observation time, and the notes every inventory-based view carries. */
export function ScopeBar({ data, scope, onCluster, onNamespace, children }: {
  data: PlatformSnapshot, scope: InventoryScope, onCluster: (id: string) => void, onNamespace: (namespace: string) => void,
  /** What the view counts, in one or two sentences. */
  children: ReactNode,
}) {
  const { cluster, effectiveId, live, namespaces, namespace, inventory } = scope
  return <>
    <div className="workload-filters" role="group" aria-label="Scope">
      <ScopeSelect label="Cluster" value={cluster ? effectiveId ?? '' : ''} placeholder="Select a cluster" onChange={onCluster}
        options={data.clusters.map(item => ({ value: item.id, label: item.name }))}/>
      {live && <ScopeSelect label="Namespace" value={namespace} onChange={onNamespace}
        all={{ value: '', label: 'All namespaces' }} options={namespaces.map(item => ({ value: item, label: item }))}/>}
      {live && <small className="addon-observed">{inventory.sample ? 'Sample data · ' : ''}Observed {formatObservedAt(live.observedAt)}</small>}
    </div>
    <p className="workload-scope-note" role="note">
      {inventory.sample ? 'Fixture mode: illustrative sample data, not an observation of a real cluster. ' : ''}{children}
    </p>
    {live && inventory.legacy && <p className="data-warning" role="note">
      This cluster's Producer reports the workload inventory only: Deployments, ReplicaSets, Pods and their Events. Other kinds appear once the Producer is updated.
    </p>}
  </>
}
