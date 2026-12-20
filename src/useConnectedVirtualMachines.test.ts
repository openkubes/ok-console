import { act, renderHook, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { consoleData } from './data/consoleData'
import { ConsoleDataError } from './data/bffAdapter'
import { platformFixture } from './data/fixtures'
import { useConnectedVirtualMachines } from './useConnectedVirtualMachines'
import type { PlatformSnapshot } from './domain/contracts'
import type { VirtualMachineInventory } from '../bff/virtualMachineInventory.mjs'

const schema = 'openkubes.virtual-machine-inventory/v1'
const inventory = (clusterId: string, name: string): VirtualMachineInventory => ({
  schema, clusterId, status: 'observed', observedAt: '2026-12-20T12:00:00Z', virtualMachines: [{
    namespace: 'vms', name, management: 'OpenKubes', status: 'Running', conditions: [], vcpu: 2, memory: '4Gi',
    operatingSystem: null, storage: [], ipAddresses: [],
  }],
} as unknown as VirtualMachineInventory)
const snapshot = (ids: string[], generatedAt = '2026-12-20T12:00:00Z'): PlatformSnapshot => ({
  ...platformFixture, source: 'bff', generatedAt,
  clusters: ids.map(id => ({ ...platformFixture.clusters[0], id, name: id.replace('cluster-', '') })),
})
type Read = (clusterId: string, controller: AbortController) => Promise<VirtualMachineInventory | undefined>
const deferred = <T>() => {
  let resolve!: (value: T) => void, reject!: (error: unknown) => void
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}
const names = (sources: { inventory: VirtualMachineInventory }[]) =>
  sources.flatMap(source => source.inventory.status === 'observed' ? source.inventory.virtualMachines.map(vm => vm.name) : [`unavailable:${source.inventory.clusterId}`])

afterEach(() => { delete consoleData.getVirtualMachineInventory })

describe('useConnectedVirtualMachines', () => {
  it('scopes the cache to the session: sign-out and a new session start empty and a late earlier read never repopulates', async () => {
    const pending: ReturnType<typeof deferred<VirtualMachineInventory | undefined>>[] = []
    let call = 0
    consoleData.getVirtualMachineInventory = vi.fn<Read>(async (id) => {
      if (++call === 1) return inventory(id, 'alice-vm')
      const next = deferred<VirtualMachineInventory | undefined>(); pending.push(next); return next.promise
    }) as never
    const alice = { identity: 'alice' }, bob = { identity: 'bob' }
    const { result, rerender } = renderHook(({ session }) => useConnectedVirtualMachines(session ? snapshot(['cluster-a']) : undefined, true, session),
      { initialProps: { session: alice as object | undefined } })
    await waitFor(() => expect(names(result.current.sources)).toEqual(['alice-vm']))

    rerender({ session: undefined })
    expect(result.current.sources).toEqual([])
    rerender({ session: bob })
    expect(result.current.sources).toEqual([])
    // Returning to an earlier session object starts empty too; its cache was discarded.
    rerender({ session: alice })
    expect(result.current.sources).toEqual([])
    // Bob's read, still in flight from the earlier scope, completes late and must not populate Alice's scope.
    await act(async () => { pending[0].resolve(inventory('cluster-a', 'bob-in-flight')) })
    expect(result.current.sources).toEqual([])
    await act(async () => { pending[1].resolve(inventory('cluster-a', 'alice-current')) })
    expect(names(result.current.sources)).toEqual(['alice-current'])
  })

  it('drops a cluster removed from the authorized set and never keeps rows after a denied read', async () => {
    let denied = false
    consoleData.getVirtualMachineInventory = vi.fn<Read>(async (id) => {
      if (denied && id === 'cluster-a') throw new ConsoleDataError('Forbidden', 'FORBIDDEN', false)
      return inventory(id, `${id}-vm`)
    }) as never
    const session = {}
    const { result, rerender } = renderHook(({ data }) => useConnectedVirtualMachines(data, true, session),
      { initialProps: { data: snapshot(['cluster-a', 'cluster-b']) } })
    await waitFor(() => expect(names(result.current.sources)).toEqual(['cluster-a-vm', 'cluster-b-vm']))

    denied = true
    rerender({ data: snapshot(['cluster-a', 'cluster-b'], '2026-12-20T12:00:30Z') })
    await waitFor(() => expect(names(result.current.sources)).toEqual(['cluster-b-vm']))
    expect(result.current.denied).toEqual(['a'])

    rerender({ data: snapshot(['cluster-b'], '2026-12-20T12:01:00Z') })
    expect(result.current.denied).toEqual([])
    await waitFor(() => expect(names(result.current.sources)).toEqual(['cluster-b-vm']))
  })

  it('reads every cluster with its own controller: a slow or failing cluster neither cancels nor delays its siblings', async () => {
    const slow = deferred<VirtualMachineInventory | undefined>()
    const controllers: Record<string, AbortController> = {}
    consoleData.getVirtualMachineInventory = vi.fn<Read>(async (id, controller) => {
      controllers[id] = controller
      if (id === 'cluster-slow') return slow.promise
      if (id === 'cluster-broken') throw new ConsoleDataError('The Console BFF request timed out.', 'NETWORK_ERROR', true)
      return inventory(id, 'fast-vm')
    }) as never
    const session = {}, data = snapshot(['cluster-slow', 'cluster-broken', 'cluster-fast'])
    const { result } = renderHook(() => useConnectedVirtualMachines(data, true, session))
    // The fast cluster is shown while the slow one is still pending; the broken one is explicitly unavailable.
    await waitFor(() => expect(names(result.current.sources)).toEqual(['unavailable:cluster-broken', 'fast-vm']))
    expect(result.current.pending).toBe(true)
    // A timeout aborts only its own controller.
    controllers['cluster-slow'].abort(new ConsoleDataError('The Console BFF request timed out.', 'NETWORK_ERROR', true))
    expect(controllers['cluster-fast'].signal.aborted).toBe(false)
    expect(new Set(Object.values(controllers)).size).toBe(3)
    await act(async () => { slow.reject(controllers['cluster-slow'].signal.reason) })
    expect(names(result.current.sources)).toEqual(['unavailable:cluster-slow', 'unavailable:cluster-broken', 'fast-vm'])
    expect(result.current.pending).toBe(false)
  })

  it('distinguishes no reported inventory, unavailable observations and failed reads, and reads nothing while closed', async () => {
    consoleData.getVirtualMachineInventory = vi.fn<Read>(async (id) => {
      if (id === 'cluster-none') return undefined
      if (id === 'cluster-down') return { schema, clusterId: id, status: 'unavailable' } as VirtualMachineInventory
      if (id === 'cluster-error') throw new ConsoleDataError('Bad gateway', 'NETWORK_ERROR', true)
      return { ...inventory(id, 'x'), virtualMachines: [] } as VirtualMachineInventory
    }) as never
    const session = {}, data = snapshot(['cluster-none', 'cluster-down', 'cluster-error', 'cluster-empty'])
    const { result, rerender } = renderHook(({ live }) => useConnectedVirtualMachines(data, live, session), { initialProps: { live: false } })
    expect(consoleData.getVirtualMachineInventory).not.toHaveBeenCalled()
    expect(result.current).toMatchObject({ sources: [], pending: false })
    rerender({ live: true })
    expect(result.current.pending).toBe(true)
    await waitFor(() => expect(result.current.pending).toBe(false))
    expect(result.current.notReported).toEqual(['none'])
    expect(names(result.current.sources)).toEqual(['unavailable:cluster-down', 'unavailable:cluster-error'])
    expect(result.current.sources.find(source => source.clusterId === 'cluster-empty')?.inventory).toMatchObject({ status: 'observed', virtualMachines: [] })
  })

  it('ends the session when a read reports the session as unauthenticated', async () => {
    consoleData.getVirtualMachineInventory = vi.fn<Read>(async () => { throw new ConsoleDataError('Sign in again.', 'UNAUTHENTICATED', false) }) as never
    const ended = vi.fn()
    const session = {}, data = snapshot(['cluster-a'])
    renderHook(() => useConnectedVirtualMachines(data, true, session, ended))
    await waitFor(() => expect(ended).toHaveBeenCalledTimes(1))
  })
})
