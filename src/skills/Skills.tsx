import { useEffect, useRef, useState } from 'react'
import { apiVersion, type Catalog, type Result } from '../../contracts/skills/v0alpha1'
import { PageHeader } from '../ui/PageHeader'
import { Tabs } from '../ui/Tabs'
import { skillsClient } from './client'
import './skills.css'

const tabs = ['Catalog', 'Runs', 'Approvals', 'Sources'] as const
const titles = { 'gitops-skills': 'GitOps and Skills', 'ok-ai': 'AI Operations', 'ask-okai': 'Ask OKAI' }
const outcomes = { matched: 'Replica count matches', mismatch: 'Replica count differs', unknown: 'Inconclusive' }

function RunDetail({ result }: { result: Result }) {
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
    <details><summary>Run details</summary><p>{result.runId}</p><p>Skill SHA-256 · {operation.skill.digest}</p></details>
  </article>
}

export default function Skills({ page }: { page: keyof typeof titles }) {
  const [catalog, setCatalog] = useState<Catalog>()
  const [tab, setTab] = useState<typeof tabs[number]>('Catalog')
  const [index, setIndex] = useState(0)
  const [runs, setRuns] = useState<Result[]>([])
  const [pending, setPending] = useState(false)
  const [failed, setFailed] = useState(false)
  const active = useRef<AbortController | null>(null)
  useEffect(() => {
    const controller = new AbortController()
    active.current = controller
    skillsClient.catalog(controller.signal).then(value => {
      if (!controller.signal.aborted) setCatalog(value)
    }).catch(() => { if (!controller.signal.aborted) setFailed(true) })
    return () => controller.abort()
  }, [])
  useEffect(() => { setTab('Catalog') }, [page])

  const suggested = page === 'ask-okai'
  const run = async () => {
    const signal = active.current?.signal
    if (!catalog || pending || !signal || signal.aborted) return
    setPending(true)
    try {
      const result = await skillsClient.run({ apiVersion, skill: catalog.pin, target: catalog.targets[index],
        origin: suggested ? 'recommendation' : 'manual' }, signal)
      if (signal.aborted) return
      setRuns(previous => [result, ...previous].slice(0, 10))
      setTab('Runs')
    } catch {
      if (!signal.aborted) { setFailed(true); setCatalog(undefined); setRuns([]) }
    } finally { if (!signal.aborted) setPending(false) }
  }
  return <div className="roadmap-page skills-workspace">
    <PageHeader eyebrow={page === 'gitops-skills' ? 'Skills-as-Code' : 'OK AI Hub'} title={titles[page]}
      description="Local demonstration · Synthetic observations and identity · No live cluster or model"/>
    <nav aria-label="Skill entry points">
      <a href="#/gitops-skills">GitOps and Skills</a>
      <a href="#/ok-ai">AI Operations</a>
      <a href="#/ask-okai">Ask OKAI</a>
    </nav>
    {failed ? <p role="alert">Skills unavailable or access denied. Reload to check access again.</p>
      : !catalog ? <p role="status">Checking access…</p>
      : <Tabs id="skills" label="Skills workspace" tabs={tabs} value={tab} onChange={setTab}>
        {tab === 'Catalog' && <article className="skill-card">
          {suggested && <div className="roadmap-note"><strong>Example question · Why is my deployment unavailable?</strong>
            <p>Simulated recommendation · Check the latest replica counts before investigating the cause. Choose a deployment and start the check yourself.</p></div>}
          <div className="roadmap-section-head"><h2>{catalog.definition.title}</h2>
            <span className="roadmap-badge roadmap-badge-read-only">Read-only · v{catalog.pin.version}</span></div>
          <p>Compare available and desired replicas for one Deployment. Observations must be within {catalog.definition.verification.maxAgeSeconds} seconds of evaluation.</p>
          <p>Required access · clusters.read · {catalog.definition.access.verb} {catalog.definition.access.resource} · evidence.read</p>
          <label htmlFor="skill-target">Deployment</label>
          <select id="skill-target" disabled={pending} value={index} onChange={event => setIndex(Number(event.target.value))}>
            {catalog.targets.map(({ cluster, namespace, deployment }, i) =>
              <option key={i} value={i}>{cluster} / {namespace} / {deployment}</option>)}
          </select>
          <div><button type="button" className="primary-button" disabled={pending} onClick={run}>{pending ? 'Checking…' : 'Run read-only check'}</button></div>
        </article>}
        {tab === 'Runs' && <div className="roadmap-section">
          <p role="status">{runs.length ? 'Latest checks' : 'No checks yet'} · Up to 10 results while this workspace is open.</p>
          {runs.map(result => <RunDetail key={result.runId} result={result}/>)}
        </div>}
        {tab === 'Approvals' && <section className="skill-card"><h2>No approvals required</h2>
          <p>This skill only reads observations. Changes and automated runs are disabled.</p></section>}
        {tab === 'Sources' && <section className="skill-card"><h2>{catalog.definition.title} · v{catalog.pin.version}</h2>
          <p>{catalog.source}</p><p>SHA-256 · {catalog.pin.digest}</p><p>Qualification · {catalog.profile}</p>
          <p>Local versioned definition. No remote Git access.</p></section>}
      </Tabs>}
  </div>
}
