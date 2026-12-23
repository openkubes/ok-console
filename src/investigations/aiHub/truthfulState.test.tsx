import { render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { PRESENTATION_CONTRACT_VERSION } from '../../domain/presentationContract'
import AskOkai from '../AskOkai'
import { InvestigationProgress } from './InvestigationProgress'

afterEach(() => { vi.unstubAllGlobals() })

const scenarios = (evidenceMode: 'live' | undefined) => ({
  apiVersion: PRESENTATION_CONTRACT_VERSION, kind: 'InvestigationScenarioList', data: { scenarios: [{
    id: 'wp01-crash', title: 'CrashLoopBackOff', synthetic: true, evaluation: true, timeRange: 'PT1H', ...(evidenceMode && { evidenceMode }),
    target: { cluster: 'ok-shared', namespace: 'okai-diagnostics-synthetic', workload: { kind: 'Deployment', name: 'wp01-crash' } },
  }] },
})

it('states that live model data release requires approval without claiming it was granted', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify(scenarios('live')), { status: 200, headers: { 'Content-Type': 'application/json' } })))
  render(<AskOkai live functional onAccessDenied={() => {}}/>)
  expect(await screen.findByText('Requires a separate approval · target only')).toBeVisible()
  expect(screen.queryByText(/approved · target only|Separately approved/)).toBeNull()
})

it('states that the recorded evaluation releases no data to a model', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify(scenarios(undefined)), { status: 200, headers: { 'Content-Type': 'application/json' } })))
  render(<AskOkai functional onAccessDenied={() => {}}/>)
  expect(await screen.findByText('None · recorded decision replayed')).toBeVisible()
})

it('presents the signal catalogue as capability, and the historical window as coverage-only', () => {
  const { unmount } = render(<InvestigationProgress startedAt={performance.now()} deadlineMs={98_000} message="Working" signals/>)
  expect(screen.getByText('Signal kinds')).toBeVisible()
  expect(screen.queryByText(/Authorized for this target/)).toBeNull()
  unmount()
  render(<InvestigationProgress startedAt={performance.now()} deadlineMs={98_000} message="Working" signals coverageOnly/>)
  expect(screen.getByText('Only observation coverage is checked for this window. No current resource is read.')).toBeVisible()
  expect(screen.queryByText('Pod status')).toBeNull()
})
