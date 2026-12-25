import { useEffect, useState } from 'react'
import type { Cluster } from '../../domain/contracts'
import { formatObservedAt } from '../../formatObservedAt'
import { useWorkloadInventory } from '../../useWorkloadInventory'
import type { AddOnPageProps } from '../contract'
import { StateMessage } from '../../ui/StateMessage'
import { KindList } from './kinds'
import { deploymentsKind, podsKind, replicaSetsKind } from './kindDescriptors'
import { MAX_DEPLOYMENTS, MAX_PODS_PER_DEPLOYMENT, type ObservedInventory } from './pods'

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
// One view for every kind: the shared namespace filter over the released inventory, then the kind's list and drawer.
const DESCRIPTORS = { pods: podsKind, deployments: deploymentsKind, replicasets: replicaSetsKind } as const

function KindView({ kind, inventory, clusterName, view, onView }: { kind: Kind, inventory: ObservedInventory, clusterName: string, view: View, onView: (view: View) => void }) {
  const namespaces = [...new Set(inventory.deployments.map(deployment => deployment.namespace))].sort()
  // A namespace from the address that this inventory does not contain filters nothing.
  const namespace = namespaces.includes(view.namespace) ? view.namespace : ''
  // Pods keep their own address parameter (pod=), so earlier links still open the same Pod.
  const item = (kind === 'pods' ? view.podUid : view.item) ?? ''
  const onItem = (key: string) => onView(kind === 'pods' ? { ...view, podUid: key } : { ...view, item: key })
  const descriptor = DESCRIPTORS[kind]
  return <>
    <div className="workload-filters" role="group" aria-label={`${descriptor.singular} filters`}>
      <label className="workload-filter"><span>Namespace</span>
        <select value={namespace} onChange={event => onView({ ...view, namespace: event.target.value })}>
          <option value="">All namespaces</option>
          {namespaces.map(value => <option key={value}>{value}</option>)}
        </select>
      </label>
    </div>
    {kind === 'pods' ? <KindList kind={podsKind} inventory={inventory} clusterName={clusterName} namespace={namespace} item={item} onItem={onItem}/>
      : kind === 'deployments' ? <KindList kind={deploymentsKind} inventory={inventory} clusterName={clusterName} namespace={namespace} item={item} onItem={onItem}/>
        : <KindList kind={replicaSetsKind} inventory={inventory} clusterName={clusterName} namespace={namespace} item={item} onItem={onItem}/>}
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
      {state ?? (liveInventory && cluster && <KindView key={`${cluster.id}:${kind}`} kind={kind} inventory={liveInventory} clusterName={name} view={view}
          onView={next => setView({ ...next, kind, clusterId: cluster.id })}/>)}
    </section>
  </>
}
