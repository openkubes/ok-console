import { useState, type ReactNode } from 'react'
import { formatObservedAt } from '../../formatObservedAt'
import { SourceLabel } from './labels'
import { SIGNALS, signalLabel } from './signals'

type Evidence = { id: string; type: string; integrity: string; clusterBinding: string; origin?: string }
type Hypothesis = { id: string; statement: string; status: string; claims: { id: string; statement: string; status: string; factRef: string | null }[]
  counters?: string[]; counterEvidenceStatus?: 'found' | 'none_found' | 'not_checked' }
export type WorkloadFindingResult = {
  investigationId: string
  workloadOutcome?: 'healthy' | 'supported' | 'abstained'
  summary?: string
  target: { cluster: string; namespace: string; workload: { kind: string; name: string } }
  scenario: { title: string; timeRange?: string }
  source: { kind: string; observedAt: string; freshness: string; liveClusterAccess: boolean }
  verification: { basis: string; assessment: string }
  hypotheses: Hypothesis[]
  evidence: Evidence[]
}
// Live evidence is verified by the diagnostics facade (`facade_verified`); recorded evidence by the Console replay (`verified`).
const VERIFIED = new Set(['verified', 'facade_verified'])
const trusted = (item: Evidence) => VERIFIED.has(item.integrity) && item.clusterBinding === 'bound'

export type EvidenceInspection = { id: string; details?: { type: string; origin: string; collectedAt: string }; failed?: boolean }

type SignalState = 'supports' | 'contradicts' | 'confirms' | 'observed' | 'absent'
const SIGNAL_TEXT: Record<SignalState, string> = {
  supports: 'Supports finding', contradicts: 'Contradicts', confirms: 'Confirms health', observed: 'Observed · not cited', absent: 'Not collected',
}
const SIGNAL_TONE: Partial<Record<SignalState, string>> = { supports: 'success', confirms: 'success', contradicts: 'danger' }

const OUTCOME = {
  supported: { eyebrow: 'Root cause · supported finding', title: 'Supported finding', chip: 'supported', tone: 'success' },
  healthy: { eyebrow: 'Health check · completed', title: 'Workload healthy', chip: 'healthy', tone: 'success' },
  abstained: { eyebrow: 'Abstained · inconclusive', title: 'Insufficient evidence', chip: 'abstained', tone: undefined },
} as const

const plural = (count: number, noun: string) => `${count} ${noun}${count === 1 ? '' : 's'}`

function Chip({ tone, children }: { tone?: string; children: ReactNode }) {
  return <span className="okai-status" data-tone={tone}>{children}</span>
}

function EvidenceCard({ item, role, href, onOpen }: { item: Evidence; role: 'support' | 'counter' | 'observed'; href?: string; onOpen: () => void }) {
  return <li className="okai-evidence-card" data-role={role}>
    <div className="okai-evidence-card-head">
      <span>{signalLabel(item.type)}</span>
      <Chip tone={trusted(item) ? 'success' : 'warning'}>{item.integrity.replaceAll('_', ' ')} · {item.clusterBinding}</Chip>
    </div>
    {href ? <a href={href} onClick={(event) => {
      if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return
      event.preventDefault()
      onOpen()
    }}>{item.id}</a> : <strong>{item.id}</strong>}
    <small>{item.origin ?? 'Evidence reference'} · target-bound</small>
  </li>
}

function FixtureFollowUp({ result, linkFor, inspect }: {
  result: WorkloadFindingResult
  linkFor: (id: string) => string | undefined
  inspect: (id: string, href: string) => void
}) {
  const [asked, setAsked] = useState(false)
  // Citation URLs address evidence by ID. Even a duplicate that is not verified makes that result ambiguous.
  const uniqueEvidenceIds = new Set(result.evidence.map(item => item.id)).size === result.evidence.length
  const verified = uniqueEvidenceIds
    ? result.evidence.filter(item => item.origin === 'Recorded synthetic'
      && item.integrity === 'verified' && item.clusterBinding === 'bound' && Boolean(linkFor(item.id)))
    : []
  const claims = result.hypotheses.flatMap(hypothesis => hypothesis.claims).filter(claim => claim.status === 'supported')
  const references = new Set(claims.map(claim => claim.factRef?.split('#')[0]))
  const counters = new Set(result.hypotheses.flatMap(hypothesis => hypothesis.counters ?? []))
  const supporting = verified.filter(item => references.has(item.id) && !counters.has(item.id))
  const replicas = verified.find(item => item.type === 'deployment-status')
  const canExplain = result.verification.basis === 'established' && Number.isFinite(Date.parse(result.source.observedAt))
  const supported = canExplain && result.workloadOutcome === 'supported' && references.size > 0
    && supporting.length === references.size && counters.size === 0
  const healthy = canExplain && result.workloadOutcome === 'healthy' && replicas
  const citations = supported ? supporting : healthy ? [healthy] : verified.filter(item => item.type === 'coverage' && !counters.has(item.id))
  return <section className="panel" aria-labelledby="okai-fixture-follow-up">
    <h2 id="okai-fixture-follow-up">Recorded evidence follow-up</h2>
    <p>Local fixture replay. The answer uses this investigation’s recorded evidence.</p>
    <button type="button" className="secondary-button" aria-expanded={asked}
      aria-controls={asked ? 'okai-fixture-answer' : undefined} onClick={() => setAsked(true)}>
      What evidence supports this result?
    </button>
    {asked && <div id="okai-fixture-answer" className="okai-notice" aria-live="polite">
      {supported ? <ul>{claims.map((claim, index) => <li key={index}>{claim.statement}</li>)}</ul>
        : healthy ? <p>The verified Deployment status confirms the requested ready replicas at capture time.</p>
          : <p>Abstained. The verified observations do not support an explanation for this result.</p>}
      <p>Recorded capture <time dateTime={result.source.observedAt}>{formatObservedAt(result.source.observedAt)}</time>
        {' · '}Current freshness unknown</p>
      {citations.length > 0 && <ul aria-label="Verified citations">{citations.map(item => {
        const href = linkFor(item.id)
        return <li key={item.id}>{href
          ? <button type="button" className="text-button" onClick={() => inspect(item.id, href)}>Evidence {item.id}</button>
          : item.id} · verified · target-bound</li>
      })}</ul>}
    </div>}
  </section>
}

export function WorkloadFinding({ result, notice, linkFor, inspect, selected, inspection }: {
  result: WorkloadFindingResult & { workloadOutcome: 'healthy' | 'supported' | 'abstained' }
  notice: string
  linkFor: (id: string) => string | undefined
  inspect: (id: string, href: string) => void
  selected?: string
  inspection?: EvidenceInspection
}) {
  const outcome = OUTCOME[result.workloadOutcome]
  const live = result.source.kind === 'adr021-live-synthetic'
  const supporting = new Set(result.hypotheses.flatMap((item) => item.claims.map((claim) => claim.factRef?.split('#')[0] ?? '')))
  const counters = new Set(result.hypotheses.flatMap((item) => item.counters ?? []))
  const collected = new Map(result.evidence.map((item) => [item.type, item]))
  const stateOf = (type: string): SignalState => {
    const item = collected.get(type)
    if (!item) return 'absent'
    if (counters.has(item.id)) return 'contradicts'
    if (supporting.has(item.id)) return 'supports'
    if (result.workloadOutcome === 'healthy' && type === 'deployment-status') return 'confirms'
    return 'observed'
  }
  const coverageOnly = result.evidence.length > 0 && result.evidence.every((item) => item.type === 'coverage')
  const signals = SIGNALS.map(({ type, label }) => ({ type, label, state: stateOf(type), id: collected.get(type)?.id }))
  const cited = signals.filter(({ state }) => state === 'supports' || state === 'confirms').length
  const counterStatus = result.hypotheses.map((item) => item.counterEvidenceStatus)
  const counterChecked = counterStatus.length > 0 && counterStatus.every((status) => status === 'none_found' || status === 'found')
  const supportItems = result.evidence.filter((item) => supporting.has(item.id) && !counters.has(item.id))
  const counterItems = result.evidence.filter((item) => counters.has(item.id))
  const otherItems = result.evidence.filter((item) => !supporting.has(item.id) && !counters.has(item.id))
  const workload = `${result.target.workload.kind} ${result.target.workload.name}`
  const card = (item: Evidence, role: 'support' | 'counter' | 'observed') => {
    const href = linkFor(item.id)
    return <EvidenceCard key={item.id} item={item} role={role} href={href} onOpen={() => href && inspect(item.id, href)}/>
  }

  return <div className="okai-results okai-finding">
    <section className="panel okai-summary" aria-label="Investigation result">
      <div className="okai-summary-heading">
        <div>
          <p className="eyebrow">{outcome.eyebrow}</p>
          <h2>{outcome.title}</h2>
        </div>
        <Chip tone={outcome.tone}>{outcome.chip}</Chip>
      </div>
      {result.workloadOutcome === 'abstained'
        ? <div className="okai-abstain" role="status"><strong>No claim asserted</strong>
          <span>The authorized observations do not support a finding. Nothing was inferred beyond the evidence.</span></div>
        : <p className="okai-lead">{result.summary}</p>}
      <p className="okai-recorded"><SourceLabel kind={live ? 'backend' : 'recorded'}>{live ? 'Live synthetic' : 'Recorded synthetic'}</SourceLabel><span role="note">{notice}</span></p>
      <dl className="okai-metadata">
        <div><dt>Cluster</dt><dd>{result.target.cluster}</dd></div>
        <div><dt>Workload</dt><dd>{workload}</dd></div>
        <div><dt>Namespace</dt><dd>{result.target.namespace}</dd></div>
        <div><dt>Capture time</dt><dd><time dateTime={result.source.observedAt}>{formatObservedAt(result.source.observedAt)}</time></dd></div>
        <div><dt>Live cluster access</dt><dd>{result.source.liveClusterAccess ? 'Yes · read-only, approved workload' : 'No'} · freshness {result.source.freshness}</dd></div>
        <div><dt>Diagnostics</dt><dd>Read-only · provider-neutral</dd></div>
        <div><dt>Verification</dt><dd>{live ? 'Facade-verified · scope checked by Console' : 'Independent · fail-closed'}</dd></div>
      </dl>
    </section>

    {import.meta.env.DEV && import.meta.env.MODE === 'okai-fixture' && result.source.kind === 'adr021-recorded-fixture'
      && !result.source.liveClusterAccess && <FixtureFollowUp result={result} linkFor={linkFor} inspect={inspect}/>}

    <section className="panel" aria-labelledby="okai-signals">
      <div className="okai-section-head"><h2 id="okai-signals">Correlated signals</h2><SourceLabel kind="backend">From this result</SourceLabel></div>
      <ul className="okai-signals">{signals.map(({ type, label, state, id }) => <li key={type} data-state={state}>
        <span className="okai-signal-label">{label}</span>
        <Chip tone={SIGNAL_TONE[state]}>{SIGNAL_TEXT[state]}</Chip>
        <small className="okai-mono">{id ?? '—'}</small>
      </li>)}</ul>
      <p className="okai-correlation">{result.workloadOutcome === 'abstained'
        ? coverageOnly
          ? 'Only observation coverage was returned for the requested window, so no signal could support a claim.'
          : `${plural(result.evidence.length, 'verified observation')} ${result.evidence.length === 1 ? 'was' : 'were'} returned, but they do not support a finding. No claim was asserted.`
        : result.workloadOutcome === 'healthy'
          ? 'Deployment status confirms the requested ready replicas. No probable cause was asserted.'
          : `${cited} of ${result.evidence.length} collected signals support the finding. ${counterChecked
            ? counterItems.length ? `${counterItems.length} contradicting signal${counterItems.length > 1 ? 's' : ''} found.` : 'Counter-evidence was checked and none was found.'
            : 'Counter-evidence was not checked.'}`}</p>
    </section>

    {result.hypotheses.length > 0 && <section className="panel" aria-labelledby="okai-claims">
      <div className="okai-section-head"><h2 id="okai-claims">Ranked hypotheses</h2></div>
      {result.hypotheses.map((hypothesis, index) => <article className="okai-hypothesis-card" key={hypothesis.id} aria-label={`Hypothesis ${index + 1}`}>
        <header><h3><span className="okai-mono">H{index + 1}</span> {hypothesis.statement}</h3><Chip tone="success">{hypothesis.status}</Chip></header>
        <ul>{hypothesis.claims.map((claim) => <li key={claim.id}>
          <span>{claim.statement} <span className="okai-mono okai-fact">fact: {claim.factRef}</span></span>
          <Chip tone={claim.status === 'supported' ? 'success' : 'warning'}>{claim.status}</Chip>
        </li>)}</ul>
      </article>)}
    </section>}

    <div className="okai-evidence-columns">
      <section className="panel" aria-labelledby="okai-evidence">
        <div className="okai-section-head">
          <h2 id="okai-evidence">{result.workloadOutcome === 'supported' ? 'Supporting evidence' : 'Observed evidence'}</h2>
          <Chip tone="success">{plural((result.workloadOutcome === 'supported' ? supportItems : result.evidence).length, 'item')}</Chip>
        </div>
        <ul className="okai-evidence-list">{(result.workloadOutcome === 'supported' ? supportItems : result.evidence)
          .map((item) => card(item, result.workloadOutcome === 'supported' ? 'support' : 'observed'))}</ul>
        {result.workloadOutcome === 'supported' && otherItems.length > 0 && <>
          <h3 className="okai-subhead">Also collected</h3>
          <ul className="okai-evidence-list">{otherItems.map((item) => card(item, 'observed'))}</ul>
        </>}
      </section>
      <section className="panel" aria-labelledby="okai-counter">
        <div className="okai-section-head">
          <h2 id="okai-counter">Counter-evidence</h2>
          <Chip tone={counterItems.length ? 'danger' : undefined}>{result.workloadOutcome !== 'supported' ? 'not applicable' : counterItems.length ? `${counterItems.length} weighed` : counterChecked ? 'checked' : 'not checked'}</Chip>
        </div>
        {counterItems.length > 0 && <ul className="okai-evidence-list">{counterItems.map((item) => card(item, 'counter'))}</ul>}
        {result.workloadOutcome === 'supported' && !counterItems.length && counterChecked
          && <p className="okai-empty">{live ? 'No counter-evidence found in the evaluated observations.' : 'No counter-evidence found in the recorded capture.'}</p>}
        {result.workloadOutcome !== 'supported' && <p className="okai-empty">No finding was asserted, so there is nothing to contradict.</p>}
        <p className="okai-why">A contradicting observation is always shown, never hidden. Unverifiable claims never count as support.</p>
        <p className="okai-gated"><SourceLabel kind="future">Reviewer scope</SourceLabel> Raw evidence payloads stay outside the operator view. Opening them will require reviewer scope and is audited.</p>
      </section>
    </div>

    {selected && <section className="panel okai-inspection" aria-live="polite" aria-labelledby="okai-inspection-title">
      <div className="okai-section-head"><h3 id="okai-inspection-title">Evidence details</h3><SourceLabel kind="backend">Session-bound</SourceLabel></div>
      {inspection?.id !== selected ? <p>Loading evidence…</p>
        : inspection.failed || !inspection.details ? <p>Evidence is unavailable.</p>
          : <dl className="okai-metadata">
            <div><dt>Reference</dt><dd className="okai-mono">{selected}</dd></div>
            <div><dt>Source</dt><dd>{inspection.details.origin}</dd></div>
            <div><dt>Observation</dt><dd>{signalLabel(inspection.details.type)}</dd></div>
            <div><dt>Collected</dt><dd><time dateTime={inspection.details.collectedAt}>{formatObservedAt(inspection.details.collectedAt)}</time></dd></div>
          </dl>}
    </section>}

    {result.workloadOutcome === 'supported' && <section className="panel okai-next" aria-labelledby="okai-remediation">
      <div><h2 id="okai-remediation">Remediation</h2>
        <p>This result contains no executable action. Diagnostics stay read-only; a future remediation is proposed, reviewed and approved by a person, then executed by the OK Control Plane.</p></div>
      <div className="okai-next-actions"><SourceLabel kind="future"/><a className="secondary-button" href="#/ok-ai/remediation">Preview the approval flow</a></div>
    </section>}
  </div>
}
