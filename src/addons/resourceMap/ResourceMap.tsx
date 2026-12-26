import { useEffect, useMemo, useState } from 'react'
import { PageHeader } from '../../ui/PageHeader'
import type { AddOnPageProps } from '../contract'
import { kindMeta, type ObservedResourceInventory } from '../resourceExplorer/model'
import { explorerHref } from '../shared/explorerHref'
import { NOT_RELEASED } from '../shared/figures'
import { readQuery, writeQuery } from '../shared/query'
import { ScopeBar } from '../shared/ScopeBar'
import { useInventoryScope } from '../shared/useInventoryScope'
import { MapCanvas } from './MapCanvas'
import { buildGraph, CATEGORIES, filterGraph, isIssue, related, RELATIONS, type Category } from './model'
import './resourceMap.css'

type Address = { cluster?: string, namespace: string }
const readAddress = (): Address => { const query = readQuery(); return { cluster: query.get('cluster') ?? undefined, namespace: query.get('namespace') ?? '' } }
const ALL = new Set<Category>(CATEGORIES.map(item => item.key))
const HEALTH = [{ tone: 'ready', label: 'Healthy' }, { tone: 'pending', label: 'Progressing or pending' }, { tone: 'failed', label: 'Failed' }, { tone: 'unknown', label: 'Unknown' }]

// The reader's selections on the map. Kept by the page, not the map, so a stale observation that briefly withholds the
// map does not reset them; a new cluster or namespace starts from the defaults.
type MapFilters = { categories: ReadonlySet<Category>, search: string, issuesOnly: boolean, selected?: string }
const DEFAULT_FILTERS: MapFilters = { categories: ALL, search: '', issuesOnly: false }

function Topology({ inventory, clusterId, clusterName, namespace, filters, onFilters }: { inventory: ObservedResourceInventory, clusterId: string,
  clusterName: string, namespace: string, filters: MapFilters, onFilters: (value: MapFilters) => void }) {
  const graph = useMemo(() => buildGraph(inventory, namespace), [inventory, namespace])
  const { categories, search, issuesOnly, selected } = filters
  const setSearch = (value: string) => onFilters({ ...filters, search: value })
  const setIssuesOnly = (value: boolean) => onFilters({ ...filters, issuesOnly: value })
  const setSelected = (value?: string) => onFilters({ ...filters, selected: value })
  const visible = useMemo(() => filterGraph(graph, { categories, search, issuesOnly }), [graph, categories, search, issuesOnly])
  const selection = visible.nodes.find(node => node.id === selected)
  const issues = graph.nodes.filter(isIssue).length
  const toggle = (key: Category) => {
    const next = new Set(categories)
    if (!next.delete(key)) next.add(key)
    onFilters({ ...filters, categories: next })
  }
  const count = (key: Category) => graph.nodes.filter(node => node.category === key).length
  return <>
    <p className="addon-explainer" role="note"><strong>Declared relationships, not traffic.</strong> Every connector comes from a field of a
      Kubernetes object: an owner reference, a Service label selector, a StatefulSet's governing Service, the Node a Pod is scheduled on, an Ingress backend, or a claim's volume and storage class. The map
      does not show which connections actually happen on the network.</p>
    {graph.missing.length > 0 && <p className="data-warning" role="note">Not on this map: {graph.missing.map(item =>
      `${kindMeta(item.kind).label} (${(NOT_RELEASED[item.status] ?? item.status).toLowerCase()})`).join(', ')}. Relationships to them are not drawn.</p>}
    {graph.truncated && <p className="data-warning" role="note">The inventory reached its bound for some kinds: items, and their relationships, may be missing.</p>}
    <div className="map-filters" role="group" aria-label="Map filters">
      <div className="map-chips" role="group" aria-label="Resource types">
        {CATEGORIES.map(item => <button key={item.key} type="button" className="map-chip" aria-pressed={categories.has(item.key)} onClick={() => toggle(item.key)}>
          {item.label} <span className="map-chip-count">{count(item.key)}</span></button>)}
      </div>
      <label className="map-search"><span className="sr-only">Find by name</span>
        <input type="search" placeholder="Find by name" value={search} onChange={event => setSearch(event.target.value)}/></label>
      <label className="map-issues"><input type="checkbox" checked={issuesOnly} onChange={event => setIssuesOnly(event.target.checked)}/> Issues only
        <span className={`status ${issues ? 'status-pending' : 'status-unknown'}`}>{issues}</span></label>
      <small className="addon-observed" aria-live="polite">{visible.nodes.length} of {graph.nodes.length} resources</small>
    </div>
    <div className="map-layout">
      {visible.nodes.length ? <MapCanvas graph={visible} selected={selection?.id} onSelect={setSelected} label={`Resource map of ${clusterName}`}
        reserve={selection && window.matchMedia?.('(min-width: 901px)').matches ? 324 : 0}/>
        : <p className="map-empty">{graph.nodes.length ? 'No resource matches the filters.' : `No resources of ${clusterName} are available to you${namespace ? ` in ${namespace}` : ''}.`}</p>}
      {selection && <aside className="map-inspector addon-section" aria-labelledby="map-inspector-title">
        <header>
          <span className="addon-kind">{selection.kubernetesKind}{selection.namespace ? ` · ${selection.namespace}` : ''}</span>
          <button type="button" className="icon-button" aria-label="Close details" onClick={() => setSelected(undefined)}>×</button>
        </header>
        <h2 id="map-inspector-title">{selection.name}</h2>
        <span className={`status status-${selection.status.tone}`}>{selection.status.label}</span>
        <a className="map-open" href={explorerHref(clusterId, selection.link)}>Open in Resource Explorer</a>
        <h3 className="addon-subheading">Declared relationships</h3>
        {related(visible, selection.id).length ? <ul className="map-related">
          {related(visible, selection.id).map(({ label, node }) => <li key={`${label}-${node.id}`}>
            <span className="addon-muted">{label}</span>
            <button type="button" className="text-button" onClick={() => setSelected(node.id)}>{node.kubernetesKind} {node.name}</button>
            <span className={`map-dot map-tone-${node.status.tone}`} title={node.status.label} aria-label={node.status.label}/>
          </li>)}
        </ul> : <p className="addon-muted">None among the resources shown.</p>}
      </aside>}
    </div>
    <div className="map-legend" aria-label="Legend">
      <ul aria-label="Relationships">{RELATIONS.map(item => <li key={item.key}><svg width="28" height="10" aria-hidden="true">
        <line x1="1" y1="5" x2="27" y2="5" className={`map-edge map-edge-${item.key}`}/></svg>{item.label}</li>)}</ul>
      <ul aria-label="Health">{HEALTH.map(item => <li key={item.tone}><span className={`map-dot map-tone-${item.tone}`} aria-hidden="true"/>{item.label}</li>)}</ul>
    </div>
  </>
}

export default function ResourceMap({ data, generation, onSessionEnded }: AddOnPageProps) {
  const [address, setAddressState] = useState(readAddress)
  const setAddress = (next: Address) => { setAddressState(next); writeQuery('#/addons/resource-map', { cluster: next.cluster, namespace: next.namespace }) }
  useEffect(() => {
    const restore = () => setAddressState(readAddress())
    window.addEventListener('popstate', restore)
    return () => window.removeEventListener('popstate', restore)
  }, [])
  const scope = useInventoryScope(data, generation, onSessionEnded, address)
  const { cluster, live, name, namespace, state } = scope
  const [filters, setFilters] = useState<{ scope: string, value: MapFilters }>()
  const filterScope = `${cluster?.id}/${namespace}`
  return <>
    <PageHeader eyebrow="Add-on" title="Resource Map"
      description="An interactive, read-only map of one cluster: how Services, workloads, Pods, Nodes and storage are declared to relate, with their health."/>
    <section className="workload-inventory resource-map" aria-label="Resource Map">
      <ScopeBar data={data} scope={scope} onCluster={value => setAddress({ cluster: value, namespace: '' })} onNamespace={value => setAddress({ ...address, namespace: value })}>
        The map shows only resources the Console server released to this session, and only relationships between them: a hidden resource is never drawn
        or named. Nodes are cluster-scoped and stay on the map when a namespace is selected.
      </ScopeBar>
      {state ?? (live && cluster && <Topology key={filterScope} inventory={live} clusterId={cluster.id} clusterName={name} namespace={namespace}
        filters={filters?.scope === filterScope ? filters.value : DEFAULT_FILTERS} onFilters={value => setFilters({ scope: filterScope, value })}/>)}
    </section>
  </>
}
