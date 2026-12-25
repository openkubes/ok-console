import { useId, useState, type ReactNode } from 'react'
import type { WorkloadDeployment, WorkloadEvent, WorkloadInventory, WorkloadPod } from '../bff/workloadInventory.mjs'
import './workloadInventory.css'
import { prototypesVisible } from './previewContent'
import { formatObservedAt } from './formatObservedAt'
import { ScopeSelect } from './ui/ScopeSelect'
import { DataTable } from './ui/DataTable'

const label = (value: string | number | null) => value ?? 'Unknown'
const readiness = (status: WorkloadDeployment['readiness']) => <span className={`status status-${status.toLowerCase()}`}>{status}</span>
// The observation contract reports Deployments only; the Type filter appears once a second kind is observed.
const workloadType = (): string => 'Deployment'
const READINESS_ORDER: readonly WorkloadDeployment['readiness'][] = ['Ready', 'Pending', 'Failed', 'Unknown']
const NO_FILTERS = { namespace: '', type: '', status: '' }

export function Events({ events }: { events: WorkloadEvent[] | null }) {
  return <section aria-label="Kubernetes events">
    <h3>Kubernetes events</h3>
    {events === null ? <p>Kubernetes events are unavailable for this resource.</p> : events.length ? <DataTable label="Kubernetes events" className="workload-detail-table" rows={events} rowKey={event => event.uid} columns={[
      { id: 'type', header: 'Type', sortValue: event => event.type, cell: event => event.type },
      { id: 'reason', header: 'Reason', sortValue: event => event.reason ?? '', cell: event => label(event.reason) },
      { id: 'observed', header: 'Observed', sortValue: event => event.observedAt ? Date.parse(event.observedAt) : 0,
        cell: event => event.observedAt ? new Date(event.observedAt).toLocaleString() : 'Unknown' },
      { id: 'count', header: 'Count', sortValue: event => event.count ?? -1, cell: event => label(event.count) },
    ]}/> : <p>No events observed for this resource.</p>}
  </section>
}

function InvestigationContext({ deployment, pod, observedAt, clusterId }: {
  deployment: WorkloadDeployment; pod?: WorkloadPod; observedAt: string; clusterId: string
}) {
  const resource = pod ?? deployment
  const kind = pod ? 'Pod' : 'Deployment'
  // Live investigations have no backend yet; only fixture and explicit demo builds show this preview.
  if (!prototypesVisible()) return null
  return <details className="workload-investigation-context">
    <summary>Ask OK AI about this {kind}</summary>
    <p>Live investigations are unavailable in this read-only installation. The context below identifies the observed resource.</p>
    <dl>
      <div><dt>Cluster</dt><dd>{clusterId}</dd></div>
      <div><dt>Namespace</dt><dd>{deployment.namespace}</dd></div>
      <div><dt>{kind}</dt><dd>{resource.name}</dd></div>
      <div><dt>UID</dt><dd>{resource.uid}</dd></div>
      <div><dt>Resource version</dt><dd>{resource.resourceVersion}</dd></div>
      <div><dt>Observed</dt><dd>{new Date(observedAt).toLocaleString()}</dd></div>
    </dl>
  </details>
}

function FilterSelect({ name, value, options, onChange }: {
  name: string; value: string; options: readonly string[]; onChange: (value: string) => void
}) {
  return <ScopeSelect label={name} value={value} onChange={onChange} all={{ value: '', label: 'All' }} options={options.map(option => ({ value: option, label: option }))}/>
}

/** One observed Pod's containers and events, exactly as released by the bounded inventory. */
export function PodDetail({ deployment, pod, inventory, id }: {
  deployment: WorkloadDeployment; pod: WorkloadPod; inventory: Extract<WorkloadInventory, { status: 'observed' }>; id: string
}) {
  return <section className="workload-pod-detail" id={id} aria-label="Pod details">
    <h4>{pod.name} containers</h4>
    {!pod.containers.length ? <p>Container status is unavailable.</p> : <DataTable label={`${pod.name} containers`} className="workload-detail-table" rows={pod.containers} rowKey={item => item.name} columns={[
      { id: 'container', header: 'Container', rowHeader: true, sortValue: item => item.name, cell: item => item.name },
      { id: 'state', header: 'State', sortValue: item => item.state, cell: item => item.state },
      { id: 'reason', header: 'Reason', cell: item => label(item.reason) },
      { id: 'ready', header: 'Ready', cell: item => item.ready === null ? 'Unknown' : item.ready ? 'Yes' : 'No' },
      { id: 'restarts', header: 'Restarts', sortValue: item => item.restartCount ?? -1, cell: item => label(item.restartCount) },
    ]}/>}
    <Events events={pod.events}/>
    <InvestigationContext deployment={deployment} pod={pod} observedAt={inventory.observedAt} clusterId={inventory.clusterId}/>
  </section>
}

function DeploymentDetail({ deployment, inventory, id }: {
  deployment: WorkloadDeployment; inventory: Extract<WorkloadInventory, { status: 'observed' }>; id: string
}) {
  const [podUid, selectPod] = useState('')
  const pod = deployment.pods.find(item => item.uid === podUid)
  const podDetailId = `${id}-pod`
  return <section className="workload-inventory-detail" id={id} aria-label="Deployment details">
    <h3>{deployment.namespace}/{deployment.name} Pods</h3>
    {!deployment.pods.length ? <p>No Pods with a verified owner chain were observed.</p> : <DataTable label={`${deployment.name} Pods`} className="workload-detail-table" rows={deployment.pods} rowKey={item => item.uid} columns={[
      { id: 'pod', header: 'Pod', rowHeader: true, sortValue: item => item.name, cell: item => <button className="text-button" type="button" aria-expanded={pod?.uid === item.uid}
        aria-controls={pod?.uid === item.uid ? podDetailId : undefined}
        onClick={() => selectPod(pod?.uid === item.uid ? '' : item.uid)}>{item.name}</button> },
      { id: 'phase', header: 'Phase', sortValue: item => item.phase, cell: item => item.phase },
      { id: 'readiness', header: 'Readiness', sortValue: item => item.readiness, cell: item => readiness(item.readiness) },
      { id: 'replicaset', header: 'ReplicaSet', sortValue: item => item.replicaSet, cell: item => item.replicaSet },
    ]}/>}
    {pod && <PodDetail deployment={deployment} pod={pod} inventory={inventory} id={podDetailId}/>}
    <Events events={deployment.events}/>
    <InvestigationContext deployment={deployment} observedAt={inventory.observedAt} clusterId={inventory.clusterId}/>
  </section>
}

/** One cluster's observed workload inventory: filter bar, compact rows and inline Deployment → Pod drill-down. */
export function KubernetesWorkloadInventory({ inventory, clusterName, evidenceFor }: {
  inventory: Extract<WorkloadInventory, { status: 'observed' }>
  clusterName?: string
  evidenceFor: (deployment: WorkloadDeployment) => ReactNode
}) {
  const idPrefix = useId()
  const [filters, setFilters] = useState(NO_FILTERS)
  const [expandedUid, expand] = useState('')
  const all = inventory.deployments
  const namespaces = [...new Set(all.map(deployment => deployment.namespace))].sort()
  const types = [...new Set(all.map(workloadType))].sort()
  const statuses = READINESS_ORDER.filter(status => all.some(deployment => deployment.readiness === status))
  const shown = all.filter(deployment => (!filters.namespace || deployment.namespace === filters.namespace) &&
    (!filters.type || workloadType() === filters.type) && (!filters.status || deployment.readiness === filters.status))
  const filtered = Boolean(filters.namespace || filters.type || filters.status)
  const clear = () => setFilters(NO_FILTERS)
  const set = (key: keyof typeof NO_FILTERS) => (value: string) => setFilters(current => ({ ...current, [key]: value }))

  return <section aria-label="Live Kubernetes workload inventory" className="workload-inventory">
    <div className="workload-inventory-header">
      {clusterName && <h2 className="workload-inventory-heading">Live Kubernetes inventory on {clusterName}</h2>}
      <small>Observed {formatObservedAt(inventory.observedAt)}</small>
    </div>
    <div className="workload-filters" role="group" aria-label="Workload filters">
      <FilterSelect name="Namespace" value={filters.namespace} options={namespaces} onChange={set('namespace')}/>
      {types.length > 1 && <FilterSelect name="Type" value={filters.type} options={types} onChange={set('type')}/>}
      <FilterSelect name="Status" value={filters.status} options={statuses} onChange={set('status')}/>
      <span className="workload-count" aria-live="polite">{shown.length} of {all.length}</span>
      {filtered && <button type="button" className="text-button" onClick={clear}>Clear filters</button>}
    </div>
    {!all.length ? <p role="status">No Deployments observed in this scope.</p> : !shown.length
      ? <div className="workload-empty" role="status">
        <strong>No workloads match</strong>
        <span>Try a different namespace{types.length > 1 ? ', type' : ''} or status.</span>
        <button type="button" className="secondary-button" onClick={clear}>Clear filters</button>
      </div>
      : <ul className="workload-list" aria-label="Workloads">{shown.map((item, index) => {
        const open = item.uid === expandedUid
        const detailId = `${idPrefix}-workload-${index}`
        return <li className={`workload-row${open ? ' open' : ''}`} key={item.uid}>
          <div className="workload-row-summary">
            <button type="button" className="workload-row-toggle" aria-expanded={open} aria-controls={open ? detailId : undefined}
              onClick={() => expand(open ? '' : item.uid)}>
              <span className="workload-row-name"><strong>{item.name}</strong><small>{workloadType()} · {item.namespace}</small></span>
              <span className="workload-row-ready">{label(item.availableReplicas)}/{label(item.desiredReplicas)} available · {item.pods.length} {item.pods.length === 1 ? 'Pod' : 'Pods'}</span>
              {readiness(item.readiness)}
              <span className="workload-row-chevron" aria-hidden="true"/>
            </button>
            <span className="workload-row-evidence">{evidenceFor(item)}</span>
          </div>
          {open && <DeploymentDetail key={item.uid} deployment={item} inventory={inventory} id={detailId}/>}
        </li>
      })}</ul>}
  </section>
}
