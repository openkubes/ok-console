import { expect, it } from 'vitest'
import { createHistoryStore, type HistoryEntry } from './history'

const entry = (workload: string): Omit<HistoryEntry, 'key'> => ({
  investigationId: 'inv-00000000-0000-4000-8000-000000000000', scenarioTitle: 'CrashLoopBackOff', workload,
  namespace: 'synthetic', startedAt: '2026-12-23T14:00:00.000Z', durationMs: 1200, state: 'supported',
})

function setup() {
  let owner: string | null = 'session-a'
  const store = createHistoryStore(() => owner)
  return { store, switchTo: (next: string | null) => { owner = next } }
}

it('shows only the current session and discards a replaced session in the same tab', () => {
  const { store, switchTo } = setup()
  store.record('session-a', entry('Deployment wp01-crash'))
  expect(store.snapshot().map((item) => item.workload)).toEqual(['Deployment wp01-crash'])
  switchTo('session-b')
  expect(store.snapshot()).toEqual([])
  switchTo('session-a')
  expect(store.snapshot()).toEqual([])
})

it('drops a late write from the session that started the investigation after a replacement', () => {
  const { store, switchTo } = setup()
  const startedBy = 'session-a'
  switchTo('session-b')
  store.record(startedBy, { ...entry('Deployment wp01-crash'), state: 'cancelled' })
  expect(store.snapshot()).toEqual([])
  store.record('session-b', entry('Deployment wp01-image'))
  expect(store.snapshot().map((item) => item.workload)).toEqual(['Deployment wp01-image'])
})

it('clears on sign-out or identity change and records nothing without a session', () => {
  const { store, switchTo } = setup()
  store.record('session-a', entry('Deployment wp01-crash'))
  store.clear()
  expect(store.snapshot()).toEqual([])
  switchTo(null)
  store.record(null, entry('Deployment wp01-crash'))
  expect(store.snapshot()).toEqual([])
})

it('returns a stable snapshot while the session is unchanged', () => {
  const { store } = setup()
  store.record('session-a', entry('Deployment wp01-crash'))
  expect(store.snapshot()).toBe(store.snapshot())
})
