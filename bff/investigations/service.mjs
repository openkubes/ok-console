import { randomUUID } from 'node:crypto'
import { ConsoleBffError } from '../contract.mjs'
import { INVESTIGATION_PACK_SCHEMA } from './pack.mjs'
import { createReasoningBudget, ReasoningFailure } from './reasoningBudget.mjs'
import { sha256Digest } from './canonical.mjs'
import { verifyInvestigation } from './verify.mjs'

const TYPED_PACK_SCHEMA = 'openkubes.console.investigation-pack/v1alpha2'
const TYPED_RESULT_SCHEMA = 'openkubes.console.investigation-result/v1alpha2'
export const MAX_STORED_INVESTIGATIONS = 100
const RESULT_TTL_MS = 5 * 60_000
const MAX_ACTIVE_REQUESTS = 4
export const INVESTIGATION_ID = /^inv-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

// Latest collection time recorded in a pack. It is fixture data, never an observation made by this Console.
export const fixtureObservedAt = (pack) => pack.evidence.map((item) => item.collectedAt).sort().at(-1)

// Fixture investigations: a start evaluates a loaded synthetic pack locally and deterministically. There is
// no cluster client or durable storage. The isolated launcher can separately supply a mock reasoning port.
export const createInvestigationService = ({
  packs, now = () => new Date(), newId = () => `inv-${randomUUID()}`, maxStored = MAX_STORED_INVESTIGATIONS, core,
  evidenceSource = core?.createTypedFixtureSource(packs), direct, admitStart, presentation, recordedSource, investigateFixture,
  workloadEvaluation,
}) => {
  const reasonWithinBudget = createReasoningBudget({ reasoning: direct?.reasoning ?? core?.deterministicReasoning, direct: Boolean(direct) })
  const invokeReasoning = core ? async (...args) => {
    try { return await reasonWithinBudget(...args) }
    catch (error) {
      if (error instanceof ReasoningFailure) throw new core.ReasoningFailure(error.state)
      throw error
    }
  } : reasonWithinBudget
  const evaluateWith = (coreEvaluator) => async (input) => {
    if (!coreEvaluator) throw new ConsoleBffError(503, 'SOURCE_UNAVAILABLE', 'Private reasoning is not configured.', false)
    try { return await coreEvaluator(input) }
    catch (error) {
      if (!(error instanceof core.ReasoningUnavailableError)) throw error
      throw new ConsoleBffError(503, 'SOURCE_UNAVAILABLE', 'The reasoning adapter is unavailable.', false, {
        details: [{ reason: 'REASONING_UNAVAILABLE', ...presentation?.failureDetail?.(error.state) }],
      })
    }
  }
  const evaluateFixture = evaluateWith(core?.evaluateTypedFixture)
  const evaluatePod = evaluateWith(core?.evaluateTypedPod)
  const results = new Map()
  let activeRequests = 0

  const begin = () => {
    if (activeRequests >= MAX_ACTIVE_REQUESTS) return null
    activeRequests += 1
    return () => { activeRequests -= 1 }
  }

  const listScenarios = (scope, context) => Array.from(packs.values(), ({ pack, packDigest }) => ({
    id: pack.scenario.id,
    title: pack.scenario.title,
    description: pack.scenario.description,
    fixture: pack.scenario.fixture,
    synthetic: true,
    target: structuredClone(pack.target),
    packDigest,
    fixtureObservedAt: fixtureObservedAt(pack),
  })).concat(recordedSource?.list(scope) ?? [], workloadEvaluation?.list(context) ?? [])

  const formatResult = ({ pack, packDigest, correlationId, startedAt, verified, analysis, typedEvidence, provenance, source, workloadOutcome, summary }) => {
    const investigationId = newId()
    const deterministic = {
      ...(typedEvidence ? { schema: provenance ? provenance.resultSchema : TYPED_RESULT_SCHEMA } : {}),
      scenario: { id: pack.scenario.id, title: pack.scenario.title, description: pack.scenario.description,
        fixture: pack.scenario.fixture, synthetic: true,
        ...(workloadOutcome ? { evaluation: true, ...(source?.kind === 'adr021-live-synthetic' ? { evidenceMode: 'live' } : {}) } : source ? { evidenceMode: 'recorded' } : {}) },
      target: structuredClone(pack.target),
      // Three different times are kept apart: source.observedAt is the fixture's recorded collection time,
      // startedAt/completedAt are this Console's evaluation time, and freshness is Unknown because nothing
      // was observed live.
      source: source ?? { kind: typedEvidence ? 'typed-fixture-projection' : 'fixture', liveClusterAccess: false, packDigest,
        observedAt: typedEvidence?.collectedAt ?? fixtureObservedAt(pack), freshness: 'Unknown' },
      analysis: provenance ? { ...analysis, liveModel: provenance.liveModel, producer: provenance.producer } : analysis,
      evidence: verified.evidence,
      hypotheses: verified.hypotheses,
      verification: verified.verification,
      recommendations: verified.recommendations,
      outcome: verified.outcome,
      ...(workloadOutcome ? { workloadOutcome, summary } : {}),
    }
    const result = {
      investigationId,
      correlationId,
      startedAt,
      completedAt: now().toISOString(),
      ...deterministic,
      evidence: deterministic.evidence.map((item) => ({ ...item, href: `/api/console/v0/investigations/${investigationId}/evidence/${item.id}` })),
      // The digest covers what was verified. With a provider, a repeated run can propose a different decision.
      reproducibility: { resultDigest: sha256Digest(deterministic) },
    }
    return { result, pack: typedEvidence ? { evidence: [typedEvidence] } : pack }
  }

  const sourceUnavailable = () => new ConsoleBffError(503, 'SOURCE_UNAVAILABLE',
    workloadEvaluation?.live ? 'The live synthetic evidence is unavailable.' : 'The synthetic evidence is unavailable.', false)

  async function evaluateRecorded({ scenarioId, correlationId, scope, deadline, signal, subject }) {
    let entry
    try { entry = recordedSource.resolve(scenarioId, scope) } catch { throw sourceUnavailable() }
    if (!entry) return null
    const { scenario, target, evidence, source } = entry
    const startedAt = now().toISOString()
    const evaluation = await evaluatePod({
      target, registered: evidence, validateProjection: core.validRecordedProjection,
      selector: Object.freeze({ scenarioId, scope }), source: recordedSource,
      invokeReasoning, execution: { deadline, signal }, subject, observe: direct?.observe, failureDetail: presentation?.failureDetail,
    })
    if (!evaluation?.reasoned) throw sourceUnavailable()
    return formatResult({ pack: { scenario, target }, source, correlationId, startedAt, ...evaluation,
      typedEvidence: evaluation.evidence, provenance: { ...direct, resultSchema: recordedSource.resultSchema } })
  }

  async function evaluateWorkload({ scenarioId, context, correlationId, deadline, signal }) {
    const startedAt = now().toISOString()
    try {
      const evaluated = await workloadEvaluation.evaluate({ scenarioId, context, correlationId, deadline, signal })
      if (!evaluated) return null
      const { scenario, target, report, observedAt, liveModel = false } = evaluated
      const live = workloadEvaluation.live === true
      const { workloadOutcome, summary, ...verified } = report
      return formatResult({
        pack: { scenario, target, evidence: verified.evidence }, correlationId, startedAt, workloadOutcome, summary,
        source: { kind: live ? 'adr021-live-synthetic' : 'adr021-recorded-fixture', liveClusterAccess: live && liveModel, observedAt, freshness: 'Unknown' },
        verified: { ...verified, recommendations: [], outcome: workloadOutcome === 'abstained' ? 'inconclusive' : 'completed' },
        analysis: { kind: live ? 'port-produced' : 'recorded', liveModel, ...(liveModel ? { producer: 'HolmesGPT · Claude Sonnet 5.5' } : {}) },
      })
    } catch (error) {
      if (error instanceof ConsoleBffError) throw error
      throw sourceUnavailable()
    }
  }

  const evaluate = ({ scenarioId, correlationId, scope, deadline, signal, subject, context }) => {
    if (workloadEvaluation) return evaluateWorkload({ scenarioId, context, correlationId, deadline, signal })
    const entry = packs.get(scenarioId)
    if (!entry) return recordedSource ? evaluateRecorded({ scenarioId, correlationId, scope, deadline, signal, subject }) : null
    const { pack, packDigest } = entry
    const details = { pack, packDigest, correlationId, startedAt: now().toISOString() }
    if (pack.schema === TYPED_PACK_SCHEMA) {
      const selector = Object.freeze({ scenarioId, scope })
      return evaluateFixture({ pack, selector, source: evidenceSource, invokeReasoning, execution: { deadline, signal }, subject, observe: direct?.observe, failureDetail: presentation?.failureDetail }).then((evaluation) => {
        if (!evaluation) throw new ConsoleBffError(503, 'SOURCE_UNAVAILABLE', 'The fixture investigation is unavailable.', true)
        return formatResult({ ...details, ...evaluation, typedEvidence: evaluation.evidence,
          provenance: evaluation.reasoned ? direct : undefined })
      })
    }
    if (pack.schema !== INVESTIGATION_PACK_SCHEMA) return null
    const formatRecorded = (producer) => formatResult({ ...details, verified: verifyInvestigation(pack),
      analysis: { kind: 'recorded', producer, liveModel: false } })
    if (!investigateFixture) return formatRecorded(pack.analysis.producer)
    return investigateFixture({ target: pack.target, correlationId, deadline, signal })
      .then((receipt) => formatRecorded(pack.analysis.producer + ' · ' + receipt), () => { throw sourceUnavailable() })
  }

  function sourceCurrent(result, scope) {
    if (result.source.kind !== 'recorded-synthetic-pod') return true
    try { return recordedSource.resolve(result.scenario.id, scope)?.source.envelopeDigest === result.source.envelopeDigest }
    catch { return false }
  }

  const commit = ({ result, pack }, owner, sessionExpiresAt, scope) => {
    const expiresAt = Math.min(Date.parse(result.startedAt) + RESULT_TTL_MS, Date.parse(sessionExpiresAt))
    if (!owner || !Number.isFinite(expiresAt) || expiresAt <= now().getTime() || results.has(result.investigationId)) return false
    if (!sourceCurrent(result, scope)) return false
    results.set(result.investigationId, { result, pack, owner, expiresAt })
    while (results.size > maxStored) results.delete(results.keys().next().value)
    return true
  }

  const lookup = (investigationId, owner, scope) => {
    const stored = INVESTIGATION_ID.test(investigationId) ? results.get(investigationId) : undefined
    if (!stored || !owner || stored.owner !== owner) return null
    if (stored.expiresAt <= now().getTime()) {
      results.delete(investigationId)
      return null
    }
    return sourceCurrent(stored.result, scope) ? stored : null
  }

  const get = (investigationId, owner, scope) => {
    const stored = lookup(investigationId, owner, scope)
    return stored ? structuredClone(stored.result) : null
  }

  const evidence = (investigationId, evidenceId, owner, includeRepresentation = false, scope) => {
    const stored = lookup(investigationId, owner, scope)
    const item = stored?.pack.evidence.find((candidate) => candidate.id === evidenceId)
    if (!item) return null
    const verdict = stored.result.evidence.find((candidate) => candidate.id === evidenceId)
    const data = structuredClone({
      investigationId,
      id: item.id,
      type: item.type,
      source: item.source,
      uri: item.uri,
      collectedAt: item.collectedAt,
      digest: item.digest,
      integrity: verdict.integrity,
      clusterBinding: verdict.clusterBinding,
      synthetic: true,
      ...(item.origin ? { origin: item.origin, status: item.status } : {}),
      ...(stored.result.source.kind === 'recorded-synthetic-pod' ? {
        provenance: stored.result.source.provenance, envelopeDigest: stored.result.source.envelopeDigest,
        provenanceVerification: 'verified',
        envelopeSchema: stored.result.source.envelopeSchema, canonicalization: stored.result.source.canonicalization,
        signerTrust: stored.result.source.signerTrust,
      } : {}),
      data: item.data,
    })
    return includeRepresentation ? { data, resultSchema: stored.result.schema } : data
  }

  return { listScenarios, begin, evaluate, commit, get, evidence,
    admitStart: workloadEvaluation?.admits ?? admitStart, recheckStart: workloadEvaluation?.admits, presentation }
}
