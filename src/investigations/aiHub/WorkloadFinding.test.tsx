import { render, screen, within } from '@testing-library/react'
import { expect, it } from 'vitest'
import { WorkloadFinding, type WorkloadFindingResult } from './WorkloadFinding'

const finding = (live: boolean): WorkloadFindingResult & { workloadOutcome: 'supported' } => {
  const prefix = live ? 'wp04b-' : 'wp02-'
  const evidence = ['coverage', 'pod-status', 'deployment-status'].map((type) => ({
    id: prefix + type, type, integrity: live ? 'facade_verified' : 'verified', clusterBinding: 'bound',
    origin: live ? 'Live synthetic' : 'Recorded synthetic',
  }))
  return {
    investigationId: 'inv-00000000-0000-4000-8000-000000000000',
    workloadOutcome: 'supported',
    summary: 'The container repeatedly exits during startup and Kubernetes is backing off restarts.',
    target: { cluster: 'ok-shared', namespace: 'okai-diagnostics-synthetic', workload: { kind: 'Deployment', name: 'wp01-crash' } },
    scenario: { title: 'CrashLoopBackOff', timeRange: 'PT1H' },
    source: { kind: live ? 'adr021-live-synthetic' : 'adr021-recorded-fixture', observedAt: '2026-12-23T14:00:00.000Z', freshness: 'Unknown', liveClusterAccess: live },
    verification: { basis: 'established', assessment: 'supported' },
    hypotheses: [{ id: 'finding-1', statement: 'The container repeatedly exits during startup and Kubernetes is backing off restarts.', status: 'supported',
      claims: [prefix + 'coverage', prefix + 'pod-status'].map((id) => ({ id, statement: 'Supporting observation', status: 'supported', factRef: id })),
      counters: [], counterEvidenceStatus: 'none_found' }],
    evidence,
  }
}

const show = (live: boolean) => render(<WorkloadFinding result={finding(live)} notice="Synthetic notice." linkFor={() => undefined} inspect={() => {}}/>)

it('labels live results from the result itself and treats facade-verified evidence as verified', () => {
  show(true)
  const summary = screen.getByRole('region', { name: 'Investigation result' })
  expect(within(summary).getByText('Live synthetic')).toHaveAttribute('data-source', 'backend')
  expect(within(summary).getByText(/Yes · read-only, approved workload/)).toBeVisible()
  expect(within(summary).getByText('Facade-verified · scope checked by Console')).toBeVisible()
  const chips = screen.getAllByText('facade verified · bound')
  expect(chips).toHaveLength(3)
  for (const chip of chips) expect(chip).toHaveAttribute('data-tone', 'success')
  expect(screen.getByText('No counter-evidence found in the evaluated observations.')).toBeVisible()
  expect(screen.queryByText('Recorded synthetic')).toBeNull()
})

it('keeps recorded results labelled as recorded with no live cluster access', () => {
  show(false)
  const summary = screen.getByRole('region', { name: 'Investigation result' })
  expect(within(summary).getByText('Recorded synthetic')).toHaveAttribute('data-source', 'recorded')
  expect(within(summary).getByText('No · freshness Unknown')).toBeVisible()
  for (const chip of screen.getAllByText('verified · bound')) expect(chip).toHaveAttribute('data-tone', 'success')
  expect(screen.getByText('No counter-evidence found in the recorded capture.')).toBeVisible()
})

it('does not treat unknown integrity as verified', () => {
  const result = finding(true)
  result.evidence[0] = { ...result.evidence[0], integrity: 'unverified' }
  render(<WorkloadFinding result={result} notice="Synthetic notice." linkFor={() => undefined} inspect={() => {}}/>)
  expect(screen.getByText('unverified · bound')).toHaveAttribute('data-tone', 'warning')
})

const abstained = (types: string[]): WorkloadFindingResult & { workloadOutcome: 'abstained' } => ({
  ...finding(true), workloadOutcome: 'abstained', summary: 'INSUFFICIENT_EVIDENCE: The authorized observations do not support a finding.',
  hypotheses: [],
  evidence: types.map((type) => ({ id: 'wp04b-' + type, type, integrity: 'facade_verified', clusterBinding: 'bound', origin: 'Live synthetic' })),
})

it('explains a coverage-only abstention as coverage-only', () => {
  render(<WorkloadFinding result={abstained(['coverage'])} notice="Synthetic notice." linkFor={() => undefined} inspect={() => {}}/>)
  expect(screen.getByText(/Only observation coverage was returned/)).toBeVisible()
})

it('explains an abstention from the observations it actually returned', () => {
  render(<WorkloadFinding result={abstained(['coverage', 'pod-status', 'deployment-status'])} notice="Synthetic notice." linkFor={() => undefined} inspect={() => {}}/>)
  expect(screen.getByText('3 verified observations were returned, but they do not support a finding. No claim was asserted.')).toBeVisible()
  expect(screen.queryByText(/Only observation coverage/)).toBeNull()
  expect(screen.getByText('No claim asserted')).toBeVisible()
})
