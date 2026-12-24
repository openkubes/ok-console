import { useEffect, useId, useState } from 'react'
import type { Cluster } from '../../domain/contracts'
import { formatObservedAt } from '../../formatObservedAt'
import { useWorkloadInventory } from '../../useWorkloadInventory'
import { PodDetail } from '../../workloadInventory'
import type { AddOnPageProps } from '../contract'
import { DataTable, type Column } from '../../ui/DataTable'
import { StateMessage } from '../../ui/StateMessage'
import { Drawer } from '../../ui/Drawer'
import { Tabs } from '../../ui/Tabs'
import { KindList } from './kinds'
import { deploymentsKind, replicaSetsKind } from './kindDescriptors'
import { MAX_DEPLOYMENTS, MAX_PODS_PER_DEPLOYMENT, podRows, reachesBound, readyContainers, restarts, type ObservedInventory } from './pods'

type Kind = 'pods' | 'deployments' | 'replicasets'
const KINDS: { id: Kind, label: string }[] = [{ id: 'pods', label: 'Pods' }, { id: 'deployments', label: 'Deployments' }, { id: 'replicasets', label: 'ReplicaSets' }]
type View = { namespace: string; podUid: string; kind?: Kind; item?: string }
type Address = { cluster?: string, namespace: string, pod: string, kind?: Kind, item?: string }

// The view lives in the address after the add-on id, so it survives a reload and can be shared; browser Back steps
// through opened Pods. Values are only selections: the cluster must be in the released snapshot and a Pod must be
// released and visible, otherwise nothing is selected.
const readAddress = (): Address => {
  const query = new URLSearchParams(window.location.hash.split('?')[1] ?? '')
  const kind = KINDS.find(item => item.id === query.get('kind'))?.id
  return { cluster: query.get('cluster') ?? undefined, namespace: query.get('namespace') ?? '', pod: query.get('pod') ?? '',
    kind: kind === 'pods' ? undefined : kind, item: query.get('item') ?? '' }
}
const writeAddress = (address: Address, push: boolean) => {
  const query = new URLSearchParams()
  if (address.cluster) query.set('cluster', address.cluster)
  if (address.namespace) query.set('namespace', address.namespace)
  if (address.kind && address.kind !== 'pods') query.set('kind', address.kind)
  if (address.pod) query.set('pod', address.pod)
  if (address.item) query.set('item', address.item)
  const base = window.location.hash.split('?')[0] || '#/addons/resource-explorer'
  const next = query.size ? `${base}?${query}` : base
  if (next === window.location.hash) return
  window.history[push ? 'pushState' : 'replaceState'](window.history.state, '', next)
}
type Row = ReturnType<typeof podRows>[number]

// Kite-style list: sortable columns over the released fields only; the Pod name opens its read-only detail.
const columns = (openUid: string | undefined, open: (uid: string) => void): Column<Row>[] => [
  { id: 'pod', header: 'Pod', rowHeader: true, sortValue: row => row.pod.name, cell: ({ pod }) => <button type="button" className="text-button"
    aria-expanded={openUid === pod.uid} aria-haspopup="dialog"
    onClick={() => open(openUid === pod.uid ? '' : pod.uid)}>{pod.name}</button> },
  { id: 'namespace', header: 'Namespace', sortValue: row => row.deployment.namespace, cell: row => row.deployment.namespace },
  { id: 'deployment', header: 'Deployment', sortValue: row => row.deployment.name, cell: row => row.deployment.name },
  { id: 'phase', header: 'Phase', sortValue: row => row.pod.phase, cell: row => row.pod.phase },
  { id: 'readiness', header: 'Readiness', sortValue: row => row.pod.readiness, cell: ({ pod }) => <span className={`status status-${pod.readiness.toLowerCase()}`}>{pod.readiness}</span> },
  { id: 'ready', header: 'Ready', cell: row => readyContainers(row.pod) },
  { id: 'restarts', header: 'Restarts', sortValue: row => { const value = Number(restarts(row.pod)); return Number.isFinite(value) ? value : -1 }, cell: row => restarts(row.pod) },
]

const DETAIL_TABS = ['Overview', 'Containers & events'] as const
type DetailTab = typeof DETAIL_TABS[number]

function PodTable({ inventory, clusterName, view, onView }: { inventory: ObservedInventory; clusterName: string; view: View; onView: (view: View) => void }) {
  const id = useId()
  const { namespace, podUid } = view
  const setNamespace = (value: string) => onView({ ...view, namespace: value })
  const setPodUid = (value: string) => onView({ ...view, podUid: value })
  const rows = podRows(inventory)
  const namespaces = [...new Set(rows.map(row => row.deployment.namespace))].sort()
  // A namespace from the address that this inventory does not contain filters nothing.
  const effectiveNamespace = namespaces.includes(namespace) ? namespace : ''
  const shown = rows.filter(row => !effectiveNamespace || row.deployment.namespace === effectiveNamespace)
  // A Pod that is no longer released, or hidden by the filter, closes its detail.
  const selected = shown.find(row => row.pod.uid === podUid)
  const detailId = `${id}-detail`
  // Every opened Pod starts on Overview; the chosen tab belongs to that Pod only.
  const [tabFor, setTabFor] = useState<{ uid: string, tab: DetailTab }>()
  const tab: DetailTab = selected && tabFor?.uid === selected.pod.uid ? tabFor.tab : 'Overview'
  const setTab = (next: DetailTab) => { if (selected) setTabFor({ uid: selected.pod.uid, tab: next }) }
  return <>
    <div className="workload-filters" role="group" aria-label="Pod filters">
      <label className="workload-filter"><span>Namespace</span>
        <select value={effectiveNamespace} onChange={event => setNamespace(event.target.value)}>
          <option value="">All namespaces</option>
          {namespaces.map(item => <option key={item}>{item}</option>)}
        </select>
      </label>
      <span className="workload-count" aria-live="polite">{shown.length} of {rows.length} Pods</span>
    </div>
    {reachesBound(inventory) && <p className="data-warning" role="note">
      This inventory reached the limit of {MAX_DEPLOYMENTS} Deployments or {MAX_PODS_PER_DEPLOYMENT} Pods per Deployment. Some Pods may not be listed.
    </p>}
    {!rows.length ? <StateMessage kind="empty">No Deployment-owned Pods were observed on {clusterName}.</StateMessage>
      : <DataTable label={`Pods on ${clusterName}`} rows={shown} rowKey={row => row.pod.uid} columns={columns(selected?.pod.uid, setPodUid)}/>}
    {selected && <Drawer id={detailId} eyebrow="Pod" title={selected.pod.name} closeLabel={`Close ${selected.pod.name}`} onClose={() => { setTabFor(undefined); setPodUid('') }}>
      <section className="workload-inventory-detail" aria-label={`${selected.pod.name} details`}>
        <Tabs id={`${detailId}-tabs`} label={`${selected.pod.name} detail`} tabs={DETAIL_TABS} value={tab} onChange={setTab}>
          {tab === 'Overview' ? <>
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
          </> : <PodDetail deployment={selected.deployment} pod={selected.pod} inventory={inventory} id={`${detailId}-containers`}/>}
        </Tabs>
      </section>
    </Drawer>}
  </>
}

// Deployments and ReplicaSets: the same namespace filter as Pods over the same released inventory.
function OtherKind({ kind, inventory, clusterName, view, onView }: { kind: Exclude<Kind, 'pods'>, inventory: ObservedInventory, clusterName: string, view: View, onView: (view: View) => void }) {
  const namespaces = [...new Set(inventory.deployments.map(deployment => deployment.namespace))].sort()
  const namespace = namespaces.includes(view.namespace) ? view.namespace : ''
  const item = view.item ?? ''
  return <>
    <div className="workload-filters" role="group" aria-label={`${kind === 'deployments' ? 'Deployment' : 'ReplicaSet'} filters`}>
      <label className="workload-filter"><span>Namespace</span>
        <select value={namespace} onChange={event => onView({ ...view, namespace: event.target.value, item: '' })}>
          <option value="">All namespaces</option>
          {namespaces.map(value => <option key={value}>{value}</option>)}
        </select>
      </label>
    </div>
    {kind === 'deployments'
      ? <KindList kind={deploymentsKind} inventory={inventory} clusterName={clusterName} namespace={namespace} item={item} onItem={key => onView({ ...view, item: key })}/>
      : <KindList kind={replicaSetsKind} inventory={inventory} clusterName={clusterName} namespace={namespace} item={item} onItem={key => onView({ ...view, item: key })}/>}
  </>
}

export default function ResourceExplorer({ data, generation, onSessionEnded }: AddOnPageProps) {
  const [initial] = useState(readAddress)
  const [clusterId, setClusterIdState] = useState<string | undefined>(initial.cluster)
  const effectiveId = clusterId ?? data.overview?.workloadInventory?.clusterId ?? data.clusters[0]?.id
  // Only clusters in the released snapshot can be selected. A cluster that leaves the scope selects nothing.
  const cluster: Cluster | undefined = data.clusters.find(item => item.id === effectiveId)
  const { inventory, liveInventory, loading, denied } = useWorkloadInventory(data, generation, cluster, onSessionEnded)
  // Filter and open Pod belong to the selected cluster and survive revalidation, which withholds the rows meanwhile.
  const [stored, setStored] = useState<View & { clusterId?: string }>({ namespace: initial.namespace, podUid: initial.pod, kind: initial.kind, item: initial.item, clusterId: initial.cluster ?? effectiveId })
  const view: View = stored.clusterId === cluster?.id ? stored : { namespace: '', podUid: '', kind: stored.kind }
  const kind: Kind = view.kind ?? 'pods'
  const setClusterId = (id: string) => { setClusterIdState(id); writeAddress({ cluster: id, namespace: '', pod: '' }, false) }
  const setView = (next: View & { clusterId?: string }) => {
    // Opening a Pod is a step Back returns from; closing it or narrowing by namespace replaces the current entry.
    const opened = (Boolean(next.podUid) && next.podUid !== stored.podUid) || (Boolean(next.item) && next.item !== stored.item)
    writeAddress({ cluster: next.clusterId, namespace: next.namespace, pod: next.podUid, kind: next.kind, item: next.item }, opened)
    setStored(next)
  }
  useEffect(() => {
    const restore = () => {
      const address = readAddress()
      setClusterIdState(address.cluster)
      setStored({ namespace: address.namespace, podUid: address.pod, kind: address.kind, item: address.item, clusterId: address.cluster ?? data.overview?.workloadInventory?.clusterId ?? data.clusters[0]?.id })
    }
    window.addEventListener('popstate', restore)
    return () => window.removeEventListener('popstate', restore)
  }, [data])
  const name = cluster?.name ?? ''
  const state = !cluster ? <StateMessage kind="unavailable">The selected cluster is no longer available to this session. Select another cluster.</StateMessage>
    : loading ? <StateMessage kind="loading">Loading the Pod inventory of {name}…</StateMessage>
      : denied ? <StateMessage kind="denied">This session is not permitted to read the Pod inventory of {name}.</StateMessage>
        : liveInventory ? null
          : inventory?.status === 'observed' || cluster.freshness !== 'Current'
            ? <StateMessage kind="stale">The observation of {name} is not current. Pods are withheld until a current observation is available.</StateMessage>
            : inventory?.status === 'unavailable' ? <StateMessage kind="unavailable">{name} reports its workload inventory as unavailable.</StateMessage>
              : <StateMessage kind="empty">No Pod inventory is released for {name} to this session.</StateMessage>
  return <>
    <header className="page-title"><div><span className="eyebrow">Add-on</span><h1>Resource Explorer</h1><p>Read-only Pods, Deployments and ReplicaSets for one cluster at a time.</p></div></header>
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
      {!state && liveInventory && cluster && <div className="workload-filters" role="group" aria-label="Resource kind">
        {KINDS.map(item => <button key={item.id} type="button" className={`filter-chip${kind === item.id ? ' active' : ''}`} aria-pressed={kind === item.id}
          onClick={() => setView({ namespace: view.namespace, podUid: '', item: '', kind: item.id, clusterId: cluster.id })}>{item.label}</button>)}
      </div>}
      {state ?? (liveInventory && cluster && (kind === 'pods'
        ? <PodTable key={cluster.id} inventory={liveInventory} clusterName={name} view={view} onView={next => setView({ ...next, kind, clusterId: cluster.id })}/>
        : <OtherKind key={`${cluster.id}:${kind}`} kind={kind} inventory={liveInventory} clusterName={name} view={view}
          onView={next => setView({ ...next, kind, clusterId: cluster.id })}/>))}
    </section>
  </>
}
