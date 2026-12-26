import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ResourceInventory } from '../../../bff/resourceInventory.mjs'
import overviewExample from '../../../contracts/presentation/v0alpha1/examples/platform-overview.json'
import { consoleData } from '../../data/consoleData'
import { platformFixture } from '../../data/fixtures'
import type { PlatformSnapshot } from '../../domain/contracts'
import type { PlatformOverviewData } from '../../domain/presentationContract'
import { addOns } from '../registry'
import { policyCoverage } from './model'
import { resourceInventoryFixture } from '../resourceExplorer/fixture'
import { bestEffort, exposure, images, kubeletVersions, pinning, podSecurity } from './model'
import SecurityPosture from './SecurityPosture'

const observedAt = '2026-12-24T10:00:00Z'
type Inventory = ReturnType<typeof resourceInventoryFixture>

// The shared fixture plus the indicators it lacks: Pod Security labels, a NodePort, moving and pinned images, a BestEffort Pod.
function withIndicators(inventory: Inventory) {
  const [demo, shop, batch] = inventory.kinds.namespaces.items
  demo.labels = { ...demo.labels, 'pod-security.kubernetes.io/enforce': 'restricted' }
  shop.labels = { ...shop.labels, 'pod-security.kubernetes.io/enforce': 'privileged', 'pod-security.kubernetes.io/warn': 'baseline' }
  batch.labels = Object.fromEntries(Array.from({ length: 16 }, (_, index) => [`example.com/label-${index}`, 'x']))
  const pods = inventory.kinds.pods.items
  pods[0].containers[0].image = 'ghcr.io/openkubes/demo-web@sha256:' + 'a'.repeat(64)
  pods[3].containers[0].image = 'registry.local:5000/demo-api'
  pods[4].containers[0].image = 'ghcr.io/openkubes/node-agent:latest'
  pods[6].qosClass = 'BestEffort'
  inventory.kinds.services.items[2] = { ...inventory.kinds.services.items[2], type: 'NodePort' }
  return inventory
}
const inventory = () => withIndicators(resourceInventoryFixture('cluster-a', observedAt))

describe('Security Posture model: observed indicators only', () => {
  it('reports NetworkPolicy coverage as Unknown where the session cannot list policies in a namespace', () => {
    // Two assigned namespaces, NetworkPolicies released in demo only, and an observed list with zero rows.
    const value = resourceInventoryFixture('cluster-a', observedAt)
    value.kinds.namespaces.items = value.kinds.namespaces.items.filter(item => item.name !== 'batch')
    value.kinds.networkpolicies = { status: 'observed', truncated: false, items: [], releasedNamespaces: ['demo'] }
    const coverage = policyCoverage(value, '')
    expect(coverage.rows.map(row => [row.link.name, row.policies])).toEqual([['shop', null], ['demo', 0]])
    expect({ uncovered: coverage.uncovered, unknown: coverage.unknown }).toEqual({ uncovered: 1, unknown: 1 })
    // Released in neither namespace: every row is Unknown, never "none".
    value.kinds.networkpolicies.releasedNamespaces = []
    expect(policyCoverage(value, '').rows.every(row => row.policies === null)).toBe(true)
  })

  it('never counts a namespace as uncovered when the policy list reached its bound', () => {
    const value = resourceInventoryFixture('cluster-a', observedAt)
    value.kinds.networkpolicies.truncated = true
    const coverage = policyCoverage(value, '')
    expect(coverage.rows.map(row => [row.link.name, row.policies, row.atLeast])).toEqual([['batch', null, false], ['shop', null, false], ['demo', 2, true]])
    expect(coverage.uncovered).toBe(0)
  })

  it('classifies image references by how they select content', () => {
    expect(['a/b@sha256:abc', 'a/b:1.2', 'a/b:latest', 'a/b', 'host:5000/b', 'host:5000/b:latest'].map(pinning))
      .toEqual(['Digest', 'Tag', 'latest', 'No tag', 'No tag', 'latest'])
  })

  it('reads Pod Security labels and refuses to guess when labels may have been cut', () => {
    const psa = podSecurity(inventory(), '')
    expect(psa).toMatchObject({ total: 3, enforcing: 1 })
    expect(psa.rows.map(row => [row.link.name, row.enforce, row.warn, row.labelsBounded]))
      .toEqual([['demo', 'restricted', null, false], ['shop', 'privileged', 'baseline', false], ['batch', null, null, true]])
    expect(podSecurity(inventory(), 'shop').rows).toHaveLength(1)
  })

  it('lists exposure, image pinning, BestEffort Pods and kubelet versions within the namespace scope', () => {
    const value = inventory()
    expect(exposure(value, '').rows.map(row => [row.link.name, row.type, row.external])).toEqual([['web', 'LoadBalancer', ['203.0.113.10']], ['api', 'NodePort', []]])
    expect(exposure(value, 'demo').total).toBe(1)
    const refs = images(value, '')
    expect(refs).toMatchObject({ unpinned: 6, moving: 2, unreported: 0 })
    expect(refs.rows.slice(0, 2).map(row => [row.image, row.pinning])).toEqual([['ghcr.io/openkubes/node-agent:latest', 'latest'], ['registry.local:5000/demo-api', 'No tag']])
    expect(refs.rows.at(-1)?.pinning).toBe('Digest')
    expect(bestEffort(value, '').rows.map(item => item.name)).toEqual(['reindex-pv8qd'])
    expect(bestEffort(value, 'demo').total).toBe(0)
    expect(kubeletVersions(value).rows.map(row => [row.version, row.nodes.length])).toEqual([['v1.32.6', 2], ['v1.32.5', 1]])
  })

  it('gives no figure for kinds that are not released', () => {
    const value = inventory()
    value.kinds.namespaces = { status: 'withheld', truncated: false, items: [] }
    value.kinds.pods = { status: 'forbidden', truncated: false, items: [] }
    expect(podSecurity(value, '')).toMatchObject({ total: null, enforcing: null })
    expect(images(value, '')).toMatchObject({ unpinned: null, moving: null })
    expect(bestEffort(value, '').total).toBeNull()
  })
})

const snapshot = (source: 'bff' | 'fixture' = 'bff'): PlatformSnapshot => {
  const data = structuredClone(platformFixture)
  Object.assign(data, { source, freshness: 'Current', generatedAt: observedAt })
  for (const cluster of data.clusters) cluster.freshness = 'Current'
  data.overview = structuredClone(overviewExample.data) as PlatformOverviewData
  return data
}
const original = consoleData.getResourceInventory
const serve = (mutate: (value: Inventory) => void = () => {}) => {
  consoleData.getResourceInventory = vi.fn(async (clusterId: string) => {
    const value = withIndicators(resourceInventoryFixture(clusterId, observedAt))
    mutate(value)
    return { resources: value as ResourceInventory }
  }) as typeof consoleData.getResourceInventory
}
const show = async () => {
  render(<SecurityPosture data={snapshot()} generation={1} onSessionEnded={vi.fn()}/>)
  await waitFor(() => expect(screen.queryByText(/Loading the resource inventory/)).not.toBeInTheDocument())
}
const tile = (name: string) => screen.getByRole('article', { name })

afterEach(() => { cleanup(); consoleData.getResourceInventory = original; window.history.replaceState(null, '', '#/addons/security-posture') })

describe('Security Posture add-on', () => {
  it('is registered read-only, guarded by clusters.read', () => {
    expect(addOns.map(addOn => addOn.id)).toContain('security-posture')
    expect(addOns.find(addOn => addOn.id === 'security-posture')).toMatchObject({ requiredPermission: 'clusters.read', maturity: 'Preview' })
  })

  it('states that indicators are not vulnerabilities, policy violations or compliance findings', async () => {
    serve()
    await show()
    expect(screen.getByText('Observed indicators, not findings.').closest('p')).toHaveTextContent(
      /Nothing here is a verified vulnerability, policy violation or compliance finding.*absence of indicators does not mean that a workload is secure/)
    const gaps = screen.getByRole('region', { name: 'Not covered by this view' })
    expect(gaps).toHaveTextContent('no image or node scanner reports to the Console')
    expect(within(gaps).getByRole('link', { name: 'Evidence & Audit' })).toHaveAttribute('href', '#/evidence')
  })

  it('summarizes indicators as prompts to review, never as a green verdict', async () => {
    serve()
    await show()
    expect(within(tile('Namespaces without enforced Pod Security')).getByText('2/3')).toBeInTheDocument()
    expect(tile('Externally reachable Services')).toHaveTextContent('Review')
    expect(within(tile('Images not pinned by digest')).getByText('6')).toBeInTheDocument()
    expect(tile('Images not pinned by digest')).toHaveTextContent('2 use latest or no tag')
    expect(within(tile('Pods without resource requests')).getByText('1')).toBeInTheDocument()
    for (const article of screen.getAllByRole('article')) expect(article.querySelector('.status-ready')).toBeNull()
  })

  it('shows absent indicators as neutral "None observed"', async () => {
    serve(value => { for (const pod of value.kinds.pods.items) pod.qosClass = 'Burstable' })
    await show()
    expect(tile('Pods without resource requests')).toHaveTextContent('None observed')
    expect(tile('Pods without resource requests').querySelector('.status-unknown')).not.toBeNull()
  })

  it('lists Pod Security labels, exposure and images with links into the Resource Explorer', async () => {
    serve()
    await show()
    const psa = screen.getByRole('region', { name: /^Pod Security labels on / })
    expect(within(psa).getByRole('row', { name: /^shop/ })).toHaveTextContent('shopprivilegedNot labelledbaseline')
    expect(within(psa).getByRole('row', { name: /^batch/ })).toHaveTextContent('Unknown (labels bounded)')
    const exposed = screen.getByRole('region', { name: /^Externally reachable Services on / })
    expect(within(exposed).getByRole('link', { name: 'demo/web' })).toHaveAttribute('href', expect.stringContaining('kind=services&item=web-svc-uid'))
    expect(within(exposed).getByRole('row', { name: /shop\/api/ })).toHaveTextContent('Every node address')
    const refs = screen.getByRole('region', { name: /^Image references on / })
    expect(within(refs).getAllByRole('row')[1]).toHaveTextContent('ghcr.io/openkubes/node-agent:latestlatest')
  })

  it('narrows to the selected namespace; Nodes stay cluster-scoped', async () => {
    serve()
    await show()
    fireEvent.change(screen.getByRole('combobox', { name: 'Namespace' }), { target: { value: 'demo' } })
    expect(within(tile('Namespaces without enforced Pod Security')).getByText('0/1')).toBeInTheDocument()
    expect(within(tile('Externally reachable Services')).getByText('1')).toBeInTheDocument()
    expect(screen.getByText('Nodes are cluster-scoped: the namespace filter does not apply.')).toBeInTheDocument()
    expect(window.location.hash).toMatch(/namespace=demo/)
  })

  it('withholds indicators for kinds a namespace-limited session is not released', async () => {
    serve(value => {
      value.kinds.namespaces = { status: 'withheld', truncated: false, items: [] }
      value.kinds.nodes = { status: 'withheld', truncated: false, items: [] }
    })
    await show()
    expect(within(tile('Namespaces without enforced Pod Security')).getByText('—')).toBeInTheDocument()
    expect(tile('Namespaces without enforced Pod Security')).toHaveTextContent("Hidden — you don't have access")
    // NetworkPolicy coverage needs the Namespaces too: the reason names the kind that is missing.
    expect(screen.getAllByRole('alert').map(alert => alert.textContent)).toEqual([
      "Hidden — you don't have access to Namespaces. No indicator is shown; this does not mean that none applies.",
      "Hidden — you don't have access to Namespaces. No indicator is shown; this does not mean that none applies.",
      "Hidden — you don't have access to Nodes. No indicator is shown; this does not mean that none applies.",
    ].map(text => expect.stringContaining(text)))
  })

  it('reads Ingress TLS and NetworkPolicy coverage, with no figure when a Developer is not granted NetworkPolicies', async () => {
    await show()
    expect(within(tile('Ingresses without TLS')).getByText('1')).toBeInTheDocument()
    const coverage = screen.getByRole('table', { name: /NetworkPolicy coverage on/ })
    expect(within(coverage).getByRole('rowheader', { name: 'demo' }).closest('tr')).toHaveTextContent('2Ingress')
    expect(within(coverage).getByRole('rowheader', { name: 'shop' }).closest('tr')).toHaveTextContent('None')
    expect(within(tile('Namespaces without a NetworkPolicy')).getByText('2/3')).toBeInTheDocument()
    expect(screen.getByRole('table', { name: /Ingresses on/ })).toHaveTextContent('No TLS')
    expect(document.body).not.toHaveTextContent(/secretName|tls-secret/)
  })

  it('withholds NetworkPolicy coverage when the session is not granted NetworkPolicies', async () => {
    serve(value => { value.kinds.networkpolicies = { status: 'withheld', truncated: false, items: [] } })
    await show()
    expect(within(tile('Namespaces without a NetworkPolicy')).getByText('—')).toBeInTheDocument()
    expect(screen.getByRole('alert')).toHaveTextContent("Hidden — you don't have access to NetworkPolicies.")
  })
})
