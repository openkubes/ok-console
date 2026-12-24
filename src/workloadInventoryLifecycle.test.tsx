import { act, cleanup, render, renderHook, screen } from '@testing-library/react'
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
  consoleData: { getSnapshot: vi.fn(), getWorkloadInventory: vi.fn() },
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
})
afterEach(() => { cleanup(); vi.useRealTimers(); vi.resetAllMocks(); vi.restoreAllMocks(); window.location.hash = '' })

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
    const readB = pending()
    window.location.hash = '#/addons/resource-explorer'
    const view = render(<App auth={auth('Reviewer Session A')}/>)
    expect(await screen.findByRole('button', { name: 'session-a-pod' })).toBeVisible()
    view.rerender(<App auth={auth('Reviewer Session B')}/>)
    // Session B waits for its own snapshot; nothing of session A remains on screen meanwhile.
    await vi.waitFor(() => expect(getSnapshot).toHaveBeenCalledTimes(2))
    expect(screen.queryByRole('button', { name: 'session-a-pod' })).not.toBeInTheDocument()
    expect(screen.queryByText('Reviewer Session A')).not.toBeInTheDocument()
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
