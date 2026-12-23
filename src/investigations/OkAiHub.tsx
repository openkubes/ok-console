import { useEffect, useState } from 'react'
import { formatObservedAt } from '../formatObservedAt'
import { formatDuration, HISTORY_LABEL, HISTORY_TONE, useInvestigationHistory, type HistoryEntry } from './aiHub/history'
import { QUALIFICATION, useServiceHealth, type ServiceHealth } from './aiHub/hubStatus'
import { Breadcrumbs, SourceLabel, SourceLegend } from './aiHub/labels'
import { ModelProfiles } from './aiHub/ModelProfiles'
import { RemediationPreview } from './aiHub/RemediationPreview'
import './okAiHub.css'
import './aiHub/aiHub.css'

type HubView = 'overview' | 'history' | 'models' | 'remediation'
const viewFromHash = (): HubView => {
  const view = /^#\/ok-ai\/([a-z]+)$/.exec(window.location.hash)?.[1]
  return view === 'history' || view === 'models' || view === 'remediation' ? view : 'overview'
}

const capabilities = [
  { title: 'AI Operations', status: 'Preview', description: 'Human-approved remediation proposals, executed by the OK Control Plane and independently verified.', href: '#/ok-ai/remediation', action: 'Preview remediation flow' },
  { title: 'AI Coding', status: 'Planned', description: 'AI-assisted development with Developer Workspaces and OpenCode.' },
  { title: 'MCP Toolkit', status: 'Planned', description: 'Governed connections to MCP servers and tools.' },
]

function HealthBanner({ health }: { health: ServiceHealth }) {
  if (health.state === 'checking') return <div className="okai-banner" role="status"><span className="okai-progress">Checking the investigation service…</span></div>
  if (health.state === 'available') return <div className="okai-banner" data-tone="success" role="status">
    <span className="live-dot" aria-hidden="true"/>
    <div><strong>Diagnostics available</strong>
      <span>The investigation service answered for this session. {health.live ? 'Results use read-only observations of approved synthetic workloads, verified by the diagnostics facade.'
        : health.recorded ? 'Results replay recorded synthetic evidence; no live cluster or model is contacted.' : 'Results use synthetic fixtures.'}</span></div>
    <SourceLabel kind="backend"/>
  </div>
  return <div className="okai-banner" data-tone={health.state === 'denied' ? 'danger' : 'warning'} role="alert">
    <div><strong>{health.state === 'denied' ? 'Access denied for OK AI' : 'OK AI is unavailable'}</strong>
      <span>{health.state === 'denied' ? 'This session may not use diagnostics. No data was read. Request access through User Access Management.'
        : 'The investigation service did not answer. The Console and all platform operations continue normally.'}</span></div>
    <SourceLabel kind="backend"/>
  </div>
}

function HistoryRows({ entries, limit }: { entries: readonly HistoryEntry[]; limit?: number }) {
  if (!entries.length) return <p className="okai-empty">No investigations in this session yet. Start one from <a href="#/workloads">Workloads</a> or <a href="#/ask-okai">Ask OKAI</a>.</p>
  return <ul className="okai-history">{entries.slice(0, limit).map((entry) => <li key={entry.key}>
    <div>
      <strong>{entry.workload}</strong>
      <small>{entry.namespace} · {entry.scenarioTitle}</small>
    </div>
    <span className="okai-status" data-tone={HISTORY_TONE[entry.state]}>{HISTORY_LABEL[entry.state]}</span>
    <small className="okai-history-meta"><time dateTime={entry.startedAt}>{formatObservedAt(entry.startedAt)}</time> · {formatDuration(entry.durationMs)}</small>
    {entry.investigationId ? <a className="text-button" href={`#/ask-okai/result/${entry.investigationId}`} aria-label={`Open result for ${entry.workload}`}>Open result</a>
      : <span className="okai-history-none">No result</span>}
  </li>)}</ul>
}

function Overview({ health }: { health: ServiceHealth }) {
  const history = useInvestigationHistory()
  const completed = history.filter((entry) => entry.state === 'supported' || entry.state === 'healthy' || entry.state === 'completed').length
  const abstained = history.filter((entry) => entry.state === 'abstained' || entry.state === 'inconclusive').length
  return <>
    <HealthBanner health={health}/>
    <div className="okai-tiles">
      <div className="metric metric-green">
        <div className="metric-top"><span>Investigation service</span><span className="metric-mark"/></div>
        <strong>{health.state === 'available' ? 'Reachable' : health.state === 'checking' ? 'Checking' : health.state === 'denied' ? 'Denied' : 'Unavailable'}</strong>
        <p>{health.state === 'available' ? `${health.workloads} workloads in scope · read-only` : 'Core Console operations are unaffected'}</p>
        <SourceLabel kind="backend"/>
      </div>
      <div className="metric metric-blue">
        <div className="metric-top"><span>Evidence mode</span><span className="metric-mark"/></div>
        <strong>{health.state === 'available' && health.live ? 'Live synthetic' : health.state === 'available' && !health.recorded ? 'Fixture' : 'Recorded'}</strong>
        <p>{health.state === 'available' && health.live ? 'Approved synthetic workloads · read-only' : 'Synthetic capture · no live cluster access'}</p>
        {health.state === 'available' && health.live ? <SourceLabel kind="backend"/> : <SourceLabel kind="recorded"/>}
      </div>
      <div className="metric metric-orange">
        <div className="metric-top"><span>This session</span><span className="metric-mark"/></div>
        <strong>{history.length}</strong>
        <p>{completed} completed · {abstained} abstained · {history.length - completed - abstained} without result</p>
        <SourceLabel kind="backend"/>
      </div>
    </div>

    <div className="okai-hub-grid">
      <article className="panel okai-hub-card" aria-labelledby="okai-hub-ask">
        <header>
          <h2 id="okai-hub-ask">Ask OKAI</h2>
          <span className={`okai-hub-status${health.state === 'available' ? ' okai-hub-status--available' : health.state === 'checking' ? '' : ' okai-hub-status--unavailable'}`}>
            {health.state === 'available' ? 'Available' : health.state === 'checking' ? 'Checking' : health.state === 'denied' ? 'Access denied' : 'Unavailable'}</span>
        </header>
        <p>Investigate one Kubernetes workload. Every finding is backed by verified evidence, or OK AI abstains.</p>
        <div className="okai-hub-actions">
          <a className="primary-button okai-hub-action" href="#/ask-okai">Open Ask OKAI</a>
          <a className="text-button" href="#/workloads">Investigate from Workloads</a>
        </div>
      </article>
      {capabilities.map(({ title, status, description, href, action }, index) => <article className="panel okai-hub-card" key={title} aria-labelledby={`okai-hub-planned-${index}`}>
        <header>
          <h2 id={`okai-hub-planned-${index}`}>{title}</h2>
          <span className={`okai-hub-status${status === 'Preview' ? ' okai-hub-status--future' : ''}`}>{status}</span>
        </header>
        <p>{description}</p>
        {href && <a className="secondary-button okai-hub-action" href={href}>{action}</a>}
      </article>)}
    </div>

    <div className="okai-hub-columns">
      <section className="panel" aria-labelledby="okai-qualification">
        <div className="okai-section-head"><h2 id="okai-qualification">Provider qualification</h2><SourceLabel kind="recorded">Recorded · 23 Dec 2026</SourceLabel></div>
        <ul className="okai-qualification">{QUALIFICATION.map(({ item, detail, status, tone, source }) => <li key={item}>
          <div><strong>{item}</strong><small>{detail}</small></div>
          <span className="okai-qualification-status">
            <span className="okai-status" data-tone={tone}>{status}</span>
            {source === 'future' && <SourceLabel kind="future"/>}
          </span>
        </li>)}</ul>
      </section>
      <div className="okai-hub-stack">
        <section className="panel" aria-labelledby="okai-recent">
          <div className="okai-section-head"><h2 id="okai-recent">Recent investigations</h2><a className="text-button" href="#/ok-ai/history">View history</a></div>
          <HistoryRows entries={history} limit={3}/>
        </section>
        <section className="panel" aria-labelledby="okai-model">
          <div className="okai-section-head"><h2 id="okai-model">Model profile</h2><SourceLabel kind="recorded"/></div>
          <p className="okai-profile-line">{health.state === 'available' && health.live
            ? <><strong>Hosted · live synthetic pilot</strong><span>Each model call requires a separate, time-bounded data-release approval for the approved targets. Without it, investigations stop before any data is released.</span></>
            : <><strong>Hosted · recorded replay</strong><span>Qualified decisions replayed locally. Data release: synthetic target only.</span></>}</p>
          <a className="text-button" href="#/ok-ai/models">Review model profiles</a>
        </section>
      </div>
    </div>
    <SourceLegend/>
  </>
}

function History() {
  const history = useInvestigationHistory()
  return <>
    <div className="okai-banner" data-tone="info" role="note">
      <div><strong>Session history</strong>
        <span>Results stay owned by this Console session and expire with it. Opening a result fetches it again from the Console backend; other sessions cannot read it.</span></div>
      <SourceLabel kind="backend"/>
    </div>
    <section className="panel" aria-labelledby="okai-history-list">
      <div className="okai-section-head"><h2 id="okai-history-list">Investigations</h2><span className="okai-status">{history.length} this session</span></div>
      <HistoryRows entries={history}/>
    </section>
    <section className="panel okai-design-note" aria-labelledby="okai-history-future">
      <div className="okai-section-head"><h2 id="okai-history-future">Durable history</h2><SourceLabel kind="future"/></div>
      <p>Durable history keeps four records apart, each with its own access and retention.</p>
      <ul className="okai-boundaries">
        <li><strong>Invocation audit</strong><span>Who asked about which target, when. Retained for audit.</span></li>
        <li><strong>Diagnostic result</strong><span>Finding or abstention with evidence references. Visible to the owning team.</span></li>
        <li><strong>Tool trace</strong><span>Signal kinds read and their timing. Never model reasoning.</span></li>
        <li><strong>Raw evidence</strong><span>Payloads behind the references. Reviewer scope, audited access.</span></li>
      </ul>
    </section>
  </>
}

const TITLES: Record<HubView, { eyebrow: string; title: string; description: string }> = {
  overview: { eyebrow: 'Intelligence', title: 'OK AI Hub', description: 'Investigate one workload, verify the evidence behind every claim, and abstain when the evidence is insufficient.' },
  history: { eyebrow: 'OK AI Hub', title: 'Investigation history', description: 'Investigations started in this Console session.' },
  models: { eyebrow: 'Administration', title: 'AI model profiles', description: 'Choose where inference runs. The investigation contract and its verification are identical for every profile.' },
  remediation: { eyebrow: 'AI Operations', title: 'Human-approved remediation', description: 'How a future recommendation becomes a reviewed change. OK AI proposes; a person approves; the OK Control Plane executes.' },
}

export default function OkAiHub({ onAccessDenied }: { onAccessDenied: () => void }) {
  const [view, setView] = useState(viewFromHash)
  useEffect(() => {
    const update = () => setView(viewFromHash())
    window.addEventListener('hashchange', update)
    return () => window.removeEventListener('hashchange', update)
  }, [])
  const health = useServiceHealth(onAccessDenied)
  const { eyebrow, title, description } = TITLES[view]
  return <section className="okai-hub" aria-labelledby="okai-hub-title">
    {view !== 'overview' && <Breadcrumbs items={[{ label: 'OK AI Hub', href: '#/ok-ai' }, { label: title }]}/>}
    <header className="page-title"><div>
      <p className="eyebrow">{eyebrow}</p>
      <h1 id="okai-hub-title">{title}</h1>
      <p>{description}</p>
    </div></header>
    {view === 'overview' ? <Overview health={health}/> : view === 'history' ? <History/> : view === 'models' ? <ModelProfiles/> : <RemediationPreview/>}
  </section>
}
