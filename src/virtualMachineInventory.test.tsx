import { fireEvent, render, screen, within } from '@testing-library/react'
import { expect, it } from 'vitest'
import { normalizeVirtualMachineInventory, type VirtualMachineInventory } from '../bff/virtualMachineInventory.mjs'
import example from '../contracts/presentation/v0alpha1/examples/virtual-machine-inventory.json'
import { platformFixture } from './data/fixtures'
import { PrimaryVirtualMachineInventory, VirtualMachineInventoryView } from './virtualMachineInventory'

const inventory = normalizeVirtualMachineInventory(example)
const observed = inventory as Extract<VirtualMachineInventory, { status: 'observed' }>
const data = {
  ...platformFixture,
  freshness: 'Current' as const,
  clusters: platformFixture.clusters.map((cluster, index) => index === 0 ? { ...cluster, id: example.clusterId } : cluster),
  overview: { ...platformFixture.overview!, virtualMachineInventory: inventory },
}
const ownership = (name: RegExp) => within(screen.getByRole('group', { name: 'VM ownership' })).getByRole('button', { name })

it('shows OpenKubes VMs by default and filters by management classification only', () => {
  render(<VirtualMachineInventoryView inventory={inventory} clusterName="infra"/>)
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
  expect(within(table).queryByRole('button')).not.toBeInTheDocument()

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
  const view = render(<VirtualMachineInventoryView inventory={native} clusterName="infra"/>)
  expect(screen.queryByRole('table')).not.toBeInTheDocument()
  expect(screen.getByText('No OpenKubes VMs in this inventory · 1 virtual machine in total.')).toBeVisible()
  view.rerender(<VirtualMachineInventoryView inventory={{ ...observed, virtualMachines: [] }} clusterName="infra"/>)
  expect(screen.getByText('No virtual machines were observed in the configured namespaces.')).toBeVisible()
  expect(screen.queryByText('VM inventory unavailable')).not.toBeInTheDocument()
})

it('states truncation explicitly regardless of the ownership filter', () => {
  render(<VirtualMachineInventoryView inventory={normalizeVirtualMachineInventory({ ...example, truncated: true })} clusterName="infra"/>)
  expect(screen.getByRole('note')).toHaveTextContent('Showing the first 3 virtual machines; the inventory is truncated.')
  fireEvent.click(ownership(/^CAPK/))
  expect(screen.getByRole('note')).toBeVisible()
})

it('keeps unavailable inventory explicit and stale rows visible with their observation time', () => {
  const view = render(<VirtualMachineInventoryView inventory={{ schema: observed.schema, clusterId: observed.clusterId, status: 'unavailable' }} clusterName="infra"/>)
  expect(screen.getByText('VM inventory unavailable')).toBeVisible()
  expect(screen.queryByRole('table')).not.toBeInTheDocument()
  view.rerender(<VirtualMachineInventoryView inventory={{ ...observed, stale: true, truncated: true }} clusterName="infra"/>)
  expect(screen.getByRole('alert')).toHaveTextContent('VM inventory is stale')
  expect(screen.getByText(/^Cluster infra · Last observed/)).toBeVisible()
  expect(within(screen.getByRole('table')).getByText('ubuntu-demo')).toBeVisible()
  fireEvent.click(ownership(/^All Virtual Machines/))
  expect(screen.getByRole('alert')).toBeVisible()
  expect(screen.getByRole('note')).toBeVisible()
})

it('marks a stale primary observation and never presents an unaffiliated one', () => {
  const view = render(<PrimaryVirtualMachineInventory data={{ ...data, freshness: 'Stale' }}/>)
  expect(screen.getByRole('alert')).toHaveTextContent('VM inventory is stale')
  expect(screen.getByText('ubuntu-demo')).toBeVisible()
  view.rerender(<PrimaryVirtualMachineInventory data={{ ...data, clusters: [] }}/>)
  expect(screen.getByText('VM inventory unavailable')).toBeVisible()
  expect(screen.queryByText('ubuntu-demo')).not.toBeInTheDocument()
  view.rerender(<PrimaryVirtualMachineInventory data={data}/>)
  expect(screen.getByText('ubuntu-demo')).toBeVisible()
})
