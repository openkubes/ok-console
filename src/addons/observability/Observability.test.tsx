import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ResourceInventory } from '../../../bff/resourceInventory.mjs'
import overviewExample from '../../../contracts/presentation/v0alpha1/examples/platform-overview.json'
import { ConsoleDataError } from '../../data/bffAdapter'
import { consoleData } from '../../data/consoleData'
import { platformFixture } from '../../data/fixtures'
import type { PlatformSnapshot } from '../../domain/contracts'
import type { PlatformOverviewData } from '../../domain/presentationContract'
import { addOns } from '../registry'
import { resourceInventoryFixture } from '../resourceExplorer/fixture'
import Observability from './Observability'

const observedAt = '2026-12-24T10:00:00Z'
const snapshot = (source: 'bff' | 'fixture' = 'bff'): PlatformSnapshot => {
  const data = structuredClone(platformFixture)
  Object.assign(data, { source, freshness: 'Current', generatedAt: observedAt })
  for (const cluster of data.clusters) cluster.freshness = 'Current'
  data.overview = structuredClone(overviewExample.data) as PlatformOverviewData
  return data
}
const original = consoleData.getResourceInventory
const serve = (mutate: (inventory: ReturnType<typeof resourceInventoryFixture>) => void = () => {}) => {
  const read = vi.fn(async (clusterId: string) => {
    const inventory = resourceInventoryFixture(clusterId, observedAt)
    mutate(inventory)
    return { resources: inventory as ResourceInventory }
  })
  consoleData.getResourceInventory = read as typeof consoleData.getResourceInventory
  return read
}
const show = async (data = snapshot(), onSessionEnded = vi.fn()) => {
  render(<Observability data={data} generation={1} onSessionEnded={onSessionEnded}/>)
  await waitFor(() => expect(screen.queryByText(/Loading the resource inventory/)).not.toBeInTheDocument())
}
const tile = (name: string) => screen.getByRole('article', { name })
const openTab = (name: string) => fireEvent.click(screen.getByRole('tab', { name }))

afterEach(() => { cleanup(); consoleData.getResourceInventory = original; window.history.replaceState(null, '', '#/addons/observability') })

describe('Observability add-on', () => {
  it('is registered as a read-only built-in add-on guarded by clusters.read', () => {
    expect(addOns.find(addOn => addOn.id === 'observability')).toMatchObject({ name: 'Observability', requiredPermission: 'clusters.read', maturity: 'Preview' })
  })

  it('shows exactly three views: Overview, Events and Metrics', async () => {
    serve()
    await show()
    expect(screen.getAllByRole('tab').map(tab => tab.textContent)).toEqual(['Overview', 'Events', 'Metrics'])
    expect(screen.getByRole('tab', { name: 'Overview' })).toHaveAttribute('aria-selected', 'true')
  })

  it('summarizes health with a figure and a status word per tile', async () => {
    serve()
    await show()
    expect(within(tile('Nodes ready')).getByText('2/3')).toBeInTheDocument()
    expect(tile('Nodes ready')).toHaveTextContent('Attention')
    expect(tile('Nodes ready')).toHaveTextContent('1 cordoned · 1 under pressure')
    expect(within(tile('Pods running')).getByText('5/7')).toBeInTheDocument()
    expect(tile('Pods running')).toHaveTextContent('1 failing')
    expect(within(tile('Workloads available')).getByText('2/4')).toBeInTheDocument()
    expect(within(tile('Warning events')).getByText('2')).toBeInTheDocument()
    expect(tile('Warning events')).toHaveTextContent('45 occurrences')
    expect(screen.getByRole('img', { name: 'Pods by phase: Running 5, Pending 1, Completed 1' })).toBeInTheDocument()
  })

  it('links items that need attention into the Resource Explorer', async () => {
    serve()
    await show()
    const attention = screen.getByRole('region', { name: 'Needs attention' })
    expect(within(attention).getByRole('link', { name: 'shop/api-5f6b8-kq2xz' })).toHaveAttribute('href', expect.stringMatching(/^#\/addons\/resource-explorer\?cluster=[^&]+&pod=api-5f6b8-kq2xz-uid$/))
    expect(within(attention).getByRole('link', { name: 'shop/api' })).toHaveAttribute('href', expect.stringContaining('kind=deployments&item=api-uid'))
    expect(within(attention).getByRole('link', { name: 'worker-1' })).toHaveAttribute('href', expect.stringContaining('kind=nodes&item=worker-1-uid'))
  })

  it('keeps declared capacity and allocatable apart from utilization', async () => {
    serve()
    await show()
    const resources = screen.getByRole('region', { name: 'Declared node resources' })
    expect(within(resources).getByRole('note')).toHaveTextContent(/not utilization/)
    expect(resources).toHaveTextContent('CPU allocatable19.4 coresof 20 cores capacity')
    expect(resources).toHaveTextContent('Memory allocatable77 GiBof 80 GiB capacity')
    const table = within(resources).getByRole('region', { name: /^Declared resources of Nodes on / })
    expect(within(table).getByRole('columnheader', { name: /CPU allocatable \/ capacity/ })).toBeInTheDocument()
    expect(within(table).getByRole('row', { name: /control-plane-1/ })).toHaveTextContent('3.8 cores / 4 cores')
  })

  it('narrows every figure to the selected namespace and keeps it in the address', async () => {
    serve()
    await show()
    fireEvent.change(screen.getByRole('combobox', { name: 'Namespace' }), { target: { value: 'shop' } })
    expect(within(tile('Pods running')).getByText('2/2')).toBeInTheDocument()
    expect(within(tile('Warning events')).getByText('1')).toBeInTheDocument()
    expect(within(tile('Nodes ready')).getByText('2/3')).toBeInTheDocument()
    expect(screen.getByText('Nodes are cluster-scoped: the namespace filter does not apply.')).toBeInTheDocument()
    expect(window.location.hash).toMatch(/namespace=shop/)
  })

  it('gives no figure for kinds not released to a namespace-limited session', async () => {
    serve(inventory => { inventory.kinds.nodes = { status: 'withheld', truncated: false, items: [] } })
    await show()
    expect(within(tile('Nodes ready')).getByText('—')).toBeInTheDocument()
    expect(tile('Nodes ready')).toHaveTextContent("Hidden — you don't have access")
    expect(screen.getByRole('alert')).toHaveTextContent('Nodes are cluster-wide and are not shown to accounts limited to specific namespaces')
  })

  it('lists events newest first with filters, reason shortcuts and object links', async () => {
    serve()
    await show()
    openTab('Events')
    expect(window.location.hash).toMatch(/tab=events/)
    const table = screen.getByRole('region', { name: /^Events on / })
    const reasonsOf = () => within(table).getAllByRole('row').slice(1).map(row => row.querySelector('th')?.textContent)
    expect(reasonsOf()).toEqual(['BackOff', 'FailedScheduling', 'ScalingReplicaSet'])
    expect(within(table).getByRole('link', { name: 'api-5f6b8-kq2xz' })).toHaveAttribute('href', expect.stringContaining('pod=api-5f6b8-kq2xz-uid'))
    fireEvent.change(screen.getByRole('combobox', { name: 'Type' }), { target: { value: 'Warning' } })
    expect(reasonsOf()).toEqual(['BackOff', 'FailedScheduling'])
    const backoff = within(screen.getByRole('group', { name: 'Filter by reason' })).getByRole('button', { name: /BackOff/ })
    fireEvent.click(backoff)
    expect(backoff).toHaveAttribute('aria-pressed', 'true')
    expect(reasonsOf()).toEqual(['BackOff'])
    expect(screen.getByText('1 of 3 Events')).toBeInTheDocument()
  })

  it('keeps an Event whose object is withheld but never names that object anywhere in the table', async () => {
    // A namespace-limited session: the Pods kind is withheld, while the released Events still name Pods.
    serve(inventory => { inventory.kinds.pods = { status: 'withheld', truncated: false, items: [] } })
    await show()
    openTab('Events')
    const table = screen.getByRole('region', { name: /^Events on / })
    const backoff = within(table).getByRole('rowheader', { name: 'BackOff' }).closest('tr')!
    expect(backoff).toHaveTextContent('Pod')
    expect(backoff).toHaveTextContent('Name not shown')
    expect(within(backoff).queryByRole('link')).toBeNull()
    for (const hidden of ['api-5f6b8-kq2xz', 'reindex-pv8qd']) expect(table).not.toHaveTextContent(hidden)
    // The released Deployment stays linked by name.
    expect(within(table).getByRole('link', { name: 'web' })).toHaveAttribute('href', expect.stringContaining('item=web-uid'))
    // Neither the cell, a tooltip, the sort key nor the kind filter carries the hidden name.
    expect(table.innerHTML).not.toMatch(/api-5f6b8-kq2xz|reindex-pv8qd/)
    fireEvent.change(screen.getByRole('combobox', { name: 'Object kind' }), { target: { value: 'Pod' } })
    expect(within(table).getAllByRole('row').slice(1).map(row => row.textContent)).toEqual([expect.stringContaining('Name not shown'), expect.stringContaining('Name not shown')])
  })

  it('states honestly that no metrics source is connected', async () => {
    serve()
    await show()
    openTab('Metrics')
    expect(screen.getByRole('status')).toHaveTextContent('No metrics source connected')
    expect(screen.getByRole('tabpanel')).toHaveTextContent(/capacity and allocatable resources .* not what they use/)
    expect(window.location.hash).toMatch(/tab=metrics/)
  })

  it('withholds figures when the read is denied and ends the session on 401', async () => {
    consoleData.getResourceInventory = vi.fn(async () => { throw new ConsoleDataError('denied', 'FORBIDDEN', false) })
    await show()
    expect(screen.getByRole('alert')).toHaveTextContent("Hidden — you don't have access to the resources of")
    expect(screen.queryByRole('article')).not.toBeInTheDocument()
    cleanup()
    consoleData.getResourceInventory = vi.fn(async () => { throw new ConsoleDataError('ended', 'UNAUTHENTICATED', false) })
    const ended = vi.fn()
    // The session ends; the page never shows figures for it.
    render(<Observability data={snapshot()} generation={1} onSessionEnded={ended}/>)
    await waitFor(() => expect(ended).toHaveBeenCalledTimes(1))
    expect(screen.queryByRole('article')).not.toBeInTheDocument()
  })

  it('labels fixture data as sample data', async () => {
    serve()
    await show(snapshot('fixture'))
    expect(screen.getByText(/^Sample data · Observed/)).toBeInTheDocument()
    expect(screen.getByText(/^Fixture mode: illustrative sample data/)).toBeInTheDocument()
  })
})

describe('Observability metrics (synthetic source in fixture mode only)', () => {
  const openMetrics = async (data = snapshot('fixture')) => {
    await show(data)
    openTab('Metrics')
    await waitFor(() => expect(screen.queryByText(/^Loading .* usage/)).not.toBeInTheDocument())
  }
  const press = (group: string, name: string) => fireEvent.click(within(screen.getByRole('group', { name: group })).getByRole('button', { name }))

  it('never shows synthetic curves against the Console server', async () => {
    serve()
    await show()
    openTab('Metrics')
    expect(screen.getByText(/No metrics source connected/)).toBeInTheDocument()
    expect(screen.queryByRole('figure')).not.toBeInTheDocument()
  })

  it('charts node CPU usage with a legend and a table that keeps usage apart from declared allocatable', async () => {
    serve()
    await openMetrics()
    expect(screen.getByText(/^Synthetic metrics \(fixture mode\)/)).toBeInTheDocument()
    expect(screen.getByRole('heading', { level: 2, name: 'CPU usage by node · Last 6 hours' })).toBeInTheDocument()
    expect(within(screen.getByRole('list', { name: 'Series' })).getAllByRole('listitem').map(item => item.textContent)).toEqual(['control-plane-1', 'worker-1', 'worker-2'])
    const table = screen.getByRole('region', { name: /^CPU usage by node on / })
    expect(within(table).getAllByRole('columnheader').map(header => header.textContent?.replace(/[▲▼↕]/g, '')))
      .toEqual(['Node', 'Latest', 'Average', 'Peak', 'Allocatable (declared)', 'Peak of allocatable'])
    expect(within(table).getByRole('row', { name: /worker-1/ })).toHaveTextContent('7.8 cores')
    expect(within(table).getByRole('row', { name: /worker-1/ })).toHaveTextContent(/\d+ %/)
  })

  it('reads values with the keyboard through the chart crosshair', async () => {
    serve()
    await openMetrics()
    const plot = screen.getByRole('group', { name: /^CPU usage by node · Last 6 hours on / })
    fireEvent.focus(plot)
    expect(within(plot).getByText(/^\d{2}:\d{2} UTC$/)).toBeInTheDocument()
    fireEvent.keyDown(plot, { key: 'Home' })
    expect(within(plot).getByText('04:00 UTC')).toBeInTheDocument()
    expect(within(plot).getAllByRole('listitem')).toHaveLength(3)
  })

  it('groups by namespace, follows the namespace filter and switches resource and range', async () => {
    serve()
    await openMetrics()
    press('Group by', 'Namespaces')
    press('Resource', 'Memory')
    press('Range', '24h')
    await waitFor(() => expect(screen.getByRole('heading', { level: 2, name: 'Memory usage by namespace · Last 24 hours' })).toBeInTheDocument())
    await waitFor(() => expect(screen.getByRole('list', { name: 'Series' })).toHaveTextContent('batchdemoshop'))
    fireEvent.change(screen.getByRole('combobox', { name: 'Namespace' }), { target: { value: 'shop' } })
    await waitFor(() => expect(screen.queryByRole('list', { name: 'Series' })).not.toBeInTheDocument())
    expect(within(screen.getByRole('region', { name: /^Memory usage by namespace on / })).getAllByRole('row')).toHaveLength(2)
  })

  it('states that node usage is withheld from namespace-limited sessions', async () => {
    serve(inventory => { inventory.kinds.nodes = { status: 'withheld', truncated: false, items: [] } })
    await openMetrics()
    expect(screen.getByRole('alert')).toHaveTextContent('Node usage is cluster-wide and is not shown')
    press('Group by', 'Namespaces')
    await waitFor(() => expect(screen.getByRole('figure')).toBeInTheDocument())
  })
})
