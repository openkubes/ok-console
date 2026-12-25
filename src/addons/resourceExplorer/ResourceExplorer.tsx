import { useEffect, useState, type KeyboardEvent } from 'react'
import type { Cluster } from '../../domain/contracts'
import { formatObservedAt } from '../../formatObservedAt'
import type { AddOnPageProps } from '../contract'
import { DataTable } from '../../ui/DataTable'
import { ScopeSelect } from '../../ui/ScopeSelect'
import { PageHeader } from '../../ui/PageHeader'
import { StateMessage } from '../../ui/StateMessage'
import { columnsFor } from './kindViews'
import { entry, isKind, itemNamespace, KINDS, kindMeta, namespacesOf, statusOf, type AnyItem, type Link, type ObservedResourceInventory, type ResourceKindKey } from './model'
import { ResourceDetail } from './ResourceDetail'
import { useResourceInventory } from './useResourceInventory'
import '../../workloadInventory.css'
import './resourceExplorer.css'

type View = { kind: ResourceKindKey, namespace: string, item: string, search: string, status: string }
type Address = View & { cluster?: string }
const DEFAULT_KIND: ResourceKindKey = 'pods'

// The view lives in the address after the add-on id, so it survives a reload and can be shared; Back steps through
// opened items. Values are only selections: a cluster must be in the released snapshot and an item must be released
// and visible, otherwise nothing is selected. Pods keep their own parameter (pod=) so earlier links still work. The name
// filter (name=) and status filter (status=) are part of the address too.
const readAddress = (): Address => {
  const query = new URLSearchParams(window.location.hash.split('?')[1] ?? '')
  const requested = query.get('kind')
  const kind = isKind(requested) ? requested : DEFAULT_KIND
  return { cluster: query.get('cluster') ?? undefined, namespace: query.get('namespace') ?? '', kind,
    item: (kind === 'pods' ? query.get('pod') : query.get('item')) ?? '', search: query.get('name') ?? '', status: query.get('status') ?? '' }
}
const writeAddress = (address: Address, push: boolean) => {
  const query = new URLSearchParams()
  if (address.cluster) query.set('cluster', address.cluster)
  if (address.namespace) query.set('namespace', address.namespace)
  if (address.kind !== DEFAULT_KIND) query.set('kind', address.kind)
  if (address.search) query.set('name', address.search)
  if (address.status) query.set('status', address.status)
  if (address.item) query.set(address.kind === 'pods' ? 'pod' : 'item', address.item)
  const base = window.location.hash.split('?')[0] || '#/addons/resource-explorer'
  const next = query.size ? `${base}?${query}` : base
  if (next === window.location.hash) return
  window.history[push ? 'pushState' : 'replaceState'](window.history.state, '', next)
}

// Why a kind shows no rows, in words that do not imply that nothing exists.
function KindState({ kind, status }: { kind: ResourceKindKey, status: string }) {
  const meta = kindMeta(kind)
  if (status === 'forbidden') return <StateMessage kind="unavailable">The OpenKubes Producer on this cluster is not allowed to list {meta.label}, so none are shown. Some may still exist.</StateMessage>
  if (status === 'withheld') return <StateMessage kind="denied">{kind === 'nodes'
    ? 'Hidden — you don\'t have access. Nodes are cluster-wide and are not shown to accounts limited to specific namespaces.'
    : `Hidden — you don't have access. Kubernetes does not allow you to list ${meta.label} in your namespaces.`}</StateMessage>
  return <StateMessage kind="unavailable">{meta.label} are not reported by this cluster: the API is unavailable or the OpenKubes Producer does not report this kind.</StateMessage>
}

// Arrow keys (and Home / End) move through the kinds and select the focused kind, like a list of tabs.
const moveKind = (event: KeyboardEvent<HTMLElement>, onKind: (kind: ResourceKindKey) => void) => {
  const buttons = [...event.currentTarget.querySelectorAll<HTMLButtonElement>('button[data-kind]')]
  const index = buttons.indexOf(event.target as HTMLButtonElement)
  if (index < 0) return
  const last = buttons.length - 1
  const next = event.key === 'Home' ? 0 : event.key === 'End' ? last
    : ['ArrowDown', 'ArrowRight'].includes(event.key) ? Math.min(index + 1, last)
      : ['ArrowUp', 'ArrowLeft'].includes(event.key) ? Math.max(index - 1, 0) : undefined
  if (next === undefined) return
  event.preventDefault()
  buttons[next].focus()
  onKind(buttons[next].dataset.kind as ResourceKindKey)
}

const KIND_NOTE: Record<string, string> = { forbidden: 'not reported', withheld: 'hidden', unavailable: 'not reported' }

function KindNavigation({ inventory, kind, onKind }: { inventory: ObservedResourceInventory, kind: ResourceKindKey, onKind: (kind: ResourceKindKey) => void }) {
  const groups = [...new Set(KINDS.map(item => item.group))]
  return <nav className="resource-kinds" aria-label="Resource kinds" onKeyDown={event => moveKind(event, onKind)}>
    {groups.map(group => <div key={group} className="resource-kind-group" role="group" aria-label={group}>
      <span className="resource-kind-group-label" aria-hidden="true">{group}</span>
      {KINDS.filter(item => item.group === group).map(item => {
        const value = entry(inventory, item.key)
        const note = value.status === 'observed' ? `${value.items.length}${value.truncated ? '+' : ''}` : KIND_NOTE[value.status] ?? value.status
        return <button key={item.key} type="button" data-kind={item.key} className={`resource-kind${kind === item.key ? ' active' : ''}`} aria-pressed={kind === item.key}
          tabIndex={kind === item.key ? 0 : -1} onClick={() => onKind(item.key)}>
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
  const scoped = all.filter(inNamespace)
  const statuses = [...new Set(scoped.map(item => statusOf(view.kind, item).label))].sort()
  const status = statuses.includes(view.status) ? view.status : ''
  const rows = scoped.filter(item => (!search || item.name.toLowerCase().includes(search)) && (!status || statusOf(view.kind, item).label === status))
  const selected = rows.find(item => item.uid === view.item)
  const columns = columnsFor(view.kind, meta.namespaced, inventory.observedAt, item => <button type="button" className="text-button"
    aria-expanded={view.item === item.uid} aria-haspopup="dialog" title={item.name} onClick={() => onOpen({ kind: view.kind, uid: item.uid, name: item.name })}>{item.name}</button>)
  const narrowed = [view.namespace && `namespace ${view.namespace}`, search && `"${view.search.trim()}"`, status && `status ${status}`].filter(Boolean).join(' and ')
  return <section className="resource-kind-view" aria-label={meta.label}>
    <div className="resource-kind-header">
      <h2>{meta.label}</h2>
      {value.status === 'observed' && all.length > 0 && <ScopeSelect label="Status" value={status} onChange={next => onView({ ...view, status: next, item: '' })}
        all={{ value: '', label: 'All statuses' }} options={statuses.map(item => ({ value: item, label: item }))}/>}
      {value.status === 'observed' && <span className="workload-count" aria-live="polite">{rows.length} of {all.length} {meta.label}</span>}
    </div>
    {value.status !== 'observed' ? <KindState kind={view.kind} status={value.status}/> : <>
      {value.truncated && <p className="data-warning" role="note">Only part of the {meta.label} list is shown: the cluster reached the listing limit, so some {meta.label} or some of their details (labels, containers, ports) are missing.</p>}
      {view.kind === 'nodes' && view.namespace && <p className="workload-scope-note" role="note">Nodes are cluster-wide: the namespace filter does not apply.</p>}
      {!all.length ? <StateMessage kind="empty">No {meta.label} found on {clusterName}{meta.namespaced ? ' in the namespaces you can access' : ''}.</StateMessage>
        : <DataTable label={`${meta.label} on ${clusterName}`} className="resource-table" rows={rows} rowKey={item => item.uid} columns={columns} empty={`No ${meta.label} match ${narrowed || 'this view'}.`}/>}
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
  // Only clusters in the snapshot can be selected. A cluster that leaves the scope selects nothing.
  const cluster: Cluster | undefined = data.clusters.find(item => item.id === effectiveId)
  const inventory = useResourceInventory(data, generation, cluster, onSessionEnded)
  const [stored, setStored] = useState<View & { clusterId?: string }>({ kind: initial.kind, namespace: initial.namespace, item: initial.item, search: initial.search, status: initial.status, clusterId: initial.cluster ?? effectiveId })
  // Filter and open item belong to the selected cluster and survive revalidation, which hides the rows meanwhile.
  const view: View = stored.clusterId === cluster?.id ? stored : { kind: stored.kind, namespace: '', item: '', search: '', status: '' }
  const setClusterId = (id: string) => {
    setClusterIdState(id)
    setStored({ kind: view.kind, namespace: '', item: '', search: '', status: '', clusterId: id })
    writeAddress({ cluster: id, kind: view.kind, namespace: '', item: '', search: '', status: '' }, false)
  }
  const setView = (next: View, push = false) => {
    writeAddress({ cluster: cluster?.id, ...next }, push)
    setStored({ ...next, clusterId: cluster?.id })
  }
  // Opening an item (from a row or a relationship) is a step Back returns from.
  const open = (link: Link) => {
    const namespace = view.namespace && link.namespace && link.namespace !== view.namespace ? '' : view.namespace
    const same = link.kind === view.kind
    setView({ kind: link.kind, item: link.uid, namespace, search: same ? view.search : '', status: same ? view.status : '' }, link.uid !== view.item || !same)
  }
  useEffect(() => {
    const restore = () => {
      const address = readAddress()
      setClusterIdState(address.cluster)
      setStored({ kind: address.kind, namespace: address.namespace, item: address.item, search: address.search, status: address.status,
        clusterId: address.cluster ?? data.overview?.workloadInventory?.clusterId ?? data.clusters[0]?.id })
    }
    window.addEventListener('popstate', restore)
    return () => window.removeEventListener('popstate', restore)
  }, [data])
  const name = cluster?.name ?? ''
  const live = inventory.live
  const state = !cluster ? <StateMessage kind="unavailable">The selected cluster is no longer available to this session. Select another cluster.</StateMessage>
    : inventory.stale ? <StateMessage kind="stale">The latest observation of {name} is out of date. Resources are hidden until a current observation arrives.</StateMessage>
      : inventory.loading ? <StateMessage kind="loading">Loading the resource inventory of {name}…</StateMessage>
        : inventory.denied ? <StateMessage kind="denied">Hidden — you don&apos;t have access to the resources of {name}.</StateMessage>
          : inventory.failed ? <StateMessage kind="unavailable">The resources of {name} could not be loaded. They are loaded again with the next refresh.</StateMessage>
            : live ? null
              : inventory.unavailable ? <StateMessage kind="unavailable">{name} does not report its resources right now (resource inventory unavailable).</StateMessage>
                : <StateMessage kind="empty">No resources of {name} are available to you.</StateMessage>
  const namespaces = live ? namespacesOf(live) : []
  const namespace = namespaces.includes(view.namespace) ? view.namespace : ''
  return <>
    <PageHeader eyebrow="Add-on" title="Resource Explorer"
      description="Browse the Kubernetes resources of one cluster: workloads, networking, storage, events, namespaces and nodes. Read-only."/>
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
        A read-only summary per resource kind. Secrets, ConfigMaps, specifications, annotations, environment variables and
        messages are never shown. Accounts limited to specific namespaces see only what Kubernetes allows them to list there.
        Filters only narrow this view.
      </p>
      {live && inventory.legacy && <p className="data-warning" role="note">
        This cluster&apos;s Producer reports the workload inventory only: Deployments, ReplicaSets, Pods and their Events. Other kinds appear once the Producer is updated.
      </p>}
      {state ?? (live && cluster && <div className="resource-explorer-layout">
        <KindNavigation inventory={live} kind={view.kind} onKind={kind => setView({ ...view, kind, item: '', search: '', status: '' })}/>
        <KindView key={`${cluster.id}:${view.kind}`} inventory={live} clusterName={name} view={{ ...view, namespace }} onView={setView} onOpen={open}/>
      </div>)}
    </section>
  </>
}
