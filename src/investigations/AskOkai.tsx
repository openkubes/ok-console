import { lazy, useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from 'react'
import { csrfToken } from '../auth/authClient'
import { formatObservedAt } from '../formatObservedAt'
import { PRESENTATION_CONTRACT_VERSION } from '../domain/presentationContract'
import { currentHistoryOwner, recordInvestigation, useInvestigationOwner, type HistoryState } from './aiHub/history'
import { InvestigationProgress } from './aiHub/InvestigationProgress'
import { Breadcrumbs, SourceLabel } from './aiHub/labels'
import { WorkloadFinding } from './aiHub/WorkloadFinding'
import './askOkai.css'
import './aiHub/aiHub.css'

const INVESTIGATIONS = '/api/console/v0/investigations'
const TYPED_SCHEMA = 'openkubes.console.investigation-result/v1alpha2'
const RECORDED_SCHEMA = 'openkubes.console.investigation-result/v1alpha7'
const FUNCTIONAL_SCHEMA = 'openkubes.console.investigation-result/v1alpha5'
const RESULT_ID = /^inv-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const EVIDENCE_ID = /^[a-z0-9][a-z0-9-]{0,62}$/

type Target = { cluster: string; namespace: string; clusterUid?: string; namespaceUid?: string; workload: { kind: string; name: string; uid?: string } }
type Scenario = { id: string; title: string; synthetic: true; target: Target; evidenceMode?: 'recorded' | 'live'
  evaluation?: true; timeRange?: string }
type InvestigationEnvelope<T> = { data: T; meta?: { warnings?: { code: string; message: string }[] } }
type Claim = { id: string; statement: string; status: string; factRef: string | null; observed?: unknown }
type OllamaProducer = { kind: 'local-model'; transport: 'ollama-chat'; model: string; version: string
  modelDigest: string; quantization: string; reasoningPolicy: { id: string; sha256: string } }
type RecordedProvenance = {
  recordId: string; source: 'synthetic'; resourceVersion: string; capturedAt: string; importedAt: string
  target: Target; inputDigest: string; payloadDigest: string
  collector: { id: string; keyId: string; buildDigest: string; policy: string }
}
type Result = {
  investigationId: string
  scenario: Scenario
  target: Target
  schema?: typeof TYPED_SCHEMA | typeof FUNCTIONAL_SCHEMA | typeof RECORDED_SCHEMA
  source: { kind: 'fixture' | 'typed-fixture-projection' | 'recorded-synthetic-pod' | 'adr021-recorded-fixture' | 'adr021-live-synthetic'; liveClusterAccess: boolean; freshness: 'Unknown'
    observedAt: string; envelopeSchema?: string; canonicalization?: string; signerTrust?: string; provenance?: RecordedProvenance; provenanceVerification?: 'verified'; envelopeDigest?: string }
  analysis: { diagnosisCode?: string; kind: 'recorded' | 'port-produced'; liveModel: boolean; producer?: string | OllamaProducer }
  outcome: 'completed' | 'inconclusive'
  verification: { basis: string; assessment: string }
  hypotheses: { id: string; statement: string; status: string; claims: Claim[]; counters?: string[]
    counterEvidenceStatus?: 'found' | 'none_found' | 'not_checked' }[]
  evidence: { id: string; type: string; integrity: string; clusterBinding: string; origin?: 'Recorded synthetic' | 'Live synthetic' }[]
  recommendations: { id: string; text: string; actionClass: string; eligible: boolean; executionStatus: 'not_executed' }[]
  workloadOutcome?: 'healthy' | 'supported' | 'abstained'
  summary?: string
}
type EvidenceDetails = { id: string; type: string; source: string; origin: 'Recorded synthetic' | 'Live synthetic'; collectedAt: string; status: 'available' }

const ollamaProducer = (producer: Result['analysis']['producer']): producer is OllamaProducer =>
  typeof producer === 'object' && producer?.kind === 'local-model' && producer.transport === 'ollama-chat'
  && typeof producer.model === 'string' && /^[a-z0-9][a-z0-9.:-]{0,79}$/.test(producer.model)
  && typeof producer.version === 'string' && /^[a-z0-9][a-z0-9.-]{0,79}$/.test(producer.version)
  && typeof producer.modelDigest === 'string' && /^[a-f0-9]{64}$/.test(producer.modelDigest)
  && typeof producer.quantization === 'string' && /^[A-Z0-9_]{1,24}$/.test(producer.quantization)
  && producer.reasoningPolicy?.id === 'openkubes.okai.reasoning-policy/pod-status/v1'
  && typeof producer.reasoningPolicy.sha256 === 'string' && /^[a-f0-9]{64}$/.test(producer.reasoningPolicy.sha256)
  && producer.reasoningPolicy.sha256 === import.meta.env.VITE_OKAI_POLICY_SHA256

const FAILURE_MESSAGES = new Map([
  ['provider_unavailable', 'The local model is unavailable. Check the local Ollama profile before trying again.'],
  ['busy', 'Ask OKAI is busy. Wait for the current investigation to finish before trying again.'],
  ['restart_required', 'The provider did not confirm that the previous request ended. Confirm Ollama is idle, then restart the demo.'],
  ['timeout', 'The investigation timed out and no result was produced. If the provider is still busy, wait before restarting the demo.'],
  ['rejected', 'The proposed result failed validation and was withheld.'],
])
const CLIENT_DEADLINE_MS = 98_000
const REJECTED_RESULT = 'The Console returned an incompatible fixture result.'
const validTarget = (target: Target | undefined): target is Target => Boolean(target
  && [target.cluster, target.namespace, target.workload?.kind, target.workload?.name]
    .every((value) => typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9.-]{0,252}$/.test(value)))
const targetLabel = ({ cluster, namespace, workload }: Target) =>
  `${cluster} / ${namespace} / ${workload.kind} / ${workload.name}`
const sameTarget = (left: Target, right: Target) => left.cluster === right.cluster && left.namespace === right.namespace
  && left.workload.kind === right.workload.kind && left.workload.name === right.workload.name

const isFunctionalResult = (schema: Result['schema']) => schema === FUNCTIONAL_SCHEMA || schema === RECORDED_SCHEMA
const sameRecordedTarget = (left: Target, right: Target) => validTarget(left) && validTarget(right) && sameTarget(left, right)
  && [left.clusterUid, left.namespaceUid, left.workload.uid].every((uid) => typeof uid === 'string' && /^syn-[a-z0-9-]+$/.test(uid))
  && left.clusterUid === right.clusterUid && left.namespaceUid === right.namespaceUid && left.workload.uid === right.workload.uid

function validRecordedResult(result: Result, scenario: Scenario) {
  const { provenance, provenanceVerification, envelopeDigest } = result.source
  const validDigest = (value: unknown) => typeof value === 'string' && /^sha256:[a-f0-9]{64}$/.test(value)
  return result.scenario.evidenceMode === 'recorded' && provenance?.source === 'synthetic'
    && result.source.envelopeSchema === 'openkubes.console.recorded-pod-evidence/v2'
    && result.source.canonicalization === 'okai-canonical-json/v1'
    && result.source.signerTrust === 'launch-scoped-synthetic'
    && provenance.recordId === scenario.id && provenanceVerification === 'verified'
    && sameRecordedTarget(provenance.target, result.target) && sameRecordedTarget(result.target, scenario.target)
    && provenance.capturedAt === result.source.observedAt && Number.isFinite(Date.parse(provenance.capturedAt))
    && Number.isFinite(Date.parse(provenance.importedAt)) && Date.parse(provenance.importedAt) >= Date.parse(provenance.capturedAt)
    && typeof provenance.resourceVersion === 'string' && /^[a-zA-Z0-9._-]{1,64}$/.test(provenance.resourceVersion)
    && provenance.collector?.id === 'okai-synthetic-pod-collector' && provenance.collector.policy === 'synthetic-pod-status/v1'
    && [provenance.collector.keyId, provenance.collector.buildDigest, provenance.inputDigest, provenance.payloadDigest, envelopeDigest].every(validDigest)
}

class InvestigationMessage extends Error {}

const label = (value: string) => value.replaceAll('_', ' ')
const STATUS_TONES = new Map([
  ['fully_supported', 'success'], ['consistent', 'success'], ['supported', 'success'], ['verified', 'success'],
  ['facade_verified', 'success'],
  ['partially_supported', 'warning'], ['unsupported', 'warning'], ['unverifiable', 'warning'], ['withheld', 'warning'],
  ['check_failed', 'danger'], ['inconsistent', 'danger'], ['contradicted', 'danger'], ['invalid', 'danger'],
  ['rejected', 'danger'], ['mismatch', 'danger'],
])

function InvestigationStatus({ status, children }: { status: string; children?: ReactNode }) {
  return <span className="okai-status" data-tone={STATUS_TONES.get(status)}>{children ?? label(status)}</span>
}

const evidencePath = (investigationId: string, evidenceId: string) =>
  RESULT_ID.test(investigationId) && EVIDENCE_ID.test(evidenceId)
    ? `${INVESTIGATIONS}/${investigationId}/evidence/${evidenceId}`
    : undefined

function validFunctionalResult(result: Result, target: Target) {
  const { hypotheses, evidence, recommendations, verification } = result
  if (!validTarget(result.target) || !sameTarget(result.target, target)
    || !verification || typeof verification.basis !== 'string' || typeof verification.assessment !== 'string'
    || !Array.isArray(evidence) || !evidence.every((item) => item && EVIDENCE_ID.test(item.id)
      && [item.type, item.integrity, item.clusterBinding].every((value) => typeof value === 'string'))
    || !Array.isArray(recommendations) || !recommendations.every((item) => item && typeof item.text === 'string')
    || !Array.isArray(hypotheses) || !hypotheses.length) return false
  if (!hypotheses.every((item) => item && typeof item.statement === 'string' && typeof item.status === 'string'
    && Array.isArray(item.claims) && item.claims.length && item.claims.every((claim) => claim
      && typeof claim.statement === 'string' && typeof claim.status === 'string'
      && (claim.factRef === null || typeof claim.factRef === 'string')))) return false
  const claims = hypotheses.flatMap((hypothesis) => hypothesis.claims)
  if (result.outcome === 'inconclusive') {
    return result.analysis.diagnosisCode === 'INSUFFICIENT_EVIDENCE' && claims.every((claim) => claim.status !== 'supported')
  }
  return result.analysis.diagnosisCode === 'REPEATED_CONTAINER_RESTARTS'
    && verification.basis === 'established' && verification.assessment === 'fully_supported'
    && claims.every(({ status, factRef }) => status === 'supported' && evidence.some((item) =>
      item.id === factRef?.split('#')[0] && item.integrity === 'verified' && item.clusterBinding === 'bound'))
}

function validWorkloadResult(result: Result, scenario: Scenario) {
  const { workloadOutcome, summary, evidence, hypotheses } = result
  const live = scenario.evidenceMode === 'live'
  const coverageOnly = workloadOutcome === 'abstained' && Array.isArray(evidence)
    && evidence.length === 1 && evidence[0].type === 'coverage'
  if (scenario.timeRange === 'P730D' && !coverageOnly) return false
  const liveCall = live && !coverageOnly
  if (result.schema !== undefined || result.source.kind !== (live ? 'adr021-live-synthetic' : 'adr021-recorded-fixture')
    || result.scenario.evaluation !== true || result.analysis.kind !== (live ? 'port-produced' : 'recorded')
    || result.analysis.liveModel !== liveCall || result.source.liveClusterAccess !== liveCall
    || !validTarget(result.target) || !sameTarget(result.target, scenario.target)
    || typeof summary !== 'string' || !Array.isArray(evidence) || !Array.isArray(hypotheses)) return false
  if (!evidence.every((item) => EVIDENCE_ID.test(item.id) && item.origin === (live ? 'Live synthetic' : 'Recorded synthetic')
    && item.integrity === (live ? 'facade_verified' : 'verified') && item.clusterBinding === 'bound')) return false
  switch (workloadOutcome) {
    case 'healthy': return result.outcome === 'completed' && hypotheses.length === 0
    case 'supported': return result.outcome === 'completed' && hypotheses.length > 0
    case 'abstained': return result.outcome === 'inconclusive' && hypotheses.length === 0
    default: return false
  }
}

async function request<T>(path: string, kind: string, init: RequestInit, onAccessDenied: () => void): Promise<InvestigationEnvelope<T>> {
  const response = await fetch(path, { credentials: 'same-origin', cache: 'no-store', redirect: 'error', ...init }).catch(() => {
    init.signal?.throwIfAborted()
    throw new InvestigationMessage('The Console could not be reached. Check the local BFF and try again.')
  })
  if (response.status === 401 || response.status === 403) {
    init.signal?.throwIfAborted()
    onAccessDenied()
    throw new InvestigationMessage('Access to this fixture investigation was denied.')
  }
  if (!response.ok) {
    if (response.status === 503) {
      const fault = await response.json().catch(() => null)
      if (fault?.apiVersion === PRESENTATION_CONTRACT_VERSION && fault.kind === 'Error'
        && fault.error?.code === 'SOURCE_UNAVAILABLE' && Array.isArray(fault.error.details)
        && fault.error.details.some((detail: { reason?: string } | null) => detail?.reason === 'MODEL_RELEASE_CLOSED')) {
        throw new InvestigationMessage('Hosted model data release is closed for this workload.')
      }
      if (fault?.apiVersion === PRESENTATION_CONTRACT_VERSION && fault.kind === 'Error'
        && fault.error?.code === 'SOURCE_UNAVAILABLE'
        && Array.isArray(fault.error.details)
        && fault.error.details.some((detail: { reason?: string } | null) => detail?.reason === 'REASONING_UNAVAILABLE')) {
        const detail = fault.error.details.find((entry: { reason?: string } | null) => entry?.reason === 'REASONING_UNAVAILABLE')
        throw new InvestigationMessage(FAILURE_MESSAGES.get(detail?.investigationState)
          ?? 'Fixture reasoning is unavailable. No result was produced.')
      }
    }
    throw new InvestigationMessage('The fixture investigation is unavailable. Try again.')
  }
  const payload = await response.json()
  if (payload?.apiVersion !== PRESENTATION_CONTRACT_VERSION || payload.kind !== kind || !payload.data) {
    throw new InvestigationMessage('The Console returned an incompatible investigation response.')
  }
  return payload
}

function InvestigationResult({ result, notice, owner, onAccessDenied }: { result: Result; notice: string; owner: string; onAccessDenied: () => void }) {
  const [selectedEvidence, setSelectedEvidence] = useState<{ id: string; href: string }>()
  const [inspection, setInspection] = useState<{ id: string; details?: EvidenceDetails; failed?: boolean }>()
  useEffect(() => {
    if (!selectedEvidence) return
    const controller = new AbortController()
    request<EvidenceDetails>(selectedEvidence.href, 'InvestigationEvidence', { signal: controller.signal }, () => {
      if (currentHistoryOwner() === owner) onAccessDenied()
    })
      .then(({ data }) => {
        if (controller.signal.aborted || currentHistoryOwner() !== owner) return
        if (data.id !== selectedEvidence.id || data.origin !== (result.source.kind === 'adr021-live-synthetic' ? 'Live synthetic' : 'Recorded synthetic') || data.status !== 'available'
          || !Number.isFinite(Date.parse(data.collectedAt))) throw new InvestigationMessage(REJECTED_RESULT)
        setInspection({ id: selectedEvidence.id, details: data })
      })
      .catch(() => {
        if (!controller.signal.aborted && currentHistoryOwner() === owner) setInspection({ id: selectedEvidence.id, failed: true })
      })
    return () => controller.abort()
  }, [selectedEvidence, onAccessDenied, owner, result.source.kind])
  const linkFor = (id: string) => result.evidence.some((item) => item.id === id) ? evidencePath(result.investigationId, id) : undefined
  const producer = result.analysis.producer
  const functional = ollamaProducer(producer)
  const recorded = result.schema === RECORDED_SCHEMA ? result.source.provenance : undefined
  const workloadTitle = result.workloadOutcome === 'healthy' ? 'Workload healthy'
    : result.workloadOutcome === 'supported' ? 'Supported finding'
      : result.workloadOutcome === 'abstained' ? 'Insufficient evidence' : undefined
  const recommendations = result.recommendations.filter((item) => item.eligible && item.executionStatus === 'not_executed'
    && (!functional || (result.verification.assessment === 'fully_supported' && item.actionClass === 'read_only_check')))
  if (result.workloadOutcome) {
    return <WorkloadFinding result={{ ...result, workloadOutcome: result.workloadOutcome }} notice={notice} linkFor={linkFor}
      selected={selectedEvidence?.id} inspection={inspection} inspect={(id, href) => {
        setInspection(undefined)
        setSelectedEvidence({ id, href })
      }}/>
  }
  return <div className="okai-results">
    <section className="panel okai-summary" aria-label="Investigation result">
      <div className="okai-summary-heading">
        <div><h2>{workloadTitle ?? (result.outcome === 'completed'
            ? (functional ? 'Repeated container restarts' : 'Investigation complete')
            : (functional ? 'Insufficient evidence' : 'Investigation inconclusive'))}</h2>
          <p>{result.scenario.title}</p></div>
        <InvestigationStatus status={result.verification.assessment}/>
      </div>
      <div className="okai-notice" role="note">{notice}</div>
      {result.workloadOutcome && result.workloadOutcome !== 'supported' && <p>
        {result.workloadOutcome === 'abstained' ? 'The authorized observations do not support a finding.' : result.summary}
      </p>}
      <dl className="okai-metadata">
        <div><dt>Evidence basis</dt><dd>{label(result.verification.basis)}</dd></div>
        <div><dt>{recorded ? 'Capture time' : 'Fixture collected'}</dt><dd><time dateTime={result.source.observedAt}>{formatObservedAt(result.source.observedAt)}</time></dd></div>
        <div><dt>Freshness</dt><dd>{result.source.freshness}</dd></div>
        {isFunctionalResult(result.schema) && ollamaProducer(producer) && <>
          <div><dt>Local model</dt><dd>{producer.model} · {producer.quantization}</dd></div>
          <div><dt>Provider</dt><dd>Ollama {producer.version}</dd></div>
        </>}
        {recorded && <>
          <div><dt>Recorded source</dt><dd>{recorded.target.cluster} / {recorded.target.namespace} / {recorded.target.workload.name}</dd></div>
          <div><dt>Pod UID</dt><dd>{recorded.target.workload.uid}</dd></div>
          <div><dt>Resource version</dt><dd>{recorded.resourceVersion}</dd></div>
          <div><dt>Imported at</dt><dd><time dateTime={recorded.importedAt}>{formatObservedAt(recorded.importedAt)}</time></dd></div>
          <div><dt>Collector</dt><dd>{recorded.collector.id}</dd></div>
          <div><dt>Signer trust</dt><dd>Launch-scoped synthetic signer</dd></div>
          <div><dt>Provenance verification</dt><dd>Signature and evidence digest verified</dd></div>
        </>}
      </dl>
    </section>
    {(!workloadTitle || result.hypotheses.length > 0) && <section className="panel" aria-labelledby="okai-claims">
      <h2 id="okai-claims">Investigation claims</h2>
      {result.hypotheses.map((hypothesis) => <div className="okai-hypothesis" key={hypothesis.id}>
        <h3>{hypothesis.statement}</h3><InvestigationStatus status={hypothesis.status}/>
        <ul>{hypothesis.claims.map((claim) => {
          const evidenceId = typeof claim.factRef === 'string' ? claim.factRef.split('#')[0] : ''
          const link = linkFor(evidenceId)
          return <li key={claim.id}>
            <div><strong>{claim.statement}</strong>
              {functional && claim.status === 'supported' && (claim.observed === 'CRASH_LOOP_BACK_OFF' || Number.isSafeInteger(claim.observed))
                && <small>Fixture value: {claim.observed === 'CRASH_LOOP_BACK_OFF' ? 'CrashLoopBackOff' : String(claim.observed)}</small>}
              {link && <a href={link}>Evidence {evidenceId}</a>}</div>
            <InvestigationStatus status={claim.status}/>
          </li>
        })}</ul>
        {Boolean(hypothesis.counters?.length) && <><h4>Counter-evidence</h4>
          <ul>{hypothesis.counters?.map((id) => <li key={id}><a href={linkFor(id)}>Evidence {id}</a></li>)}</ul>
        </>}
        {hypothesis.counterEvidenceStatus === 'none_found' && <p>No counter-evidence found in the evaluated observations.</p>}
      </div>)}
    </section>}
    <section className="panel" aria-labelledby="okai-evidence">
      <h2 id="okai-evidence">Evidence</h2>
      <ul>{result.evidence.map((item) => {
        const link = linkFor(item.id)
        return <li key={item.id}>
          <div>{link ? <a href={link} onClick={workloadTitle ? (event) => {
            if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return
            event.preventDefault()
            setInspection(undefined)
            setSelectedEvidence({ id: item.id, href: link })
          } : undefined}>{item.id}</a> : <strong>{item.id}</strong>}<small>{item.type}{item.origin && ` · ${item.origin}`}</small></div>
          <InvestigationStatus status={item.clusterBinding === 'bound' ? item.integrity : item.clusterBinding}>
            {label(item.integrity)} · {label(item.clusterBinding)}
          </InvestigationStatus>
        </li>
      })}</ul>
      {selectedEvidence && <div className="okai-notice" aria-live="polite">
        <h3>Evidence details</h3>
        {inspection?.id !== selectedEvidence.id ? <p>Loading evidence…</p>
          : inspection.failed || !inspection.details ? <p>Evidence is unavailable.</p>
            : <dl className="okai-metadata">
              <div><dt>Source</dt><dd>{inspection.details.origin}</dd></div>
              <div><dt>Observation</dt><dd>{inspection.details.type}</dd></div>
              <div><dt>Collected</dt><dd><time dateTime={inspection.details.collectedAt}>{formatObservedAt(inspection.details.collectedAt)}</time></dd></div>
            </dl>}
      </div>}
    </section>
    {!workloadTitle && <section className="panel" aria-labelledby="okai-guidance">
      <h2 id="okai-guidance">Recommendations</h2>
      {recommendations.length > 0
        ? <ul>{recommendations.map((item) => <li key={item.id}>
          <strong>{item.text}</strong><span className="okai-status">Not executed</span>
        </li>)}</ul>
        : <p>No evidence-backed recommendation is available for this result.</p>}
    </section>}
  </div>
}

// Applies every existing acceptance check, including the live-pilot checks, to a fresh or reopened result.
function acceptResult(recorded: Result, meta: InvestigationEnvelope<Result>['meta'], scenario: Scenario, functional: boolean, live: boolean) {
  const coverageOnly = recorded.workloadOutcome === 'abstained' && Array.isArray(recorded.evidence)
    && recorded.evidence.length === 1 && recorded.evidence[0].type === 'coverage'
  if (scenario.evaluation !== true && scenario.timeRange === 'P730D' && !coverageOnly) {
    throw new InvestigationMessage(REJECTED_RESULT)
  }
  const liveCall = live && !coverageOnly
  const workloadSource = recorded.source.kind === 'adr021-recorded-fixture' || recorded.source.kind === 'adr021-live-synthetic'
  const supported = (recorded.schema === undefined && recorded.source.kind === 'fixture' && recorded.analysis.kind === 'recorded')
    || (recorded.schema === TYPED_SCHEMA && recorded.source.kind === 'typed-fixture-projection' && recorded.analysis.kind === 'port-produced')
    || (recorded.schema === FUNCTIONAL_SCHEMA && recorded.source.kind === 'typed-fixture-projection'
      && recorded.analysis.kind === 'port-produced' && ollamaProducer(recorded.analysis.producer))
    || (recorded.schema === RECORDED_SCHEMA && recorded.source.kind === 'recorded-synthetic-pod'
      && recorded.analysis.kind === 'port-produced' && ollamaProducer(recorded.analysis.producer))
    || (scenario.evaluation === true && validWorkloadResult(recorded, scenario))
  if (!supported || (functional !== isFunctionalResult(recorded.schema))
    || recorded.scenario.synthetic !== true || recorded.scenario.id !== scenario.id
    || recorded.source.freshness !== 'Unknown' || recorded.source.liveClusterAccess !== liveCall
    || recorded.analysis.liveModel !== (liveCall || isFunctionalResult(recorded.schema))
    || workloadSource !== (scenario.evaluation === true)
    || !RESULT_ID.test(recorded.investigationId)
    || !['completed', 'inconclusive'].includes(recorded.outcome)) {
    throw new InvestigationMessage(REJECTED_RESULT)
  }
  if (functional && !validFunctionalResult(recorded, scenario.target)) throw new InvestigationMessage(REJECTED_RESULT)
  if ((recorded.schema === RECORDED_SCHEMA) !== (scenario.evidenceMode === 'recorded')
    || (recorded.schema === RECORDED_SCHEMA && !validRecordedResult(recorded, scenario))) throw new InvestigationMessage(REJECTED_RESULT)
  const notice = Array.isArray(meta?.warnings)
    ? meta.warnings.find((warning) => warning?.code === 'SYNTHETIC_FIXTURE')?.message
    : undefined
  if (typeof notice !== 'string' || !notice.trim()) {
    throw new InvestigationMessage('The Console returned a fixture result without its synthetic analysis notice.')
  }
  return { data: recorded, notice }
}

const workloadName = (scenario: Scenario) => validTarget(scenario.target)
  ? `${scenario.target.workload.kind} ${scenario.target.workload.name}` : scenario.title
const REOPEN = /^#\/ask-okai\/result\/(inv-[0-9a-f-]{36})$/

const investigationLocation = () => window.location.hash
const subscribeToLocation = (listener: () => void) => {
  window.addEventListener('hashchange', listener)
  return () => window.removeEventListener('hashchange', listener)
}

type AskOkaiProps = { functional?: boolean; live?: boolean; onAccessDenied: () => void }

// This composition exists only in the explicitly selected, isolated fixture build.
const GovernedFixture = import.meta.env.MODE === 'okai-fixture' && import.meta.env.VITE_WP15_LOCAL === 'true'
  ? lazy(() => import('./aiHub/GovernedFixture')) : null

export default function AskOkai(props: AskOkaiProps) {
  const location = useSyncExternalStore(subscribeToLocation, investigationLocation, () => '')
  if (GovernedFixture && !props.live && !props.functional && location === '#/ask-okai') {
    return <GovernedFixture onAccessDenied={props.onAccessDenied}/>
  }
  return <AskOkaiSelection key={location} location={location} {...props}/>
}

function AskOkaiSelection({ functional = false, live = false, onAccessDenied, location }: AskOkaiProps & { location: string }) {
  const sessionOwner = useInvestigationOwner()
  const [catalog, setCatalog] = useState<{ owner: string | null; scenarios: Scenario[] }>()
  const scenarios = catalog?.owner === sessionOwner ? catalog.scenarios : []
  const [selected, setSelected] = useState('')
  const [storedResult, setResult] = useState<{ data: Result; notice: string; owner: string }>()
  const result = storedResult?.owner === sessionOwner ? storedResult : undefined
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(true)
  const [pending, setPending] = useState<{ startedAt: number }>()
  const [status, setStatus] = useState('')
  const running = useRef<AbortController | null>(null)
  const scenario = scenarios.find(({ id }) => id === selected)
  const clusters = live ? [...new Set(scenarios.map(item => item.target.cluster))] : []
  const visibleScenarios = clusters.length > 1 && scenario
    ? scenarios.filter(item => item.target.cluster === scenario?.target.cluster)
    : scenarios

  function selectScenario(id: string) {
    setSelected(id)
    setResult(undefined)
    setError('')
    setStatus('')
  }
  useEffect(() => {
    setCatalog(undefined)
    setSelected('')
    setResult(undefined)
    setLoading(true)
    setPending(undefined)
    setError('')
    setStatus('')
    const controller = new AbortController()
    const active = () => !controller.signal.aborted && currentHistoryOwner() === sessionOwner
      && investigationLocation() === location
    const denied = () => { if (active()) onAccessDenied() }
    request<{ scenarios: Scenario[] }>(`${INVESTIGATIONS}/scenarios`, 'InvestigationScenarioList', { signal: controller.signal }, denied)
      .then(async ({ data: { scenarios: items } }) => {
        if (!active()) return
        const curated = items.filter(({ id, synthetic }) => synthetic === true && EVIDENCE_ID.test(id))
          .filter((item) => (!functional && !item.evaluation) || validTarget(item.target))
          .filter(item => live === (item.evidenceMode === 'live'))
        const contextualId = /^#\/ask-okai\/([a-z0-9][a-z0-9-]{0,62})$/.exec(location)?.[1]
        const contextualScenario = curated.find((item) => item.evaluation && item.id === contextualId)
        setCatalog({ owner: sessionOwner, scenarios: curated })
        setSelected(contextualId ? contextualScenario?.id ?? '' : curated[0]?.id ?? '')
        if (contextualId && !contextualScenario) {
          setError('This investigation scenario is unavailable in this session.')
        }
        const reopen = REOPEN.exec(location)?.[1]
        if (!sessionOwner || !reopen || !RESULT_ID.test(reopen)) return
        // Session history: the BFF returns a stored result only to the session that created it.
        try {
          const { data, meta } = await request<Result>(`${INVESTIGATIONS}/${reopen}`, 'InvestigationResult', { signal: controller.signal }, denied)
          const owner = curated.find((item) => item.id === data?.scenario?.id)
          if (!owner || data.investigationId !== reopen) throw new InvestigationMessage(REJECTED_RESULT)
          const accepted = acceptResult(data, meta, owner, functional, live)
          if (!active()) return
          setSelected(owner.id)
          setResult({ ...accepted, owner: sessionOwner })
          setStatus('Reopened from this session’s history.')
        } catch {
          if (active()) setError('This investigation result is no longer available in this session.')
        }
      })
      .catch((problem: Error) => { if (active()) setError(problem instanceof InvestigationMessage ? problem.message : 'Fixture scenarios could not be loaded.') })
      .finally(() => { if (active()) setLoading(false) })
    return () => {
      controller.abort()
      running.current?.abort()
      running.current = null
    }
  }, [functional, live, location, onAccessDenied, sessionOwner])

  async function investigate() {
    if (running.current || !scenario || currentHistoryOwner() !== sessionOwner || investigationLocation() !== location) return
    const token = csrfToken(document.cookie)
    setError('')
    setStatus('')
    setResult(undefined)
    if (!token) {
      onAccessDenied()
      setError('The session is missing its request verification token. Sign in again.')
      return
    }
    const controller = new AbortController()
    running.current = controller
    const deadline = AbortSignal.timeout(CLIENT_DEADLINE_MS)
    const signal = AbortSignal.any([controller.signal, deadline])
    const startedAt = performance.now()
    // Bound to the session that started the investigation; a late write after a session change is dropped.
    const owner = token
    const current = () => currentHistoryOwner() === owner && investigationLocation() === location
    const history = (state: HistoryState, investigationId?: string) => recordInvestigation(owner, {
      investigationId, state, scenarioTitle: scenario.title, workload: workloadName(scenario), namespace: scenario.target?.namespace ?? '—',
      startedAt: new Date(Date.now() - (performance.now() - startedAt)).toISOString(), durationMs: performance.now() - startedAt,
    })
    setPending({ startedAt })
    try {
      const { data: recorded, meta } = await request<Result>(INVESTIGATIONS, 'InvestigationResult', {
        method: 'POST', headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': token },
        body: JSON.stringify({ scenarioId: selected }), signal,
      }, () => { if (current()) onAccessDenied() })
      const accepted = acceptResult(recorded, meta, scenario, functional, live)
      signal.throwIfAborted()
      if (!controller.signal.aborted && current()) {
        setResult({ ...accepted, owner })
        history(recorded.workloadOutcome ?? recorded.outcome, recorded.investigationId)
      }
    } catch (problem) {
      if (!current()) return
      if (controller.signal.aborted) history('cancelled')
      else {
        history('failed')
        setError(deadline.aborted ? FAILURE_MESSAGES.get('timeout')!
          : problem instanceof InvestigationMessage ? problem.message : REJECTED_RESULT)
      }
    } finally {
      if (running.current === controller) {
        running.current = null
        setPending(undefined)
      }
    }
  }

  const evaluation = scenario?.evaluation === true
  const liveEvidence = live && scenario?.evidenceMode === 'live'
  const subtitle = evaluation ? 'Investigate one workload with read-only, target-scoped diagnostics. OK AI returns an evidence-backed finding or abstains.'
    : result?.data.schema === RECORDED_SCHEMA ? 'Recorded synthetic Pod evidence · Local model-assisted analysis'
    : (result?.data.schema === FUNCTIONAL_SCHEMA) ? 'Synthetic fixture · Local model-assisted analysis'
    : result?.data.schema === TYPED_SCHEMA ? 'Synthetic fixture · Deterministic analysis'
      : result ? 'Synthetic fixture · Recorded analysis' : functional ? 'Investigate a synthetic Pod status snapshot using the local model.' : 'Synthetic fixture analysis'
  return <div className="okai-view">
    <Breadcrumbs items={[{ label: 'OK AI Hub', href: '#/ok-ai' }, { label: 'Ask OKAI', href: '#/ask-okai' },
      ...(evaluation && scenario ? [{ label: workloadName(scenario) }] : [])]}/>
    <div className="page-title"><div>
      <h1>Ask OKAI</h1>
      <p>{subtitle}</p>
    </div></div>
    <section className="panel okai-picker" aria-label="Fixture scenario">
      {(functional || evaluation) && <div className="okai-fixture-label">
        {evaluation ? <SourceLabel kind={liveEvidence ? 'backend' : 'recorded'}>{liveEvidence ? 'Live synthetic evidence' : 'Recorded synthetic evidence'}</SourceLabel>
          : <span className="okai-status">{scenario?.evidenceMode === 'recorded' ? 'Recorded synthetic evidence' : 'Synthetic fixture mode'}</span>}
        <span>{liveEvidence ? 'Read-only · Approved synthetic workloads only' : 'Read-only · No cluster access'}</span></div>}
      {loading ? <p role="status">Loading fixture scenarios…</p> : <>
        {evaluation && validTarget(scenario?.target) && <dl className="okai-context-card" aria-label="Selected workload context">
          <div><dt>Cluster</dt><dd>{scenario.target.cluster}</dd></div>
          <div><dt>Namespace</dt><dd>{scenario.target.namespace}</dd></div>
          <div><dt>Workload</dt><dd>{scenario.target.workload.kind} / {scenario.target.workload.name}</dd></div>
          <div><dt>{liveEvidence ? 'Synthetic case' : 'Recorded case'}</dt><dd>{scenario.title}</dd></div>
          <div><dt>Requested window</dt><dd>{scenario.timeRange === 'PT1H' ? 'Trailing hour' : 'Trailing 730 days'}</dd></div>
          <div><dt>Access</dt><dd><span className="okai-status" data-tone="success">read-only · scope verified</span></dd></div>
        </dl>}
        {clusters.length > 1 && <div>
          <label htmlFor="okai-cluster">Cluster</label>
          <select id="okai-cluster" value={scenario?.target.cluster ?? ''} disabled={Boolean(pending)}
            onChange={(event) => selectScenario(scenarios.find(item => item.target.cluster === event.target.value)?.id ?? '')}>
            {!scenario && <option value="">Select a cluster</option>}
            {clusters.map(cluster => <option key={cluster} value={cluster}>{cluster}</option>)}
          </select>
        </div>}
        <label htmlFor="okai-scenario">Investigation scenario</label>
        <div className="okai-picker-actions">
          <select id="okai-scenario" value={selected} disabled={Boolean(pending) || !scenarios.length}
            onChange={(event) => selectScenario(event.target.value)}>
            {!selected && <option value="">{scenarios.length ? 'Select an investigation scenario' : 'No scenarios available'}</option>}
            {visibleScenarios.map(({ id, title, target, evaluation: listed }) => <option value={id} key={id}>
              {listed && validTarget(target) ? `${targetLabel(target)} · ${title}` : title}</option>)}
          </select>
          <button type="button" className="primary-button" onClick={() => void investigate()} disabled={Boolean(pending) || !scenario}>Investigate</button>
        </div>
        {functional && !evaluation && validTarget(scenario?.target) && <dl className="okai-metadata okai-context" aria-label="Selected workload context">
          <div><dt>Workload</dt><dd>{scenario.target.workload.kind} / {scenario.target.workload.name}</dd></div>
          <div><dt>Namespace</dt><dd>{scenario.target.namespace}</dd></div>
          <div><dt>Fixture cluster</dt><dd>{scenario.target.cluster}</dd></div>
        </dl>}
        {evaluation && <dl className="okai-metadata">
          <div><dt>Investigation mode</dt><dd>Read-only · target-scoped</dd></div>
          <div><dt>Session</dt><dd>Result bound to this session</dd></div>
          <div><dt>Model data release</dt><dd>{liveEvidence ? 'Requires a separate approval · target only' : 'None · recorded decision replayed'}</dd></div>
        </dl>}
      </>}
      {pending && !evaluation && <p className="okai-progress" role="status">{functional ? 'Evaluating the fixture and verifying evidence…' : 'Evaluating the synthetic fixture…'}</p>}
      {error && <p role="alert">{error}</p>}
      {status && <p role="status">{status}</p>}
    </section>
    {pending && evaluation && <InvestigationProgress workload={scenario && workloadName(scenario)} startedAt={pending.startedAt}
      deadlineMs={CLIENT_DEADLINE_MS} signals coverageOnly={scenario?.timeRange === 'P730D'} message={liveEvidence
        ? 'Checking the approved workload and verifying the evidence…'
        : 'Reading authorized, read-only observations for this target and verifying the evidence…'}
      onCancel={() => {
        running.current?.abort()
        setStatus('Investigation cancelled.')
      }}/>}
    {result && <InvestigationResult key={result.data.investigationId} result={result.data} notice={result.notice} owner={result.owner} onAccessDenied={onAccessDenied}/>}
  </div>
}

export function WorkloadInvestigationLinks({ onAccessDenied }: { onAccessDenied: () => void }) {
  const owner = useInvestigationOwner()
  const [catalog, setCatalog] = useState<{ owner: string; scenarios: Scenario[] }>()
  const scenarios = catalog?.owner === owner ? catalog.scenarios : []
  useEffect(() => {
    if (!owner) return
    const controller = new AbortController()
    request<{ scenarios: Scenario[] }>(`${INVESTIGATIONS}/scenarios`, 'InvestigationScenarioList',
      { signal: controller.signal }, () => { if (currentHistoryOwner() === owner) onAccessDenied() })
      .then(({ data }) => {
        if (!controller.signal.aborted && currentHistoryOwner() === owner) setCatalog({ owner, scenarios: data.scenarios.filter((item) =>
          item.synthetic === true && item.evaluation && EVIDENCE_ID.test(item.id) && validTarget(item.target)) })
      }).catch(() => {})
    return () => controller.abort()
  }, [onAccessDenied, owner])
  if (!scenarios.length) return null
  const liveEvidence = scenarios.some(item => item.evidenceMode === 'live')
  return <section className="panel okai-workload-entry" aria-labelledby="okai-evaluation-workloads">
    <div className="okai-section-head">
      <div><h2 id="okai-evaluation-workloads">Investigate with OK AI</h2>
        <p>{liveEvidence ? 'Synthetic evaluation workloads' : 'Recorded evaluation workloads'}. OK AI reads only this target and returns a verified finding or abstains.</p></div>
      {liveEvidence ? <SourceLabel kind="backend">Live synthetic</SourceLabel> : <SourceLabel kind="recorded"/>}
    </div>
    <ul>{scenarios.filter(({ timeRange }) => timeRange === 'PT1H').map(({ id, title, target }) => <li key={id}>
      <div><strong>{targetLabel(target)}</strong><small>Synthetic case · {title}</small></div>
      <a className="secondary-button" href={`#/ask-okai/${id}`} aria-label={`Open investigation for ${targetLabel(target)}`}>Open investigation</a>
    </li>)}</ul>
  </section>
}
