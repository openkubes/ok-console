import { act, renderHook } from '@testing-library/react'
import type { ReactNode } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { WorkloadInventory } from '../bff/workloadInventory.mjs'
import { BffConsoleAdapter, ConsoleDataError } from './data/bffAdapter'
import { consoleData } from './data/consoleData'
import { platformFixture } from './data/fixtures'
import { DEFAULT_DEPLOYMENT_POLICY, DeploymentPolicyProvider } from './deploymentPolicy'
import type { Cluster, PlatformSnapshot } from './domain/contracts'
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
    renderHook(() => useWorkloadInventory(data, data.clusters[0], onSessionEnded), { wrapper: enrolled })
    await vi.waitFor(() => expect(onSessionEnded).toHaveBeenCalledOnce())
  })

  it('cancels an obsolete cluster request and ignores its late result and late 401', async () => {
    const reads = pendingReads()
    const data = snapshot()
    const [first, second] = data.clusters as [Cluster, Cluster]
    const onSessionEnded = vi.fn()
    const view = renderHook(({ cluster }) => useWorkloadInventory(data, cluster, onSessionEnded), { wrapper: enrolled, initialProps: { cluster: first } })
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

  it('withholds released rows while a newer snapshot is read and reports a 403 as denied', async () => {
    const reads = pendingReads()
    const onSessionEnded = vi.fn()
    const view = renderHook(({ data }) => useWorkloadInventory(data, data.clusters[0], onSessionEnded),
      { wrapper: enrolled, initialProps: { data: snapshot() } })
    reads[0].resolve(inventory(platformFixture.clusters[0].id))
    await settle()
    expect(view.result.current.liveInventory?.clusterId).toBe(platformFixture.clusters[0].id)
    // A new authorized snapshot (for example after an authorization change) releases nothing until the BFF answers again.
    view.rerender({ data: snapshot('2026-12-24T10:00:30Z') })
    expect(view.result.current).toMatchObject({ inventory: undefined, liveInventory: undefined, loading: true, denied: false })
    reads[1].reject(new ConsoleDataError('Forbidden', 'FORBIDDEN', false))
    await settle()
    expect(view.result.current).toMatchObject({ inventory: undefined, liveInventory: undefined, loading: false, denied: true })
    expect(onSessionEnded).not.toHaveBeenCalled()
  })

  it('aborts on unmount and never ends a session from an unmounted request', async () => {
    const reads = pendingReads()
    const data = snapshot()
    const onSessionEnded = vi.fn()
    const view = renderHook(() => useWorkloadInventory(data, data.clusters[0], onSessionEnded), { wrapper: enrolled })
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
    const view = renderHook(() => useWorkloadInventory(data, data.clusters[0], vi.fn()), { wrapper: enrolled })
    expect(reads).toHaveLength(0)
    expect(view.result.current).toMatchObject({ inventory: undefined, loading: false })
  })
})
