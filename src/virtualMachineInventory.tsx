import { useState } from 'react'
import type { PlatformSnapshot } from './domain/contracts'
import { formatObservedAt } from './formatObservedAt'
import './workloadInventory.css'

const managementLabels = { OpenKubes: 'OpenKubes managed', KubeVirt: 'Native KubeVirt', Unverified: 'Ownership unverified' }

export function VirtualMachineInventoryView({ data }: { data: PlatformSnapshot }) {
  const [namespace, setNamespace] = useState('')
  const inventory = data.overview?.virtualMachineInventory
  const hosting = data.clusters.find(cluster => cluster.id === inventory?.clusterId)
  if (inventory?.status !== 'observed' || !hosting || data.freshness === 'Stale') {
    return <section className="panel" role="status"><h2>VM inventory unavailable</h2>
      <p>Current virtual machine observations are unavailable for this session.</p></section>
  }
  const namespaces = [...new Set(inventory.virtualMachines.map(vm => vm.namespace))].sort()
  const selected = namespaces.includes(namespace) ? namespace : ''
  const rows = inventory.virtualMachines.filter(vm => !selected || vm.namespace === selected)
  return <section className="panel workload-inventory-detail" aria-label="Virtual Machine inventory">
    <div className="workload-toolbar">
      <label className="workload-filter"><span>Namespace</span>
        <select value={selected} onChange={(event) => setNamespace(event.target.value)}>
          <option value="">All observed namespaces</option>
          {namespaces.map(name => <option key={name}>{name}</option>)}
        </select>
      </label>
      <span className="workload-count" aria-live="polite">{rows.length} {rows.length === 1 ? 'VM' : 'VMs'}</span>
      <span>Infrastructure cluster {hosting.name} · Observed {formatObservedAt(inventory.observedAt)}</span>
    </div>
    {!rows.length ? <p>No virtual machines were observed in this scope.</p> :
      <div className="workload-detail-table">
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
