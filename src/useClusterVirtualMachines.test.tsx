import { act, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { VirtualMachineInventory } from '../bff/virtualMachineInventory.mjs'
import { BffConsoleAdapter, ConsoleDataError } from './data/bffAdapter'
import { consoleData } from './data/consoleData'
import { platformFixture } from './data/fixtures'
import type { Cluster, PlatformSnapshot } from './domain/contracts'
import { useClusterVirtualMachines } from './useClusterVirtualMachines'

// #291: the per-cluster VM read follows the session-bound lifecycle of the workload inventory.
const visibility = vi.hoisted(() => ({ value: true }))
vi.mock('./platformSettings', async (importOriginal) => ({
  ...await importOriginal<typeof import('./platformSettings')>(), useVirtualMachinesVisible: () => visibility.value,
}))

const snapshot = (generatedAt = '2026-12-28T10:00:00Z'): PlatformSnapshot => {
  const data = structuredClone(platformFixture)
  Object.assign(data, { source: 'bff', freshness: 'Current', generatedAt })
  for (const cluster of data.clusters) cluster.freshness = 'Current'
  return data
}
const observed = (clusterId: string, names: string[] = []): VirtualMachineInventory => ({
  schema: 'openkubes.virtual-machine-inventory/v1', clusterId, status: 'observed', observedAt: '2026-12-28T10:00:00Z',
  namespaces: ['vms'], truncated: false, virtualMachines: names.map(name => ({
    namespace: 'vms', name, management: 'OpenKubes', status: 'Running', ready: true, conditions: [],
  })),
} as unknown as VirtualMachineInventory)

type Pending = { clusterId: string; controller: AbortController; resolve: (value?: VirtualMachineInventory) => void; reject: (error: unknown) => void }
const pendingReads = () => {
  const reads: Pending[] = []
  consoleData.getVirtualMachineInventory = vi.fn((clusterId: string, controller: AbortController) =>
    new Promise<VirtualMachineInventory | undefined>((resolve, reject) => reads.push({ clusterId, controller, resolve, reject })))
  return reads
}
const settle = () => act(async () => { await Promise.resolve(); await Promise.resolve() })
const names = (result: ReturnType<typeof useClusterVirtualMachines>) =>
  result.state === 'reported' && result.inventory.status === 'observed' ? result.inventory.virtualMachines.map(vm => `${result.inventory.clusterId}/${vm.name}`) : result.state

beforeEach(() => { visibility.value = true })
afterEach(() => { delete consoleData.getVirtualMachineInventory })

describe('useClusterVirtualMachines lifecycle (#291)', () => {
  it('ends the current session when the real BFF adapter answers 401', async () => {
    const fetcher = vi.fn<(input: RequestInfo | URL) => Promise<Response>>(async () => new Response('{}', { status: 401, headers: { 'Content-Type': 'application/json' } }))
    const adapter = new BffConsoleAdapter('/api/console/v0', fetcher)
    consoleData.getVirtualMachineInventory = adapter.getVirtualMachineInventory.bind(adapter)
    const data = snapshot()
    const onSessionEnded = vi.fn()
    const view = renderHook(() => useClusterVirtualMachines(data.clusters[0], data, 1, onSessionEnded))
    await vi.waitFor(() => expect(onSessionEnded).toHaveBeenCalledOnce())
    expect(String(fetcher.mock.calls[0]?.[0])).toContain(`vmClusterId=${encodeURIComponent(data.clusters[0].id)}`)
    expect(view.result.current.state).not.toBe('reported')
  })

  it('reads again for every accepted snapshot, also when the Producer timestamp repeats', async () => {
    const reads = pendingReads()
    const data = snapshot()
    const onSessionEnded = vi.fn()
    const view = renderHook(({ generation, snapshotData }) => useClusterVirtualMachines(snapshotData.clusters[0], snapshotData, generation, onSessionEnded),
      { initialProps: { generation: 1, snapshotData: data } })
    expect(view.result.current).toEqual({ state: 'loading', listed: false })
    reads[0].resolve(observed(data.clusters[0].id, ['vm-1']))
    await settle()
    expect(names(view.result.current)).toEqual([`${data.clusters[0].id}/vm-1`])
    // Same Producer timestamp, new accepted snapshot: a new authorized read.
    view.rerender({ generation: 2, snapshotData: snapshot(data.generatedAt) })
    expect(reads).toHaveLength(2)
    // The same generation does not read again.
    view.rerender({ generation: 2, snapshotData: snapshot(data.generatedAt) })
    expect(reads).toHaveLength(2)
    reads[1].resolve(observed(data.clusters[0].id, ['vm-1', 'vm-2']))
    await settle()
    expect(names(view.result.current)).toEqual([`${data.clusters[0].id}/vm-1`, `${data.clusters[0].id}/vm-2`])
    expect(onSessionEnded).not.toHaveBeenCalled()
  })

  // Codex WP01 review: a replaced session (restoreSession can set it without unmounting this view) or changed
  // permissions arrive as a new accepted generation for the SAME cluster. Earlier rows never show while its read is pending.
  it.each([
    ['a replacement session is refused', (read: Pending) => read.reject(new ConsoleDataError('Forbidden', 'FORBIDDEN', false)), { state: 'denied' }],
    ['narrowed permissions release fewer rows', (read: Pending) => read.resolve(observed(platformFixture.clusters[0].id, ['vm-allowed'])), 'vm-allowed'],
    ['the new session gets no inventory', (read: Pending) => read.resolve(undefined), { state: 'hidden' }],
  ] as const)('withholds the same cluster\'s earlier rows while a fresh read is pending when %s', async (_name, answer, expected) => {
    const reads = pendingReads()
    const data = snapshot()
    const [cluster] = data.clusters
    const onSessionEnded = vi.fn()
    const view = renderHook(({ generation }) => useClusterVirtualMachines(cluster, data, generation, onSessionEnded), { initialProps: { generation: 1 } })
    reads[0].resolve(observed(cluster.id, ['vm-secret', 'vm-allowed']))
    await settle()
    expect(names(view.result.current)).toEqual([`${cluster.id}/vm-secret`, `${cluster.id}/vm-allowed`])
    // New session or new permissions: same cluster, same Producer timestamp, new generation.
    view.rerender({ generation: 2 })
    // Tab hint only: the tab may stay, no rows and no earlier answer.
    expect(view.result.current).toEqual({ state: 'loading', listed: true })
    answer(reads[1])
    await settle()
    expect(typeof expected === 'string' ? names(view.result.current) : view.result.current).toEqual(typeof expected === 'string' ? [`${cluster.id}/${expected}`] : expected)
    expect(JSON.stringify(view.result.current)).not.toContain('vm-secret')
    expect(onSessionEnded).not.toHaveBeenCalled()
  })

  it('ignores the earlier generation\'s late answer for the same cluster', async () => {
    const reads = pendingReads()
    const data = snapshot()
    const [cluster] = data.clusters
    const onSessionEnded = vi.fn()
    const view = renderHook(({ generation }) => useClusterVirtualMachines(cluster, data, generation, onSessionEnded), { initialProps: { generation: 1 } })
    view.rerender({ generation: 2 })
    expect(reads[0].controller.signal.aborted).toBe(true)
    reads[0].resolve(observed(cluster.id, ['vm-secret']))
    reads[0].reject(new ConsoleDataError('Session ended', 'UNAUTHENTICATED', false))
    await settle()
    expect(view.result.current).toEqual({ state: 'loading', listed: false })
    expect(onSessionEnded).not.toHaveBeenCalled()
    reads[1].reject(new ConsoleDataError('Forbidden', 'FORBIDDEN', false))
    await settle()
    expect(view.result.current).toEqual({ state: 'denied' })
  })

  it('shows no other cluster\'s rows across A → B → A and ignores late answers and late 401s', async () => {
    const reads = pendingReads()
    const data = snapshot()
    const [a, b] = data.clusters as [Cluster, Cluster]
    const onSessionEnded = vi.fn()
    const view = renderHook(({ cluster }) => useClusterVirtualMachines(cluster, data, 1, onSessionEnded), { initialProps: { cluster: a } })
    reads[0].resolve(observed(a.id, ['a-vm']))
    await settle()
    expect(names(view.result.current)).toEqual([`${a.id}/a-vm`])
    view.rerender({ cluster: b })
    expect(view.result.current.state).toBe('loading')
    expect(reads[1]).toMatchObject({ clusterId: b.id })
    view.rerender({ cluster: a })
    // Back on A: B's request is cancelled, A is read again, and nothing (A's earlier rows included) shows meanwhile.
    expect(reads[1].controller.signal.aborted).toBe(true)
    expect(reads[2]).toMatchObject({ clusterId: a.id })
    expect(view.result.current.state).toBe('loading')
    reads[1].resolve(observed(b.id, ['b-vm']))
    await settle()
    expect(view.result.current.state).toBe('loading')
    reads[1].reject(new ConsoleDataError('Session ended', 'UNAUTHENTICATED', false))
    await settle()
    expect(onSessionEnded).not.toHaveBeenCalled()
    reads[2].resolve(observed(a.id, ['a-vm-2']))
    await settle()
    expect(names(view.result.current)).toEqual([`${a.id}/a-vm-2`])
  })

  it('sends no VM request while Show Virtual Machines is off, and turning it off drops what was read', async () => {
    const reads = pendingReads()
    const data = snapshot()
    visibility.value = false
    const onSessionEnded = vi.fn()
    const view = renderHook(() => useClusterVirtualMachines(data.clusters[0], data, 1, onSessionEnded))
    await settle()
    expect(reads).toHaveLength(0)
    expect(view.result.current.state).toBe('hidden')
    visibility.value = true
    view.rerender()
    reads[0].resolve(observed(data.clusters[0].id, ['vm-1']))
    await settle()
    expect(view.result.current.state).toBe('reported')
    visibility.value = false
    view.rerender()
    expect(view.result.current.state).toBe('hidden')
    visibility.value = true
    view.rerender()
    // On again: a new read, and the earlier rows do not return before it answers.
    expect(reads).toHaveLength(2)
    expect(view.result.current.state).toBe('loading')
    expect(JSON.stringify(view.result.current)).not.toContain('vm-1')
  })

  it('tells loading, empty, unavailable, denied and not reported apart', async () => {
    const data = snapshot()
    const [cluster] = data.clusters
    const outcome = async (answer: (read: Pending) => void) => {
      const reads = pendingReads()
      const onSessionEnded = vi.fn()
      const view = renderHook(() => useClusterVirtualMachines(cluster, data, 1, onSessionEnded))
      const loading = view.result.current
      answer(reads[0])
      await settle()
      view.unmount()
      return [loading, view.result.current]
    }
    expect(await outcome(read => read.resolve(observed(cluster.id)))).toEqual([{ state: 'loading', listed: false }, { state: 'reported', inventory: expect.objectContaining({ status: 'observed', virtualMachines: [] }) }])
    expect(await outcome(read => read.resolve({ schema: 'openkubes.virtual-machine-inventory/v1', clusterId: cluster.id, status: 'unavailable' })))
      .toEqual([{ state: 'loading', listed: false }, { state: 'reported', inventory: expect.objectContaining({ status: 'unavailable' }) }])
    expect(await outcome(read => read.reject(new ConsoleDataError('Unavailable', 'SOURCE_UNAVAILABLE', true))))
      .toEqual([{ state: 'loading', listed: false }, { state: 'reported', inventory: { schema: 'openkubes.virtual-machine-inventory/v1', clusterId: cluster.id, status: 'unavailable' } }])
    expect(await outcome(read => read.reject(new ConsoleDataError('Forbidden', 'FORBIDDEN', false)))).toEqual([{ state: 'loading', listed: false }, { state: 'denied' }])
    expect(await outcome(read => read.resolve(undefined))).toEqual([{ state: 'loading', listed: false }, { state: 'hidden' }])
  })

  it('reads nothing for fixture data', async () => {
    const reads = pendingReads()
    const data = { ...snapshot(), source: 'fixture' as const }
    const onSessionEnded = vi.fn()
    const view = renderHook(() => useClusterVirtualMachines(data.clusters[0], data, 1, onSessionEnded))
    await settle()
    expect(reads).toHaveLength(0)
    expect(view.result.current.state).toBe('hidden')
  })
})
