import { useEffect, useRef, useState } from 'react'
import { consoleData, consoleDataMode } from './data/consoleData'
import { ConsoleDataError } from './data/bffAdapter'
import type { Cluster, PlatformSnapshot } from './domain/contracts'
import { conservativeVerdict, lifecycleObservationVerdict } from './observationPresentation'

export const BROWSER_OBSERVATION_CEILING_MS = 60_000
export const SNAPSHOT_POLL_MS = 30_000
export const USER_INPUT_IDLE_MS = 4 * 60_000

// An observation belongs to the session that requested it: a replaced session never renders it.
type Observation<T> = { data: T; startedAt: number; wallStart: number; generation: number; session: unknown }
type Cap = { generation: number; verdict: Cluster['freshness']; released?: string[] }
// Time since a request started, on both clocks: the monotonic clock can stand still across a suspend, the wall
// clock can jump. A wall clock that runs backwards is a discontinuity and counts as unbounded age.
const elapsed = (startedAt: number, wallStart: number) => {
  const wall = Date.now() - wallStart
  return wall < 0 ? Infinity : Math.max(performance.now() - startedAt, wall)
}
// An observation is valid for the ceiling from its request start; nothing accepted later can extend that window.
const expired = (startedAt: number, wallStart: number) =>
  consoleDataMode === 'bff' && elapsed(startedAt, wallStart) >= BROWSER_OBSERVATION_CEILING_MS
// Expiry is irreversible. A mark is one past the newest generation, accepted or still in flight, that any
// freshness check has observed as expired. Generations below it never become eligible again, whatever the clocks
// say later. Marks and generation numbers only grow, so only a read started after the observation can restore rows.
type Clocked = { generation: number; startedAt: number; wallStart: number }
type Marks = { snapshot: number; detail: number }
type Watched = { result?: Clocked; detail?: Clocked; snapshotRequest?: Clocked; detailRequest?: Clocked }
const invalidateExpired = (marks: Marks, kind: keyof Marks, ...items: (Clocked | undefined)[]) => {
  for (const item of items) if (item && expired(item.startedAt, item.wallStart)) marks[kind] = Math.max(marks[kind], item.generation + 1)
}
// One observation of the accepted results and the request in flight; every path that checks freshness calls it.
const observeExpiry = (marks: Marks, watched: Watched) => {
  invalidateExpired(marks, 'snapshot', watched.result, watched.snapshotRequest)
  invalidateExpired(marks, 'detail', watched.detail, watched.detailRequest)
}
// Generations are unique across sessions, so a generation identifies one accepted snapshot of one session.
let generations = 0
const failure = (cause: unknown) => cause instanceof ConsoleDataError ? cause : new ConsoleDataError('Platform data could not be loaded.', 'INTERNAL_ERROR', true)

/** `session` is the current session (any truthy value enables reads); replacing it starts a new observation epoch. */
export function useObservationSnapshot(session: unknown, selected?: Cluster, onSessionEnded?: () => void, includeVMInventory = false) {
  const enabled = Boolean(session)
  const [stored, setResult] = useState<Observation<PlatformSnapshot>>()
  const [storedDetail, setDetail] = useState<Observation<Cluster>>()
  // Bound at render time: the reset below runs only after the first render with a replaced session.
  const result = stored?.session === session ? stored : undefined
  const detail = storedDetail?.session === session ? storedDetail : undefined
  // Shared by acceptance, render, watchdog and resume: the invalidation marks, the accepted observations of this
  // session and the request in flight.
  const marks = useRef<Marks>({ snapshot: 0, detail: 0 })
  const watched = useRef<Watched>({})
  watched.current = { ...watched.current, result, detail }
  const [caps, setCaps] = useState<Record<string, Cap>>({})
  const [error, setError] = useState<ConsoleDataError>()
  const [detailError, setDetailError] = useState<ConsoleDataError>()
  const [failed, setFailed] = useState(false)
  const [detailFailed, setDetailFailed] = useState(false)
  const [loading, setLoading] = useState(false)
  const [tick, setTick] = useState(0)
  const [wallAged, setWallAged] = useState(false)
  const [detailWallAged, setDetailWallAged] = useState(false)
  const vmInventoryRef = useRef(includeVMInventory)
  const requestedVMInventory = useRef(false)
  vmInventoryRef.current = includeVMInventory
  const selectedRef = useRef(selected)
  const selectionEpoch = useRef({ id: selected?.id, value: 0 })
  if (selectionEpoch.current.id !== selected?.id) selectionEpoch.current = { id: selected?.id, value: selectionEpoch.current.value + 1 }
  selectedRef.current = selected
  const endedRef = useRef(onSessionEnded)
  endedRef.current = onSessionEnded
  const checkWallRef = useRef<() => void>(() => {})
  const refreshRef = useRef<(kind?: 'auto' | 'user' | 'retry') => void>(() => {})

  useEffect(() => {
    let active = true // This closure is a session epoch; all callbacks check it.
    watched.current = { ...watched.current, snapshotRequest: undefined, detailRequest: undefined }
    let inFlight = false
    let pending: 'user' | undefined
    let lastWallStarted = -Infinity
    let lastInput = performance.now()
    let idle = false
    let lastSuccess = -Infinity
    let lastStarted = -Infinity
    let lastWallStart = -Infinity
    let lastDetailStart = -Infinity
    let lastDetailWallStart = -Infinity
    let controller: AbortController | undefined
    let idleTimer: number | undefined
    let poll = 0
    setResult(undefined); setDetail(undefined); setCaps({})
    setError(undefined); setDetailError(undefined); setFailed(false); setDetailFailed(false)
    setWallAged(false); setDetailWallAged(false); setLoading(false)
    if (!enabled) return
    const endSession = () => {
      if (!active) return
      active = false; pending = undefined
      window.clearInterval(poll); window.clearTimeout(idleTimer)
      controller?.abort()
      setResult(undefined); setDetail(undefined); setCaps({}); setLoading(false)
      endedRef.current?.()
    }
    const handleFailure = (cause: unknown, isDetail: boolean) => {
      if (!active) return
      const err = failure(cause)
      if (err.code === 'UNAUTHENTICATED') { endSession(); return }
      if (isDetail) { setDetailFailed(true); setDetailError(err) }
      else { setFailed(true); setError(err) }
    }
    const readAgain = () => { if (!idle && document.visibilityState === 'visible') pending = 'user' }
    const refresh = (kind: 'auto' | 'user' | 'retry' = 'user') => {
      if (!active || (kind === 'auto' && idle)) return
      if (inFlight) {
        if (kind === 'user') pending = 'user'
        return
      }
      inFlight = true
      pending = undefined
      const request = ++generations
      const startedAt = lastStarted = performance.now()
      const wallStart = lastWallStarted = Date.now()
      watched.current = { ...watched.current, snapshotRequest: { generation: request, startedAt, wallStart }, detailRequest: undefined }
      const cluster = selectedRef.current
      const selection = selectionEpoch.current.value
      const scope = controller = new AbortController()
      setLoading(true); setError(undefined)
      requestedVMInventory.current = vmInventoryRef.current
      const snapshot = vmInventoryRef.current && consoleDataMode === 'bff'
        ? consoleData.getSnapshot(scope, { includeVMInventory: true })
        : consoleData.getSnapshot(scope)
      const snapshotRequest = snapshot.then(data => {
        if (!active) return
        // A response that outlived its request deadline (for example across a suspend) is not accepted: the
        // previous observation stays withheld and a new authorized read follows, now or on the next input or return.
        invalidateExpired(marks.current, 'snapshot', { generation: request, startedAt, wallStart })
        if (request < marks.current.snapshot) { setWallAged(true); readAgain(); return }
        lastSuccess = startedAt; lastWallStart = wallStart
        setResult({ data, startedAt, wallStart, generation: request, session })
        setWallAged(false); setFailed(false); setError(undefined)

      }).catch(cause => handleFailure(cause, false))
      const detailStart = performance.now()
      const detailWallStart = Date.now()
      if (cluster && consoleDataMode === 'bff') watched.current = { ...watched.current, detailRequest: { generation: request, startedAt: detailStart, wallStart: detailWallStart } }
      const detailRequest = cluster && consoleDataMode === 'bff' ? consoleData.getCluster(cluster.id, scope).then(data => {
        if (!active || selection !== selectionEpoch.current.value) return
        invalidateExpired(marks.current, 'detail', { generation: request, startedAt: detailStart, wallStart: detailWallStart })
        if (request < marks.current.detail) { setDetailWallAged(true); readAgain(); return }
        const value = data ?? { ...cluster, freshness: 'Unknown' as const }
        lastDetailStart = detailStart; lastDetailWallStart = detailWallStart
        setDetail({ data: value, startedAt: detailStart, wallStart: detailWallStart, generation: request, session })
        setDetailWallAged(false); setDetailFailed(false); setDetailError(undefined)
        const verdict = conservativeVerdict(value.freshness, lifecycleObservationVerdict(value))
        setCaps(previous => ({ ...previous, [cluster.id]: { generation: request, verdict }, [cluster.name]: { generation: request, verdict } }))
      }).catch(cause => {
        // A 401 ends this epoch even if the user has switched clusters.
        if (failure(cause).code === 'UNAUTHENTICATED' || selection === selectionEpoch.current.value) handleFailure(cause, true)
      }) : Promise.resolve()
      void Promise.allSettled([snapshotRequest, detailRequest]).then(() => {
        if (!active) return
        inFlight = false; setLoading(false)
        watched.current = { ...watched.current, snapshotRequest: undefined, detailRequest: undefined }
        const followUp = pending
        pending = undefined
        if (followUp) refresh(followUp)
      })
    }
    refreshRef.current = refresh
    refresh()
    if (consoleDataMode !== 'bff') return () => { active = false; controller?.abort() }
    const checkWall = () => {
      observeExpiry(marks.current, watched.current)
      if (elapsed(lastSuccess, lastWallStart) >= BROWSER_OBSERVATION_CEILING_MS) setWallAged(true)
      if (elapsed(lastDetailStart, lastDetailWallStart) >= BROWSER_OBSERVATION_CEILING_MS) setDetailWallAged(true)
      setTick(value => value + 1)
    }
    checkWallRef.current = checkWall
    const visibleRefresh = () => {
      checkWall()
      // Both clocks decide: after a suspend the monotonic clock alone may not show that a read is due.
      if (document.visibilityState === 'visible' && elapsed(Math.max(lastSuccess, lastStarted), lastWallStarted) > SNAPSHOT_POLL_MS) refresh('auto')
    }
    const stopIdle = () => {
      idle = true
    }
    const armIdle = () => { window.clearTimeout(idleTimer); idleTimer = window.setTimeout(stopIdle, USER_INPUT_IDLE_MS) }
    armIdle()
    const input = () => {
      if (!active) return
      armIdle()
      lastInput = performance.now()
      const wasIdle = idle
      idle = false
      if (wasIdle && !inFlight && elapsed(lastSuccess, lastWallStart) > SNAPSHOT_POLL_MS) refresh()
    }
    poll = window.setInterval(() => {
      checkWall()
      if (performance.now() - lastInput >= USER_INPUT_IDLE_MS) {
        idle = true
      }
      if (!idle && document.visibilityState === 'visible') refresh('auto')
    }, SNAPSHOT_POLL_MS)
    const inputs = ['pointerdown', 'pointermove', 'keydown', 'touchstart', 'wheel']
    inputs.forEach(event => window.addEventListener(event, input, { passive: true, capture: true }))
    window.addEventListener('hashchange', visibleRefresh)
    window.addEventListener('focus', visibleRefresh)
    window.addEventListener('online', visibleRefresh)
    document.addEventListener('visibilitychange', visibleRefresh)
    return () => {
      active = false; pending = undefined; controller?.abort(); refreshRef.current = () => {}; checkWallRef.current = () => {}
      window.clearInterval(poll); window.clearTimeout(idleTimer)
      inputs.forEach(event => window.removeEventListener(event, input, true))
      window.removeEventListener('hashchange', visibleRefresh)
      window.removeEventListener('focus', visibleRefresh)
      window.removeEventListener('online', visibleRefresh)
      document.removeEventListener('visibilitychange', visibleRefresh)
    }
  }, [session, enabled])
  useEffect(() => {
    if (includeVMInventory && enabled && consoleDataMode === 'bff' && !requestedVMInventory.current) refreshRef.current()
  }, [includeVMInventory, enabled])
  useEffect(() => {
    setDetail(undefined); setDetailFailed(false); setDetailError(undefined)
    if (selected && enabled && consoleDataMode === 'bff') refreshRef.current()
    // Only changing the selection starts a refresh; fresh result objects do not.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selected?.id, enabled])
  useEffect(() => {
    if (consoleDataMode !== 'bff') return
    const starts = [result?.startedAt, detail?.startedAt].filter((value): value is number => value !== undefined && performance.now() - value < BROWSER_OBSERVATION_CEILING_MS)
    if (!starts.length) return
    const timer = window.setTimeout(() => checkWallRef.current(), Math.max(0, Math.min(...starts) + BROWSER_OBSERVATION_CEILING_MS - performance.now()))
    return () => window.clearTimeout(timer)
  }, [result, detail, tick])
  useEffect(() => {
    if (!result) return
    setCaps(previous => {
      let next = previous
      for (const [key, cap] of Object.entries(previous)) {
        if (result.generation < cap.generation) continue
        const released = result.data.evidence.filter(item => item.cluster === key && item.freshness === 'Current' && !cap.released?.includes(item.id)).map(item => item.id)
        if (!released.length) continue
        if (next === previous) next = { ...previous }
        next[key] = { ...cap, released: [...(cap.released ?? []), ...released] }
      }
      return next
    })
  }, [result, caps])
  // Observed on every render with both clocks, so eligibility does not depend on a watchdog or browser event;
  // once invalidated, a generation stays withheld even if a later clock correction would make it look young.
  observeExpiry(marks.current, watched.current)
  const invalidated = !!result && result.generation < marks.current.snapshot
  const detailInvalidated = !!detail && detail.generation < marks.current.detail
  const aged = consoleDataMode === 'bff' && (failed || wallAged || invalidated)
  const detailAged = consoleDataMode === 'bff' && (detailFailed || detailWallAged || detailInvalidated)
  const rawData = result?.data
  const data = rawData && {
    ...rawData,
    freshness: aged ? conservativeVerdict(rawData.freshness, 'Stale') : rawData.freshness,
    clusterListFreshness: aged ? conservativeVerdict(rawData.clusterListFreshness, 'Stale') : rawData.clusterListFreshness,
    clusters: rawData.clusters.map(item => aged ? { ...item, freshness: conservativeVerdict(item.freshness, 'Stale') } : item),
    // v1.2.7 visibility.all: display rows are withheld, not shown as stale, once the list observation has aged (failed
    // refresh, the browser ceiling from its request start, an invalidated generation); only a newer read restores them.
    ...(rawData.visibility ? { visibility: aged ? { status: 'unavailable' as const, expired: true as const, clusters: [] } : rawData.visibility } : {}),
    evidence: rawData.evidence.map(item => {
      const cap = caps[item.cluster]
      const released = cap && (cap.released?.includes(item.id) || result.generation >= cap.generation && item.freshness === 'Current')
      return { ...item, freshness: conservativeVerdict(item.freshness, aged ? 'Stale' : 'Current', cap && !released ? cap.verdict : 'Current') }
    }),
  }
  const summary = data?.clusters.find(item => item.id === selected?.id)
  const loadedDetail = detail?.data.id === selected?.id ? detail : undefined
  const detailNewer = Boolean(loadedDetail && result && loadedDetail.startedAt >= result.startedAt)
  // While the detail of the same cluster is read again after a newer snapshot, the summary (readiness, freshness and
  // the other list fields) is laid over the last detail instead of replacing it: a summary without lifecycle or
  // capabilities keeps the detail's, so the detail does not flicker to "Loading cluster details" on every refresh. The freshness
  // verdict below stays the conservative one of both.
  const basis = detailNewer ? loadedDetail!.data
    : summary && loadedDetail ? { ...loadedDetail.data, ...summary,
      lifecycle: summary.lifecycle.length ? summary.lifecycle : loadedDetail.data.lifecycle,
      capabilities: summary.capabilities.length ? summary.capabilities : loadedDetail.data.capabilities,
      capabilityDetails: summary.capabilityDetails ?? loadedDetail.data.capabilityDetails }
      : summary ?? loadedDetail?.data ?? selected
  const effectiveDetail = basis && data && {
    ...basis,
    readiness: detailNewer ? basis.readiness : summary?.readiness ?? basis.readiness,
    freshness: conservativeVerdict(basis.freshness, loadedDetail?.data.freshness ?? basis.freshness, summary?.freshness,
      lifecycleObservationVerdict(basis), lifecycleObservationVerdict(loadedDetail?.data), lifecycleObservationVerdict(summary), detailAged ? 'Stale' : 'Current'),
  }
  const snapshotCurrent = !!data && [data.freshness, data.clusterListFreshness, ...data.clusters.map(item => item.freshness), ...data.evidence.map(item => item.freshness)].includes('Current')
  const detailCurrent = effectiveDetail?.freshness === 'Current'
  useEffect(() => {
    if (!enabled || consoleDataMode !== 'bff' || !snapshotCurrent && !detailCurrent) return
    let timer: number | undefined
    const check = () => {
      // Wall time catches suspend gaps and discontinuities even when the monotonic ceiling has not elapsed.
      // Do not call a setter on quiet ticks: even a repeated value can schedule a render.
      observeExpiry(marks.current, watched.current)
      if (snapshotCurrent && result && !wallAged && result.generation < marks.current.snapshot) setWallAged(true)
      if (detailCurrent && detail && !detailWallAged && detail.generation < marks.current.detail) setDetailWallAged(true)
    }
    const watch = () => {
      window.clearInterval(timer)
      if (document.visibilityState === 'visible') timer = window.setInterval(check, 1_000)
    }
    watch()
    document.addEventListener('visibilitychange', watch)
    return () => { window.clearInterval(timer); document.removeEventListener('visibilitychange', watch) }
  }, [enabled, snapshotCurrent, detailCurrent, result, detail, wallAged, detailWallAged])
  return { data, originalEvidence: rawData?.evidence, detail: effectiveDetail, detailError, startedAt: result?.startedAt ?? -Infinity, generation: result?.generation ?? 0, error, aged, loading,
    refresh: () => refreshRef.current('user'), retry: () => refreshRef.current('retry') }
}
