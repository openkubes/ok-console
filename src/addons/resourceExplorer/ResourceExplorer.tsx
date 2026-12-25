import { useEffect, useState } from 'react'
import type { Cluster } from '../../domain/contracts'
import { formatObservedAt } from '../../formatObservedAt'
import type { AddOnPageProps } from '../contract'
import { DataTable } from '../../ui/DataTable'
import { ScopeSelect } from '../../ui/ScopeSelect'
import { StateMessage } from '../../ui/StateMessage'
import { columnsFor } from './kindViews'
import { entry, isKind, itemNamespace, KINDS, kindMeta, namespacesOf, type AnyItem, type Link, type ObservedResourceInventory, type ResourceKindKey } from './model'
import { ResourceDetail } from './ResourceDetail'
import { useResourceInventory } from './useResourceInventory'
import '../../workloadInventory.css'
import './resourceExplorer.css'

type View = { kind: ResourceKindKey, namespace: string, item: string, search: string }
type Address = Omit<View, 'search'> & { cluster?: string }
const DEFAULT_KIND: ResourceKindKey = 'pods'

// The view lives in the address after the add-on id, so it survives a reload and can be shared; Back steps through
// opened items. Values are only selections: a cluster must be in the released snapshot and an item must be released
// and visible, otherwise nothing is selected. Pods keep their own parameter (pod=) so earlier links still work.
const readAddress = (): Address => {
  const query = new URLSearchParams(window.location.hash.split('?')[1] ?? '')
  const requested = query.get('kind')
  const kind = isKind(requested) ? requested : DEFAULT_KIND
  return { cluster: query.get('cluster') ?? undefined, namespace: query.get('namespace') ?? '', kind,
    item: (kind === 'pods' ? query.get('pod') : query.get('item')) ?? '' }
}
const writeAddress = (address: Address, push: boolean) => {
  const query = new URLSearchParams()
  if (address.cluster) query.set('cluster', address.cluster)
  if (address.namespace) query.set('namespace', address.namespace)
  if (address.kind !== DEFAULT_KIND) query.set('kind', address.kind)
  if (address.item) query.set(address.kind === 'pods' ? 'pod' : 'item', address.item)
  const base = window.location.hash.split('?')[0] || '#/addons/resource-explorer'
  const next = query.size ? `${base}?${query}` : base
  if (next === window.location.hash) return
  window.history[push ? 'pushState' : 'replaceState'](window.history.state, '', next)
}

// Why a kind shows no rows, in words that do not imply that nothing exists.
function KindState({ kind, status }: { kind: ResourceKindKey, status: string }) {
  const meta = kindMeta(kind)
  if (status === 'forbidden') return <StateMessage kind="unavailable">This cluster's Producer is not permitted to list {meta.label}. None are shown; this does not mean that none exist.</StateMessage>
  if (status === 'withheld') return <StateMessage kind="denied">{kind === 'nodes'
    ? 'Nodes are cluster-scoped and are not released to sessions limited to assigned namespaces.'
    : `${meta.label} are not released to this session: Kubernetes does not allow listing ${meta.label} in any namespace assigned to you.`}</StateMessage>
  return <StateMessage kind="unavailable">{meta.label} were not reported for this cluster: the API is unavailable or the cluster's Producer does not report this kind.</StateMessage>
}

function KindNavigation({ inventory, kind, onKind }: { inventory: ObservedResourceInventory, kind: ResourceKindKey, onKind: (kind: ResourceKindKey) => void }) {
  const groups = [...new Set(KINDS.map(item => item.group))]
  return <nav className="resource-kinds" aria-label="Resource kinds">
    {groups.map(group => <div key={group} className="resource-kind-group" role="group" aria-label={group}>
      <span className="resource-kind-group-label" aria-hidden="true">{group}</span>
      {KINDS.filter(item => item.group === group).map(item => {
        const value = entry(inventory, item.key)
        const note = value.status === 'observed' ? `${value.items.length}${value.truncated ? '+' : ''}` : value.status
        return <button key={item.key} type="button" className={`resource-kind${kind === item.key ? ' active' : ''}`} aria-pressed={kind === item.key}
          onClick={() => onKind(item.key)}>
          <span>{item.label}</span><span className={`resource-kind-count${value.status === 'observed' ? '' : ' muted'}`}>{note}</span>
        </button>
      })}
    </div>)}
  </nav>
}

function KindView({ inventory, clusterName, view, onView, onOpen }: {
  inventory: ObservedResourceInventory, clusterName: string, view: View, onView: (view: View, push?: boolean) => void, onOpen: (link: Link) => void,
}) {
  const meta = kindMeta(view.kind)
  const value = entry(inventory, view.kind)
  const all = value.items as AnyItem[]
  const search = view.search.trim().toLowerCase()
  const inNamespace = (item: AnyItem) => !view.namespace || (meta.namespaced ? itemNamespace(item) === view.namespace
    : view.kind !== 'namespaces' || item.name === view.namespace)
  const rows = all.filter(item => inNamespace(item) && (!search || item.name.toLowerCase().includes(search)))
  const selected = rows.find(item => item.uid === view.item)
  const columns = columnsFor(view.kind, meta.namespaced, inventory.observedAt, item => <button type="button" className="text-button"
    aria-expanded={view.item === item.uid} aria-haspopup="dialog" onClick={() => onOpen({ kind: view.kind, uid: item.uid, name: item.name })}>{item.name}</button>)
  const narrowed = [view.namespace && `namespace ${view.namespace}`, search && `"${view.search.trim()}"`].filter(Boolean).join(' and ')
  return <section className="resource-kind-view" aria-label={meta.label}>
    <div className="resource-kind-header">
      <h2>{meta.label}</h2>
      {value.status === 'observed' && <span className="workload-count" aria-live="polite">{rows.length} of {all.length} {meta.label}</span>}
    </div>
    {value.status !== 'observed' ? <KindState kind={view.kind} status={value.status}/> : <>
      {value.truncated && <p className="data-warning" role="note">The inventory reached a bound for {meta.label}: some {meta.label} or some of their details (labels, containers, ports) are not listed.</p>}
      {view.kind === 'nodes' && view.namespace && <p className="workload-scope-note" role="note">Nodes are cluster-scoped: the namespace filter does not apply.</p>}
      {!all.length ? <StateMessage kind="empty">No {meta.label} were observed on {clusterName}{meta.namespaced ? ' in the namespaces released to this session' : ''}.</StateMessage>
        : <DataTable label={`${meta.label} on ${clusterName}`} rows={rows} rowKey={item => item.uid} columns={columns} empty={`No ${meta.label} match ${narrowed || 'this view'}.`}/>}
    </>}
    {selected && <ResourceDetail key={selected.uid} inventory={inventory} kind={view.kind} item={selected} onNavigate={onOpen}
      onClose={() => onView({ ...view, item: '' })}/>}
  </section>
}

export default function ResourceExplorer({ data, generation, onSessionEnded }: AddOnPageProps) {
  const [initial] = useState(readAddress)
  const [clusterId, setClusterIdState] = useState<string | undefined>(initial.cluster)
  const defaultId = data.overview?.workloadInventory?.clusterId ?? data.clusters[0]?.id
  const effectiveId = clusterId ?? defaultId
  // Only clusters in the released snapshot can be selected. A cluster that leaves the scope selects nothing.
  const cluster: Cluster | undefined = data.clusters.find(item => item.id === effectiveId)
  const inventory = useResourceInventory(data, generation, cluster, onSessionEnded)
  const [stored, setStored] = useState<View & { clusterId?: string }>({ kind: initial.kind, namespace: initial.namespace, item: initial.item, search: '', clusterId: initial.cluster ?? effectiveId })
  // Filter and open item belong to the selected cluster and survive revalidation, which withholds the rows meanwhile.
  const view: View = stored.clusterId === cluster?.id ? stored : { kind: stored.kind, namespace: '', item: '', search: '' }
  const setClusterId = (id: string) => {
    setClusterIdState(id)
    setStored({ kind: view.kind, namespace: '', item: '', search: '', clusterId: id })
    writeAddress({ cluster: id, kind: view.kind, namespace: '', item: '' }, false)
  }
  const setView = (next: View, push = false) => {
    writeAddress({ cluster: cluster?.id, kind: next.kind, namespace: next.namespace, item: next.item }, push)
    setStored({ ...next, clusterId: cluster?.id })
  }
  // Opening an item (from a row or a relationship) is a step Back returns from.
  const open = (link: Link) => {
    const namespace = view.namespace && link.namespace && link.namespace !== view.namespace ? '' : view.namespace
    setView({ kind: link.kind, item: link.uid, namespace, search: link.kind === view.kind ? view.search : '' }, link.uid !== view.item || link.kind !== view.kind)
  }
  useEffect(() => {
    const restore = () => {
      const address = readAddress()
      setClusterIdState(address.cluster)
      setStored({ kind: address.kind, namespace: address.namespace, item: address.item, search: '',
        clusterId: address.cluster ?? data.overview?.workloadInventory?.clusterId ?? data.clusters[0]?.id })
    }
    window.addEventListener('popstate', restore)
    return () => window.removeEventListener('popstate', restore)
  }, [data])
  const name = cluster?.name ?? ''
  const live = inventory.live
  const state = !cluster ? <StateMessage kind="unavailable">The selected cluster is no longer available to this session. Select another cluster.</StateMessage>
    : inventory.stale ? <StateMessage kind="stale">The observation of {name} is not current. Resources are withheld until a current observation is available.</StateMessage>
      : inventory.loading ? <StateMessage kind="loading">Loading the resource inventory of {name}…</StateMessage>
        : inventory.denied ? <StateMessage kind="denied">This session is not permitted to read the resource inventory of {name}.</StateMessage>
          : inventory.failed ? <StateMessage kind="unavailable">The resource inventory of {name} could not be read. It is read again with the next refresh.</StateMessage>
            : live ? null
              : inventory.unavailable ? <StateMessage kind="unavailable">{name} reports its resource inventory as unavailable.</StateMessage>
                : <StateMessage kind="empty">No resource inventory is released for {name} to this session.</StateMessage>
  const namespaces = live ? namespacesOf(live) : []
  const namespace = namespaces.includes(view.namespace) ? view.namespace : ''
  return <>
    <header className="page-title"><div><span className="eyebrow">Add-on</span><h1>Resource Explorer</h1>
      <p>Read-only Kubernetes resources of one cluster: workloads, networking, storage, events, namespaces and nodes.</p></div></header>
    <section className="workload-inventory resource-explorer" aria-label="Resource Explorer">
      <div className="workload-filters" role="group" aria-label="Scope">
        <ScopeSelect label="Cluster" value={cluster ? effectiveId ?? '' : ''} onChange={setClusterId} placeholder="Select a cluster"
          options={data.clusters.map(item => ({ value: item.id, label: item.name }))}/>
        {live && <ScopeSelect label="Namespace" value={namespace} onChange={value => setView({ ...view, namespace: value, item: '' })}
          all={{ value: '', label: 'All namespaces' }} options={namespaces.map(item => ({ value: item, label: item }))}/>}
        {live && <label className="workload-filter resource-search"><span>Name</span>
          <input type="search" value={view.search} placeholder="Filter by name" onChange={event => setView({ ...view, search: event.target.value })}/></label>}
        {live && <small className="resource-observed">{inventory.sample ? 'Sample data · ' : ''}Observed {formatObservedAt(live.observedAt)}</small>}
      </div>
      <p className="workload-scope-note" role="note">
        {inventory.sample ? 'Fixture mode: illustrative sample data, not an observation of a real cluster. ' : ''}
        The Console server releases a closed, bounded summary per kind (never Secrets, ConfigMaps, specifications, annotations,
        environment or messages). Sessions limited to assigned namespaces see only what Kubernetes allows them to list there.
        Filters only narrow this view.
      </p>
      {live && inventory.legacy && <p className="data-warning" role="note">
        This cluster's Producer reports the workload inventory only: Deployments, ReplicaSets, Pods and their Events. Other kinds appear once the Producer is updated.
      </p>}
      {state ?? (live && cluster && <div className="resource-explorer-layout">
        <KindNavigation inventory={live} kind={view.kind} onKind={kind => setView({ ...view, kind, item: '', search: '' })}/>
        <KindView key={`${cluster.id}:${view.kind}`} inventory={live} clusterName={name} view={{ ...view, namespace }} onView={setView} onOpen={open}/>
      </div>)}
    </section>
  </>
}
