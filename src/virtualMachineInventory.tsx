import { useState } from 'react'
import type { VirtualMachineInventory, VirtualMachineObservation } from '../bff/virtualMachineInventory.mjs'
import type { PlatformSnapshot } from './domain/contracts'
import { formatObservedAt } from './formatObservedAt'
import './workloadInventory.css'

const managementLabels = {
  OpenKubes: 'OpenKubes managed', CAPK: 'Cluster API (CAPK)', KubeVirt: 'Native KubeVirt', Unverified: 'Ownership unverified',
}

// Ownership filters use the management classification only, never names.
const OWNERSHIP_FILTERS = [
  { id: 'openkubes', label: 'OpenKubes VM', empty: 'No OpenKubes VMs in this inventory', matches: (vm: VirtualMachineObservation) => vm.management === 'OpenKubes' },
  { id: 'all', label: 'All Virtual Machines', empty: 'No virtual machines in this inventory', matches: () => true },
  { id: 'capk', label: 'CAPK', empty: 'No CAPK VMs in this inventory', matches: (vm: VirtualMachineObservation) => vm.management === 'CAPK' },
] as const
type OwnershipFilter = typeof OWNERSHIP_FILTERS[number]['id']

const vmCount = (count: number) => `${count} ${count === 1 ? 'virtual machine' : 'virtual machines'}`

function InventoryState({ title, description }: { title: string; description: string }) {
  return <section className="panel" role="status"><h2>{title}</h2><p>{description}</p></section>
}

/** Presents one cluster's VM inventory. Unavailable stays an explicit state; stale rows stay visible, marked stale. */
export function VirtualMachineInventoryView({ inventory, clusterName, stale: staleSource = false }: {
  inventory?: VirtualMachineInventory; clusterName?: string; stale?: boolean
}) {
  const [ownership, setOwnership] = useState<OwnershipFilter>('openkubes')
  const [namespace, setNamespace] = useState('')
  if (inventory?.status !== 'observed' || !clusterName) {
    return <InventoryState title="VM inventory unavailable"
      description={`Current virtual machine observations are unavailable${clusterName ? ` for ${clusterName}` : ' for this session'}.`}/>
  }
  const filter = OWNERSHIP_FILTERS.find(item => item.id === ownership) ?? OWNERSHIP_FILTERS[0]
  const owned = inventory.virtualMachines.filter(filter.matches)
  const namespaces = [...new Set(owned.map(vm => vm.namespace))].sort()
  const selected = namespaces.includes(namespace) ? namespace : ''
  const rows = owned.filter(vm => !selected || vm.namespace === selected)
  const total = inventory.virtualMachines.length
  const stale = staleSource || inventory.stale === true
  return <section className="panel workload-inventory-detail" aria-label="Virtual Machine inventory">
    <div className="workload-toolbar">
      <div className="cluster-filters" role="group" aria-label="VM ownership">
        {OWNERSHIP_FILTERS.map(item => <button key={item.id} type="button" className={`filter-chip${item.id === filter.id ? ' active' : ''}`}
          aria-pressed={item.id === filter.id} onClick={() => setOwnership(item.id)}>
          {item.label} · {inventory.virtualMachines.filter(item.matches).length}
        </button>)}
      </div>
      <label className="workload-filter"><span>Namespace</span>
        <select value={selected} onChange={(event) => setNamespace(event.target.value)}>
          <option value="">All observed namespaces</option>
          {namespaces.map(name => <option key={name}>{name}</option>)}
        </select>
      </label>
      <span className="workload-count" aria-live="polite">{rows.length} {rows.length === 1 ? 'VM' : 'VMs'}</span>
      <span>Cluster {clusterName} · {stale ? 'Last observed' : 'Observed'} {formatObservedAt(inventory.observedAt)}</span>
    </div>
    {stale && <p className="data-warning" role="alert">
      VM inventory is stale. These rows are the last observation from {formatObservedAt(inventory.observedAt)} and may no longer be current.
    </p>}
    {inventory.truncated && <p className="data-warning" role="note">
      Showing the first {total} virtual machines; the inventory is truncated.
    </p>}
    {total === 0 ? <p>No virtual machines were observed in the configured namespaces.</p>
      : !rows.length ? <p>{filter.empty}{selected ? ` in namespace ${selected}` : ''} · {vmCount(total)} in total.</p> :
      <div className="workload-detail-table" role="region" tabIndex={0} aria-label="Virtual machines">
        <table>
          <thead><tr><th>VM</th><th>Namespace</th><th>Status</th><th>CPU</th><th>Memory</th><th>Operating system</th><th>Storage</th><th>IP addresses</th></tr></thead>
          <tbody>{rows.map(vm => <tr key={`${vm.namespace}/${vm.name}`}>
            <th scope="row">{vm.name}<br/><span>{managementLabels[vm.management]}</span></th>
            <td>{vm.namespace}</td>
            <td>{vm.status}{vm.conditions.length > 0 && <details>
              <summary>Conditions<span className="sr-only"> for {vm.name}</span></summary>
              <ul>{vm.conditions.map(condition => <li key={condition.type}>{condition.type} · {condition.status}</li>)}</ul>
            </details>}</td>
            <td>{vm.vcpu === null ? 'Unknown' : `${vm.vcpu} vCPU`}</td>
            <td>{vm.memory ?? 'Unknown'}</td>
            <td>{vm.operatingSystem ?? 'Unknown'}</td>
            <td>{vm.storage.length === 0 ? '—' : <ul>{vm.storage.map(disk => <li key={disk.claim}>
              {disk.claim}<br/><span>{disk.size ?? 'Unknown size'} · {disk.storageClass ?? 'Unknown class'}</span>
            </li>)}</ul>}</td>
            <td>{vm.ipAddresses.length === 0 ? '—' : <ul>{vm.ipAddresses.map(ip => <li key={ip}>{ip}</li>)}</ul>}</td>
          </tr>)}</tbody>
        </table>
      </div>}
  </section>
}

/** The global page: the primary source's VM inventory for its own cluster. */
export function PrimaryVirtualMachineInventory({ data }: { data: PlatformSnapshot }) {
  const inventory = data.overview?.virtualMachineInventory
  const hosting = data.clusters.find(cluster => cluster.id === inventory?.clusterId)
  return <VirtualMachineInventoryView inventory={hosting ? inventory : undefined} clusterName={hosting?.name}
    stale={data.freshness === 'Stale'}/>
}
