import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ResourceInventory } from '../../../bff/resourceInventory.mjs'
import overviewExample from '../../../contracts/presentation/v0alpha1/examples/platform-overview.json'
import { consoleData } from '../../data/consoleData'
import { platformFixture } from '../../data/fixtures'
import type { PlatformSnapshot } from '../../domain/contracts'
import type { PlatformOverviewData } from '../../domain/presentationContract'
import { addOns } from '../registry'
import { resourceInventoryFixture } from '../resourceExplorer/fixture'
import { buildGraph, CATEGORIES, filterGraph, layout, lineage, related, type MapEdge } from './model'
import ResourceMap from './ResourceMap'

const observedAt = '2026-12-24T10:00:00Z'
type Inventory = ReturnType<typeof resourceInventoryFixture>
const inventory = () => resourceInventoryFixture('cluster-a', observedAt)
const ALL = new Set(CATEGORIES.map(item => item.key))
const pairs = (edges: MapEdge[], relation: MapEdge['relation']) => edges.filter(edge => edge.relation === relation).map(edge => `${edge.source}>${edge.target}`)

describe('Resource Map model: declared relationships between released items only', () => {
  it('draws ownership, Service selectors, governing Services and Node placement from the inventory', () => {
    const value = inventory()
    const graph = buildGraph(value, '')
    expect(graph.nodes).toHaveLength(27)
    expect(graph.nodes.some(node => node.kind === 'events' || node.kind === 'namespaces')).toBe(false)
    expect(pairs(graph.edges, 'owner')).toEqual(expect.arrayContaining(['web-uid>web-7c9d5-uid', 'web-7c9d5-uid>web-7c9d5-abcde-uid', 'db-uid>db-0-uid',
      'nightly-report-uid>nightly-report-29012400-uid', 'nightly-report-29012400-uid>nightly-report-29012400-xk2mt-uid', 'node-agent-uid>node-agent-x7k2p-uid']))
    expect(pairs(graph.edges, 'selector').sort()).toEqual(['api-svc-uid>api-5f6b8-kq2xz-uid', 'db-svc-uid>db-0-uid', 'web-svc-uid>web-7c9d5-abcde-uid', 'web-svc-uid>web-7c9d5-fghij-uid'])
    expect(pairs(graph.edges, 'governs')).toEqual(['db-svc-uid>db-uid'])
    const placed = value.kinds.pods.items.filter(pod => value.kinds.nodes.items.some(node => node.name === pod.nodeName))
    expect(pairs(graph.edges, 'placement').sort()).toEqual(placed.map(pod => `${pod.uid}>${value.kinds.nodes.items.find(node => node.name === pod.nodeName)!.uid}`).sort())
    expect(pairs(graph.edges, 'route').sort()).toEqual(['api-ing-uid>api-svc-uid', 'web-ing-uid>web-svc-uid'])
    // The claim leads to its volume (named by the volume's claim) and its storage class; Pod volumes are not released, so no
    // Pod → claim edge is guessed from names.
    expect(pairs(graph.edges, 'storage').sort()).toEqual(['data-db-0-uid>longhorn-sc-uid', 'data-db-0-uid>pvc-data-db-0-pv-uid'])
    expect(graph.edges.some(edge => edge.target === 'data-db-0-uid')).toBe(false)
  })

  it('never draws or names a hidden owner, and drops every edge to a kind that is not released', () => {
    const value = inventory()
    value.kinds.replicasets = { status: 'withheld', truncated: false, items: [] }
    value.kinds.nodes = { status: 'withheld', truncated: false, items: [] }
    const graph = buildGraph(value, '')
    expect(graph.missing).toEqual([{ kind: 'replicasets', status: 'withheld' }, { kind: 'nodes', status: 'withheld' }])
    expect(graph.nodes.map(node => node.name)).not.toContain('web-7c9d5')
    expect(graph.edges.filter(edge => edge.relation === 'placement')).toEqual([])
    const ids = new Set(graph.nodes.map(node => node.id))
    for (const edge of graph.edges) expect(ids.has(edge.source) && ids.has(edge.target)).toBe(true)
    expect(graph.edges.some(edge => edge.target === 'web-7c9d5-abcde-uid' && edge.relation === 'owner')).toBe(false)
  })

  it('draws no edge from a reference the server redacted (hidden-target rule)', () => {
    const value = inventory()
    value.kinds.ingresses.items[0] = { ...value.kinds.ingresses.items[0], services: [null], hiddenReferences: ['services'] }
    value.kinds.pods.items[0] = { ...value.kinds.pods.items[0], ownerRefs: [{ kind: 'ReplicaSet', name: null, uid: null }], hiddenReferences: ['ownerRefs'] }
    const graph = buildGraph(value, '')
    expect(graph.edges.some(edge => edge.source === 'web-ing-uid')).toBe(false)
    expect(graph.edges.some(edge => edge.target === 'web-7c9d5-abcde-uid' && edge.relation === 'owner')).toBe(false)
  })

  it('narrows to one namespace, keeping cluster-scoped Nodes', () => {
    const graph = buildGraph(inventory(), 'demo')
    expect(new Set(graph.nodes.filter(node => node.namespace).map(node => node.namespace))).toEqual(new Set(['demo']))
    expect(graph.nodes.filter(node => node.kind === 'nodes')).toHaveLength(3)
  })

  it('filters by category, name and issues, keeping only edges between visible items', () => {
    const graph = buildGraph(inventory(), '')
    const pods = filterGraph(graph, { categories: new Set(['pods', 'nodes']), search: '', issuesOnly: false })
    expect(new Set(pods.nodes.map(node => node.kind))).toEqual(new Set(['pods', 'nodes']))
    expect(new Set(pods.edges.map(edge => edge.relation))).toEqual(new Set(['placement']))
    expect(filterGraph(graph, { categories: ALL, search: 'WEB', issuesOnly: false }).nodes.map(node => node.name).sort())
      .toEqual(['web', 'web', 'web', 'web-7c9d5', 'web-7c9d5-abcde', 'web-7c9d5-fghij'])
    const issues = filterGraph(graph, { categories: ALL, search: '', issuesOnly: true }).nodes
    expect(issues.length).toBeGreaterThan(0)
    expect(issues.every(node => node.status.tone === 'failed' || node.status.tone === 'pending')).toBe(true)
  })

  it('lays tiers out left to right without overlapping cards', () => {
    const graph = buildGraph(inventory(), '')
    const placed = layout(graph).nodes
    const x = (kind: string) => placed.find(node => node.kind === kind)!.x
    expect(x('services')).toBeLessThan(x('deployments'))
    expect(x('deployments')).toBeLessThan(x('replicasets'))
    expect(x('replicasets')).toBeLessThan(x('pods'))
    expect(x('pods')).toBeLessThan(x('nodes'))
    expect(new Set(placed.map(node => `${node.x},${node.y}`)).size).toBe(placed.length)
  })

  it('follows the declared path through an item and names direct relations from its side', () => {
    const value = inventory()
    const graph = buildGraph(value, '')
    const pods = value.kinds.pods.items.filter(pod => pod.name.startsWith('web-7c9d5-'))
    const nodes = pods.map(pod => value.kinds.nodes.items.find(node => node.name === pod.nodeName)?.uid).filter(Boolean)
    // Downstream from the Deployment: its ReplicaSet, their Pods and the Nodes they run on; never the Service that selects them.
    expect([...lineage(graph, 'web-uid').nodes].sort()).toEqual([...new Set(['web-uid', 'web-7c9d5-uid', ...pods.map(pod => pod.uid), ...nodes])].sort())
    expect(lineage(graph, 'web-7c9d5-abcde-uid').nodes.has('web-svc-uid')).toBe(true)
    expect(related(graph, 'db-uid').map(item => `${item.label} ${item.node.name}`).sort()).toEqual(['Governed by db', 'Owns db-0'])
  })
})

const snapshot = (): PlatformSnapshot => {
  const data = structuredClone(platformFixture)
  Object.assign(data, { source: 'bff', freshness: 'Current', generatedAt: observedAt })
  for (const cluster of data.clusters) cluster.freshness = 'Current'
  data.overview = structuredClone(overviewExample.data) as PlatformOverviewData
  return data
}
const original = consoleData.getResourceInventory
const serve = (mutate: (value: Inventory) => void = () => {}) => {
  consoleData.getResourceInventory = vi.fn(async (clusterId: string) => {
    const value = resourceInventoryFixture(clusterId, observedAt)
    mutate(value)
    return { resources: value as ResourceInventory }
  }) as typeof consoleData.getResourceInventory
}
const show = async () => {
  render(<ResourceMap data={snapshot()} generation={1} onSessionEnded={vi.fn()}/>)
  await screen.findByRole('group', { name: /^Resource map of / })
}
const card = (name: RegExp) => screen.getByRole('button', { name })

afterEach(() => { cleanup(); consoleData.getResourceInventory = original; window.history.replaceState(null, '', '#/addons/resource-map') })

describe('Resource Map add-on', () => {
  it('is registered read-only, guarded by clusters.read', () => {
    expect(addOns.find(addOn => addOn.id === 'resource-map')).toMatchObject({ name: 'Resource Map', requiredPermission: 'clusters.read', maturity: 'Preview' })
  })

  it('states that connectors are declared relationships, not observed traffic', async () => {
    serve()
    await show()
    expect(screen.getByText('Declared relationships, not traffic.').closest('p')).toHaveTextContent('does not show which connections actually happen on the network')
    expect(screen.getByRole('list', { name: 'Relationships' })).toHaveTextContent('Owner referenceLabel selectorGoverning ServiceScheduled on Node')
  })

  it('selects a resource, shows its declared relationships and links it to the Resource Explorer', async () => {
    serve()
    await show()
    fireEvent.click(card(/^Deployment demo\/web, /))
    const inspector = screen.getByRole('complementary', { name: 'web' })
    expect(within(inspector).getByRole('link', { name: 'Open in Resource Explorer' })).toHaveAttribute('href', expect.stringContaining('kind=deployments&item=web-uid'))
    expect(card(/^Deployment demo\/web, /)).toHaveAttribute('aria-pressed', 'true')
    fireEvent.click(within(inspector).getByRole('button', { name: 'ReplicaSet web-7c9d5' }))
    expect(screen.getByRole('complementary', { name: 'web-7c9d5' })).toHaveTextContent('Owned byDeployment web')
    fireEvent.click(screen.getByRole('button', { name: 'Close details' }))
    expect(screen.queryByRole('complementary')).not.toBeInTheDocument()
  })

  it('filters by resource type, name and issues', async () => {
    serve()
    await show()
    expect(screen.getByText('27 of 27 resources')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Pods 7' }))
    expect(screen.getByRole('button', { name: 'Pods 7' })).toHaveAttribute('aria-pressed', 'false')
    expect(screen.queryByRole('button', { name: /^Pod / })).not.toBeInTheDocument()
    fireEvent.change(screen.getByRole('searchbox', { name: 'Find by name' }), { target: { value: 'api' } })
    expect(screen.getAllByRole('button', { name: /^(Service|Deployment|ReplicaSet) shop\/api/ })).toHaveLength(3)
    fireEvent.change(screen.getByRole('searchbox', { name: 'Find by name' }), { target: { value: 'nothing-like-this' } })
    expect(screen.getByText('No resource matches the filters.')).toBeInTheDocument()
    fireEvent.change(screen.getByRole('searchbox', { name: 'Find by name' }), { target: { value: '' } })
    fireEvent.click(screen.getByRole('checkbox', { name: /Issues only/ }))
    for (const button of screen.getAllByRole('button', { name: /^(Service|Deployment|StatefulSet|DaemonSet|CronJob|ReplicaSet|Job|Node|PersistentVolumeClaim) / })) {
      expect(button).toHaveClass(/map-tone-(failed|pending)/)
    }
  })

  it('zooms with the toolbar and the keyboard', async () => {
    serve()
    await show()
    expect(screen.getByText('100 %')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Zoom in' }))
    expect(screen.getByText('120 %')).toBeInTheDocument()
    fireEvent.keyDown(screen.getByRole('group', { name: /^Resource map of / }), { key: '-' })
    expect(screen.getByText('100 %')).toBeInTheDocument()
  })

  it('narrows to a namespace and keeps it in the address', async () => {
    serve()
    await show()
    fireEvent.change(screen.getByRole('combobox', { name: 'Namespace' }), { target: { value: 'demo' } })
    await waitFor(() => expect(screen.queryByRole('button', { name: /^Deployment shop\/api/ })).not.toBeInTheDocument())
    expect(card(/^Node worker-1, /)).toBeInTheDocument()
    expect(window.location.hash).toMatch(/namespace=demo/)
  })

  it('names kinds it cannot draw and never shows a hidden owner', async () => {
    serve(value => { value.kinds.replicasets = { status: 'withheld', truncated: false, items: [] } })
    await show()
    expect(screen.getByText(/^Not on this map:/)).toHaveTextContent("ReplicaSets (hidden — you don't have access)")
    expect(screen.queryByText('web-7c9d5', { exact: true })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /^ReplicaSet / })).not.toBeInTheDocument()
  })
})
