import { explorerHref } from '../shared/explorerHref'
import { describe, expect, it } from 'vitest'
import { resourceInventoryFixture } from '../resourceExplorer/fixture'
import { eventObject, formatBytes, formatCores, nodeResources, overview, parseQuantity, reasons } from './model'

const inventory = () => resourceInventoryFixture('cluster-a', '2026-12-25T10:00:00Z')

describe('Observability model: figures from the released inventory only', () => {
  it('summarizes nodes, Pods, workloads and warning events', () => {
    const summary = overview(inventory(), '')
    expect(summary.nodes).toMatchObject({ status: 'observed', total: 3, ready: 2, cordoned: 1, pressure: 1, atLeast: false })
    expect(summary.pods).toMatchObject({ total: 7, failing: 1, phases: { Running: 5, Pending: 1, Succeeded: 1, Failed: 0, Unknown: 0 } })
    expect(summary.workloads).toEqual({ total: 4, healthy: 2, withheld: false, atLeast: false })
    expect(summary.warnings).toMatchObject({ total: 2, occurrences: 45 })
    expect(summary.restarts.map(item => [item.link.name, item.restarts])).toEqual([['api-5f6b8-kq2xz', 7]])
    // Failures first, then degraded items; each one links to the item itself.
    expect(summary.attention.map(item => `${item.kubernetesKind}/${item.link.name}:${item.status.label}`)).toEqual([
      'Pod/api-5f6b8-kq2xz:CrashLoopBackOff', 'Deployment/api:Unavailable',
      'Node/worker-1:Under pressure', 'Pod/reindex-pv8qd:Pending', 'DaemonSet/node-agent:Progressing', 'Node/worker-2:Unknown',
    ])
  })

  it('narrows namespaced figures to the selected namespace; Nodes stay cluster-scoped', () => {
    const summary = overview(inventory(), 'shop')
    expect(summary.pods.total).toBe(2)
    expect(summary.workloads).toMatchObject({ total: 2, healthy: 0 })
    expect(summary.warnings).toMatchObject({ total: 1, occurrences: 42 })
    expect(summary.nodes.total).toBe(3)
  })

  it('gives no figure for kinds the session is not released, and marks bounded kinds', () => {
    const value = inventory()
    value.kinds.nodes = { status: 'withheld', truncated: false, items: [] }
    value.kinds.statefulsets = { status: 'forbidden', truncated: false, items: [] }
    value.kinds.events = { status: 'unavailable', truncated: false, items: [] }
    value.kinds.pods.truncated = true
    const summary = overview(value, '')
    expect(summary.nodes).toMatchObject({ status: 'withheld', total: null })
    expect(summary.warnings).toMatchObject({ total: null, occurrences: null })
    expect(summary.workloads).toMatchObject({ total: 3, withheld: true })
    expect(summary.pods.atLeast).toBe(true)
    expect(nodeResources(value)).toMatchObject({ status: 'withheld', rows: [], capacity: { cpu: null } })
  })

  it('reads Kubernetes quantities and totals declared node resources', () => {
    expect(['3800m', '8', '15Gi', '110', '1e3', '1.5G', '0.5', 'abc', '', null].map(value => parseQuantity(value)))
      .toEqual([3.8, 8, 15 * 2 ** 30, 110, 1000, 1.5e9, 0.5, null, null, null])
    const totals = nodeResources(inventory())
    expect(formatCores(totals.capacity.cpu)).toBe('20 cores')
    expect(formatCores(totals.allocatable.cpu)).toBe('19.4 cores')
    expect(formatBytes(totals.allocatable.memory)).toBe('77 GiB')
    expect(totals.allocatable.pods).toBe(330)
  })

  it('leaves a total unknown when one node does not report a value', () => {
    const value = inventory()
    value.kinds.nodes.items[1].allocatable.memory = null
    expect(nodeResources(value).allocatable).toMatchObject({ memory: null, cpu: 19.4 })
  })

  it('ranks event reasons Warnings first and links an event to its released object', () => {
    const value = inventory()
    expect(reasons(value.kinds.events.items).map(item => [item.reason, item.occurrences, item.warning]))
      .toEqual([['BackOff', 42, true], ['FailedScheduling', 3, true], ['ScalingReplicaSet', 1, false]])
    const backoff = value.kinds.events.items[0]
    expect(eventObject(value, backoff)?.link).toMatchObject({ kind: 'pods', uid: 'api-5f6b8-kq2xz-uid' })
    value.kinds.pods.items = value.kinds.pods.items.filter(pod => pod.name !== 'api-5f6b8-kq2xz')
    expect(eventObject(value, backoff)?.link).toBeUndefined()
  })

  it('builds Resource Explorer addresses that open one item', () => {
    expect(explorerHref('cluster-a', { kind: 'pods', uid: 'p-uid', name: 'p' })).toBe('#/addons/resource-explorer?cluster=cluster-a&pod=p-uid')
    expect(explorerHref('cluster-a', { kind: 'nodes', uid: 'n-uid', name: 'n' })).toBe('#/addons/resource-explorer?cluster=cluster-a&kind=nodes&item=n-uid')
  })
})
