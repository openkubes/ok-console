import { fireEvent, render, screen, within } from '@testing-library/react'
import { expect, it } from 'vitest'
import { normalizeVirtualMachineInventory } from '../bff/virtualMachineInventory.mjs'
import example from '../contracts/presentation/v0alpha1/examples/virtual-machine-inventory.json'
import { platformFixture } from './data/fixtures'
import { VirtualMachineInventoryView } from './virtualMachineInventory'

const data = {
  ...platformFixture,
  freshness: 'Current' as const,
  clusters: platformFixture.clusters.map((cluster, index) => index === 0 ? { ...cluster, id: example.clusterId } : cluster),
  overview: { ...platformFixture.overview!, virtualMachineInventory: normalizeVirtualMachineInventory(example) },
}

it('shows live observations and ownership with no lifecycle controls', () => {
  render(<VirtualMachineInventoryView data={data}/>)
  const table = screen.getByRole('table')
  expect(within(table).getByText('OpenKubes managed')).toBeVisible()
  expect(within(table).getByText('Native KubeVirt')).toBeVisible()
  expect(within(table).getByText('2 vCPU')).toBeVisible()
  expect(within(table).getByText('20Gi · fast-csi')).toBeVisible()
  expect(within(table).getByText('192.0.2.10')).toBeVisible()
  fireEvent.click(within(table).getByText('Conditions', { exact: false }))
  expect(within(table).getByText('Ready · True')).toBeVisible()
  expect(within(table).queryByRole('button')).not.toBeInTheDocument()
})

it('does not present a stale or unaffiliated observation as a live VM', () => {
  const view = render(<VirtualMachineInventoryView data={{ ...data, freshness: 'Stale' }}/>)
  expect(screen.queryByRole('table')).not.toBeInTheDocument()
  view.rerender(<VirtualMachineInventoryView data={{ ...data, clusters: [] }}/>)
  expect(screen.getByText('VM inventory unavailable')).toBeVisible()
  expect(screen.queryByText('ubuntu-demo')).not.toBeInTheDocument()
})
