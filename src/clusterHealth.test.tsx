import { fireEvent, render, screen, within } from '@testing-library/react'
import { expect, it } from 'vitest'
import { normalizeWorkloadInventory, type WorkloadInventory } from '../bff/workloadInventory.mjs'
import { normalizeResourceInventory, type ResourceInventory } from '../bff/resourceInventory.mjs'
// @ts-expect-error The BFF release filter is plain ESM without declarations; OK-280 exercises the real filter.
import { restrictResourceInventory } from '../bff/security/assignments.mjs'
import producerFixture from '../bff/fixtures/resource-inventory-producer-417f8b2.json'
import { ClusterHealth, ClusterResources, FleetReadiness } from './clusterHealth'
import { resourceSummary, workloadHealth, type WorkloadHealthView } from './clusterHealthModel'

type Observed = Extract<WorkloadInventory, { status: 'observed' }>

const live = normalizeWorkloadInventory({
  schema: 'openkubes.workload-inventory/v1', clusterId: 'cluster-a', status: 'observed', observedAt: '2026-12-25T10:00:00Z',
  deployments: [{
    name: 'api', uid: 'api-uid', resourceVersion: '2', namespace: 'team-a', readiness: 'Pending', desiredReplicas: 2, availableReplicas: 1,
    replicaSets: [{ name: 'api-rs', uid: 'api-rs-uid', resourceVersion: '1', readiness: 'Pending' }],
    pods: [
      { name: 'api-1', uid: 'p1', resourceVersion: '3', replicaSet: 'api-rs', replicaSetUid: 'api-rs-uid', phase: 'Running', readiness: 'Ready',
        containers: [{ name: 'api', state: 'running', reason: null, ready: true, restartCount: 0 }],
        events: [{ uid: 'n1', type: 'Normal', reason: 'Pulled', count: 1, observedAt: '2026-12-25T09:59:00Z' }] },
      { name: 'api-2', uid: 'p2', resourceVersion: '3', replicaSet: 'api-rs', replicaSetUid: 'api-rs-uid', phase: 'Running', readiness: 'Pending',
        containers: [{ name: 'api', state: 'waiting', reason: 'CrashLoopBackOff', ready: false, restartCount: 9 }],
        events: [{ uid: 'w1', type: 'Warning', reason: 'BackOff', count: 5, observedAt: '2026-12-25T09:00:00Z' }] },
    ],
    events: null,
  }],
}) as Observed

const show = (health: WorkloadHealthView) => render(<ClusterHealth clusterName="kind-a" readiness="Ready"
  readinessBadge={<span className="status status-ready">Ready</span>} readinessNote="Kubernetes v1.31 · Current observation" health={health}/>)

it('shows tiles, a labelled readiness donut, restart hotspots and Warning-first events with coverage', () => {
  show(workloadHealth({ inventory: live, live, loading: false, restricted: false }))
  const section = screen.getByRole('region', { name: 'Cluster health' })
  expect(within(section).getByRole('note')).toHaveTextContent('cover the observed namespaces only (team-a), not the whole cluster')
  expect(within(section).getByRole('note')).toHaveTextContent('CPU and memory usage are not reported.')
  expect(within(section).getByText('Deployments available').closest('article')).toHaveTextContent('0 of 1')
  expect(within(section).getByText('Deployments available').closest('article')).toHaveTextContent('1 of 2 desired replicas available')
  expect(within(section).getByText('Pods ready').closest('article')).toHaveTextContent('1 of 2')
  expect(within(section).getByText('Restarting containers').closest('article')).toHaveTextContent('Most restarts: api (9)')

  expect(screen.getByRole('img', { name: 'Pod readiness: 1 of 2 Pods Ready, 1 Not ready, 0 Failed, 0 Unknown.' })).toBeInTheDocument()
  const legend = screen.getByRole('list', { name: 'Pod readiness by state' })
  expect(within(legend).getAllByRole('listitem').map(item => item.textContent)).toEqual(['Ready1', 'Not ready1', 'Failed0', 'Unknown0'])

  expect(within(screen.getByRole('region', { name: 'Restart hotspots' })).getByRole('rowheader')).toHaveTextContent('apiteam-a/api-2')
  const events = screen.getByRole('region', { name: 'Recent Kubernetes events' })
  const rows = within(events).getAllByRole('row').slice(1)
  expect(rows.map(row => row.querySelector('td')?.textContent)).toEqual(['Warning', 'Normal'])
  expect(rows[0]).toHaveTextContent('BackOff5Podteam-a/api-22026-12-25 09:00:00 UTC')
  expect(screen.getByText(/Events not reported for 1 object\./)).toBeVisible()
  // Sorting stays available through the shared DataTable.
  fireEvent.click(within(events).getByRole('button', { name: /Count/ }))
  expect(within(events).getAllByRole('row')[1]).toHaveTextContent('Pulled')
})

it('names every gap instead of showing zero', () => {
  const { unmount } = show(workloadHealth({ inventory: live, live: undefined, loading: false, restricted: false }))
  expect(screen.getByText('Workload inventory').closest('article')).toHaveTextContent('Stale')
  expect(screen.queryByRole('img')).not.toBeInTheDocument()
  unmount()

  show(workloadHealth({ inventory: undefined, live: undefined, loading: false, restricted: false }))
  expect(screen.getByText('Workload inventory').closest('article')).toHaveTextContent('Not reportedkind-a reports no workload inventory.')
})

it('shows withheld Pods, restarts and events for a restricted session', () => {
  const withheld = { ...live, deployments: live.deployments.map(item => ({ ...item, pods: [], events: null })) }
  show(workloadHealth({ inventory: withheld, live: withheld, loading: false, restricted: true }))
  expect(screen.getByText('Pods ready').closest('article')).toHaveTextContent('Hidden')
  expect(screen.getByText('Restarting containers').closest('article')).toHaveTextContent('Hidden')
  expect(screen.getByRole('article', { name: 'Recent events' })).toHaveTextContent("Kubernetes events are hidden — you don't have access.")
  // Deployments are released and still counted; the withheld children never read as 0.
  expect(screen.getByText('Deployments available').closest('article')).toHaveTextContent('0 of 1')
  expect(screen.getByText('Pods ready').closest('article')?.querySelector('strong')?.textContent).toBe('Hidden')
})

it('renders fleet readiness or Unavailable', () => {
  const { unmount } = render(<FleetReadiness readiness={{ state: 'observed', value: { Ready: 2, Pending: 0, Failed: 1, Unknown: 0, total: 3 } }}/>)
  expect(screen.getByRole('img', { name: 'Cluster readiness: 2 of 3 clusters Ready, 0 Pending, 1 Failed, 0 Unknown.' })).toBeInTheDocument()
  unmount()
  render(<FleetReadiness readiness={{ state: 'unavailable' }}/>)
  expect(screen.getByRole('region', { name: 'Fleet readiness' })).toHaveTextContent('Unavailable')
})

it('shows cluster resources as counts with plain gap labels: Hidden, Not reported, never zero', async () => {
  const { ClusterResources } = await import('./clusterHealth')
  const { rerender } = render(<ClusterResources observedAt="2026-12-25T10:00:00Z" summary={{
    nodes: { state: 'observed', value: { total: 3, good: 2, truncated: false } },
    namespaces: { state: 'observed', value: { total: 4, good: null, truncated: true } },
    pods: { state: 'withheld' },
    deployments: { state: 'not-reported' },
  }}/>)
  const section = screen.getByRole('region', { name: 'Cluster resources' })
  const tile = (label: string) => within(section).getByText(label, { selector: '.metric-top span' }).closest('article')!
  expect(tile('Nodes')).toHaveTextContent('2 of 3')
  expect(tile('Nodes')).toHaveTextContent('2 ready')
  expect(tile('Namespaces')).toHaveTextContent('4+')
  expect(tile('Namespaces')).toHaveTextContent('list limit reached, more may exist')
  expect(tile('Pods')).toHaveTextContent("HiddenHidden — you don't have access.")
  expect(tile('Deployments')).toHaveTextContent('Not reportedNot reported by this cluster.')
  rerender(<ClusterResources state="loading"/>)
  expect(within(screen.getByRole('region', { name: 'Cluster resources' })).getAllByText('Refreshing')).toHaveLength(4)
})

// OK-280: the release filter clears the cluster-wide truncation hint for a namespace-limited session (confidentiality),
// so its count can never claim a total: a permitted namespace past the Producer's bound would otherwise read "0 of 0"
// exactly like an empty cluster, while an administrator sees "list limit reached". Restricted wording is the same
// whether or not the list was cut off, so it reveals nothing about namespaces outside the assignment.
it('presents namespace-limited resource counts as what was listed, the same with and without upstream truncation', () => {
  const base = producerFixture.resourceInventory
  const pod = (namespace: string, index: number) => ({ ...structuredClone(base.kinds.pods.items[0]), namespace, name: `p-${index}`, uid: `uid-${namespace}-${index}`, ownerReferences: [] })
  const pods = (truncated: boolean) => {
    const input = structuredClone(base)
    // 500 Pods (the bound) in a foreign namespace; the permitted namespace 'quiet' holds Pods only past the bound.
    input.kinds.pods = { status: 'observed', truncated, items: Array.from({ length: 500 }, (_, index) => pod('busy', index)) }
    const full = normalizeResourceInventory(input)
    const restricted: ResourceInventory = normalizeResourceInventory(restrictResourceInventory(full, new Set(['quiet']), (namespace: string, kind: string) =>
      namespace === 'quiet' && kind === 'pods'), { released: true })
    expect(JSON.stringify(restricted)).not.toContain('busy')
    return { full, restricted }
  }
  const tileText = (inventory: ResourceInventory) => {
    if (inventory.status !== 'observed') throw new Error('expected an observed inventory')
    const { unmount } = render(<ClusterResources summary={resourceSummary(inventory.kinds)} observedAt={inventory.observedAt} workloadsOnly/>)
    const text = screen.getByText('Pods').closest('.health-tile')?.textContent
    unmount()
    return text
  }
  const complete = pods(false)
  const cut = pods(true)
  expect(tileText(cut.full)).toContain('list limit reached, more may exist')
  expect(tileText(complete.full)).not.toContain('may')
  for (const { restricted } of [complete, cut]) {
    expect(tileText(restricted)).toBe('Pods0 of 00 running and ready · listed in the namespaces you can access; the list may be incomplete')
  }
})
