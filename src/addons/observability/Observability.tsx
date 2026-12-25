import { useEffect, useMemo, useState } from 'react'
import type { Cluster } from '../../domain/contracts'
import { formatObservedAt } from '../../formatObservedAt'
import { ScopeSelect } from '../../ui/ScopeSelect'
import { StateMessage } from '../../ui/StateMessage'
import { Tabs } from '../../ui/Tabs'
import type { AddOnPageProps } from '../contract'
import { namespacesOf } from '../resourceExplorer/model'
import { useResourceInventory } from '../resourceExplorer/useResourceInventory'
import { EventsTab } from './EventsTab'
import { MetricsTab, NoMetricsSource } from './metrics/MetricsTab'
import { syntheticMetricsSource } from './metrics/synthetic'
import { OverviewTab } from './OverviewTab'
import '../../workloadInventory.css'
import './observability.css'

const TABS = ['Overview', 'Events', 'Metrics'] as const
type Tab = typeof TABS[number]
type Address = { cluster?: string, namespace: string, tab: Tab }

// Scope and tab live in the address after the add-on id, so a view survives a reload and can be shared. They are only
// selections: a cluster must be in the released snapshot and a namespace in the released inventory.
const readAddress = (): Address => {
  const query = new URLSearchParams(window.location.hash.split('?')[1] ?? '')
  const tab = TABS.find(item => item.toLowerCase() === query.get('tab')) ?? 'Overview'
  return { cluster: query.get('cluster') ?? undefined, namespace: query.get('namespace') ?? '', tab }
}
const writeAddress = (address: Address) => {
  const query = new URLSearchParams()
  if (address.cluster) query.set('cluster', address.cluster)
  if (address.namespace) query.set('namespace', address.namespace)
  if (address.tab !== 'Overview') query.set('tab', address.tab.toLowerCase())
  const base = window.location.hash.split('?')[0] || '#/addons/observability'
  const next = query.size ? `${base}?${query}` : base
  if (next !== window.location.hash) window.history.replaceState(window.history.state, '', next)
}

export default function Observability({ data, generation, onSessionEnded }: AddOnPageProps) {
  const [address, setAddressState] = useState(readAddress)
  const setAddress = (next: Address) => { setAddressState(next); writeAddress(next) }
  useEffect(() => {
    const restore = () => setAddressState(readAddress())
    window.addEventListener('popstate', restore)
    return () => window.removeEventListener('popstate', restore)
  }, [])
  const effectiveId = address.cluster ?? data.overview?.workloadInventory?.clusterId ?? data.clusters[0]?.id
  // Only clusters in the released snapshot can be selected. A cluster that leaves the scope selects nothing.
  const cluster: Cluster | undefined = data.clusters.find(item => item.id === effectiveId)
  const inventory = useResourceInventory(data, generation, cluster, onSessionEnded)
  const live = inventory.live
  // Synthetic metrics exist only in fixture mode. Against the Console server no metrics source is connected yet.
  const metrics = useMemo(() => inventory.sample && live ? syntheticMetricsSource(live) : undefined, [inventory.sample, live])
  const name = cluster?.name ?? ''
  const namespaces = live ? namespacesOf(live) : []
  const namespace = namespaces.includes(address.namespace) ? address.namespace : ''
  const state = !cluster ? <StateMessage kind="unavailable">The selected cluster is no longer available to this session. Select another cluster.</StateMessage>
    : inventory.stale ? <StateMessage kind="stale">The observation of {name} is not current. Figures are withheld until a current observation is available.</StateMessage>
      : inventory.loading ? <StateMessage kind="loading">Loading the resource inventory of {name}…</StateMessage>
        : inventory.denied ? <StateMessage kind="denied">This session is not permitted to read the resource inventory of {name}.</StateMessage>
          : inventory.failed ? <StateMessage kind="unavailable">The resource inventory of {name} could not be read. It is read again with the next refresh.</StateMessage>
            : live ? null
              : inventory.unavailable ? <StateMessage kind="unavailable">{name} reports its resource inventory as unavailable.</StateMessage>
                : <StateMessage kind="empty">No resource inventory is released for {name} to this session.</StateMessage>
  return <>
    <header className="page-title"><div><span className="eyebrow">Add-on</span><h1>Observability</h1>
      <p>Read-only health of one cluster: node, Pod and workload status, Kubernetes events and declared node resources.</p></div></header>
    <section className="workload-inventory observability" aria-label="Observability">
      <div className="workload-filters" role="group" aria-label="Scope">
        <ScopeSelect label="Cluster" value={cluster ? effectiveId ?? '' : ''} placeholder="Select a cluster"
          onChange={value => setAddress({ ...address, cluster: value, namespace: '' })}
          options={data.clusters.map(item => ({ value: item.id, label: item.name }))}/>
        {live && <ScopeSelect label="Namespace" value={namespace} onChange={value => setAddress({ ...address, namespace: value })}
          all={{ value: '', label: 'All namespaces' }} options={namespaces.map(item => ({ value: item, label: item }))}/>}
        {live && <small className="observability-observed">{inventory.sample ? 'Sample data · ' : ''}Observed {formatObservedAt(live.observedAt)}</small>}
      </div>
      <p className="workload-scope-note" role="note">
        {inventory.sample ? 'Fixture mode: illustrative sample data, not an observation of a real cluster. ' : ''}
        Every figure counts only what the Console server released to this session. Sessions limited to assigned namespaces see only what
        Kubernetes allows them to list there. The namespace filter only narrows this view.
      </p>
      {live && inventory.legacy && <p className="data-warning" role="note">
        This cluster's Producer reports the workload inventory only: Deployments, ReplicaSets, Pods and their Events. Other figures appear once the Producer is updated.
      </p>}
      <Tabs id="observability" label="Observability views" tabs={TABS} value={address.tab} onChange={tab => setAddress({ ...address, tab })}>
        {address.tab === 'Metrics' && !inventory.sample ? <NoMetricsSource/>
          : state ?? (live && cluster && (address.tab === 'Metrics' ? metrics && <MetricsTab key={cluster.id} source={metrics} inventory={live}
            clusterId={cluster.id} clusterName={name} namespace={namespace} generation={generation} onSessionEnded={onSessionEnded}/>
            : address.tab === 'Events'
            ? <EventsTab key={`${cluster.id}:${namespace}`} inventory={live} clusterId={cluster.id} clusterName={name} namespace={namespace}/>
            : <OverviewTab inventory={live} clusterId={cluster.id} clusterName={name} namespace={namespace}/>))}
      </Tabs>
    </section>
  </>
}
