import { act, cleanup, fireEvent, render, renderHook, screen } from '@testing-library/react'
import type { ReactNode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { WorkloadInventory } from '../bff/workloadInventory.mjs'
import overviewExample from '../contracts/presentation/v0alpha1/examples/platform-overview.json'
import App from './App'
import type { ConsoleAuthClient } from './auth/authClient'
import { ConsoleDataError } from './data/bffAdapter'
import { consoleData } from './data/consoleData'
import { platformFixture } from './data/fixtures'
import { DEFAULT_DEPLOYMENT_POLICY, DeploymentPolicyProvider } from './deploymentPolicy'
import type { PlatformSnapshot } from './domain/contracts'
import type { PlatformOverviewData } from './domain/presentationContract'
import { BROWSER_OBSERVATION_CEILING_MS, USER_INPUT_IDLE_MS, useObservationSnapshot } from './useObservationSnapshot'
import { useWorkloadInventory } from './useWorkloadInventory'

// Acceptance tests for the WP03 independent review (F02): the review's witnesses, asserted as the required behavior.
vi.mock('./data/consoleData', () => ({
  consoleDataMode: 'bff',
  consoleData: { getSnapshot: vi.fn(), getCluster: vi.fn(), getWorkloadInventory: vi.fn(), getResourceInventory: vi.fn() },
}))

const inventory = (clusterId: string, pod: string): WorkloadInventory => ({
  schema: 'openkubes.workload-inventory/v1', clusterId, status: 'observed', observedAt: '2026-12-24T10:00:00Z',
  deployments: [{
    name: 'app', uid: `${pod}-deployment-uid`, resourceVersion: '1', namespace: 'review', readiness: 'Ready',
    desiredReplicas: 1, availableReplicas: 1, events: [],
    replicaSets: [{ name: 'app-rs', uid: `${pod}-rs-uid`, resourceVersion: '1', readiness: 'Ready' }],
    pods: [{ name: pod, uid: `${pod}-uid`, resourceVersion: '1', replicaSet: 'app-rs', replicaSetUid: `${pod}-rs-uid`,
      phase: 'Running', readiness: 'Ready', containers: [], events: [] }],
  }],
})
// Every snapshot carries the same producer timestamp: only the Console's own generation tells them apart.
const snapshot = (pod = 'session-a-pod', freshness: PlatformSnapshot['freshness'] = 'Current') => {
  const data = structuredClone(platformFixture)
  Object.assign(data, { source: 'bff', freshness, generatedAt: '2026-12-24T10:00:00Z' })
  for (const cluster of data.clusters) cluster.freshness = 'Current'
  data.overview = structuredClone(overviewExample.data) as PlatformOverviewData
  data.overview.workloadInventory = inventory(data.clusters[0].id, pod)
  return data
}
const NOTHING: PlatformSnapshot = { ...structuredClone(platformFixture), source: 'bff', freshness: 'Unknown', overview: undefined }
const getSnapshot = vi.mocked(consoleData.getSnapshot)
const pending = () => {
  let resolve!: (data: PlatformSnapshot) => void
  let reject!: (cause: unknown) => void
  getSnapshot.mockImplementationOnce(() => new Promise((done, fail) => { resolve = done; reject = fail }))
  return { resolve: (data: PlatformSnapshot) => act(async () => { resolve(data) }), reject: (cause: unknown) => act(async () => { reject(cause) }) }
}
const settle = () => act(async () => { await Promise.resolve() })
const enrolled = ({ children }: { children: ReactNode }) =>
  <DeploymentPolicyProvider policy={{ ...DEFAULT_DEPLOYMENT_POLICY, enrollmentAvailable: true }}>{children}</DeploymentPolicyProvider>

// The Console's composition: the session-bound snapshot and the inventory hook the Explorer and Workloads pages use.
const useReleasedPods = (session: unknown, ended: () => void) => {
  const observation = useObservationSnapshot(session, undefined, ended)
  const data = observation.data
  const { liveInventory } = useWorkloadInventory(data ?? NOTHING, observation.generation, data?.clusters[0], ended)
  return { observation, pods: liveInventory?.deployments.flatMap(deployment => deployment.pods.map(pod => pod.name)) }
}

let visibility: DocumentVisibilityState = 'visible'
beforeEach(() => {
  visibility = 'visible'
  vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => visibility)
  vi.stubGlobal('scrollTo', vi.fn())
})
afterEach(() => { cleanup(); vi.useRealTimers(); vi.resetAllMocks(); vi.restoreAllMocks(); vi.unstubAllGlobals(); window.location.hash = '' })

describe('F02 session replacement', () => {
  it('withholds the previous session snapshot at once and ignores its late response', async () => {
    const ended = vi.fn()
    getSnapshot.mockResolvedValueOnce(snapshot('session-a-pod'))
    const sessionA = { identity: 'A' }, sessionB = { identity: 'B' }
    const view = renderHook(({ session }) => useReleasedPods(session, ended), { initialProps: { session: sessionA as object } })
    await settle()
    expect(view.result.current.pods).toEqual(['session-a-pod'])
    const lateA = pending()
    act(() => view.result.current.observation.refresh())
    const readB = pending()
    view.rerender({ session: sessionB })
    // The render that receives the new session already releases nothing.
    expect(view.result.current.observation.data).toBeUndefined()
    expect(view.result.current.pods).toBeUndefined()
    await lateA.resolve(snapshot('session-a-late-pod'))
    expect(view.result.current.pods).toBeUndefined()
    await readB.resolve(snapshot('session-b-pod'))
    expect(view.result.current.pods).toEqual(['session-b-pod'])
    expect(getSnapshot).toHaveBeenCalledTimes(3)
    expect(ended).not.toHaveBeenCalled()
  })

  it('requires the replacement session to read again before a selected cluster is shown', async () => {
    const read = vi.mocked(consoleData.getWorkloadInventory!)
    read.mockImplementation(async clusterId => inventory(clusterId, `${clusterId}-pod`))
    getSnapshot.mockResolvedValue(snapshot())
    const ended = vi.fn()
    const view = renderHook(({ session }) => {
      const observation = useObservationSnapshot(session, undefined, ended)
      return useWorkloadInventory(observation.data ?? NOTHING, observation.generation, observation.data?.clusters[1], ended)
    }, { wrapper: enrolled, initialProps: { session: { identity: 'A' } as object } })
    await settle(); await settle()
    expect(view.result.current.liveInventory).toBeDefined()
    expect(read).toHaveBeenCalledTimes(1)
    view.rerender({ session: { identity: 'B' } })
    expect(view.result.current.liveInventory).toBeUndefined()
    await settle(); await settle()
    expect(read).toHaveBeenCalledTimes(2)
    expect(view.result.current.liveInventory).toBeDefined()
  })

  it('does not show the previous identity\'s Pods in the real Console shell', async () => {
    const auth = (identity: string): ConsoleAuthClient => ({
      mode: 'oidc', activeMethods: ['oidc'], restoreSession: vi.fn(async () => ({ identity, method: 'oidc' })),
      startOidc: vi.fn(), authenticateLocal: vi.fn(), logout: vi.fn(),
    } as unknown as ConsoleAuthClient)
    getSnapshot.mockResolvedValueOnce(snapshot('session-a-pod'))
    // The Resource Explorer reads its own inventory per accepted snapshot; it answers with the current session's Pods.
    let released = 'session-a-pod'
    vi.mocked(consoleData.getResourceInventory!).mockImplementation(async clusterId => ({ workload: inventory(clusterId, released) }))
    const readB = pending()
    window.location.hash = '#/addons/resource-explorer'
    const view = render(<App auth={auth('Reviewer Session A')}/>)
    expect(await screen.findByRole('button', { name: 'session-a-pod' })).toBeVisible()
    view.rerender(<App auth={auth('Reviewer Session B')}/>)
    // Session B waits for its own snapshot; nothing of session A remains on screen meanwhile.
    await vi.waitFor(() => expect(getSnapshot).toHaveBeenCalledTimes(2))
    expect(screen.queryByRole('button', { name: 'session-a-pod' })).not.toBeInTheDocument()
    expect(screen.queryByText('Reviewer Session A')).not.toBeInTheDocument()
    released = 'session-b-pod'
    await readB.resolve(snapshot('session-b-pod'))
    expect(await screen.findByRole('button', { name: 'session-b-pod' })).toBeVisible()
    expect(screen.getByText('Reviewer Session B')).toBeVisible()
    expect(screen.queryByRole('button', { name: 'session-a-pod' })).not.toBeInTheDocument()
  })
})

describe('F02 denied and aged primary snapshots', () => {
  it('never releases rows from an Unknown observation, before or after a 403 and the ceiling', async () => {
    vi.useFakeTimers()
    getSnapshot.mockResolvedValueOnce(snapshot('unknown-pod', 'Unknown')).mockRejectedValue(new ConsoleDataError('Forbidden', 'FORBIDDEN', false))
    const view = renderHook(() => useReleasedPods(true, vi.fn()))
    await settle()
    expect(view.result.current.observation.data?.freshness).toBe('Unknown')
    expect(view.result.current.pods).toBeUndefined()
    await act(async () => { await vi.advanceTimersByTimeAsync(BROWSER_OBSERVATION_CEILING_MS + 1_000) })
    expect(view.result.current.observation.aged).toBe(true)
    expect(view.result.current.pods).toBeUndefined()
  })

  it('withholds released rows as soon as a refresh is denied', async () => {
    getSnapshot.mockResolvedValueOnce(snapshot())
    const view = renderHook(() => useReleasedPods(true, vi.fn()))
    await settle()
    expect(view.result.current.pods).toEqual(['session-a-pod'])
    const denied = pending()
    act(() => view.result.current.observation.refresh())
    await denied.reject(new ConsoleDataError('Forbidden', 'FORBIDDEN', false))
    expect(view.result.current.observation.error?.code).toBe('FORBIDDEN')
    expect(view.result.current.pods).toBeUndefined()
  })

  it('expires rows while the tab is hidden and revalidates before showing them again', async () => {
    vi.useFakeTimers()
    getSnapshot.mockResolvedValueOnce(snapshot('first-pod'))
    const view = renderHook(() => useReleasedPods(true, vi.fn()))
    await settle()
    expect(view.result.current.pods).toEqual(['first-pod'])
    visibility = 'hidden'
    await act(async () => { await vi.advanceTimersByTimeAsync(BROWSER_OBSERVATION_CEILING_MS + 1_000) })
    // Polling pauses while hidden; the ceiling still withholds the rows.
    expect(getSnapshot).toHaveBeenCalledTimes(1)
    expect(view.result.current.pods).toBeUndefined()
    const resume = pending()
    visibility = 'visible'
    await act(async () => { document.dispatchEvent(new Event('visibilitychange')) })
    expect(getSnapshot).toHaveBeenCalledTimes(2)
    expect(view.result.current.pods).toBeUndefined()
    await resume.resolve(snapshot('revalidated-pod'))
    expect(view.result.current.pods).toEqual(['revalidated-pod'])
  })

  it('expires rows of an idle browser and revalidates on the next input', async () => {
    vi.useFakeTimers()
    getSnapshot.mockResolvedValue(snapshot('polled-pod'))
    const view = renderHook(() => useReleasedPods(true, vi.fn()))
    await settle()
    expect(view.result.current.pods).toEqual(['polled-pod'])
    await act(async () => { await vi.advanceTimersByTimeAsync(USER_INPUT_IDLE_MS + BROWSER_OBSERVATION_CEILING_MS + 1_000) })
    const reads = getSnapshot.mock.calls.length
    expect(view.result.current.pods).toBeUndefined()
    const resume = pending()
    await act(async () => { window.dispatchEvent(new Event('pointerdown')) })
    expect(getSnapshot).toHaveBeenCalledTimes(reads + 1)
    expect(view.result.current.pods).toBeUndefined()
    await resume.resolve(snapshot('revalidated-pod'))
    expect(view.result.current.pods).toEqual(['revalidated-pod'])
  })
})

// Controlled clocks: the monotonic clock only moves with the timers, the wall clock can be set on its own.
const clocks = () => vi.useFakeTimers({ toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] })
const show = (state: DocumentVisibilityState) => act(async () => { visibility = state; document.dispatchEvent(new Event('visibilitychange')) })

describe('F02 browser resume and clock discontinuities', () => {
  it('keeps rows withheld when a response started before a suspend arrives after resume, then recovers with a fresh read', async () => {
    clocks()
    getSnapshot.mockResolvedValueOnce(snapshot('before-suspend-pod'))
    const view = renderHook(() => useReleasedPods(true, vi.fn()))
    await settle()
    expect(view.result.current.pods).toEqual(['before-suspend-pod'])
    const presuspend = pending()
    act(() => view.result.current.observation.refresh())
    await show('hidden')
    const monotonic = performance.now()
    vi.setSystemTime(Date.now() + BROWSER_OBSERVATION_CEILING_MS + 1_000)
    expect(performance.now()).toBe(monotonic)
    const fresh = pending()
    await show('visible')
    expect(view.result.current.pods).toBeUndefined()
    // The delayed success wins the race with any resumed timer: it must not reset or extend the expired window.
    await presuspend.resolve(snapshot('delayed-pod'))
    expect(view.result.current.observation.data?.freshness).toBe('Stale')
    expect(view.result.current.pods).toBeUndefined()
    expect(getSnapshot).toHaveBeenCalledTimes(3)
    await fresh.resolve(snapshot('fresh-pod'))
    expect(view.result.current.pods).toEqual(['fresh-pod'])
  })

  it('rejects an expired response that arrives before any watchdog tick or browser event', async () => {
    clocks()
    getSnapshot.mockResolvedValueOnce(snapshot('first-pod'))
    const view = renderHook(() => useReleasedPods(true, vi.fn()))
    await settle()
    const late = pending()
    act(() => view.result.current.observation.refresh())
    vi.setSystemTime(Date.now() + BROWSER_OBSERVATION_CEILING_MS + 1_000)
    const fresh = pending()
    await late.resolve(snapshot('late-pod'))
    expect(view.result.current.pods).toBeUndefined()
    expect(getSnapshot).toHaveBeenCalledTimes(3)
    await fresh.resolve(snapshot('fresh-pod'))
    expect(view.result.current.pods).toEqual(['fresh-pod'])
  })

  it('withholds rows at render time after a wall-clock gap, without timers or events', async () => {
    clocks()
    getSnapshot.mockResolvedValueOnce(snapshot('first-pod'))
    const view = renderHook(() => useReleasedPods(true, vi.fn()))
    await settle()
    expect(view.result.current.pods).toEqual(['first-pod'])
    vi.setSystemTime(Date.now() + BROWSER_OBSERVATION_CEILING_MS)
    view.rerender()
    expect(view.result.current.pods).toBeUndefined()
  })

  it('expires rows on the monotonic clock while the wall clock stands still', async () => {
    clocks()
    getSnapshot.mockResolvedValueOnce(snapshot('first-pod')).mockImplementation(() => new Promise(() => {}))
    const view = renderHook(() => useReleasedPods(true, vi.fn()))
    await settle()
    const wall = Date.now()
    await act(async () => { await vi.advanceTimersByTimeAsync(BROWSER_OBSERVATION_CEILING_MS) })
    vi.setSystemTime(wall)
    view.rerender()
    expect(view.result.current.pods).toBeUndefined()
  })

  it('treats a wall clock that runs backwards as expired and ignores a response started before the jump', async () => {
    clocks()
    getSnapshot.mockResolvedValueOnce(snapshot('first-pod'))
    const view = renderHook(() => useReleasedPods(true, vi.fn()))
    await settle()
    const before = pending()
    act(() => view.result.current.observation.refresh())
    vi.setSystemTime(Date.now() - 3_600_000)
    view.rerender()
    expect(view.result.current.pods).toBeUndefined()
    const fresh = pending()
    await before.resolve(snapshot('before-jump-pod'))
    expect(view.result.current.pods).toBeUndefined()
    expect(getSnapshot).toHaveBeenCalledTimes(3)
    await fresh.resolve(snapshot('after-jump-pod'))
    expect(view.result.current.pods).toEqual(['after-jump-pod'])
  })

  it('reads again on return after a backwards wall-clock jump although the monotonic clock shows no gap', async () => {
    clocks()
    getSnapshot.mockResolvedValueOnce(snapshot('first-pod'))
    const view = renderHook(() => useReleasedPods(true, vi.fn()))
    await settle()
    vi.setSystemTime(Date.now() - 3_600_000)
    await show('hidden')
    const fresh = pending()
    await show('visible')
    expect(getSnapshot).toHaveBeenCalledTimes(2)
    expect(view.result.current.pods).toBeUndefined()
    await fresh.resolve(snapshot('after-jump-pod'))
    expect(view.result.current.pods).toEqual(['after-jump-pod'])
  })
})

describe('Workloads navigation during revalidation', () => {
  it('keeps the selected cluster Workloads tab during a same-timestamp refresh, withholding rows until the BFF answers', async () => {
    clocks()
    vi.stubGlobal('fetch', vi.fn(async () => new Response(null, { status: 404 })))
    const data = snapshot()
    data.overview!.workloadInventory = undefined
    const cluster = data.clusters[0]
    cluster.readiness = 'Ready'
    getSnapshot.mockImplementation(async () => structuredClone(data))
    vi.mocked(consoleData.getCluster).mockResolvedValue(cluster)
    const read = vi.mocked(consoleData.getWorkloadInventory!)
    read.mockResolvedValueOnce(inventory(cluster.id, 'released-pod'))
    let deny!: (cause: unknown) => void
    read.mockImplementationOnce(() => new Promise((_, fail) => { deny = fail }))
    const auth = { mode: 'oidc', activeMethods: ['oidc'], restoreSession: vi.fn(async () => ({ identity: 'Review User', method: 'oidc' })),
      startOidc: vi.fn(), authenticateLocal: vi.fn(), logout: vi.fn() } as unknown as ConsoleAuthClient
    window.location.hash = '#/clusters'
    render(<App auth={auth}/>, { wrapper: enrolled })
    await settle(); await act(async () => { await vi.advanceTimersByTimeAsync(1) })
    fireEvent.click(screen.getByRole('button', { name: `Open ${cluster.name}` }))
    await settle(); await settle()
    fireEvent.click(screen.getByRole('tab', { name: 'Workloads' }))
    expect(screen.getByRole('button', { name: /^app Deployment/ })).toBeVisible()
    await act(async () => { await vi.advanceTimersByTimeAsync(30_001) })
    expect(read).toHaveBeenCalledTimes(2)
    expect(screen.getByRole('tab', { name: 'Workloads' })).toHaveAttribute('aria-selected', 'true')
    expect(screen.getByRole('tabpanel', { name: 'Workloads' })).toHaveTextContent('Refreshing workload inventory')
    expect(screen.queryByRole('button', { name: /^app Deployment/ })).not.toBeInTheDocument()
    // A denial still removes the view; it was never an authorization boundary.
    await act(async () => { deny(new ConsoleDataError('Forbidden', 'FORBIDDEN', false)) })
    expect(screen.queryByRole('tab', { name: 'Workloads' })).not.toBeInTheDocument()
    expect(screen.getByRole('tab', { name: 'Overview' })).toHaveAttribute('aria-selected', 'true')
    expect(screen.queryByRole('button', { name: /^app Deployment/ })).not.toBeInTheDocument()
  })
})

// Required invariant: once a generation is observed as expired or invalidated, it never becomes eligible again,
// even if a later clock correction would make the elapsed-time predicate pass. Only a newly started read restores rows.
describe('F02 irreversible invalidation', () => {
  const CEILING = BROWSER_OBSERVATION_CEILING_MS

  it('keeps a generation withheld after a forward jump is observed and the wall clock is corrected, without new reads', async () => {
    clocks()
    getSnapshot.mockResolvedValueOnce(snapshot('released-pod'))
    const view = renderHook(() => useReleasedPods(true, vi.fn()))
    await settle()
    expect(view.result.current.pods).toEqual(['released-pod'])
    const anchor = Date.now(), monotonic = performance.now()
    vi.setSystemTime(anchor + CEILING + 1_000)
    view.rerender()
    expect(view.result.current.pods).toBeUndefined()
    vi.setSystemTime(anchor + 1_000)
    view.rerender()
    expect(performance.now()).toBe(monotonic)
    expect(getSnapshot).toHaveBeenCalledTimes(1)
    expect(view.result.current.observation.aged).toBe(true)
    expect(view.result.current.pods).toBeUndefined()
  })

  it('rejects a pre-gap response that arrives after the observed gap and a backward correction, then recovers with a new read', async () => {
    clocks()
    getSnapshot.mockResolvedValueOnce(snapshot('first-pod'))
    const view = renderHook(() => useReleasedPods(true, vi.fn()))
    await settle()
    const preGap = pending()
    act(() => view.result.current.observation.refresh())
    const anchor = Date.now()
    await show('hidden')
    vi.setSystemTime(anchor + CEILING + 1_000)
    await show('visible')
    expect(view.result.current.pods).toBeUndefined()
    vi.setSystemTime(anchor + 1_000)
    const fresh = pending()
    await preGap.resolve(snapshot('pre-gap-pod'))
    expect(view.result.current.observation.aged).toBe(true)
    expect(view.result.current.pods).toBeUndefined()
    expect(getSnapshot).toHaveBeenCalledTimes(3)
    await fresh.resolve(snapshot('fresh-pod'))
    expect(view.result.current.pods).toEqual(['fresh-pod'])
  })

  it('invalidates a pending request when expiry is observed only at render time', async () => {
    clocks()
    getSnapshot.mockResolvedValueOnce(snapshot('first-pod'))
    const view = renderHook(() => useReleasedPods(true, vi.fn()))
    await settle()
    const preGap = pending()
    act(() => view.result.current.observation.refresh())
    const anchor = Date.now()
    vi.setSystemTime(anchor + CEILING + 1_000)
    view.rerender()
    expect(view.result.current.pods).toBeUndefined()
    vi.setSystemTime(anchor + 1_000)
    const fresh = pending()
    await preGap.resolve(snapshot('pre-gap-pod'))
    expect(view.result.current.pods).toBeUndefined()
    await fresh.resolve(snapshot('fresh-pod'))
    expect(view.result.current.pods).toEqual(['fresh-pod'])
  })

  it('survives repeated clock corrections: no obsolete response restores rows, only a read started after the last gap', async () => {
    clocks()
    getSnapshot.mockResolvedValueOnce(snapshot('first-pod'))
    const view = renderHook(() => useReleasedPods(true, vi.fn()))
    await settle()
    const shown: (string[] | undefined)[] = []
    const record = () => { view.rerender(); shown.push(view.result.current.pods) }
    let current = pending()
    act(() => view.result.current.observation.refresh())
    for (const label of ['second', 'third']) {
      const anchor = Date.now()
      vi.setSystemTime(anchor + CEILING + 1_000); record()
      vi.setSystemTime(anchor + 1_000); record()
      const next = pending()
      await current.resolve(snapshot(`${label}-obsolete-pod`)); record()
      current = next
    }
    expect(shown.every(value => value === undefined)).toBe(true)
    await current.resolve(snapshot('fresh-pod'))
    expect(view.result.current.pods).toEqual(['fresh-pod'])
  })

  it('does not invalidate a pending request that has not expired itself, so a slow BFF is not starved', async () => {
    clocks()
    getSnapshot.mockResolvedValueOnce(snapshot('first-pod'))
    const view = renderHook(() => useReleasedPods(true, vi.fn()))
    await settle()
    const slow = pending()
    await act(async () => { await vi.advanceTimersByTimeAsync(30_000) })
    expect(getSnapshot).toHaveBeenCalledTimes(2)
    await act(async () => { await vi.advanceTimersByTimeAsync(31_000) })
    expect(view.result.current.pods).toBeUndefined()
    await slow.resolve(snapshot('slow-pod'))
    expect(view.result.current.pods).toEqual(['slow-pod'])
  })

  it('ends the current session on a 401 from an invalidated pending request, but ignores a 401 of the previous session', async () => {
    clocks()
    const ended = vi.fn()
    getSnapshot.mockResolvedValueOnce(snapshot('first-pod'))
    const view = renderHook(({ session }) => useReleasedPods(session, ended), { initialProps: { session: { identity: 'A' } as object } })
    await settle()
    const fromA = pending()
    act(() => view.result.current.observation.refresh())
    getSnapshot.mockResolvedValueOnce(snapshot('session-b-pod'))
    const sessionB = { identity: 'B' }
    view.rerender({ session: sessionB })
    await settle()
    await fromA.reject(new ConsoleDataError('Session ended', 'UNAUTHENTICATED', false))
    expect(ended).not.toHaveBeenCalled()
    expect(view.result.current.pods).toEqual(['session-b-pod'])
    const invalidated = pending()
    act(() => view.result.current.observation.refresh())
    const anchor = Date.now()
    vi.setSystemTime(anchor + CEILING + 1_000); view.rerender({ session: sessionB })
    vi.setSystemTime(anchor + 1_000); view.rerender({ session: sessionB })
    await invalidated.reject(new ConsoleDataError('Session ended', 'UNAUTHENTICATED', false))
    expect(ended).toHaveBeenCalledOnce()
    expect(view.result.current.pods).toBeUndefined()
  })
})
