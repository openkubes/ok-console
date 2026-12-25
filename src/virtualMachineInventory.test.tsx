import { fireEvent, render, screen, within } from '@testing-library/react'
import { expect, it } from 'vitest'
import { normalizeVirtualMachineInventory, type VirtualMachineInventory } from '../bff/virtualMachineInventory.mjs'
import example from '../contracts/presentation/v0alpha1/examples/virtual-machine-inventory.json'
import { VirtualMachineInventoryView, type VirtualMachineSource } from './virtualMachineInventory'

const inventory = normalizeVirtualMachineInventory(example)
const observed = inventory as Extract<VirtualMachineInventory, { status: 'observed' }>
const one = (value: VirtualMachineInventory, clusterName = 'infra'): VirtualMachineSource[] => [{ clusterId: value.clusterId, clusterName, inventory: value }]
const ownership = (name: RegExp) => within(screen.getByRole('group', { name: 'VM ownership' })).getByRole('button', { name })

it('shows OpenKubes VMs by default and filters by management classification only', () => {
  render(<VirtualMachineInventoryView sources={one(inventory)} showClusters={false}/>)
  expect(ownership(/^OpenKubes VM · 1$/)).toHaveAttribute('aria-pressed', 'true')
  let table = screen.getByRole('table')
  expect(within(table).getByText('ubuntu-demo')).toBeVisible()
  expect(within(table).queryByText('native-vm')).not.toBeInTheDocument()
  expect(within(table).getByText('OpenKubes managed')).toBeVisible()
  expect(within(table).getByText('2 vCPU')).toBeVisible()
  expect(within(table).getByText('20Gi · fast-csi')).toBeVisible()
  expect(within(table).getByText('192.0.2.10')).toBeVisible()
  fireEvent.click(within(table).getByText('Conditions', { exact: false }))
  expect(within(table).getByText('Ready · True')).toBeVisible()
  // Read-only: no action on any VM row (sortable column headers are not VM actions).
  expect(within(table.querySelector('tbody')!).queryByRole('button')).not.toBeInTheDocument()

  fireEvent.click(ownership(/^CAPK · 1$/))
  table = screen.getByRole('table')
  expect(within(table).getByText('workload-md-0-abcde')).toBeVisible()
  expect(within(table).getByText('Cluster API (CAPK)')).toBeVisible()
  expect(within(table).queryByText('ubuntu-demo')).not.toBeInTheDocument()

  fireEvent.click(ownership(/^All Virtual Machines · 3$/))
  table = screen.getByRole('table')
  expect(within(table).getByText('Native KubeVirt')).toBeVisible()
  expect(within(table).getAllByRole('row')).toHaveLength(4)
})

it('distinguishes an empty filter from an empty observed inventory', () => {
  const native = { ...observed, virtualMachines: observed.virtualMachines.filter(vm => vm.management === 'KubeVirt') }
  const view = render(<VirtualMachineInventoryView sources={one(native)} showClusters={false}/>)
  expect(screen.queryByRole('table')).not.toBeInTheDocument()
  expect(screen.getByText('No OpenKubes VMs in this inventory · 1 virtual machine in total.')).toBeVisible()
  view.rerender(<VirtualMachineInventoryView sources={one({ ...observed, virtualMachines: [] })} showClusters={false}/>)
  expect(screen.getByText('No virtual machines were observed in the configured namespaces.')).toBeVisible()
  expect(screen.queryByText('VM inventory unavailable')).not.toBeInTheDocument()
})

it('states truncation explicitly regardless of the ownership filter', () => {
  render(<VirtualMachineInventoryView sources={one(normalizeVirtualMachineInventory({ ...example, truncated: true }))} showClusters={false}/>)
  expect(screen.getByRole('note')).toHaveTextContent('Showing the first 3 virtual machines; the inventory is truncated.')
  fireEvent.click(ownership(/^CAPK/))
  expect(screen.getByRole('note')).toBeVisible()
})

it('keeps unavailable inventory explicit and stale rows visible with their observation time', () => {
  const view = render(<VirtualMachineInventoryView sources={one({ schema: observed.schema, clusterId: observed.clusterId, status: 'unavailable' })} showClusters={false}/>)
  expect(screen.getByText('VM inventory unavailable')).toBeVisible()
  expect(screen.queryByRole('table')).not.toBeInTheDocument()
  view.rerender(<VirtualMachineInventoryView sources={one({ ...observed, stale: true, truncated: true })} showClusters={false}/>)
  expect(screen.getByRole('alert')).toHaveTextContent('VM inventory is stale')
  expect(screen.getByText(/^Cluster infra · Last observed/)).toBeVisible()
  expect(within(screen.getByRole('table')).getByText('ubuntu-demo')).toBeVisible()
  fireEvent.click(ownership(/^All Virtual Machines/))
  expect(screen.getByRole('alert')).toBeVisible()
  expect(screen.getByRole('note')).toBeVisible()
})

it('combines the inventories of several clusters with cluster and namespace filters', () => {
  const second = normalizeVirtualMachineInventory({ ...example, clusterId: 'cluster-edge-02' }) as typeof observed
  const sources: VirtualMachineSource[] = [
    { clusterId: observed.clusterId, clusterName: 'infra-a', inventory: observed },
    { clusterId: second.clusterId, clusterName: 'infra-b', inventory: { ...second, stale: true, truncated: true } },
  ]
  render(<VirtualMachineInventoryView sources={sources}/>)
  // OpenKubes VM stays the default, counted across clusters.
  expect(ownership(/^OpenKubes VM · 2$/)).toHaveAttribute('aria-pressed', 'true')
  expect(within(screen.getByRole('table')).getAllByText('ubuntu-demo')).toHaveLength(2)
  expect(within(screen.getByRole('table')).getByText('infra-b')).toBeVisible()
  // Each cluster keeps its own stale and truncated state.
  expect(screen.getByRole('alert')).toHaveTextContent('infra-b: VM inventory is stale')
  expect(screen.getByRole('note')).toHaveTextContent('infra-b: Showing the first 3 virtual machines')
  fireEvent.change(screen.getByLabelText('Infrastructure cluster'), { target: { value: observed.clusterId } })
  expect(within(screen.getByRole('table')).getAllByText('ubuntu-demo')).toHaveLength(1)
  expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  fireEvent.click(ownership(/^All Virtual Machines · 3$/))
  expect(within(screen.getByRole('table')).getAllByRole('row')).toHaveLength(4)
})

it('keeps a failure of one cluster explicit without hiding the others', () => {
  const sources: VirtualMachineSource[] = [
    { clusterId: observed.clusterId, clusterName: 'infra-a', inventory: observed },
    { clusterId: 'cluster-down', clusterName: 'infra-down', inventory: { schema: observed.schema, clusterId: 'cluster-down', status: 'unavailable' } },
  ]
  const view = render(<VirtualMachineInventoryView sources={sources}/>)
  expect(screen.getByRole('alert')).toHaveTextContent('VM inventory unavailable for infra-down')
  expect(within(screen.getByRole('table')).getByText('ubuntu-demo')).toBeVisible()
  view.rerender(<VirtualMachineInventoryView sources={sources.slice(1)}/>)
  expect(screen.getByText('VM inventory unavailable')).toBeVisible()
  expect(screen.queryByRole('table')).not.toBeInTheDocument()
})

it('keeps long identifiers readable and complete', () => {
  const name = 'a-very-long-virtual-machine-name-that-exceeds-the-column-width-0123456789'
  const long = { ...observed, virtualMachines: [{ ...observed.virtualMachines[0], name }] }
  render(<VirtualMachineInventoryView sources={one(long)} showClusters={false}/>)
  const cell = within(screen.getByRole('table')).getByText(name)
  expect(cell).toHaveClass('vm-identifier')
  expect(cell).toHaveAttribute('title', name)
})
