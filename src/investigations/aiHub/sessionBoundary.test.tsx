import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'

import { PRESENTATION_CONTRACT_VERSION } from '../../domain/presentationContract'
import AskOkai, { validWorkloadResult } from '../AskOkai'
import { clearInvestigationHistory, currentHistoryOwner, recordInvestigation, useInvestigationHistory } from './history'

const sessionA = 'a'.repeat(48)
const sessionB = 'b'.repeat(48)
let cookie = sessionA
const ownerCookie = () => vi.spyOn(document, 'cookie', 'get').mockImplementation(() => '__Host-ok_console_csrf=' + cookie)
const entry = { scenarioTitle: 'CrashLoopBackOff', workload: 'Deployment wp01-crash', namespace: 'synthetic',
  startedAt: '2026-12-23T14:00:00Z', durationMs: 1200, state: 'supported' as const }
afterEach(() => {
  cleanup()
  clearInvestigationHistory()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  cookie = sessionA
})

it('clears mounted history when the Console session cookie is replaced', () => {
  ownerCookie()
  const cookies = new EventTarget()
  vi.stubGlobal('cookieStore', cookies)
  function History() {
    return <p>{useInvestigationHistory().map(item => item.workload).join(', ') || 'empty'}</p>
  }
  render(<History/>)
  act(() => recordInvestigation(currentHistoryOwner(), entry))
  expect(screen.getByText('Deployment wp01-crash')).toBeVisible()
  cookie = sessionB
  act(() => cookies.dispatchEvent(new Event('change')))
  act(() => recordInvestigation(sessionA, { ...entry, state: 'cancelled' }))
  expect(currentHistoryOwner()).toBe(sessionB)
  expect(screen.getByText('empty')).toBeVisible()
})

it('discards an in-flight result after the Console session cookie is replaced', async () => {
  ownerCookie()
  const target = { cluster: 'ok-shared', namespace: 'okai-diagnostics-synthetic', workload: { kind: 'Deployment', name: 'wp01-crash' } }
  const scenario = { id: 'wp01-crash', title: 'CrashLoopBackOff', synthetic: true, evaluation: true,
    timeRange: 'PT1H', evidenceMode: 'live', target }
  let finish: (value: Response) => void = () => {}
  const held = new Promise<Response>(resolve => { finish = resolve })
  const json = (value: unknown) => new Response(JSON.stringify(value), { status: 200, headers: { 'Content-Type': 'application/json' } })
  vi.stubGlobal('fetch', vi.fn((_location: string, init?: RequestInit) => init?.method === 'POST' ? held :
    Promise.resolve(json({ apiVersion: PRESENTATION_CONTRACT_VERSION, kind: 'InvestigationScenarioList', data: { scenarios: [scenario] } }))))
  render(<AskOkai live onAccessDenied={() => {}}/>)
  const button = await screen.findByRole('button', { name: /^Investigate$/ })
  fireEvent.click(button)
  expect(screen.getByRole('region', { name: 'Investigation progress' })).toBeVisible()
  cookie = sessionB
  finish(json({
    apiVersion: PRESENTATION_CONTRACT_VERSION, kind: 'InvestigationResult',
    meta: { warnings: [{ code: 'SYNTHETIC_FIXTURE', message: 'Live synthetic test' }] },
    data: {
      investigationId: 'inv-00000000-0000-4000-8000-000000000000', scenario, target, outcome: 'inconclusive', workloadOutcome: 'abstained',
      source: { kind: 'adr021-live-synthetic', liveClusterAccess: true, freshness: 'Unknown', observedAt: '2026-12-23T14:00:00Z' },
      analysis: { kind: 'port-produced', liveModel: true }, summary: 'Insufficient evidence.',
      verification: { basis: 'insufficient', assessment: 'unverifiable' }, recommendations: [], hypotheses: [],
      evidence: [{ id: 'wp04b-pod-status', type: 'pod-status', origin: 'Live synthetic', integrity: 'facade_verified', clusterBinding: 'bound' }],
    },
  }))
  await waitFor(() => expect(button).toBeEnabled())
  expect(screen.queryByRole('heading', { name: /^Insufficient evidence$/ })).toBeNull()
  expect(currentHistoryOwner()).toBe(sessionB)
})

it('selects only the authorized catalog entries for the chosen cluster', async () => {
  ownerCookie()
  const scenarios = ['a', 'b'].map(letter => ({
    id: 'kind-' + letter + '-workload', title: 'Synthetic workload', synthetic: true,
    evaluation: true, timeRange: 'PT1H', evidenceMode: 'live',
    target: { cluster: 'okai-wp06-' + letter, namespace: 'okai-diagnostics-synthetic',
      workload: { kind: 'Deployment', name: 'wp01-healthy' } },
  }))
  const fetcher = vi.fn(async (_url: string, init?: RequestInit) => {
    if (init?.method === 'POST') return new Response(null, { status: 503 })
    return Response.json({ apiVersion: PRESENTATION_CONTRACT_VERSION, kind: 'InvestigationScenarioList', data: { scenarios } })
  })
  vi.stubGlobal('fetch', fetcher)
  render(<AskOkai live onAccessDenied={() => {}}/>)
  const cluster = await screen.findByRole('combobox', { name: 'Cluster' })
  fireEvent.change(cluster, { target: { value: 'okai-wp06-b' } })
  expect(screen.getByRole('combobox', { name: 'Investigation scenario' })).toHaveValue('kind-b-workload')
  const scenario = screen.getByRole('combobox', { name: 'Investigation scenario' }) as HTMLSelectElement
  expect(Array.from(scenario.options, option => option.value)).toEqual(['kind-b-workload'])
  fireEvent.click(screen.getByRole('button', { name: /^Investigate$/ }))
  await waitFor(() => expect(fetcher.mock.calls.some(([, init]) => init?.method === 'POST'
    && init.body === '{"scenarioId":"kind-b-workload"}')).toBe(true))
})

const historicalScenario = {
  id: 'kind-b-history', title: 'Historical coverage', synthetic: true as const, evaluation: true as const,
  timeRange: 'P730D' as const, evidenceMode: 'live' as const,
  target: { cluster: 'okai-wp06-b', namespace: 'okai-diagnostics-synthetic',
    workload: { kind: 'Deployment' as const, name: 'wp01-healthy' } },
}
const historicalReport = {
  investigationId: 'inv-00000000-0000-4000-8000-000000000000',
  scenario: historicalScenario, target: historicalScenario.target,
  outcome: 'inconclusive' as const, workloadOutcome: 'abstained' as const,
  source: { kind: 'adr021-live-synthetic' as const, liveClusterAccess: true, freshness: 'Unknown' as const,
    observedAt: '2026-12-23T14:00:00Z' },
  analysis: { kind: 'port-produced' as const, liveModel: true }, summary: 'Insufficient evidence.',
  verification: { basis: 'insufficient' as const, assessment: 'unverifiable' as const },
  recommendations: [], hypotheses: [],
  evidence: [{ id: 'wp04b-deployment-status', type: 'deployment-status', origin: 'Live synthetic' as const,
    integrity: 'facade_verified' as const, clusterBinding: 'bound' as const }],
}

it('validates workload reports against historical coverage independently of general acceptance', () => {
  expect(validWorkloadResult(historicalReport, { ...historicalScenario, timeRange: 'PT1H' })).toBe(true)
  expect(validWorkloadResult(historicalReport, historicalScenario)).toBe(false)
})

it('rejects a historical report carrying live signals at the general acceptance boundary', async () => {
  ownerCookie()
  // Non-evaluation fixture results do not pass through validWorkloadResult.
  const scenario = { ...historicalScenario, evaluation: false }
  const data = {
    ...historicalReport, scenario, outcome: 'completed', workloadOutcome: 'healthy',
    source: { ...historicalReport.source, kind: 'fixture' },
    analysis: { ...historicalReport.analysis, kind: 'recorded' },
    evidence: [],
  }
  vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => init?.method === 'POST'
    ? Response.json({ apiVersion: PRESENTATION_CONTRACT_VERSION, kind: 'InvestigationResult', data,
      meta: { warnings: [{ code: 'SYNTHETIC_FIXTURE', message: 'Fixture test' }] } })
    : Response.json({ apiVersion: PRESENTATION_CONTRACT_VERSION, kind: 'InvestigationScenarioList', data: { scenarios: [scenario] } })))
  render(<AskOkai live onAccessDenied={() => {}}/>)
  fireEvent.click(await screen.findByRole('button', { name: /^Investigate$/ }))
  expect(await screen.findByRole('alert')).toHaveTextContent('incompatible fixture result')
})
