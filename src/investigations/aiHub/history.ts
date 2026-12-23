import { useSyncExternalStore } from 'react'
import { csrfToken } from '../../auth/authClient'

// Investigation history for this browser tab, bound to the authenticated Console session.
// Only metadata is kept; reopening a result fetches it from the BFF, which serves it only to the owning session.
// The owner is the session's CSRF value, which the BFF issues per session: a different value means a different
// session, so previous metadata is discarded before anything is shown, and late writes from an earlier session
// are dropped. The Console also clears the store whenever its session ends or changes. Nothing is persisted.
export type HistoryState = 'healthy' | 'supported' | 'abstained' | 'completed' | 'inconclusive' | 'cancelled' | 'failed'
export type HistoryEntry = {
  key: string
  investigationId?: string
  scenarioTitle: string
  workload: string
  namespace: string
  startedAt: string
  durationMs: number
  state: HistoryState
}
type Owner = string | null

const LIMIT = 25

export function createHistoryStore(readOwner: () => Owner) {
  let owner: Owner = null
  let entries: readonly HistoryEntry[] = []
  const listeners = new Set<() => void>()
  const notify = () => listeners.forEach((listener) => listener())
  const reset = (next: Owner) => {
    owner = next
    entries = []
  }
  // Returns the entries of the current session only; another session's metadata is discarded first.
  const snapshot = () => {
    const current = readOwner()
    if (current !== owner) reset(current)
    return entries
  }
  return {
    currentOwner: readOwner,
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    snapshot,
    clear() {
      reset(null)
      notify()
    },
    record(by: Owner, entry: Omit<HistoryEntry, 'key'>) {
      const current = readOwner()
      if (by === null || by !== current) return
      if (current !== owner) reset(current)
      entries = [{ ...entry, key: `${entry.startedAt}-${entries.length}` }, ...entries].slice(0, LIMIT)
      notify()
    },
  }
}

const store = createHistoryStore(() => typeof document === 'undefined' ? null : csrfToken(document.cookie))
const EMPTY: readonly HistoryEntry[] = []

function subscribeToOwner(listener: () => void) {
  const cookies = (window as Window & { cookieStore?: EventTarget }).cookieStore
  cookies?.addEventListener('change', listener)
  window.addEventListener('focus', listener)
  document.addEventListener('visibilitychange', listener)
  return () => {
    cookies?.removeEventListener('change', listener)
    window.removeEventListener('focus', listener)
    document.removeEventListener('visibilitychange', listener)
  }
}

function subscribeToHistory(listener: () => void) {
  const unsubscribe = store.subscribe(listener)
  const unsubscribeOwner = subscribeToOwner(listener)
  return () => { unsubscribe(); unsubscribeOwner() }
}

export const currentHistoryOwner = () => store.currentOwner()
export const useInvestigationOwner = () => useSyncExternalStore(subscribeToOwner, currentHistoryOwner, () => null)
export const recordInvestigation = (owner: Owner, entry: Omit<HistoryEntry, 'key'>) => store.record(owner, entry)
export const clearInvestigationHistory = () => store.clear()
export const useInvestigationHistory = () => useSyncExternalStore(subscribeToHistory, store.snapshot, () => EMPTY)

export const HISTORY_TONE: Record<HistoryState, string | undefined> = {
  healthy: 'success', supported: 'success', completed: 'success',
  abstained: undefined, inconclusive: undefined, cancelled: undefined, failed: 'danger',
}

export const HISTORY_LABEL: Record<HistoryState, string> = {
  healthy: 'Healthy', supported: 'Supported finding', completed: 'Completed',
  abstained: 'Abstained', inconclusive: 'Inconclusive', cancelled: 'Cancelled', failed: 'No result',
}

export const formatDuration = (ms: number) => {
  const seconds = Math.max(0, Math.round(ms / 100) / 10)
  return seconds < 60 ? `${seconds.toFixed(1)} s` : `${Math.floor(seconds / 60)}:${String(Math.round(seconds % 60)).padStart(2, '0')} min`
}
