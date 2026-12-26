import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import type { ReactNode } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ResourceInventory } from '../../../bff/resourceInventory.mjs'
import type { WorkloadInventory } from '../../../bff/workloadInventory.mjs'
import overviewExample from '../../../contracts/presentation/v0alpha1/examples/platform-overview.json'
import { ConsoleDataError } from '../../data/bffAdapter'
import { consoleData } from '../../data/consoleData'
import { platformFixture } from '../../data/fixtures'
import { DEFAULT_DEPLOYMENT_POLICY, DeploymentPolicyProvider } from '../../deploymentPolicy'
import type { PlatformSnapshot } from '../../domain/contracts'
import type { PlatformOverviewData } from '../../domain/presentationContract'
import { resourceInventoryFixture } from './fixture'
import { KINDS } from './model'
import ResourceExplorer from './ResourceExplorer'

const observedAt = '2026-12-24T10:00:00Z'
type Result = { resources?: ResourceInventory, workload?: WorkloadInventory }
const snapshot = (source: 'bff' | 'fixture' = 'bff'): PlatformSnapshot => {
  const data = structuredClone(platformFixture)
  Object.assign(data, { source, freshness: 'Current', generatedAt: observedAt })
  for (const cluster of data.clusters) cluster.freshness = 'Current'
  data.overview = structuredClone(overviewExample.data) as PlatformOverviewData
  return data
}
const original = consoleData.getResourceInventory
const serve = (result: (clusterId: string) => Result | Promise<Result>) => {
  const read = vi.fn(async (clusterId: string) => result(clusterId))
  consoleData.getResourceInventory = read as typeof consoleData.getResourceInventory
  return read
}
const full = (mutate: (inventory: ReturnType<typeof resourceInventoryFixture>) => void = () => {}) => (clusterId: string) => {
  const inventory = resourceInventoryFixture(clusterId, observedAt)
  mutate(inventory)
  return { resources: inventory }
}
const show = async (data = snapshot(), generation = 1, onSessionEnded = vi.fn(), wrapper?: ({ children }: { children: ReactNode }) => ReactNode) => {
  render(<ResourceExplorer data={data} generation={generation} onSessionEnded={onSessionEnded}/>, wrapper ? { wrapper } : undefined)
  await waitFor(() => expect(screen.queryByText(/Loading the resource inventory/)).not.toBeInTheDocument())
}
const kinds = () => screen.getByRole('navigation', { name: 'Resource kinds' })
const openKind = (label: string) => fireEvent.click(within(kinds()).getByRole('button', { name: new RegExp(`^${label}`) }))
const rowNames = (label: RegExp) => within(screen.getByRole('region', { name: label })).getAllByRole('row').slice(1).map(row => row.querySelector('th')?.textContent)
const drawer = () => screen.getByRole('dialog')
const tab = (name: string) => fireEvent.click(within(drawer()).getByRole('tab', { name }))

afterEach(() => { cleanup(); consoleData.getResourceInventory = original; window.history.replaceState(null, '', '#/addons/resource-explorer') })

describe('Resource Explorer: all kinds of the default resource inventory', () => {
  it('navigates all twelve kinds with counts and a consistent table', async () => {
    serve(full())
    await show()
    const buttons = within(kinds()).getAllByRole('button')
    expect(buttons.map(button => button.firstChild?.textContent)).toEqual(KINDS.map(kind => kind.label))
    expect(within(kinds()).getByRole('button', { name: 'Pods 7' })).toHaveAttribute('aria-pressed', 'true')
    for (const kind of KINDS) {
      openKind(kind.label)
      const table = screen.getByRole('region', { name: new RegExp(`^${kind.label} on `) })
      const headers = within(table).getAllByRole('columnheader').map(header => header.textContent?.replace(/[▲▼↕]/g, ''))
      expect(headers[0]).toBe('Name')
      expect(headers).toContain('Status')
      expect(headers.at(-1)).toBe('Age')
      expect(headers.includes('Namespace')).toBe(kind.namespaced)
    }
    openKind('Nodes')
    expect(rowNames(/^Nodes on /)).toEqual(['control-plane-1', 'worker-1', 'worker-2'])
    expect(within(screen.getByRole('button', { name: 'worker-2' }).closest('tr')!).getByText('Unknown')).toHaveClass('status-unknown')
  })

  it('shows status badges derived from released fields', async () => {
    serve(full())
    await show()
    const pods = screen.getByRole('region', { name: /^Pods on / })
    const row = (name: string) => within(pods).getByRole('button', { name }).closest('tr')!
    expect(within(row('api-5f6b8-kq2xz')).getByText('CrashLoopBackOff')).toHaveClass('status-failed')
    expect(within(row('web-7c9d5-abcde')).getByText('Running')).toHaveClass('status-ready')
    expect(within(row('nightly-report-29012400-xk2mt')).getByText('Completed')).toHaveClass('status-ready')
    expect(within(row('reindex-pv8qd')).getByText('Pending')).toHaveClass('status-pending')
    openKind('Deployments')
    expect(within(screen.getByRole('region', { name: /^Deployments on / })).getByText('Unavailable')).toHaveClass('status-failed')
  })

  it('filters by namespace and name in the view only and writes the namespace to the address', async () => {
    serve(full())
    await show()
    fireEvent.change(screen.getByRole('combobox', { name: 'Namespace' }), { target: { value: 'demo' } })
    expect(rowNames(/^Pods on /)).toEqual(['web-7c9d5-abcde', 'web-7c9d5-fghij', 'db-0'])
    expect(screen.getByText('3 of 7 Pods')).toBeInTheDocument()
    expect(window.location.hash).toContain('namespace=demo')
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'db' } })
    expect(rowNames(/^Pods on /)).toEqual(['db-0'])
    openKind('Nodes')
    expect(screen.getByText('Nodes are cluster-wide: the namespace filter does not apply.')).toBeInTheDocument()
    expect(rowNames(/^Nodes on /)).toHaveLength(3)
  })

  it('opens a detail drawer with released fields only, and navigates Deployment → ReplicaSet → Pod → Service', async () => {
    serve(full())
    await show()
    openKind('Deployments')
    fireEvent.click(screen.getByRole('button', { name: 'web' }))
    expect(drawer()).toHaveAccessibleName('web')
    expect(within(drawer()).getByRole('region', { name: 'web fields' })).toHaveTextContent('RollingUpdate')
    expect(drawer()).not.toHaveTextContent(/apiVersion|annotations:|env:|podIP/)
    tab('Conditions')
    expect(within(drawer()).getByText('MinimumReplicasAvailable')).toBeInTheDocument()
    tab('Related')
    expect(within(drawer()).getByText('ScalingReplicaSet')).toBeInTheDocument()
    fireEvent.click(within(drawer()).getByRole('button', { name: 'web-7c9d5' }))
    expect(drawer()).toHaveAccessibleName('web-7c9d5')
    expect(window.location.hash).toContain('kind=replicasets')
    tab('Related')
    fireEvent.click(within(drawer()).getByRole('button', { name: 'web-7c9d5-abcde' }))
    expect(drawer()).toHaveAccessibleName('web-7c9d5-abcde')
    expect(window.location.hash).toContain('pod=web-7c9d5-abcde-uid')
    tab('Containers')
    expect(within(drawer()).getByText('ghcr.io/openkubes/demo-web:1.4.2')).toBeInTheDocument()
    tab('Related')
    const relations = within(drawer()).getByRole('list', { name: 'web-7c9d5-abcde relationships' })
    expect(relations).toHaveTextContent('Selected by')
    expect(relations).toHaveTextContent('Runs on')
    fireEvent.click(within(relations).getByRole('button', { name: 'web' }))
    expect(drawer()).toHaveAccessibleName('web')
    expect(screen.getByRole('region', { name: /^Services on / })).toBeInTheDocument()
    tab('Ports')
    expect(within(drawer()).getByRole('cell', { name: '8080' })).toBeInTheDocument()
    tab('Related')
    expect(within(drawer()).getByRole('list', { name: 'web relationships' })).toHaveTextContent('Selects')
    tab('Labels')
    expect(within(drawer()).getByRole('region', { name: 'web labels' })).toHaveTextContent('app')
    fireEvent.keyDown(drawer(), { key: 'Escape' })
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })

  it('links CronJob → Job → Pod; an owner that is not released is never named', async () => {
    serve(full(inventory => { inventory.kinds.replicasets = { status: 'withheld', truncated: false, items: [] } }))
    await show()
    openKind('CronJobs')
    fireEvent.click(screen.getByRole('button', { name: 'nightly-report' }))
    tab('Related')
    fireEvent.click(within(drawer()).getByRole('button', { name: 'nightly-report-29012400' }))
    tab('Related')
    expect(within(drawer()).getByRole('button', { name: 'nightly-report' })).toBeInTheDocument()
    expect(within(drawer()).getByRole('button', { name: 'nightly-report-29012400-xk2mt' })).toBeInTheDocument()
    fireEvent.keyDown(drawer(), { key: 'Escape' })
    openKind('Pods')
    fireEvent.click(screen.getByRole('button', { name: 'web-7c9d5-abcde' }))
    tab('Related')
    // ReplicaSets are withheld: the owner reads "Hidden", and its name appears nowhere in the drawer.
    expect(within(drawer()).getByText('Hidden')).toBeInTheDocument()
    expect(within(drawer()).queryByRole('button', { name: 'web-7c9d5' })).not.toBeInTheDocument()
    expect(drawer().innerHTML).not.toMatch(/web-7c9d5(?!-)/)
  })

  it('never names a target the session may not list in its namespace (hidden-target rule, browser side)', async () => {
    // Services are released in shop only; Deployments are withheld: the demo Ingress backend and HPA target stay unnamed.
    serve(full(inventory => {
      inventory.kinds.services = { ...inventory.kinds.services, items: inventory.kinds.services.items.filter(item => item.namespace === 'shop'), releasedNamespaces: ['shop'] }
      inventory.kinds.deployments = { status: 'withheld', truncated: false, items: [] }
    }))
    await show()
    openKind('Ingresses')
    const web = screen.getAllByRole('button', { name: 'web' })[0]
    expect(web.closest('tr')).toHaveTextContent('Hidden')
    fireEvent.click(web)
    expect(drawer()).toHaveTextContent('Backend ServicesHidden')
    tab('Related')
    expect(within(drawer()).getByText('Hidden')).toBeInTheDocument()
    fireEvent.keyDown(drawer(), { key: 'Escape' })
    openKind('HorizontalPodAutoscalers')
    expect(screen.getAllByText('Deployment/Hidden').length).toBeGreaterThan(0)
    expect(document.body.innerHTML).not.toMatch(/Deployment\/web/)
    openKind('Ingresses')
    // The shop Ingress backend is released: named and linked.
    fireEvent.click(screen.getByRole('button', { name: 'api' }))
    tab('Related')
    expect(within(drawer()).getByRole('button', { name: 'api' })).toBeInTheDocument()
  })

  it('reads a server-redacted reference as Hidden, never as none', async () => {
    serve(full(inventory => {
      inventory.kinds.nodes = { status: 'withheld', truncated: false, items: [] }
      inventory.kinds.pods.items[0] = { ...inventory.kinds.pods.items[0], nodeName: null, hiddenReferences: ['nodeName'] }
      inventory.kinds.pods.items[6] = { ...inventory.kinds.pods.items[6], nodeName: null }
    }))
    await show()
    openKind('Pods')
    const row = (name: string) => screen.getByRole('button', { name }).closest('tr')!
    expect(row('web-7c9d5-abcde')).toHaveTextContent('Hidden')
    expect(row('reindex-pv8qd')).not.toHaveTextContent('Hidden')
    expect(document.body).not.toHaveTextContent('worker-1')
  })

  it('states forbidden, unavailable, withheld and truncated kinds honestly', async () => {
    serve(full(inventory => {
      inventory.kinds.jobs = { status: 'forbidden', truncated: false, items: [] }
      inventory.kinds.cronjobs = { status: 'unavailable', truncated: false, items: [] }
      inventory.kinds.nodes = { status: 'withheld', truncated: false, items: [] }
      inventory.kinds.services = { status: 'withheld', truncated: false, items: [] }
      inventory.kinds.pods.truncated = true
    }))
    await show()
    expect(within(kinds()).getByRole('button', { name: 'Pods 7+' })).toBeInTheDocument()
    expect(screen.getByText(/Only part of the Pods list is shown/)).toBeInTheDocument()
    openKind('Jobs')
    expect(screen.getByRole('status')).toHaveTextContent('not allowed to list Jobs, so none are shown. Some may still exist.')
    openKind('CronJobs')
    expect(screen.getByRole('status')).toHaveTextContent('CronJobs are not reported by this cluster')
    openKind('Nodes')
    expect(screen.getByRole('alert')).toHaveTextContent('Hidden — you don\'t have access. Nodes are cluster-wide and are not shown to accounts limited to specific namespaces.')
    openKind('Services')
    expect(screen.getByRole('alert')).toHaveTextContent('Kubernetes does not allow you to list Services in your namespaces')
    expect(screen.queryByRole('region', { name: /^Services on / })).not.toBeInTheDocument()
  })

  it('restores cluster, kind, namespace and item from the address and ignores values that are not released', async () => {
    serve(full())
    const data = snapshot()
    window.history.replaceState(null, '', `#/addons/resource-explorer?cluster=${data.clusters[1].id}&namespace=demo&kind=services&item=web-svc-uid`)
    await show(data)
    expect(screen.getByRole('combobox', { name: 'Cluster' })).toHaveValue(data.clusters[1].id)
    expect(drawer()).toHaveAccessibleName('web')
    expect(rowNames(/^Services on /)).toEqual(['web', 'db'])
    cleanup()
    window.history.replaceState(null, '', '#/addons/resource-explorer?kind=secrets&namespace=elsewhere&pod=not-released')
    await show(data, 2)
    expect(within(kinds()).getByRole('button', { name: /^Pods/ })).toHaveAttribute('aria-pressed', 'true')
    expect(rowNames(/^Pods on /)).toHaveLength(7)
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    cleanup()
    window.history.replaceState(null, '', '#/addons/resource-explorer?cluster=cluster-not-released')
    await show(data, 3)
    expect(screen.getByRole('status')).toHaveTextContent('no longer available to this session')
  })

  it('makes opening an item a history step that Back returns from', async () => {
    serve(full())
    await show()
    const before = window.history.length
    fireEvent.click(screen.getByRole('button', { name: 'db-0' }))
    expect(window.location.hash).toContain('pod=db-0-uid')
    expect(window.history.length).toBe(before + 1)
    await act(async () => {
      const back = new Promise(resolve => window.addEventListener('popstate', resolve, { once: true }))
      window.history.back()
      await back
    })
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })
})

describe('Resource Explorer: reads, fallback and non-data states', () => {
  it('reads the primary cluster through the overview and enrolled clusters through the selector', async () => {
    const read = serve(full())
    await show()
    expect(read).toHaveBeenCalledWith(snapshot().clusters[0].id, false, expect.any(AbortController))
    cleanup()
    const enrolled = ({ children }: { children: ReactNode }) =>
      <DeploymentPolicyProvider policy={{ ...DEFAULT_DEPLOYMENT_POLICY, enrollmentAvailable: true }}>{children}</DeploymentPolicyProvider>
    const selected = serve(full())
    await show(snapshot(), 2, vi.fn(), enrolled)
    expect(selected).toHaveBeenCalledWith(snapshot().clusters[0].id, true, expect.any(AbortController))
  })

  it('shows the released Producer\'s workload inventory as Deployments, ReplicaSets, Pods and Events', async () => {
    serve(clusterId => ({ workload: { schema: 'openkubes.workload-inventory/v1', clusterId, status: 'observed', observedAt, deployments: [{
      name: 'web', uid: 'web-uid', resourceVersion: '1', namespace: 'shop', readiness: 'Ready', desiredReplicas: 1, availableReplicas: 1, events: null,
      replicaSets: [{ name: 'web-rs', uid: 'web-rs-uid', resourceVersion: '1', readiness: 'Ready' }],
      pods: [{ name: 'web-1', uid: 'web-1-uid', resourceVersion: '1', replicaSet: 'web-rs', replicaSetUid: 'web-rs-uid', phase: 'Running', readiness: 'Ready',
        containers: [{ name: 'app', state: 'running', reason: null, ready: true, restartCount: 2 }], events: [{ uid: 'e1', type: 'Warning', reason: 'BackOff', count: 3, observedAt }] }],
    }] } }))
    await show()
    expect(screen.getByText(/reports the workload inventory only/)).toBeInTheDocument()
    expect(rowNames(/^Pods on /)).toEqual(['web-1'])
    openKind('Events')
    expect(rowNames(/^Events on /)).toHaveLength(1)
    openKind('Services')
    expect(screen.getByRole('status')).toHaveTextContent('Services are not reported by this cluster')
    openKind('Pods')
    fireEvent.click(screen.getByRole('button', { name: 'web-1' }))
    tab('Related')
    fireEvent.click(within(drawer()).getByRole('button', { name: 'web-rs' }))
    expect(drawer()).toHaveAccessibleName('web-rs')
  })

  it('prefers the resource inventory when both are released', async () => {
    serve(clusterId => ({ ...full()(clusterId), workload: { schema: 'openkubes.workload-inventory/v1', clusterId, status: 'observed', observedAt, deployments: [] } }))
    await show()
    expect(screen.queryByText(/reports the workload inventory only/)).not.toBeInTheDocument()
    expect(rowNames(/^Pods on /)).toHaveLength(7)
  })

  it('withholds rows for a stale observation, an unavailable inventory, 403 and nothing released; 401 ends the session', async () => {
    const read = serve(full())
    const stale = snapshot()
    stale.clusters[0].freshness = 'Stale'
    await show(stale)
    expect(screen.getByRole('status')).toHaveTextContent('out of date')
    expect(read).not.toHaveBeenCalled()
    cleanup()
    serve(clusterId => ({ resources: { schema: 'openkubes.resource-inventory/v1', clusterId, status: 'unavailable' } }))
    await show(snapshot(), 2)
    expect(screen.getByRole('status')).toHaveTextContent('does not report its resources right now')
    cleanup()
    serve(() => { throw new ConsoleDataError('denied', 'FORBIDDEN', false) })
    await show(snapshot(), 3)
    expect(screen.getByRole('alert')).toHaveTextContent('you don\'t have access to the resources')
    cleanup()
    serve(() => ({}))
    await show(snapshot(), 4)
    expect(screen.getByRole('status')).toHaveTextContent('are available to you')
    cleanup()
    const ended = vi.fn()
    serve(() => { throw new ConsoleDataError('ended', 'UNAUTHENTICATED', false) })
    render(<ResourceExplorer data={snapshot()} generation={5} onSessionEnded={ended}/>)
    await waitFor(() => expect(ended).toHaveBeenCalled())
  })

  it('keeps the view and its selections while a background refresh is read, then shows the new answer', async () => {
    let release: () => void = () => {}
    serve(full())
    const { rerender } = render(<ResourceExplorer data={snapshot()} generation={10} onSessionEnded={vi.fn()}/>)
    await screen.findByRole('region', { name: /^Pods on / })
    fireEvent.change(screen.getByRole('combobox', { name: 'Namespace' }), { target: { value: 'shop' } })
    serve(clusterId => new Promise<Result>(resolve => { release = () => resolve(full()(clusterId)) }))
    rerender(<ResourceExplorer data={snapshot()} generation={11} onSessionEnded={vi.fn()}/>)
    // No loading state replaces the view: the namespace selection and rows stay while the refresh is read.
    expect(screen.queryByText(/Loading the resource inventory/)).not.toBeInTheDocument()
    expect(screen.getByRole('combobox', { name: 'Namespace' })).toHaveValue('shop')
    expect(screen.getByRole('region', { name: /^Pods on / })).toBeInTheDocument()
    await act(async () => release())
    expect(screen.getByRole('combobox', { name: 'Namespace' })).toHaveValue('shop')
    expect(screen.getByRole('region', { name: /^Pods on / })).toBeInTheDocument()
  })

  it('labels fixture mode as sample data', async () => {
    consoleData.getResourceInventory = original
    await show(snapshot('fixture'))
    expect(screen.getByText(/Sample data · Observed/)).toBeInTheDocument()
    expect(screen.getAllByRole('note')[0]).toHaveTextContent('Fixture mode: illustrative sample data')
    expect(within(kinds()).getAllByRole('button')).toHaveLength(KINDS.length)
  })
})

// ADR-046 amendment (final access model): the namespace selector follows the server-filtered inventory. A Developer sees
// "All namespaces" (their authorized namespaces only) plus each authorized namespace; a Super Admin (inventory.all)
// sees every namespace, protected ones included.
describe('Resource Explorer: namespace scope per product role', () => {
  type Inventory = ReturnType<typeof resourceInventoryFixture>
  const withPlatformNamespaces = (inventory: Inventory) => {
    for (const name of ['kube-system', 'openkubes-system', 'argocd']) {
      inventory.kinds.namespaces.items.push({ ...inventory.kinds.namespaces.items[0], name, uid: `${name}-ns-uid`, labels: { 'kubernetes.io/metadata.name': name } })
      inventory.kinds.pods.items.push({ ...inventory.kinds.pods.items[0], name: `${name}-pod`, namespace: name, uid: `${name}-pod-uid`, ownerRefs: [] })
    }
    return inventory
  }
  const options = () => within(screen.getByRole('combobox', { name: 'Namespace' })).getAllByRole('option').map(option => option.textContent)

  it('Developer: offers "All namespaces" plus exactly the authorized namespaces; "All" shows their union only', async () => {
    // What the BFF release filter (R1, bff/security/finalAccessModel.test.ts) returns for a Developer assigned demo and
    // batch where Kubernetes allows list: only those namespaces' rows, the Namespaces kind limited to them, Nodes withheld.
    serve(clusterId => {
      const inventory = withPlatformNamespaces(resourceInventoryFixture(clusterId, observedAt))
      const assigned = ['demo', 'batch']
      const kinds = inventory.kinds as unknown as Record<string, { status: string, truncated: boolean, items: { name: string, namespace?: string }[] }>
      for (const [key, value] of Object.entries(kinds)) {
        if (key === 'nodes') kinds[key] = { status: 'withheld', truncated: false, items: [] }
        else if (key === 'namespaces') value.items = value.items.filter(item => assigned.includes(item.name))
        else value.items = value.items.filter(item => assigned.includes(item.namespace ?? ''))
      }
      return { resources: inventory }
    })
    await show()
    expect(options()).toEqual(['All namespaces', 'batch', 'demo'])
    expect(screen.getByRole('combobox', { name: 'Namespace' })).toHaveValue('')
    const all = rowNames(/^Pods on /)
    expect(all).toEqual(expect.arrayContaining(['web-7c9d5-abcde', 'db-0']))
    expect(all.some(name => /^(api|node-agent|kube-system|openkubes-system|argocd)/.test(name ?? ''))).toBe(false)
    fireEvent.change(screen.getByRole('combobox', { name: 'Namespace' }), { target: { value: 'batch' } })
    expect(rowNames(/^Pods on /).every(name => !['web-7c9d5-abcde', 'db-0'].includes(name ?? ''))).toBe(true)
    openKind('Namespaces')
    expect(screen.getByRole('combobox', { name: 'Namespace' })).toBeInTheDocument()
    fireEvent.change(screen.getByRole('combobox', { name: 'Namespace' }), { target: { value: '' } })
    expect(rowNames(/^Namespaces on /).sort()).toEqual(['batch', 'demo'])
  })

  it('Super Admin: offers "All namespaces" plus every namespace, protected ones included', async () => {
    serve(clusterId => ({ resources: withPlatformNamespaces(resourceInventoryFixture(clusterId, observedAt)) }))
    await show()
    expect(options()).toEqual(['All namespaces', 'argocd', 'batch', 'demo', 'kube-system', 'openkubes-system', 'shop'])
    expect(rowNames(/^Pods on /)).toEqual(expect.arrayContaining(['kube-system-pod', 'openkubes-system-pod', 'argocd-pod', 'api-5f6b8-kq2xz']))
    fireEvent.change(screen.getByRole('combobox', { name: 'Namespace' }), { target: { value: 'kube-system' } })
    expect(rowNames(/^Pods on /)).toEqual(['kube-system-pod'])
  })
})
