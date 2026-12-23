import { useSyncExternalStore } from 'react'

// Investigation history for this browser tab. Only metadata is kept here; reopening a result fetches it from the
// Console BFF, which returns it only to the owning session. Nothing is written to browser storage.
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

const LIMIT = 25
let entries: readonly HistoryEntry[] = []
const listeners = new Set<() => void>()
const subscribe = (listener: () => void) => {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

export function recordInvestigation(entry: Omit<HistoryEntry, 'key'>) {
  entries = [{ ...entry, key: `${entry.startedAt}-${entries.length}` }, ...entries].slice(0, LIMIT)
  listeners.forEach((listener) => listener())
}

export const useInvestigationHistory = () => useSyncExternalStore(subscribe, () => entries)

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
