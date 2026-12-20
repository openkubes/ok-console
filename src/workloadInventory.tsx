import { useState, type ReactNode } from 'react'
import type { WorkloadDeployment, WorkloadEvent, WorkloadInventory, WorkloadPod } from '../bff/workloadInventory.mjs'
import './workloadInventory.css'
import { prototypesVisible } from './previewContent'

const label = (value: string | number | null) => value ?? 'Unknown'
const readiness = (status: WorkloadDeployment['readiness']) => <span className={`status status-${status.toLowerCase()}`}>{status}</span>

function Events({ events }: { events: WorkloadEvent[] | null }) {
  return <section aria-label="Kubernetes events">
    <h3>Kubernetes events</h3>
    {events === null ? <p>Kubernetes events are unavailable for this resource.</p> : events.length ? <div className="workload-detail-table">
      <table>
        <thead><tr><th>Type</th><th>Reason</th><th>Observed</th><th>Count</th></tr></thead>
        <tbody>{events.map(event => <tr key={event.uid}>
          <td>{event.type}</td><td>{label(event.reason)}</td>
          <td>{event.observedAt ? new Date(event.observedAt).toLocaleString() : 'Unknown'}</td>
          <td>{label(event.count)}</td>
        </tr>)}</tbody>
      </table>
    </div> : <p>No events observed for this resource.</p>}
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

export function KubernetesWorkloadInventory({ inventory, clusterName, evidenceFor }: {
  inventory: Extract<WorkloadInventory, { status: 'observed' }>
  clusterName?: string
  evidenceFor: (deployment: WorkloadDeployment) => ReactNode
}) {
  const [namespace, setNamespace] = useState('')
  const [deploymentUid, selectDeployment] = useState('')
  const [podUid, selectPod] = useState('')
  const namespaces = [...new Set(inventory.deployments.map(deployment => deployment.namespace))].sort()
  const shown = inventory.deployments.filter(deployment => !namespace || deployment.namespace === namespace)
  const deployment = shown.find(item => item.uid === deploymentUid)
  const pod = deployment?.pods.find(item => item.uid === podUid)

  return <section aria-label="Live Kubernetes workload inventory" className="workload-inventory">
    {clusterName && <h2 className="workload-inventory-heading">Live Kubernetes inventory on {clusterName}</h2>}
    <div className="workload-toolbar">
      <label className="workload-filter"><span>Namespace</span>
        <select aria-label="Namespace" value={namespace} onChange={(event) => {
          setNamespace(event.target.value)
          selectDeployment('')
          selectPod('')
        }}>
          <option value="">All observed namespaces</option>
          {namespaces.map(name => <option key={name}>{name}</option>)}
        </select>
      </label>
      <span className="workload-count" aria-live="polite">{shown.length} {shown.length === 1 ? 'Deployment' : 'Deployments'}</span>
    </div>
    {!shown.length && <p>No Deployments observed in this scope.</p>}
    <div className="claims-grid">{shown.map(item => <article className="claim-card" key={item.uid}>
      <div className="claim-head"><span className="claim-kind">Observed Deployment</span>{readiness(item.readiness)}</div>
      <h2>{item.namespace}/{item.name}</h2>
      <p>Available / desired replicas <strong>{label(item.availableReplicas)}/{label(item.desiredReplicas)}</strong></p>
      <button className="secondary-button" type="button" aria-expanded={deployment?.uid === item.uid}
        aria-controls={deployment?.uid === item.uid ? 'deployment-pods' : undefined}
        onClick={() => {
          selectDeployment(deployment?.uid === item.uid ? '' : item.uid)
          selectPod('')
        }}>View Pods <span>({item.pods.length})</span></button>
      {evidenceFor(item)}
    </article>)}</div>
    {deployment && <section className="panel workload-inventory-detail" id="deployment-pods" aria-label="Deployment details">
      <h2>{deployment.namespace}/{deployment.name} Pods</h2>
      {!deployment.pods.length ? <p>No Pods with a verified owner chain were observed.</p> : <div className="workload-detail-table">
        <table>
          <thead><tr><th>Pod</th><th>Phase</th><th>Readiness</th><th>ReplicaSet</th></tr></thead>
          <tbody>{deployment.pods.map(item => <tr key={item.uid}>
            <th scope="row"><button className="text-button" type="button" aria-expanded={pod?.uid === item.uid}
              onClick={() => selectPod(pod?.uid === item.uid ? '' : item.uid)}>{item.name}</button></th>
            <td>{item.phase}</td><td>{readiness(item.readiness)}</td><td>{item.replicaSet}</td>
          </tr>)}</tbody>
        </table>
      </div>}
      {pod && <section className="workload-pod-detail" aria-label="Pod details">
        <h3>{pod.name} containers</h3>
        {!pod.containers.length ? <p>Container status is unavailable.</p> : <div className="workload-detail-table">
          <table>
            <thead><tr><th>Container</th><th>State</th><th>Reason</th><th>Ready</th><th>Restarts</th></tr></thead>
            <tbody>{pod.containers.map(item => <tr key={item.name}>
              <th scope="row">{item.name}</th><td>{item.state}</td><td>{label(item.reason)}</td>
              <td>{item.ready === null ? 'Unknown' : item.ready ? 'Yes' : 'No'}</td><td>{label(item.restartCount)}</td>
            </tr>)}</tbody>
          </table>
        </div>}
        <Events events={pod.events}/>
        <InvestigationContext deployment={deployment} pod={pod} observedAt={inventory.observedAt} clusterId={inventory.clusterId}/>
      </section>}
      <Events events={deployment.events}/>
      <InvestigationContext deployment={deployment} observedAt={inventory.observedAt} clusterId={inventory.clusterId}/>
    </section>}
  </section>
}
