import { useState } from 'react'
import type { VirtualMachineInventory, VirtualMachineObservation } from '../bff/virtualMachineInventory.mjs'
import { formatObservedAt } from './formatObservedAt'
import './workloadInventory.css'

const managementLabels: Record<string, string> = {
  OpenKubes: 'OpenKubes managed', CAPK: 'Cluster API (CAPK)', KubeVirt: 'Native KubeVirt', Unverified: 'Ownership unverified',
}

// Ownership filters use the management classification only, never names.
const OWNERSHIP_FILTERS = [
  { id: 'openkubes', label: 'OpenKubes VM', empty: 'No OpenKubes VMs in this inventory', matches: (vm: VirtualMachineObservation) => vm.management === 'OpenKubes' },
  { id: 'all', label: 'All Virtual Machines', empty: 'No virtual machines in this inventory', matches: () => true },
  { id: 'capk', label: 'CAPK', empty: 'No CAPK VMs in this inventory', matches: (vm: VirtualMachineObservation) => vm.management === 'CAPK' },
] as const
type OwnershipFilter = typeof OWNERSHIP_FILTERS[number]['id']

/** One cluster's VM inventory as the Console BFF returned it for this session. */
export type VirtualMachineSource = { clusterId: string; clusterName: string; inventory: VirtualMachineInventory; stale?: boolean }
type ObservedSource = VirtualMachineSource & { inventory: Extract<VirtualMachineInventory, { status: 'observed' }> }

const vmCount = (count: number) => `${count} ${count === 1 ? 'virtual machine' : 'virtual machines'}`
const observed = (source: VirtualMachineSource): source is ObservedSource => source.inventory.status === 'observed'
const isStale = (source: ObservedSource) => source.stale === true || source.inventory.stale === true

function InventoryState({ title, description }: { title: string; description: string }) {
  return <section className="panel" role="status"><h2>{title}</h2><p>{description}</p></section>
}

/** A long identifier: wraps anywhere and keeps the full value available on hover. */
function Identifier({ value }: { value: string }) {
  return <span className="vm-identifier" title={value}>{value}</span>
}

/**
 * Presents the VM inventories of one or more clusters. Each cluster keeps its own state: unavailable stays explicit,
 * stale rows stay visible and marked, truncation is reported, and a failure of one cluster never hides another.
 */
export function VirtualMachineInventoryView({ sources, showClusters = sources.length > 1, notReported = [], denied = [], pending = false }: {
  sources: VirtualMachineSource[]; showClusters?: boolean
  /** Clusters that report no VM inventory (not configured or KubeVirt not installed). */
  notReported?: string[]
  /** Clusters whose VM inventory this session may not read. */
  denied?: string[]
  pending?: boolean
}) {
  const [ownership, setOwnership] = useState<OwnershipFilter>('openkubes')
  const [clusterId, setClusterId] = useState('')
  const [namespace, setNamespace] = useState('')
  const available = sources.filter(observed)
  const unavailable = sources.filter(source => !observed(source))
  const unavailableNames = unavailable.map(source => source.clusterName)
  if (!available.length) {
    if (pending) return <InventoryState title="Reading VM inventory" description="Reading the virtual machine inventory of the clusters visible to you."/>
    if (unavailableNames.length) {
      return <InventoryState title="VM inventory unavailable"
        description={`Current virtual machine observations are unavailable for ${unavailableNames.join(', ')}.${coverageNote(notReported, denied)}`}/>
    }
    if (denied.length) {
      return <InventoryState title="VM inventory access denied"
        description={`You are not authorized to read the virtual machine inventory of ${denied.join(', ')}.${coverageNote(notReported, [])}`}/>
    }
    return <InventoryState title="No VM inventory reported"
      description={notReported.length
        ? `None of the clusters visible to you reports a virtual machine inventory (${notReported.join(', ')}). VM observation is not configured on their Producers, or KubeVirt is not installed.`
        : 'No clusters are visible to you.'}/>
  }
  const selectedCluster = available.some(source => source.clusterId === clusterId) ? clusterId : ''
  const inScope = available.filter(source => !selectedCluster || source.clusterId === selectedCluster)
  const all = inScope.flatMap(source => source.inventory.virtualMachines.map(vm => ({ vm, source })))
  const filter = OWNERSHIP_FILTERS.find(item => item.id === ownership) ?? OWNERSHIP_FILTERS[0]
  const owned = all.filter(row => filter.matches(row.vm))
  const namespaces = [...new Set(owned.map(row => row.vm.namespace))].sort()
  const selectedNamespace = namespaces.includes(namespace) ? namespace : ''
  const rows = owned.filter(row => !selectedNamespace || row.vm.namespace === selectedNamespace)
  const single = !showClusters && available.length === 1 ? available[0] : undefined
  return <section className="panel workload-inventory-detail" aria-label="Virtual Machine inventory">
    <div className="workload-toolbar">
      <div className="cluster-filters" role="group" aria-label="VM ownership">
        {OWNERSHIP_FILTERS.map(item => <button key={item.id} type="button" className={`filter-chip${item.id === filter.id ? ' active' : ''}`}
          aria-pressed={item.id === filter.id} onClick={() => setOwnership(item.id)}>
          {item.label} · {all.filter(row => item.matches(row.vm)).length}
        </button>)}
      </div>
      {showClusters && <label className="workload-filter"><span>Infrastructure cluster</span>
        <select value={selectedCluster} onChange={(event) => setClusterId(event.target.value)}>
          <option value="">All clusters</option>
          {available.map(source => <option key={source.clusterId} value={source.clusterId}>{source.clusterName}</option>)}
        </select>
      </label>}
      <label className="workload-filter"><span>Namespace</span>
        <select value={selectedNamespace} onChange={(event) => setNamespace(event.target.value)}>
          <option value="">All observed namespaces</option>
          {namespaces.map(name => <option key={name}>{name}</option>)}
        </select>
      </label>
      <span className="workload-count" aria-live="polite">{rows.length} {rows.length === 1 ? 'VM' : 'VMs'}</span>
      {single && <span>Cluster {single.clusterName} · {isStale(single) ? 'Last observed' : 'Observed'} {formatObservedAt(single.inventory.observedAt)}</span>}
    </div>
    {inScope.map(source => <SourceNotices key={source.clusterId} source={source} named={!single}/>)}
    {!selectedCluster && unavailable.map(source => <p key={source.clusterId} className="data-warning" role="alert">
      VM inventory unavailable for {source.clusterName}. Its virtual machines are not included.
    </p>)}
    {!selectedCluster && denied.length > 0 && <p className="data-warning" role="note">
      VM inventory access denied for {denied.join(', ')}. Their virtual machines are not included.
    </p>}
    {!selectedCluster && notReported.length > 0 && <p role="note">
      No VM inventory reported by {notReported.join(', ')} (not configured or KubeVirt not installed).
    </p>}
    {all.length === 0 ? <p>No virtual machines were observed in the configured namespaces.</p>
      : !rows.length ? <p>{filter.empty}{selectedNamespace ? ` in namespace ${selectedNamespace}` : ''} · {vmCount(all.length)} in total.</p> :
      <div className="workload-detail-table vm-table" role="region" tabIndex={0} aria-label="Virtual machines">
        <table>
          <thead><tr><th>VM</th>{showClusters && <th>Cluster</th>}<th>Namespace</th><th>Status</th><th>CPU</th><th>Memory</th><th>Operating system</th><th>Storage</th><th>IP addresses</th></tr></thead>
          <tbody>{rows.map(({ vm, source }) => <tr key={`${source.clusterId}/${vm.namespace}/${vm.name}`}>
            <th scope="row"><Identifier value={vm.name}/><span className="vm-detail">{managementLabels[vm.management] ?? managementLabels.Unverified}</span></th>
            {showClusters && <td>{source.clusterName}{isStale(source) && <span className="vm-detail">Last observed</span>}</td>}
            <td><Identifier value={vm.namespace}/></td>
            <td>{vm.status}{vm.conditions.length > 0 && <details>
              <summary>Conditions<span className="sr-only"> for {vm.name}</span></summary>
              <ul>{vm.conditions.map(condition => <li key={condition.type}>{condition.type} · {condition.status}</li>)}</ul>
            </details>}</td>
            <td className="vm-number">{vm.vcpu === null ? 'Unknown' : `${vm.vcpu} vCPU`}</td>
            <td className="vm-number">{vm.memory ?? 'Unknown'}</td>
            <td>{vm.operatingSystem ?? 'Unknown'}</td>
            <td>{vm.storage.length === 0 ? '—' : <ul className="vm-list">{vm.storage.map(disk => <li key={disk.claim}>
              <Identifier value={disk.claim}/><span className="vm-detail">{disk.size ?? 'Unknown size'} · {disk.storageClass ?? 'Unknown class'}</span>
            </li>)}</ul>}</td>
            <td>{vm.ipAddresses.length === 0 ? '—' : <ul className="vm-list">{vm.ipAddresses.map(ip => <li key={ip}><Identifier value={ip}/></li>)}</ul>}</td>
          </tr>)}</tbody>
        </table>
      </div>}
  </section>
}

const coverageNote = (notReported: string[], denied: string[]) =>
  `${denied.length ? ` Access denied for ${denied.join(', ')}.` : ''}${notReported.length ? ` No VM inventory reported by ${notReported.join(', ')}.` : ''}`

function SourceNotices({ source, named }: { source: ObservedSource; named: boolean }) {
  const prefix = named ? `${source.clusterName}: ` : ''
  return <>
    {isStale(source) && <p className="data-warning" role="alert">
      {prefix}VM inventory is stale. These rows are the last observation from {formatObservedAt(source.inventory.observedAt)} and may no longer be current.
    </p>}
    {source.inventory.truncated && <p className="data-warning" role="note">
      {prefix}Showing the first {source.inventory.virtualMachines.length} virtual machines; the inventory is truncated.
    </p>}
  </>
}
