import { useId, useState } from 'react'
import type { Cluster } from '../../domain/contracts'
import { formatObservedAt } from '../../formatObservedAt'
import { useWorkloadInventory } from '../../useWorkloadInventory'
import { PodDetail } from '../../workloadInventory'
import type { AddOnPageProps } from '../contract'
import { MAX_DEPLOYMENTS, MAX_PODS_PER_DEPLOYMENT, podRows, reachesBound, readyContainers, restarts, type ObservedInventory } from './pods'

type View = { namespace: string; podUid: string }

function PodTable({ inventory, clusterName, view, onView }: { inventory: ObservedInventory; clusterName: string; view: View; onView: (view: View) => void }) {
  const id = useId()
  const { namespace, podUid } = view
  const setNamespace = (value: string) => onView({ ...view, namespace: value })
  const setPodUid = (value: string) => onView({ ...view, podUid: value })
  const rows = podRows(inventory)
  const namespaces = [...new Set(rows.map(row => row.deployment.namespace))].sort()
  const shown = rows.filter(row => !namespace || row.deployment.namespace === namespace)
  // A Pod that is no longer released, or hidden by the filter, closes its detail.
  const selected = shown.find(row => row.pod.uid === podUid)
  const detailId = `${id}-detail`
  return <>
    <div className="workload-filters" role="group" aria-label="Pod filters">
      <label className="workload-filter"><span>Namespace</span>
        <select value={namespace} onChange={event => setNamespace(event.target.value)}>
          <option value="">All namespaces</option>
          {namespaces.map(item => <option key={item}>{item}</option>)}
        </select>
      </label>
      <span className="workload-count" aria-live="polite">{shown.length} of {rows.length} Pods</span>
    </div>
    {reachesBound(inventory) && <p className="data-warning" role="note">
      This inventory reached the limit of {MAX_DEPLOYMENTS} Deployments or {MAX_PODS_PER_DEPLOYMENT} Pods per Deployment. Some Pods may not be listed.
    </p>}
    {!rows.length ? <p role="status">No Deployment-owned Pods were observed on {clusterName}.</p>
      : <div className="workload-detail-table" role="region" tabIndex={0} aria-label={`Pods on ${clusterName}`}>
        <table>
          <thead><tr><th>Pod</th><th>Namespace</th><th>Deployment</th><th>Phase</th><th>Readiness</th><th>Ready</th><th>Restarts</th></tr></thead>
          <tbody>{shown.map(({ deployment, pod }) => <tr key={pod.uid}>
            <th scope="row"><button type="button" className="text-button" aria-expanded={selected?.pod.uid === pod.uid}
              aria-controls={selected?.pod.uid === pod.uid ? detailId : undefined}
              onClick={() => setPodUid(selected?.pod.uid === pod.uid ? '' : pod.uid)}>{pod.name}</button></th>
            <td>{deployment.namespace}</td><td>{deployment.name}</td><td>{pod.phase}</td>
            <td><span className={`status status-${pod.readiness.toLowerCase()}`}>{pod.readiness}</span></td>
            <td>{readyContainers(pod)}</td><td>{restarts(pod)}</td>
          </tr>)}</tbody>
        </table>
      </div>}
    {selected && <section className="workload-inventory-detail" aria-label={`${selected.pod.name} details`}>
      <h2>{selected.pod.name}</h2>
      <p className="workload-scope-note">Read-only summary released by the Console server. It is not the Kubernetes object: labels, specification, node and addresses are not released.</p>
      <div className="workload-detail-table" role="region" tabIndex={0} aria-label={`${selected.pod.name} released fields`}>
        <table>
          <caption className="sr-only">Released fields</caption>
          <tbody>{([
            ['Namespace', selected.deployment.namespace], ['Deployment', selected.deployment.name],
            ['ReplicaSet', selected.pod.replicaSet], ['Phase', selected.pod.phase], ['Readiness', selected.pod.readiness],
            ['UID', selected.pod.uid], ['Resource version', selected.pod.resourceVersion], ['Observed', formatObservedAt(inventory.observedAt)],
          ] as const).map(([field, value]) => <tr key={field}><th scope="row">{field}</th><td>{value}</td></tr>)}</tbody>
        </table>
      </div>
      <PodDetail deployment={selected.deployment} pod={selected.pod} inventory={inventory} id={detailId}/>
    </section>}
  </>
}

export default function ResourceExplorer({ data, generation, onSessionEnded }: AddOnPageProps) {
  const [clusterId, setClusterId] = useState<string>()
  const effectiveId = clusterId ?? data.overview?.workloadInventory?.clusterId ?? data.clusters[0]?.id
  // Only clusters in the released snapshot can be selected. A cluster that leaves the scope selects nothing.
  const cluster: Cluster | undefined = data.clusters.find(item => item.id === effectiveId)
  const { inventory, liveInventory, loading, denied } = useWorkloadInventory(data, generation, cluster, onSessionEnded)
  // Filter and open Pod belong to the selected cluster and survive revalidation, which withholds the rows meanwhile.
  const [stored, setView] = useState<View & { clusterId?: string }>({ namespace: '', podUid: '' })
  const view = stored.clusterId === cluster?.id ? stored : { namespace: '', podUid: '' }
  const name = cluster?.name ?? ''
  const state = !cluster ? <p role="status">The selected cluster is no longer available to this session. Select another cluster.</p>
    : loading ? <p role="status">Loading the Pod inventory of {name}…</p>
      : denied ? <p role="alert">This session is not permitted to read the Pod inventory of {name}.</p>
        : liveInventory ? null
          : inventory?.status === 'observed' || cluster.freshness !== 'Current'
            ? <p role="status">The observation of {name} is not current. Pods are withheld until a current observation is available.</p>
            : inventory?.status === 'unavailable' ? <p role="status">{name} reports its workload inventory as unavailable.</p>
              : <p role="status">No Pod inventory is released for {name} to this session.</p>
  return <>
    <header className="page-title"><div><span className="eyebrow">Add-on</span><h1>Resource Explorer</h1><p>Read-only Pod summaries for one cluster at a time.</p></div></header>
    <section className="workload-inventory" aria-label="Resource Explorer">
      <div className="workload-filters" role="group" aria-label="Cluster selection">
        <label className="workload-filter"><span>Cluster</span>
          <select value={cluster ? effectiveId : ''} onChange={event => setClusterId(event.target.value)}>
            {!cluster && <option value="" disabled>Select a cluster</option>}
            {data.clusters.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
          </select>
        </label>
        {liveInventory && <small>Observed {formatObservedAt(liveInventory.observedAt)}</small>}
      </div>
      <p className="workload-scope-note" role="note">
        Shows Pods that Deployments own, as the Console server releases them for one cluster: up to {MAX_DEPLOYMENTS} Deployments
        and {MAX_PODS_PER_DEPLOYMENT} Pods per Deployment. Standalone Pods and Pods of other controllers are not included.
        The namespace filter only narrows this view.
      </p>
      {state ?? (liveInventory && cluster && <PodTable key={cluster.id} inventory={liveInventory} clusterName={name}
        view={view} onView={next => setView({ ...next, clusterId: cluster.id })}/>)}
    </section>
  </>
}
