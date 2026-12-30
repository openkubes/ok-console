// Console v1.2.7 visibility.all in the browser (A6, A10): validation, adapter pass-through, expiry and display.
import { act, render, renderHook, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ClusterVisibilitySection } from './clusterVisibility'
import { useObservationSnapshot } from './useObservationSnapshot'
import { consoleData } from './data/consoleData'
import { BffConsoleAdapter } from './data/bffAdapter'
import { platformFixture } from './data/fixtures'
import { validateConsoleResponse } from './domain/presentationContract'
import type { PlatformSnapshot } from './domain/contracts'
import overview from '../contracts/presentation/v0alpha1/examples/platform-overview.json'
import clusterList from '../contracts/presentation/v0alpha1/examples/cluster-list.json'
import evidence from '../contracts/presentation/v0alpha1/examples/evidence-reference.json'

vi.mock('./data/consoleData', async original => ({ ...await original<typeof import('./data/consoleData')>(), consoleDataMode: 'bff' }))
afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers() })

const row = { name: 'ok-shared', role: 'Workload cluster', readiness: 'Ready', kubernetesVersion: 'v1.34.1', freshness: 'Current', observedAt: '2026-08-21T17:59:00Z' } as const
const available = { status: 'available' as const, clusters: [row] }
const snapshot = (visibility: PlatformSnapshot['visibility'] = available): PlatformSnapshot =>
  ({ ...structuredClone(platformFixture), source: 'bff', freshness: 'Current', clusterListFreshness: 'Current', visibility })
const visibilityRows = (visibility?: PlatformSnapshot['visibility']) => visibility?.status === 'available' ? visibility.clusters : []
const listWith = (visibility: unknown) => ({ ...structuredClone(clusterList), data: { ...structuredClone(clusterList).data, visibility } })

describe('ClusterList visibility block validation (A6)', () => {
  it('accepts the closed block and rejects extra fields, rows on unavailable and a reason on available', () => {
    expect(validateConsoleResponse(listWith(available))).toEqual({ valid: true, errors: [] })
    expect(validateConsoleResponse(listWith({ status: 'unavailable', reason: 'signInRequired', clusters: [] }))).toEqual({ valid: true, errors: [] })
    for (const bad of [
      { ...available, clusters: [{ ...row, id: 'cluster-ok-shared' }] },
      { ...available, clusters: [{ ...row, evidenceId: 'ev-1' }] },
      { ...available, clusters: [{ ...row, name: 'Not A DNS Name' }] },
      { ...available, clusters: [{ ...row, readiness: 'Healthy' }] },
      { ...available, clusters: [{ ...row, observedAt: 'yesterday' }] },
      { ...available, reason: 'notAuthorized' },
      { status: 'unavailable', reason: 'notAuthorized', clusters: [row] },
      { status: 'unavailable', clusters: [] },
      { status: 'unavailable', reason: 'expired', clusters: [] },
      { ...available, tenantId: 'platform' },
    ]) expect(validateConsoleResponse(listWith(bad)).valid, JSON.stringify(bad)).toBe(false)
  })
})

describe('adapter pass-through (A5, A6)', () => {
  it('passes the block through without detail, evidence or inventory requests for its rows', async () => {
    const response = listWith({ status: 'available', clusters: [row] })
    const requests = vi.fn(async (url: RequestInfo | URL) => new Response(JSON.stringify(
      String(url).endsWith('/overview') ? overview : String(url).endsWith('/clusters') ? response : evidence)))
    const result = await new BffConsoleAdapter('/api/console/v0', requests as typeof globalThis.fetch).getSnapshot()
    expect(result.visibility).toEqual({ status: 'available', clusters: [row] })
    expect(result.clusters.map(cluster => cluster.name)).toEqual(clusterList.data.items.map(item => item.name))
    expect(requests.mock.calls.map(([url]) => String(url)).filter(url => url.includes('ok-shared'))).toEqual([])
  })

  it('leaves a v1.2.6 response without a visibility field', async () => {
    const requests = vi.fn(async (url: RequestInfo | URL) => new Response(JSON.stringify(
      String(url).endsWith('/overview') ? overview : String(url).endsWith('/clusters') ? clusterList : evidence)))
    expect(await new BffConsoleAdapter('/api/console/v0', requests as typeof globalThis.fetch).getSnapshot()).not.toHaveProperty('visibility')
  })
})

describe('expiry with the list observation (A10)', () => {
  it('withholds rows at the browser ceiling from the request start and restores them only with a newer read', async () => {
    vi.useFakeTimers()
    let release!: (value: PlatformSnapshot) => void
    vi.spyOn(consoleData, 'getSnapshot').mockResolvedValueOnce(snapshot())
      .mockImplementationOnce(() => new Promise(done => { release = done })).mockResolvedValue(snapshot())
    const { result } = renderHook(() => useObservationSnapshot(true))
    await act(async () => {})
    expect(visibilityRows(result.current.data?.visibility)).toEqual([row])
    await act(async () => { await vi.advanceTimersByTimeAsync(59_999) })
    expect(visibilityRows(result.current.data?.visibility)).toEqual([row])
    await act(async () => { await vi.advanceTimersByTimeAsync(1) })
    expect(result.current.data?.visibility).toEqual({ status: 'unavailable', expired: true, clusters: [] })
    await act(async () => { release(snapshot()) })
    expect(visibilityRows(result.current.data?.visibility)).toEqual([row])
  })

  it('withholds rows immediately when a refresh fails', async () => {
    vi.useFakeTimers()
    const fetch = vi.spyOn(consoleData, 'getSnapshot').mockResolvedValue(snapshot())
    const { result } = renderHook(() => useObservationSnapshot(true))
    await act(async () => {})
    fetch.mockRejectedValueOnce(new Error('offline'))
    await act(async () => { await vi.advanceTimersByTimeAsync(30_000) })
    expect(visibilityRows(result.current.data?.visibility)).toEqual([])
    expect(result.current.data?.visibility).toMatchObject({ expired: true })
  })

  it('withholds rows within one second of a forward wall-clock gap (idle beyond 4 minutes, hidden-tab resume)', async () => {
    vi.useFakeTimers()
    vi.spyOn(performance, 'now').mockReturnValue(0)
    vi.spyOn(consoleData, 'getSnapshot').mockResolvedValue(snapshot())
    const { result } = renderHook(() => useObservationSnapshot(true))
    await act(async () => {})
    vi.setSystemTime(Date.now() + 5 * 60_000)
    await act(async () => { await vi.advanceTimersByTimeAsync(1_000) })
    expect(visibilityRows(result.current.data?.visibility)).toEqual([])
  })

  it('never shows the rows of a previous session after a session switch', async () => {
    let resolve!: (data: PlatformSnapshot) => void
    vi.spyOn(consoleData, 'getSnapshot').mockImplementationOnce(() => new Promise(done => { resolve = done }))
      .mockResolvedValue(snapshot({ status: 'unavailable', reason: 'notAuthorized', clusters: [] }))
    const { result, rerender } = renderHook(({ enabled }) => useObservationSnapshot(enabled), { initialProps: { enabled: true } })
    rerender({ enabled: false }); rerender({ enabled: true })
    await act(async () => {})
    await act(async () => { resolve(snapshot()) })
    expect(visibilityRows(result.current.data?.visibility)).toEqual([])
  })
})

describe('Clusters page section', () => {
  it('shows display-only rows without links or buttons', () => {
    render(<ClusterVisibilitySection visibility={available}/>)
    expect(screen.getByRole('table', { name: 'Clusters visible to you' })).toBeTruthy()
    expect(screen.getByText('ok-shared')).toBeTruthy()
    expect(screen.getByText(/grants no Kubernetes, resource or operations access/)).toBeTruthy()
    const section = screen.getByRole('region', { name: 'Other clusters of this installation' })
    // The table's scroll region stays keyboard-focusable for scrolling; nothing in it opens or selects a cluster.
    expect(section.querySelectorAll('a, button, input, select, .ui-table-clickable').length).toBe(0)
  })

  it.each([
    [{ status: 'unavailable', reason: 'signInRequired', clusters: [] }, /Sign in again/],
    [{ status: 'unavailable', reason: 'notAuthorized', clusters: [] }, /not available for this session/],
    [{ status: 'unavailable', expired: true, clusters: [] }, /need a newer observation/],
    [{ status: 'available', clusters: [] }, /No other activated clusters/],
  ] as const)('explains %o without rows', (visibility, text) => {
    render(<ClusterVisibilitySection visibility={visibility as unknown as PlatformSnapshot['visibility']}/>)
    expect(screen.getByRole('status').textContent).toMatch(text)
    expect(screen.queryByRole('table')).toBeNull()
  })

  it('renders nothing when the response has no block', () => {
    const { container } = render(<ClusterVisibilitySection/>)
    expect(container.innerHTML).toBe('')
  })
})
