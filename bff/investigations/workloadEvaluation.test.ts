import { describe, expect, it, vi } from 'vitest'
import { digestSessionValue } from '../security/session.mjs'
import { createWorkloadEvaluation, mapWorkloadReport } from '../../scripts/okai-functional/workload-evaluation.mjs'

const target = { cluster: 'fixture', namespace: 'lab', workload: 'example' }
const timestamp = '2026-12-23T11:47:53Z'
const evidence = (type: string) => ({
  id: 'wp02-' + type, type, status: 'available', source: 'wp02-recorded-fixture',
  uri: 'k8s://fixture/namespaces/lab/workloads/example/' + type, collected_at: timestamp,
})
const finding = {
  hypothesis: 'The container is backing off restarts.',
  evidence_refs: ['wp02-pod-status'], contradicting_evidence_refs: ['wp02-deployment-status'],
  counter_evidence_status: 'found',
}
const report = {
  summary: finding.hypothesis, probable_causes: [finding],
  evidence: [evidence('deployment-status'), evidence('pod-status')],
  effective_time_range: { start: timestamp, end: timestamp },
}

describe('recorded ADR-021 workload outcomes', () => {
  it('only mints a delegated credential for the bound session and registered target', async () => {
    const cookie = 'a'.repeat(43)
    const context = {
      sessionId: 'sha256:' + digestSessionValue(cookie),
      subject: { providerId: 'okai-fixture-issuer', subjectId: 'fixture-operator' },
    }
    const scenarios = [{
      id: 'known', target: { ...target, workload: { name: target.workload } },
      timeRange: 'PT1H', fixtureObservedAt: timestamp,
    }]
    const investigate = vi.fn(async () => report)
    const issueToken = vi.fn(async () => 'synthetic-server-token')
    const evaluation = createWorkloadEvaluation({ scenarios, investigate, issueToken })
    evaluation.bindSession({ cookie: '__Host-ok_console_session=' + cookie })
    const request = { scenarioId: 'known', context, correlationId: 'corr-test',
      deadline: performance.now() + 1_000, signal: new AbortController().signal }
    expect(await evaluation.evaluate({ ...request, scenarioId: 'unrelated' })).toBeNull()
    expect(await evaluation.evaluate({ ...request, context: { ...context, sessionId: 'other' } })).toBeNull()
    expect(issueToken).not.toHaveBeenCalled()
    expect(investigate).not.toHaveBeenCalled()
    expect((await evaluation.evaluate(request))?.report.workloadOutcome).toBe('supported')
    expect(investigate).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      payload: { ...target, time_range: 'PT1H' }, signal: request.signal, bearer: 'synthetic-server-token',
    }))
  })

  it('distinguishes healthy and abstained responses with empty causes', () => {
    const empty = { ...report, probable_causes: [] }
    expect(mapWorkloadReport({ ...empty, summary: 'The Deployment has the requested number of ready replicas.' }, target)
      .workloadOutcome).toBe('healthy')
    expect(mapWorkloadReport({ ...empty, summary: 'INSUFFICIENT_EVIDENCE: unavailable observations' }, target)
      .workloadOutcome).toBe('abstained')
    expect(() => mapWorkloadReport(empty, target)).toThrow()
  })

  it('keeps verified support and counter-evidence disjoint', () => {
    const mapped = mapWorkloadReport(report, target)
    expect(mapped.hypotheses[0]).toMatchObject({
      claims: [{ factRef: 'wp02-pod-status' }], counters: ['wp02-deployment-status'],
      counterEvidenceStatus: 'found',
    })
    expect(mapped.evidence.map(({ origin }) => origin)).toEqual(['Recorded synthetic', 'Recorded synthetic'])
    expect(() => mapWorkloadReport({ ...report,
      probable_causes: [{ ...finding, contradicting_evidence_refs: finding.evidence_refs }],
    }, target)).toThrow()
  })

  it('withholds fabricated origins and references to other workloads within the namespace', () => {
    for (const ref of [
      { ...evidence('pod-status'), source: 'live' },
      { ...evidence('pod-status'), status: 'unavailable' },
      { ...evidence('pod-status'), uri: 'k8s://fixture/namespaces/lab/workloads/unrelated/pod-status' },
    ]) {
      expect(() => mapWorkloadReport({ ...report, evidence: [evidence('deployment-status'), ref] }, target)).toThrow()
    }
  })
})
