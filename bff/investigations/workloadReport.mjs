const SIGNALS = new Set(['deployment-status', 'pod-status', 'event-observation', 'service-endpoints', 'coverage'])
const HEALTHY = 'The Deployment has the requested number of ready replicas.'
const LIVE_FINDINGS = new Set([
  'The container repeatedly exits during startup and Kubernetes is backing off restarts.',
  'Kubernetes could not pull the image and is backing off image pulls.',
  'The Service has no ready endpoints for its configured selector.',
])

export function mapWorkloadReport(report, payload, { live = false } = {}) {
  const origin = live ? 'Live synthetic' : 'Recorded synthetic'
  const source = live ? 'wp04b-live-synthetic' : 'wp02-recorded-fixture'
  const prefix = live ? 'wp04b-' : 'wp02-'
  if (live && (!Array.isArray(report.evidence) || report.evidence.length > 8
    || !Array.isArray(report.probable_causes) || report.probable_causes.length > 1)) {
    throw new Error('Invalid live evidence or findings')
  }
  const refs = new Map()
  const scope = [payload.cluster, payload.namespace, payload.workload].map(encodeURIComponent)
  const uri = `k8s://${scope[0]}/namespaces/${scope[1]}/workloads/${scope[2]}/`
  for (const ref of report.evidence) {
    const collected = Date.parse(ref.collected_at)
    if (refs.has(ref.id) || !SIGNALS.has(ref.type) || ref.id !== prefix + ref.type
      || ref.source !== source || ref.status !== 'available' || ref.uri !== uri + ref.type
      || !Number.isFinite(collected) || collected < Date.parse(report.effective_time_range.start)
      || collected > Date.parse(report.effective_time_range.end)) {
      throw new Error('Unbound evaluation evidence')
    }
    refs.set(ref.id, {
      id: ref.id, type: ref.type, source: ref.source, uri: ref.uri, collectedAt: ref.collected_at,
      integrity: live ? 'facade_verified' : 'verified', clusterBinding: 'bound', origin, status: ref.status,
    })
  }
  const hypotheses = report.probable_causes.map((cause, index) => {
    if (live && (cause.hypothesis !== report.summary || !LIVE_FINDINGS.has(cause.hypothesis))) {
      throw new Error('Unknown live finding')
    }
    const support = new Set(cause.evidence_refs)
    const counter = new Set(cause.contradicting_evidence_refs)
    if (!support.size || [...support].some((id) => !refs.has(id))
      || [...counter].some((id) => !refs.has(id) || support.has(id))
      || (cause.counter_evidence_status === 'found') !== (counter.size > 0)) {
      throw new Error('Unverified evaluation finding')
    }
    return {
      id: `finding-${index + 1}`, statement: cause.hypothesis, status: 'supported',
      claims: [...support].map((id) => ({ id, statement: 'Supporting observation', status: 'supported', factRef: id })),
      counters: [...counter],
      counterEvidenceStatus: cause.counter_evidence_status,
    }
  })
  const abstained = report.summary.startsWith('INSUFFICIENT_EVIDENCE:')
  const healthy = report.summary === HEALTHY
  if ((healthy || abstained) === Boolean(hypotheses.length)
    || (healthy && !refs.has(prefix + 'deployment-status'))) throw new Error('Ambiguous workload result')
  return {
    workloadOutcome: abstained ? 'abstained' : healthy ? 'healthy' : 'supported',
    summary: report.summary,
    hypotheses,
    evidence: [...refs.values()],
    verification: { basis: abstained ? 'insufficient' : 'established', assessment: abstained ? 'unverifiable' : 'supported' },
  }
}
