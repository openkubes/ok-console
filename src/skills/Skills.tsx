import type { EvidenceRef } from '../domain/contracts'
import { type Dispatch, type SetStateAction, useEffect, useRef, useState } from 'react'
import { apiVersion, type Catalog, type Result } from '../../contracts/skills/v0alpha1'
import { PageHeader } from '../ui/PageHeader'
import { Tabs } from '../ui/Tabs'
import { SkillsRequestError, skillsClient } from './client'
import './skills.css'
import { askRecommended, consumeAskRecommendation } from './askRecommendation'

const tabs = ['Catalog', 'Runs', 'Approvals', 'Sources'] as const
const outcomes = { matched: 'Replica count matches', mismatch: 'Replica count differs', unknown: 'Inconclusive' }

export type SkillRun = { result: Result, receipt?: EvidenceRef }
type Failure = { status: number, correlationId: string | null }

// Distinguishes the refusal classes without revealing which check failed or what exists (review R5).
function failureMessage({ status, correlationId }: Failure) {
  const reference = correlationId ? ' Reference ' + correlationId + '.' : ''
  if (status === 401 || status === 403) return 'You do not have access to this check. Access is checked again on every request.'
  if (status === 409) return 'The qualified skill or its source changed. An administrator must renew the qualification before checks can run.' + reference
  return 'The skill source or the cluster observations are unavailable. Try again shortly.' + reference
}
const failureOf = (error: unknown): Failure => error instanceof SkillsRequestError
  ? { status: error.status, correlationId: error.correlationId } : { status: 503, correlationId: null }
type Props = {
  runs: SkillRun[]
  setRuns: Dispatch<SetStateAction<SkillRun[]>>
  openEvidence: (item: EvidenceRef) => void
}

function record(result: Result): SkillRun {
  const { operation, evidence, runId, outcome } = result
  if (!evidence) return { result }
  const git = operation.skill.git
  const { deployment, namespace, cluster } = operation.target
  return { result, receipt: {
    id: 'skill-' + runId, type: 'Observation', immutable: false,
    title: 'Troubleshooting · ' + namespace + ' / ' + deployment, cluster,
    contract: operation.skill.id, revision: git?.commit ?? operation.skill.version,
    observedAt: evidence.observedAt, source: (git ? 'Git ' + git.sourceId + ' · ' : 'Local fixture · ') + evidence.ref,
    // Review R4: a fresh observation is Current. A replica difference can be a normal rollout, so it is Pending, not
    // Failed. The receipt lives in this browser session only and says so next to server evidence.
    freshness: result.reason === 'stale' ? 'Stale' : result.reason === 'replicas' ? 'Current' : 'Unknown',
    outcome: outcome === 'matched' ? 'Ready' : outcome === 'mismatch' ? 'Pending' : 'Unknown',
    summary: ['Session receipt, not stored in Evidence & Audit', outcomes[outcome], evidence.available + ' of ' + evidence.desired + ' replicas available',
      evidence.progress, git ? (import.meta.env.MODE === 'skills-local' ? 'Test replay · Skill v' : 'Skill v') + operation.skill.version + ' · ' + operation.skill.digest : 'Synthetic observation', 'Run ' + runId].join(' · '),
  } }
}

function RunDetail({ result, receipt, openEvidence }: SkillRun & Pick<Props, 'openEvidence'>) {
  const { operation, evidence, reason, outcome } = result
  const { cluster, namespace, deployment } = operation.target
  return <article className="skill-card">
    <div className="roadmap-section-head">
      <h2>{deployment} · {outcomes[outcome]}</h2>
      <span className="roadmap-badge roadmap-badge-target">{operation.origin === 'manual' ? 'Manual' : 'Suggested by Ask'}</span>
    </div>
    <p>{cluster} / {namespace} / {deployment} · {operation.skill.id} v{operation.skill.version}</p>
    {reason === 'missing' ? <p>No usable evidence for this deployment.</p>
      : reason === 'stale' ? <p>Observation outside the allowed time window. Current availability is unknown.</p>
      : evidence && <p><strong>{evidence.available} of {evidence.desired} replicas available.</strong> The count alone cannot establish cause or service health.</p>}
    {reason === 'replicas' && evidence?.progress === 'ProgressDeadlineExceeded' &&
      <div className="roadmap-note"><strong>Rollout exceeded its progress deadline.</strong>
        <p>Inspect the latest ReplicaSet and Pod events for scheduling, image pull or readiness failures. This observation does not identify which one occurred.</p></div>}
    {evidence && <details open>
      <summary>Evidence</summary>
      <dl>
        <dt>Observation</dt><dd>{evidence.ref} · {evidence.observedAt}</dd>
        <dt>Progress reason</dt><dd>{evidence.progress}</dd>
        <dt>Deployment UID</dt><dd>{evidence.uid}</dd>
        <dt>Available / desired</dt><dd>{evidence.available} / {evidence.desired}</dd>
        <dt>Evaluated</dt><dd>{result.evaluatedAt}</dd>
      </dl>
    </details>}
    {receipt && <div><button className="secondary-button" onClick={() => openEvidence(receipt)}>View in Evidence &amp; Audit</button></div>}
    <details><summary>Run details</summary><p>{result.runId}</p>{operation.skill.git && <p>Git commit · {operation.skill.git.commit}</p>}<p>Skill SHA-256 · {operation.skill.digest}</p></details>
  </article>
}

export default function Skills({ runs, setRuns, openEvidence }: Props) {
  const [catalog, setCatalog] = useState<Catalog>()
  const [tab, setTab] = useState<typeof tabs[number]>('Catalog')
  const [index, setIndex] = useState(0)
  const [pending, setPending] = useState(false)
  const [failed, setFailed] = useState<Failure | null>(null)
  const [runFailure, setRunFailure] = useState<Failure | null>(null)
  const active = useRef<AbortController | null>(null)
  useEffect(() => {
    const controller = new AbortController()
    active.current = controller
    skillsClient.catalog(controller.signal).then(value => {
      if (!controller.signal.aborted) setCatalog(value)
    }).catch(error => {
      if (controller.signal.aborted) return
      const failure = failureOf(error)
      setFailed(failure)
      // Withdrawn access also withdraws this session's earlier receipts; other failures keep them.
      if (failure.status === 401 || failure.status === 403) setRuns([])
    })
    return () => controller.abort()
  }, [setRuns])

  const run = async () => {
    const signal = active.current?.signal
    if (!catalog || pending || !signal || signal.aborted) return
    setPending(true)
    setRunFailure(null)
    const suggested = askRecommended(catalog.pin.id)
    if (suggested) consumeAskRecommendation()
    try {
      const result = await skillsClient.run({ apiVersion, skill: catalog.pin, target: catalog.targets[index],
        origin: suggested ? 'recommendation' : 'manual' }, signal)
      if (signal.aborted) return
      setRuns(previous => [record(result), ...previous].slice(0, 10))
      setTab('Runs')
    } catch (error) {
      if (signal.aborted) return
      const failure = failureOf(error)
      if (failure.status === 401 || failure.status === 403) { setFailed(failure); setCatalog(undefined); setRuns([]) }
      else setRunFailure(failure)
    } finally { if (!signal.aborted) setPending(false) }
  }
  return <div className="roadmap-page skills-workspace">
    <PageHeader eyebrow="Skills-as-Code" title="GitOps and Skills"
      description={import.meta.env.MODE === 'skills-local' && catalog?.pin.git
        ? 'Local Git replay · Recorded Producer envelope · Simulated identity, RBAC and Deployment'
        : import.meta.env.MODE === 'skills-local' ? 'Local demonstration · Synthetic observations and identity · No live cluster or model'
        : 'Git-backed skills · Read-only Kubernetes observations · Manual checks'}/>
    {failed ? <p role="alert">{failureMessage(failed)} Reload to check again.</p>
      : !catalog ? <p role="status">Checking access…</p>
      : <Tabs id="skills" label="Skills workspace" tabs={tabs} value={tab} onChange={setTab}>
        {tab === 'Catalog' && <article className="skill-card">
          <div className="roadmap-section-head"><h2>{catalog.definition.title}</h2>
            <span className="roadmap-badge roadmap-badge-read-only">Read-only · v{catalog.pin.version}</span></div>
          <p>Compare available and desired replicas for one Deployment. Observations must be within {catalog.definition.verification.maxAgeSeconds} seconds of evaluation.</p>
          <p>Required access · {catalog.pin.git && 'platform.read · list apps/deployments · '}clusters.read · {catalog.definition.access.verb} {catalog.definition.access.resource} · evidence.read</p>
          <label htmlFor="skill-target">Deployment</label>
          <select id="skill-target" disabled={pending} value={index} onChange={event => setIndex(Number(event.target.value))}>
            {catalog.targets.map(({ cluster, namespace, deployment }, i) =>
              <option key={i} value={i}>{cluster} / {namespace} / {deployment}</option>)}
          </select>
          <div><button type="button" className="primary-button" disabled={pending} onClick={run}>{pending ? 'Checking…' : 'Run read-only check'}</button></div>
          {runFailure && <p role="alert">{failureMessage(runFailure)}{runs.length ? ' Earlier results in this session remain under Runs.' : ''}</p>}
        </article>}
        {tab === 'Runs' && <div className="roadmap-section">
          <p role="status">{runs.length ? 'Latest checks' : 'No checks yet'} · Up to 10 results in this session.</p>
          {runs.map(run => <RunDetail key={run.result.runId} {...run} openEvidence={openEvidence}/>)}
        </div>}
        {tab === 'Approvals' && <section className="skill-card"><h2>No approvals required</h2>
          <p>This skill only reads observations. Changes and automated runs are disabled.</p></section>}
        {tab === 'Sources' && <section className="skill-card"><h2>{catalog.definition.title} · v{catalog.pin.version}</h2>
          <p>{catalog.source}</p><p>SHA-256 · {catalog.pin.digest}</p><p>Qualification · {catalog.profile}</p>
          {catalog.pin.git ? <dl>
            <dt>Git commit</dt><dd>{catalog.pin.git.commit}</dd>
            <dt>Source ID</dt><dd>{catalog.pin.git.sourceId}</dd>
            <dt>Source revision</dt><dd>{catalog.pin.git.revision}</dd>
          </dl> : <p>Local versioned definition. No remote Git access.</p>}</section>}
      </Tabs>}
  </div>
}
