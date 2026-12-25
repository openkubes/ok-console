import { useState } from 'react'
import type { VirtualMachineInventory, VirtualMachineObservation } from '../bff/virtualMachineInventory.mjs'
import { formatObservedAt } from './formatObservedAt'
import './workloadInventory.css'
import { ScopeSelect } from './ui/ScopeSelect'
import { DataTable, type Column } from './ui/DataTable'
import { StateMessage, type StateKind } from './ui/StateMessage'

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
type VmRow = { vm: VirtualMachineObservation, source: ObservedSource }

const vmCount = (count: number) => `${count} ${count === 1 ? 'virtual machine' : 'virtual machines'}`
const observed = (source: VirtualMachineSource): source is ObservedSource => source.inventory.status === 'observed'
const isStale = (source: ObservedSource) => source.stale === true || source.inventory.stale === true

function InventoryState({ title, description, kind = 'empty' }: { title: string; description: string; kind?: StateKind }) {
  return <StateMessage kind={kind} title={title}>{description}</StateMessage>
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
    if (pending) return <InventoryState kind="loading" title="Reading VM inventory" description="Reading the virtual machine inventory of the clusters visible to you."/>
    if (unavailableNames.length) {
      return <InventoryState kind="unavailable" title="VM inventory unavailable"
        description={`Current virtual machine observations are unavailable for ${unavailableNames.join(', ')}.${coverageNote(notReported, denied)}`}/>
    }
    if (denied.length) {
      return <InventoryState kind="denied" title="VM inventory access denied"
        description={`You are not authorized to read the virtual machine inventory of ${denied.join(', ')}.${coverageNote(notReported, [])}`}/>
    }
    return <InventoryState title="No VM inventory reported"
      description={notReported.length
        ? `None of the clusters visible to you reports a virtual machine inventory (${notReported.join(', ')}). Either VM observation is not set up on these clusters, or KubeVirt is not installed.`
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
      {showClusters && <ScopeSelect label="Infrastructure cluster" value={selectedCluster} onChange={setClusterId}
        all={{ value: '', label: 'All clusters' }} options={available.map(source => ({ value: source.clusterId, label: source.clusterName }))}/>}
      <ScopeSelect label="Namespace" value={selectedNamespace} onChange={setNamespace}
        all={{ value: '', label: 'All observed namespaces' }} options={namespaces.map(name => ({ value: name, label: name }))}/>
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
      <DataTable label="Virtual machines" className="workload-detail-table vm-table" rows={rows} rowKey={({ vm, source }) => `${source.clusterId}/${vm.namespace}/${vm.name}`}
        columns={([
          { id: 'vm', header: 'VM', rowHeader: true, sortValue: ({ vm }) => vm.name,
            cell: ({ vm }) => <><Identifier value={vm.name}/><span className="vm-detail">{managementLabels[vm.management] ?? managementLabels.Unverified}</span></> },
          ...(showClusters ? [{ id: 'cluster', header: 'Cluster', sortValue: ({ source }: VmRow) => source.clusterName,
            cell: ({ source }: VmRow) => <>{source.clusterName}{isStale(source) && <span className="vm-detail">Last observed</span>}</> }] : []),
          { id: 'namespace', header: 'Namespace', sortValue: ({ vm }) => vm.namespace, cell: ({ vm }) => <Identifier value={vm.namespace}/> },
          { id: 'status', header: 'Status', sortValue: ({ vm }) => vm.status, cell: ({ vm }) => <>{vm.status}{vm.conditions.length > 0 && <details>
            <summary>Conditions<span className="sr-only"> for {vm.name}</span></summary>
            <ul>{vm.conditions.map(condition => <li key={condition.type}>{condition.type} · {condition.status}</li>)}</ul>
          </details>}</> },
          { id: 'cpu', header: 'CPU', numeric: true, sortValue: ({ vm }) => vm.vcpu ?? -1, cell: ({ vm }) => vm.vcpu === null ? 'Unknown' : `${vm.vcpu} vCPU` },
          { id: 'memory', header: 'Memory', numeric: true, cell: ({ vm }) => vm.memory ?? 'Unknown' },
          { id: 'os', header: 'Operating system', secondary: true, sortValue: ({ vm }) => vm.operatingSystem ?? '', cell: ({ vm }) => vm.operatingSystem ?? 'Unknown' },
          { id: 'storage', header: 'Storage', secondary: true, cell: ({ vm }) => vm.storage.length === 0 ? '—' : <ul className="vm-list">{vm.storage.map(disk => <li key={disk.claim}>
            <Identifier value={disk.claim}/><span className="vm-detail">{disk.size ?? 'Unknown size'} · {disk.storageClass ?? 'Unknown class'}</span>
          </li>)}</ul> },
          { id: 'ip', header: 'IP addresses', secondary: true, cell: ({ vm }) => vm.ipAddresses.length === 0 ? '—' : <ul className="vm-list">{vm.ipAddresses.map(ip => <li key={ip}><Identifier value={ip}/></li>)}</ul> },
        ] as Column<VmRow>[])}/>}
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
