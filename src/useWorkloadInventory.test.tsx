import { act, renderHook } from '@testing-library/react'
import type { ReactNode } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { WorkloadInventory } from '../bff/workloadInventory.mjs'
import { BffConsoleAdapter, ConsoleDataError } from './data/bffAdapter'
import { consoleData } from './data/consoleData'
import { platformFixture } from './data/fixtures'
import { DEFAULT_DEPLOYMENT_POLICY, DeploymentPolicyProvider } from './deploymentPolicy'
import type { Cluster, PlatformSnapshot } from './domain/contracts'
import type { PlatformOverviewData } from './domain/presentationContract'
import overviewExample from '../contracts/presentation/v0alpha1/examples/platform-overview.json'
import { useWorkloadInventory } from './useWorkloadInventory'

const enrolled = ({ children }: { children: ReactNode }) =>
  <DeploymentPolicyProvider policy={{ ...DEFAULT_DEPLOYMENT_POLICY, enrollmentAvailable: true }}>{children}</DeploymentPolicyProvider>

const snapshot = (generatedAt = '2026-12-24T10:00:00Z'): PlatformSnapshot => {
  const data = structuredClone(platformFixture)
  Object.assign(data, { source: 'bff', freshness: 'Current', generatedAt })
  for (const cluster of data.clusters) cluster.freshness = 'Current'
  return data
}
const inventory = (clusterId: string): WorkloadInventory => ({
  schema: 'openkubes.workload-inventory/v1', clusterId, status: 'observed', observedAt: '2026-12-24T10:00:00Z', deployments: [],
})

type Pending = { clusterId: string; controller: AbortController; resolve: (value: WorkloadInventory) => void; reject: (error: unknown) => void }
const pendingReads = () => {
  const reads: Pending[] = []
  consoleData.getWorkloadInventory = vi.fn((clusterId: string, controller: AbortController) =>
    new Promise<WorkloadInventory | undefined>((resolve, reject) => reads.push({ clusterId, controller, resolve, reject })))
  return reads
}
const settle = () => act(async () => { await Promise.resolve() })

afterEach(() => { delete consoleData.getWorkloadInventory })

describe('useWorkloadInventory lifecycle', () => {
  it('ends the current session when the real BFF adapter answers 401', async () => {
    const adapter = new BffConsoleAdapter('/api/console/v0', vi.fn(async () =>
      new Response('{}', { status: 401, headers: { 'Content-Type': 'application/json' } })))
    consoleData.getWorkloadInventory = adapter.getWorkloadInventory.bind(adapter)
    const data = snapshot()
    const onSessionEnded = vi.fn()
    renderHook(() => useWorkloadInventory(data, 1, data.clusters[0], onSessionEnded), { wrapper: enrolled })
    await vi.waitFor(() => expect(onSessionEnded).toHaveBeenCalledOnce())
  })

  it('cancels an obsolete cluster request and ignores its late result and late 401', async () => {
    const reads = pendingReads()
    const data = snapshot()
    const [first, second] = data.clusters as [Cluster, Cluster]
    const onSessionEnded = vi.fn()
    const view = renderHook(({ cluster }) => useWorkloadInventory(data, 1, cluster, onSessionEnded), { wrapper: enrolled, initialProps: { cluster: first } })
    expect(view.result.current.loading).toBe(true)
    view.rerender({ cluster: second })
    expect(reads.map(read => [read.clusterId, read.controller.signal.aborted])).toEqual([[first.id, true], [second.id, false]])
    reads[0].resolve(inventory(first.id))
    await settle()
    expect(view.result.current).toMatchObject({ inventory: undefined, loading: true })
    reads[0].reject(new ConsoleDataError('Session ended', 'UNAUTHENTICATED', false))
    await settle()
    expect(onSessionEnded).not.toHaveBeenCalled()
    reads[1].resolve(inventory(second.id))
    await settle()
    expect(view.result.current.inventory?.clusterId).toBe(second.id)
  })

  it('keeps released rows while a background refresh of the same cluster is read, and a 403 then withdraws them', async () => {
    const reads = pendingReads()
    const onSessionEnded = vi.fn()
    const view = renderHook(({ data, generation }) => useWorkloadInventory(data, generation, data.clusters[0], onSessionEnded),
      { wrapper: enrolled, initialProps: { data: snapshot(), generation: 1 } })
    reads[0].resolve(inventory(platformFixture.clusters[0].id))
    await settle()
    expect(view.result.current.liveInventory?.clusterId).toBe(platformFixture.clusters[0].id)
    // A background refresh of the same cluster (same mounted view, so the same session) keeps the last answer until the
    // BFF answers again; the view and its filters stay mounted. The new read is still made.
    view.rerender({ data: snapshot('2026-12-24T10:00:30Z'), generation: 2 })
    expect(reads).toHaveLength(2)
    expect(view.result.current).toMatchObject({ loading: false, denied: false })
    expect(view.result.current.liveInventory?.clusterId).toBe(platformFixture.clusters[0].id)
    reads[1].reject(new ConsoleDataError('Forbidden', 'FORBIDDEN', false))
    await settle()
    expect(view.result.current).toMatchObject({ inventory: undefined, liveInventory: undefined, loading: false, denied: true })
    expect(onSessionEnded).not.toHaveBeenCalled()
  })

  it('aborts on unmount and never ends a session from an unmounted request', async () => {
    const reads = pendingReads()
    const data = snapshot()
    const onSessionEnded = vi.fn()
    const view = renderHook(() => useWorkloadInventory(data, 1, data.clusters[0], onSessionEnded), { wrapper: enrolled })
    view.unmount()
    expect(reads[0].controller.signal.aborted).toBe(true)
    reads[0].reject(new ConsoleDataError('Session ended', 'UNAUTHENTICATED', false))
    await settle()
    expect(onSessionEnded).not.toHaveBeenCalled()
  })

  it('makes no per-cluster request for a cluster whose observation is not current', () => {
    const reads = pendingReads()
    const data = snapshot()
    data.clusters[0].freshness = 'Stale'
    const view = renderHook(() => useWorkloadInventory(data, 1, data.clusters[0], vi.fn()), { wrapper: enrolled })
    expect(reads).toHaveLength(0)
    expect(view.result.current).toMatchObject({ inventory: undefined, loading: false })
  })
  it('withholds an earlier answer when a cluster is selected again (A → B → A) until its new read answers', async () => {
    const reads = pendingReads()
    const data = snapshot()
    const [a, b] = data.clusters as [Cluster, Cluster]
    const ended = vi.fn()
    const view = renderHook(({ cluster }) => useWorkloadInventory(data, 1, cluster, ended), { wrapper: enrolled, initialProps: { cluster: a } })
    reads[0].resolve(inventory(a.id))
    await settle()
    expect(view.result.current.liveInventory?.clusterId).toBe(a.id)
    view.rerender({ cluster: b })
    expect(view.result.current).toMatchObject({ liveInventory: undefined, loading: true })
    view.rerender({ cluster: a })
    expect(reads.map(read => read.clusterId)).toEqual([a.id, b.id, a.id])
    expect(view.result.current).toMatchObject({ inventory: undefined, liveInventory: undefined, loading: true })
    reads[1].resolve(inventory(b.id))
    await settle()
    expect(view.result.current).toMatchObject({ inventory: undefined, loading: true })
    reads[2].resolve(inventory(a.id))
    await settle()
    expect(view.result.current.liveInventory?.clusterId).toBe(a.id)
  })

  it('reads again for every accepted snapshot, also when the producer timestamp repeats', async () => {
    const reads = pendingReads()
    const ended = vi.fn()
    const view = renderHook(({ data, generation }) => useWorkloadInventory(data, generation, data.clusters[0], ended),
      { wrapper: enrolled, initialProps: { data: snapshot(), generation: 7 } })
    reads[0].resolve(inventory(platformFixture.clusters[0].id))
    await settle()
    expect(view.result.current.liveInventory).toBeDefined()
    view.rerender({ data: snapshot(), generation: 8 })
    expect(reads).toHaveLength(2)
    expect(view.result.current.liveInventory).toBeDefined()
    reads[1].reject(new ConsoleDataError('Forbidden', 'FORBIDDEN', false))
    await settle()
    expect(view.result.current).toMatchObject({ liveInventory: undefined, denied: true })
  })

  it.each([
    ['snapshot Unknown', 'Unknown', 'Current'], ['snapshot Stale', 'Stale', 'Current'],
    ['cluster Unknown', 'Current', 'Unknown'], ['cluster Stale', 'Current', 'Stale'],
  ] as const)('requires an explicit Current verdict for the primary inventory (%s)', (_, snapshotFreshness, clusterFreshness) => {
    const data = snapshot()
    data.freshness = snapshotFreshness
    data.clusters[0].freshness = clusterFreshness
    data.overview = { ...structuredClone(overviewExample.data) as PlatformOverviewData, workloadInventory: inventory(data.clusters[0].id) }
    expect(renderHook(() => useWorkloadInventory(data, 1, data.clusters[0], vi.fn())).result.current.liveInventory).toBeUndefined()
    if (snapshotFreshness !== 'Current') expect(renderHook(() => useWorkloadInventory(data, 1, 'all', vi.fn())).result.current.liveInventory).toBeUndefined()
    data.freshness = 'Current'; data.clusters[0].freshness = 'Current'
    expect(renderHook(() => useWorkloadInventory(data, 1, data.clusters[0], vi.fn())).result.current.liveInventory?.clusterId).toBe(data.clusters[0].id)
  })
})
