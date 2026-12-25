import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import type { ReactNode } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { WorkloadDeployment, WorkloadInventory } from '../../../bff/workloadInventory.mjs'
import overviewExample from '../../../contracts/presentation/v0alpha1/examples/platform-overview.json'
import { ConsoleDataError } from '../../data/bffAdapter'
import { consoleData } from '../../data/consoleData'
import { platformFixture } from '../../data/fixtures'
import { DEFAULT_DEPLOYMENT_POLICY, DeploymentPolicyProvider } from '../../deploymentPolicy'
import type { PlatformSnapshot } from '../../domain/contracts'
import type { PlatformOverviewData } from '../../domain/presentationContract'
import { MAX_DEPLOYMENTS } from './pods'
import ResourceExplorer from './ResourceExplorer'

const observedAt = '2026-12-24T10:00:00Z'
const deployment = (name: string, namespace: string, pods: Array<{ name: string; ready?: boolean | null; restarts?: number | null }>): WorkloadDeployment => ({
  name, uid: `${namespace}-${name}-uid`, resourceVersion: '7', namespace, readiness: 'Ready', desiredReplicas: pods.length, availableReplicas: pods.length,
  replicaSets: [{ name: `${name}-rs`, uid: `${namespace}-${name}-rs-uid`, resourceVersion: '8', readiness: 'Ready' }],
  pods: pods.map(pod => ({
    name: pod.name, uid: `${pod.name}-uid`, resourceVersion: '9', replicaSet: `${name}-rs`, replicaSetUid: `${namespace}-${name}-rs-uid`,
    phase: 'Running', readiness: pod.ready === false ? 'Pending' : 'Ready',
    containers: [{ name: 'app', state: 'running', reason: null, ready: pod.ready ?? true, restartCount: pod.restarts === undefined ? 0 : pod.restarts }],
    events: [{ uid: `${pod.name}-event`, type: 'Normal', reason: 'Started', count: 1, observedAt }],
  })),
  events: null,
})
const observed = (clusterId: string, deployments: WorkloadDeployment[]): WorkloadInventory =>
  ({ schema: 'openkubes.workload-inventory/v1', clusterId, status: 'observed', observedAt, deployments })

const snapshot = (inventory?: (clusterId: string) => WorkloadInventory): PlatformSnapshot => {
  const data = structuredClone(platformFixture)
  Object.assign(data, { source: 'bff', freshness: 'Current', generatedAt: observedAt })
  for (const cluster of data.clusters) cluster.freshness = 'Current'
  data.overview = structuredClone(overviewExample.data) as PlatformOverviewData
  if (inventory) data.overview.workloadInventory = inventory(data.clusters[0].id)
  return data
}
const shopInventory = (clusterId: string) => observed(clusterId, [
  deployment('web', 'shop', [{ name: 'web-1' }, { name: 'web-2', ready: false, restarts: 3 }]),
  deployment('api', 'core', [{ name: 'api-1', restarts: null }]),
])
const enrolled = ({ children }: { children: ReactNode }) =>
  <DeploymentPolicyProvider policy={{ ...DEFAULT_DEPLOYMENT_POLICY, enrollmentAvailable: true }}>{children}</DeploymentPolicyProvider>
const rowNames = () => within(screen.getByRole('region', { name: /^Pods on / })).getAllByRole('row').slice(1).map(row => row.querySelector('th')?.textContent)

// The Explorer keeps its view in the address; every test starts without one.
afterEach(() => { cleanup(); delete consoleData.getWorkloadInventory; window.history.replaceState(null, '', '#/addons/resource-explorer') })

describe('Resource Explorer address', () => {
  it('restores cluster, namespace and Pod from the address and writes filter changes back', () => {
    const data = snapshot(shopInventory)
    window.history.replaceState(null, '', `#/addons/resource-explorer?cluster=${data.clusters[0].id}&namespace=shop&pod=web-2-uid`)
    render(<ResourceExplorer data={data} generation={20} onSessionEnded={vi.fn()}/>)
    expect(rowNames()).toEqual(['web-1', 'web-2'])
    expect(screen.getByRole('region', { name: 'web-2 details' })).toBeInTheDocument()
    fireEvent.change(screen.getByRole('combobox', { name: 'Namespace' }), { target: { value: '' } })
    expect(window.location.hash).toBe(`#/addons/resource-explorer?cluster=${data.clusters[0].id}&pod=web-2-uid`)
  })

  it('ignores address values that are not released: unknown cluster, namespace or Pod select nothing', () => {
    const data = snapshot(shopInventory)
    window.history.replaceState(null, '', '#/addons/resource-explorer?namespace=elsewhere&pod=not-released')
    render(<ResourceExplorer data={data} generation={21} onSessionEnded={vi.fn()}/>)
    expect(rowNames()).toHaveLength(3)
    expect(screen.queryByRole('region', { name: /details$/ })).not.toBeInTheDocument()
    cleanup()
    window.history.replaceState(null, '', '#/addons/resource-explorer?cluster=cluster-not-released')
    render(<ResourceExplorer data={data} generation={22} onSessionEnded={vi.fn()}/>)
    expect(screen.getByRole('status')).toHaveTextContent('no longer available to this session')
  })

  it('makes opening a Pod a history step that Back returns from', async () => {
    render(<ResourceExplorer data={snapshot(shopInventory)} generation={23} onSessionEnded={vi.fn()}/>)
    const before = window.history.length
    fireEvent.click(screen.getByRole('button', { name: 'api-1' }))
    expect(window.location.hash).toContain('pod=api-1-uid')
    expect(window.history.length).toBe(before + 1)
    await act(async () => {
      const back = new Promise(resolve => window.addEventListener('popstate', resolve, { once: true }))
      window.history.back()
      await back
    })
    expect(screen.queryByRole('region', { name: 'api-1 details' })).not.toBeInTheDocument()
    expect(window.location.hash).not.toContain('pod=')
  })
})

describe('Resource Explorer', () => {
  it('lists the released Deployment-owned Pods of one cluster and states the coverage', () => {
    const data = snapshot(shopInventory)
    render(<ResourceExplorer data={data} generation={1} onSessionEnded={vi.fn()}/>)
    expect(screen.getByRole('heading', { level: 1, name: 'Resource Explorer' })).toBeInTheDocument()
    expect(screen.getByRole('combobox', { name: 'Cluster' })).toHaveValue(data.clusters[0].id)
    expect(screen.getByRole('note')).toHaveTextContent('Shows Pods that Deployments own')
    expect(screen.getByRole('note')).toHaveTextContent('up to 24 Deployments and 40 Pods per Deployment')
    expect(screen.getByRole('note')).toHaveTextContent('The namespace filter only narrows this view.')
    expect(rowNames()).toEqual(['api-1', 'web-1', 'web-2'])
    const web2 = screen.getByRole('button', { name: 'web-2' }).closest('tr')!
    expect(Array.from(web2.querySelectorAll('td'), cell => cell.textContent)).toEqual(['shop', 'web', 'Running', 'Pending', '0/1', '3'])
    const api = screen.getByRole('button', { name: 'api-1' }).closest('tr')!
    expect(api.querySelectorAll('td')[5].textContent).toBe('Unknown')
    expect(screen.getByText('3 of 3 Pods')).toBeInTheDocument()
    expect(screen.queryByText(/Some Pods may not be listed/)).not.toBeInTheDocument()
  })

  it('filters by namespace in the view only and closes a detail the filter hides', () => {
    render(<ResourceExplorer data={snapshot(shopInventory)} generation={2} onSessionEnded={vi.fn()}/>)
    fireEvent.click(screen.getByRole('button', { name: 'api-1' }))
    expect(screen.getByRole('region', { name: 'api-1 details' })).toBeInTheDocument()
    fireEvent.change(screen.getByRole('combobox', { name: 'Namespace' }), { target: { value: 'shop' } })
    expect(rowNames()).toEqual(['web-1', 'web-2'])
    expect(screen.getByText('2 of 3 Pods')).toBeInTheDocument()
    expect(screen.queryByRole('region', { name: 'api-1 details' })).not.toBeInTheDocument()
  })

  it('shows only released fields in the Pod detail and no Kubernetes object representation', () => {
    render(<ResourceExplorer data={snapshot(shopInventory)} generation={3} onSessionEnded={vi.fn()}/>)
    const toggle = screen.getByRole('button', { name: 'web-2' })
    fireEvent.click(toggle)
    expect(toggle).toHaveAttribute('aria-expanded', 'true')
    const detail = screen.getByRole('region', { name: 'web-2 details' })
    expect(detail).toHaveTextContent('It is not the Kubernetes object')
    const fields = within(within(detail).getByRole('region', { name: 'web-2 released fields' })).getAllByRole('row')
      .map(row => [row.querySelector('th')?.textContent, row.querySelector('td')?.textContent])
    expect(fields.map(([field]) => field)).toEqual(['Namespace', 'Deployment', 'ReplicaSet', 'Phase', 'Readiness', 'UID', 'Resource version', 'Observed'])
    expect(fields.slice(0, 5)).toEqual([['Namespace', 'shop'], ['Deployment', 'web'], ['ReplicaSet', 'web-rs'], ['Phase', 'Running'], ['Readiness', 'Pending']])
    expect(screen.getByRole('dialog', { name: 'web-2' })).toBeInTheDocument()
    fireEvent.click(within(detail).getByRole('tab', { name: 'Containers & events' }))
    expect(within(detail).getByRole('region', { name: 'web-2 containers' })).toBeInTheDocument()
    expect(within(detail).getAllByRole('region', { name: 'Kubernetes events' }).length).toBeGreaterThan(0)
    expect(document.body.textContent).not.toMatch(/apiVersion|metadata:|spec:|kind: Pod/)
    fireEvent.click(screen.getByRole('button', { name: 'Close web-2' }))
    expect(screen.queryByRole('region', { name: 'web-2 details' })).not.toBeInTheDocument()
  })

  it('warns when the inventory reaches the projection bound', () => {
    const data = snapshot(clusterId => observed(clusterId,
      Array.from({ length: MAX_DEPLOYMENTS }, (_, index) => deployment(`app-${index}`, 'ns', [{ name: `app-${index}-pod` }]))))
    render(<ResourceExplorer data={data} generation={4} onSessionEnded={vi.fn()}/>)
    expect(screen.getByText(/Some Pods may not be listed/)).toBeInTheDocument()
  })

  it('withholds rows when the observation is stale, unavailable or not released', () => {
    const stale = snapshot(shopInventory)
    stale.freshness = 'Stale'
    const view = render(<ResourceExplorer data={stale} generation={5} onSessionEnded={vi.fn()}/>)
    expect(screen.getByRole('status')).toHaveTextContent('is not current. Pods are withheld')
    expect(screen.queryByRole('region', { name: /^Pods on / })).not.toBeInTheDocument()
    view.rerender(<ResourceExplorer data={snapshot(clusterId => ({ schema: 'openkubes.workload-inventory/v1', clusterId, status: 'unavailable' }))} generation={6} onSessionEnded={vi.fn()}/>)
    expect(screen.getByRole('status')).toHaveTextContent('reports its workload inventory as unavailable')
    view.rerender(<ResourceExplorer data={snapshot()} generation={7} onSessionEnded={vi.fn()}/>)
    expect(screen.getByRole('status')).toHaveTextContent('No Pod inventory is released for')
    expect(screen.queryByRole('region', { name: /^Pods on / })).not.toBeInTheDocument()
  })

  it('clears released rows when the selected cluster leaves the authorized scope or another cluster is selected', () => {
    const data = snapshot(shopInventory)
    const view = render(<ResourceExplorer data={data} generation={8} onSessionEnded={vi.fn()}/>)
    expect(rowNames()).toHaveLength(3)
    fireEvent.change(screen.getByRole('combobox', { name: 'Cluster' }), { target: { value: data.clusters[1].id } })
    expect(screen.queryByRole('region', { name: /^Pods on / })).not.toBeInTheDocument()
    fireEvent.change(screen.getByRole('combobox', { name: 'Cluster' }), { target: { value: data.clusters[0].id } })
    expect(rowNames()).toHaveLength(3)
    const narrowed = snapshot(shopInventory)
    narrowed.clusters = narrowed.clusters.slice(1)
    view.rerender(<ResourceExplorer data={narrowed} generation={9} onSessionEnded={vi.fn()}/>)
    expect(screen.getByRole('status')).toHaveTextContent('no longer available to this session')
    expect(screen.queryByRole('region', { name: /^Pods on / })).not.toBeInTheDocument()
    expect(document.body.textContent).not.toContain('web-1')
  })

  it('reads another enrolled cluster through the existing BFF read and handles 403 and 401', async () => {
    const data = snapshot(shopInventory)
    const other = data.clusters[1]
    const read = vi.fn(async (clusterId: string) => observed(clusterId, [deployment('worker', 'jobs', [{ name: 'worker-1' }])]))
    consoleData.getWorkloadInventory = read
    const onSessionEnded = vi.fn()
    render(<ResourceExplorer data={data} generation={10} onSessionEnded={onSessionEnded}/>, { wrapper: enrolled })
    fireEvent.change(screen.getByRole('combobox', { name: 'Cluster' }), { target: { value: other.id } })
    expect(screen.getByRole('status')).toHaveTextContent(`Loading the Pod inventory of ${other.name}`)
    expect(await screen.findByRole('button', { name: 'worker-1' })).toBeInTheDocument()
    expect(read).toHaveBeenLastCalledWith(other.id, expect.any(AbortController))

    read.mockRejectedValueOnce(new ConsoleDataError('Forbidden', 'FORBIDDEN', false))
    fireEvent.change(screen.getByRole('combobox', { name: 'Cluster' }), { target: { value: data.clusters[2].id } })
    expect(await screen.findByRole('alert')).toHaveTextContent(`not permitted to read the Pod inventory of ${data.clusters[2].name}`)
    expect(screen.queryByRole('button', { name: 'worker-1' })).not.toBeInTheDocument()
    expect(onSessionEnded).not.toHaveBeenCalled()

    read.mockRejectedValueOnce(new ConsoleDataError('Session ended', 'UNAUTHENTICATED', false))
    fireEvent.change(screen.getByRole('combobox', { name: 'Cluster' }), { target: { value: other.id } })
    await vi.waitFor(() => expect(onSessionEnded).toHaveBeenCalledOnce())
  })
  it('keeps the namespace filter and open Pod across revalidation while withholding rows until the new read answers', async () => {
    const data = snapshot(shopInventory)
    const other = data.clusters[1]
    let answer!: (value: WorkloadInventory) => void
    const released = observed(other.id, [deployment('worker', 'jobs', [{ name: 'worker-1' }]), deployment('web', 'shop', [{ name: 'web-9' }])])
    const read = vi.fn(async () => released)
    consoleData.getWorkloadInventory = read
    const view = render(<ResourceExplorer data={data} generation={1} onSessionEnded={vi.fn()}/>, { wrapper: enrolled })
    fireEvent.change(screen.getByRole('combobox', { name: 'Cluster' }), { target: { value: other.id } })
    fireEvent.change(await screen.findByRole('combobox', { name: 'Namespace' }), { target: { value: 'jobs' } })
    fireEvent.click(screen.getByRole('button', { name: 'worker-1' }))
    expect(rowNames()).toEqual(['worker-1'])
    read.mockImplementationOnce(() => new Promise(resolve => { answer = resolve }))
    view.rerender(<ResourceExplorer data={snapshot(shopInventory)} generation={2} onSessionEnded={vi.fn()}/>)
    expect(screen.getByRole('status')).toHaveTextContent(`Loading the Pod inventory of ${other.name}`)
    expect(screen.queryByRole('button', { name: 'worker-1' })).not.toBeInTheDocument()
    await act(async () => { answer(released) })
    expect(screen.getByRole('combobox', { name: 'Namespace' })).toHaveValue('jobs')
    expect(rowNames()).toEqual(['worker-1'])
    expect(screen.getByRole('region', { name: 'worker-1 details' })).toBeInTheDocument()
  })
})

describe('Resource Explorer kinds over the released inventory', () => {
  const kindRows = (label: RegExp) => within(screen.getByRole('region', { name: label })).getAllByRole('row').slice(1).map(row => row.querySelector('th')?.textContent)

  it('lists Deployments with replica, ReplicaSet and Pod counts and opens a Deployment drawer with its Pods and events', () => {
    const data = snapshot(shopInventory)
    render(<ResourceExplorer data={data} generation={30} onSessionEnded={vi.fn()}/>)
    fireEvent.click(screen.getByRole('button', { name: 'Deployments' }))
    expect(screen.getByRole('button', { name: 'Deployments' })).toHaveAttribute('aria-pressed', 'true')
    expect(kindRows(/^Deployments on /)).toEqual(['api', 'web'])
    expect(window.location.hash).toContain('kind=deployments')
    const web = screen.getByRole('button', { name: 'web' }).closest('tr')!
    expect(web).toHaveTextContent('2/2')
    fireEvent.click(screen.getByRole('button', { name: 'web' }))
    const detail = screen.getByRole('region', { name: 'web details' })
    expect(within(detail).getByRole('region', { name: 'web released fields' })).toHaveTextContent('shop')
    expect(window.location.hash).toContain('item=shop-web-uid')
    fireEvent.click(within(detail).getByRole('tab', { name: 'Pods' }))
    expect(within(detail).getByRole('region', { name: 'Pods of web' })).toHaveTextContent('web-2')
    fireEvent.click(within(detail).getByRole('tab', { name: 'Events' }))
    expect(within(detail).getByRole('region', { name: 'Kubernetes events' })).toBeInTheDocument()
    expect(document.body.textContent).not.toMatch(/apiVersion|metadata:|spec:/)
    fireEvent.click(screen.getByRole('button', { name: 'Close web' }))
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('lists ReplicaSets with their Pods and applies the shared namespace filter', () => {
    render(<ResourceExplorer data={snapshot(shopInventory)} generation={31} onSessionEnded={vi.fn()}/>)
    fireEvent.click(screen.getByRole('button', { name: 'ReplicaSets' }))
    expect(kindRows(/^ReplicaSets on /)).toEqual(['api-rs', 'web-rs'])
    fireEvent.change(screen.getByRole('combobox', { name: 'Namespace' }), { target: { value: 'shop' } })
    expect(kindRows(/^ReplicaSets on /)).toEqual(['web-rs'])
    expect(screen.getByRole('button', { name: 'web-rs' }).closest('tr')).toHaveTextContent('2')
    fireEvent.click(screen.getByRole('button', { name: 'Pods' }))
    expect(rowNames()).toEqual(['web-1', 'web-2'])
  })

  it('restores the kind and item from the address', () => {
    window.history.replaceState(null, '', '#/addons/resource-explorer?kind=deployments&item=core-api-uid')
    render(<ResourceExplorer data={snapshot(shopInventory)} generation={32} onSessionEnded={vi.fn()}/>)
    expect(screen.getByRole('dialog', { name: 'api' })).toBeInTheDocument()
  })
})
