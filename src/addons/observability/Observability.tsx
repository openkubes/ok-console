import { useEffect, useMemo, useState } from 'react'
import { Tabs } from '../../ui/Tabs'
import type { AddOnPageProps } from '../contract'
import { readQuery, writeQuery } from '../shared/query'
import { ScopeBar } from '../shared/ScopeBar'
import { useInventoryScope } from '../shared/useInventoryScope'
import { EventsTab } from './EventsTab'
import { MetricsTab, NoMetricsSource } from './metrics/MetricsTab'
import { syntheticMetricsSource } from './metrics/synthetic'
import { OverviewTab } from './OverviewTab'
import './observability.css'

const TABS = ['Overview', 'Events', 'Metrics'] as const
type Tab = typeof TABS[number]
type Address = { cluster?: string, namespace: string, tab: Tab }

// Scope and tab live in the address after the add-on id, so a view survives a reload and can be shared.
const readAddress = (): Address => {
  const query = readQuery()
  return { cluster: query.get('cluster') ?? undefined, namespace: query.get('namespace') ?? '', tab: TABS.find(item => item.toLowerCase() === query.get('tab')) ?? 'Overview' }
}
const writeAddress = ({ cluster, namespace, tab }: Address) =>
  writeQuery('#/addons/observability', { cluster, namespace, tab: tab === 'Overview' ? undefined : tab.toLowerCase() })

export default function Observability({ data, generation, onSessionEnded }: AddOnPageProps) {
  const [address, setAddressState] = useState(readAddress)
  const setAddress = (next: Address) => { setAddressState(next); writeAddress(next) }
  useEffect(() => {
    const restore = () => setAddressState(readAddress())
    window.addEventListener('popstate', restore)
    return () => window.removeEventListener('popstate', restore)
  }, [])
  const scope = useInventoryScope(data, generation, onSessionEnded, address)
  const { cluster, inventory, live, name, namespace, state } = scope
  // Synthetic metrics exist only in fixture mode. Against the Console server no metrics source is connected yet.
  const metrics = useMemo(() => inventory.sample && live ? syntheticMetricsSource(live) : undefined, [inventory.sample, live])
  return <>
    <header className="page-title"><div><span className="eyebrow">Add-on</span><h1>Observability</h1>
      <p>Read-only health of one cluster: node, Pod and workload status, Kubernetes events and declared node resources.</p></div></header>
    <section className="workload-inventory observability" aria-label="Observability">
      <ScopeBar data={data} scope={scope} onCluster={value => setAddress({ ...address, cluster: value, namespace: '' })}
        onNamespace={value => setAddress({ ...address, namespace: value })}>
        Every figure counts only what the Console server released to this session. Sessions limited to assigned namespaces see only what
        Kubernetes allows them to list there. The namespace filter only narrows this view.
      </ScopeBar>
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
