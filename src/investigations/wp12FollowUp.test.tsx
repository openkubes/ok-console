import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import { PRESENTATION_CONTRACT_VERSION } from '../domain/presentationContract'
import AskOkai, { WorkloadInvestigationLinks } from './AskOkai'
import { clearInvestigationHistory } from './aiHub/history'

// Sanitized replay of the two WP12 acceptance receipts. IDs below are local fixture IDs.
// The receipts supply the scenario target, observation time, finding and cited signal kinds.
const scenarios = [
  { id: 'wp01-healthy', title: 'Shared synthetic Deployment', cluster: 'ok-shared' },
  { id: 'ok-mgmt-synthetic-deployment', title: 'Mgmt synthetic Deployment', cluster: 'ok-mgmt' },
].map(({ id, title, cluster }) => ({
  id, title, synthetic: true, evaluation: true, timeRange: 'PT1H',
  target: { cluster, namespace: 'okai-diagnostics-synthetic', workload: { kind: 'Deployment', name: 'wp01-healthy' } },
}))
const shared = scenarios[0]
const mgmt = scenarios[1]
const finding = 'The container repeatedly exits during startup and Kubernetes is backing off restarts.'
const path = '/api/console/v0/investigations'
const id = 'inv-00000000-0000-4000-8000-000000000001'
const envelope = (kind: string, data: unknown) => Response.json({
  apiVersion: PRESENTATION_CONTRACT_VERSION, kind, data,
  meta: { warnings: [{ code: 'SYNTHETIC_FIXTURE', message: 'Sanitized WP12 fixture replay' }] },
})
const coverage = () => ({ id: 'wp04b-coverage', type: 'coverage', origin: 'Recorded synthetic', integrity: 'verified', clusterBinding: 'bound' })
const pod = () => ({ ...coverage(), id: 'wp04b-pod-status', type: 'pod-status' })
const observation = (scenario = mgmt, abstained = false) => ({
  investigationId: id, scenario, target: scenario.target,
  outcome: abstained ? 'inconclusive' : 'completed',
  workloadOutcome: abstained ? 'abstained' : scenario === shared ? 'healthy' : 'supported',
  summary: scenario === shared ? 'The Deployment has the requested number of ready replicas.' : finding,
  source: { kind: 'adr021-recorded-fixture', liveClusterAccess: false, freshness: 'Unknown',
    observedAt: scenario === shared ? '2026-12-24T17:11:10Z' : '2026-12-24T17:12:00Z' },
  analysis: { kind: 'recorded', liveModel: false },
  verification: { basis: abstained ? 'insufficient' : 'established', assessment: 'consistent' },
  hypotheses: abstained || scenario === shared ? [] : [{
    id: 'fixture-finding', status: 'supported', statement: finding, counterEvidenceStatus: 'none_found',
    claims: [{ id: 'coverage-claim', statement: 'The capture covers this target.', status: 'supported', factRef: 'wp04b-coverage' },
      { id: 'pod-claim', statement: finding, status: 'supported', factRef: 'wp04b-pod-status' }],
  }],
  evidence: abstained ? [coverage()] : [coverage(), pod(), { ...coverage(), id: 'wp04b-deployment-status', type: 'deployment-status' }],
  recommendations: [],
})
const denied = vi.fn()
let owner = 'a'.repeat(48)

const setLocation = (hash: string) => {
  window.history.replaceState(null, '', hash)
  window.dispatchEvent(new Event('hashchange'))
}
const serve = (result = observation()) => {
  const fetcher = vi.fn(async (url: string, init?: RequestInit) => {
    if (url === path + '/scenarios') return envelope('InvestigationScenarioList', { scenarios })
    if (url === path && init?.method === 'POST') return envelope('InvestigationResult', result)
    if (url === `${path}/${id}/evidence/wp04b-pod-status`) return envelope('InvestigationEvidence', {
      id: 'wp04b-pod-status', type: 'pod-status', origin: 'Recorded synthetic',
      status: 'available', collectedAt: result.source.observedAt,
    })
    throw new Error('Unexpected request in the offline replay')
  })
  vi.stubGlobal('fetch', fetcher)
  return fetcher
}

beforeEach(() => {
  vi.stubEnv('MODE', 'okai-fixture')
  vi.spyOn(document, 'cookie', 'get').mockImplementation(() => '__Host-ok_console_csrf=' + owner)
  setLocation('#/workloads')
})
afterEach(() => {
  cleanup()
  clearInvestigationHistory()
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
  owner = 'a'.repeat(48)
  denied.mockClear()
  setLocation('#/')
})

it('distinguishes identical workloads in the existing handoff and selects a new hash in the same session without starting a run', async () => {
  const fetcher = serve()
  const view = render(<WorkloadInvestigationLinks onAccessDenied={denied}/>)
  const sharedLink = await screen.findByRole('link', { name: /ok-shared \/ okai-diagnostics-synthetic \/ Deployment \/ wp01-healthy/ })
  const mgmtLink = screen.getByRole('link', { name: /ok-mgmt \/ okai-diagnostics-synthetic \/ Deployment \/ wp01-healthy/ })
  expect(sharedLink).toHaveAttribute('href', '#/ask-okai/wp01-healthy')
  expect(mgmtLink).toHaveAttribute('href', '#/ask-okai/ok-mgmt-synthetic-deployment')
  setLocation(sharedLink.getAttribute('href')!)
  view.rerender(<AskOkai onAccessDenied={denied}/>)
  await waitFor(() => expect(screen.getByRole('combobox', { name: 'Investigation scenario' })).toHaveValue(shared.id))
  act(() => setLocation('#/ask-okai/' + mgmt.id))
  await waitFor(() => expect(screen.getByRole('combobox', { name: 'Investigation scenario' })).toHaveValue(mgmt.id))
  expect(fetcher.mock.calls.every(([, options]) => options?.method !== 'POST')).toBe(true)
  fireEvent.click(screen.getByRole('button', { name: /^Investigate$/ }))
  expect(fetcher.mock.calls.find(([, options]) => options?.method === 'POST')?.[1]?.body)
    .toBe(JSON.stringify({ scenarioId: mgmt.id }))
  await screen.findByRole('heading', { name: 'Supported finding' })
})

it.each([false, true])('answers a recorded follow-up without network calls, including abstention %s', async (abstained) => {
  setLocation('#/ask-okai/' + mgmt.id)
  const fetcher = serve(observation(mgmt, abstained))
  render(<AskOkai onAccessDenied={denied}/>)
  fireEvent.click(await screen.findByRole('button', { name: /^Investigate$/ }))
  const panel = await screen.findByRole('region', { name: 'Recorded evidence follow-up' })
  const count = fetcher.mock.calls.length
  fireEvent.click(within(panel).getByRole('button', { name: 'What evidence supports this result?' }))
  expect(within(panel).getByText(/current freshness unknown/i)).toBeVisible()
  expect(within(panel).getByRole('button', { name: 'Evidence wp04b-coverage' })).toBeVisible()
  if (abstained) {
    expect(within(panel).getByText(/^Abstained\./)).toBeVisible()
    expect(within(panel).queryByRole('button', { name: 'Evidence wp04b-pod-status' })).toBeNull()
  } else {
    expect(within(panel).getByText(finding)).toBeVisible()
    expect(within(panel).getByRole('button', { name: 'Evidence wp04b-pod-status' })).toBeVisible()
    expect(within(panel).queryByRole('button', { name: 'Evidence wp04b-deployment-status' })).toBeNull()
  }
  expect(fetcher).toHaveBeenCalledTimes(count)
  if (!abstained) {
    fireEvent.click(within(panel).getByRole('button', { name: 'Evidence wp04b-pod-status' }))
    const detail = await screen.findByRole('region', { name: 'Evidence details' })
    expect(await within(detail).findByText('Recorded synthetic')).toBeVisible()
    expect(fetcher.mock.calls.at(-1)?.[0]).toBe(`${path}/${id}/evidence/wp04b-pod-status`)
    expect(fetcher.mock.calls.at(-1)?.[1]?.method).toBeUndefined()
  }
  act(() => {
    owner = 'b'.repeat(48)
    window.dispatchEvent(new Event('focus'))
  })
  expect(screen.queryByRole('region', { name: 'Recorded evidence follow-up' })).toBeNull()
})

it('does not restore fixture evidence when a prior-session response arrives late', async () => {
  setLocation('#/ask-okai/' + mgmt.id)
  let finish!: (response: Response) => void
  const held = new Promise<Response>(resolve => { finish = resolve })
  vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => init?.method === 'POST'
    ? held : envelope('InvestigationScenarioList', { scenarios })))
  render(<AskOkai onAccessDenied={denied}/>)
  fireEvent.click(await screen.findByRole('button', { name: /^Investigate$/ }))
  act(() => {
    owner = 'b'.repeat(48)
    window.dispatchEvent(new Event('focus'))
  })
  await act(async () => finish(envelope('InvestigationResult', observation())))
  expect(screen.queryByRole('region', { name: 'Recorded evidence follow-up' })).toBeNull()
  expect(screen.queryByRole('heading', { name: 'Supported finding' })).toBeNull()
})

it.each(['missing', 'contradictory', 'masked by a duplicate', 'ambiguous'])('abstains when a cited ref is %s', async problem => {
  setLocation('#/ask-okai/' + mgmt.id)
  const result = observation()
  if (problem === 'missing') result.evidence = result.evidence.filter(item => item.id !== 'wp04b-pod-status')
  else if (problem === 'contradictory') {
    Object.assign(result.hypotheses[0], { counters: ['wp04b-pod-status'], counterEvidenceStatus: 'found' })
  } else if (problem === 'masked by a duplicate') result.evidence = [coverage(), coverage()]
  else result.evidence.push({ ...coverage(), type: 'deployment-status' })
  const fetcher = serve(result)
  render(<AskOkai onAccessDenied={denied}/>)
  fireEvent.click(await screen.findByRole('button', { name: /^Investigate$/ }))
  const panel = await screen.findByRole('region', { name: 'Recorded evidence follow-up' })
  const count = fetcher.mock.calls.length
  fireEvent.click(within(panel).getByRole('button', { name: 'What evidence supports this result?' }))
  expect(within(panel).getByText(/^Abstained\./)).toBeVisible()
  expect(within(panel).queryByRole('button', { name: 'Evidence wp04b-pod-status' })).toBeNull()
  if (problem === 'masked by a duplicate' || problem === 'ambiguous') {
    expect(within(panel).queryByRole('list', { name: 'Verified citations' })).toBeNull()
  }
  expect(fetcher).toHaveBeenCalledTimes(count)
})

it('rejects an unlisted handoff instead of selecting the other workload', async () => {
  setLocation('#/ask-okai/other-workload')
  const fetcher = serve()
  render(<AskOkai onAccessDenied={denied}/>)
  expect(await screen.findByRole('alert')).toHaveTextContent('unavailable in this session')
  expect(screen.getByRole('button', { name: /^Investigate$/ })).toBeDisabled()
  expect(fetcher.mock.calls.every(([, options]) => options?.method !== 'POST')).toBe(true)
})

it('keeps the recorded follow-up unavailable outside the local fixture mode', async () => {
  vi.stubEnv('MODE', 'production')
  setLocation('#/ask-okai/' + mgmt.id)
  serve()
  render(<AskOkai onAccessDenied={denied}/>)
  fireEvent.click(await screen.findByRole('button', { name: /^Investigate$/ }))
  await screen.findByRole('heading', { name: 'Supported finding' })
  expect(screen.queryByRole('region', { name: 'Recorded evidence follow-up' })).toBeNull()
})

it('drops an obsolete same-session response after following the other contextual link', async () => {
  setLocation('#/ask-okai/' + shared.id)
  let finish!: (response: Response) => void
  const held = new Promise<Response>(resolve => { finish = resolve })
  const fetcher = vi.fn(async (_url: string, init?: RequestInit) => init?.method === 'POST'
    ? held : envelope('InvestigationScenarioList', { scenarios }))
  vi.stubGlobal('fetch', fetcher)
  render(<AskOkai onAccessDenied={denied}/>)
  fireEvent.click(await screen.findByRole('button', { name: /^Investigate$/ }))
  act(() => setLocation('#/ask-okai/' + mgmt.id))
  await waitFor(() => expect(screen.getByRole('combobox', { name: 'Investigation scenario' })).toHaveValue(mgmt.id))
  await act(async () => finish(envelope('InvestigationResult', observation(shared))))
  expect(screen.queryByRole('heading', { name: 'Workload healthy' })).toBeNull()
  expect(fetcher.mock.calls.filter(([, options]) => options?.method === 'POST')).toHaveLength(1)
})

it('withholds old Workloads links when the replacement session has no authorized scenarios', async () => {
  let finish!: (response: Response) => void
  const held = new Promise<Response>(resolve => { finish = resolve })
  const fetcher = vi.fn(async () => owner.startsWith('a') ? held : envelope('InvestigationScenarioList', { scenarios: [] }))
  vi.stubGlobal('fetch', fetcher)
  render(<WorkloadInvestigationLinks onAccessDenied={denied}/>)
  expect(fetcher).toHaveBeenCalledTimes(1)
  act(() => {
    owner = 'b'.repeat(48)
    window.dispatchEvent(new Event('focus'))
  })
  await waitFor(() => expect(fetcher).toHaveBeenCalledTimes(2))
  await act(async () => finish(envelope('InvestigationScenarioList', { scenarios })))
  expect(screen.queryByRole('link', { name: /Open investigation/ })).toBeNull()
})
