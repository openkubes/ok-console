import { useEffect, useState } from 'react'
import { formatObservedAt } from '../../formatObservedAt'
import { formatDuration, HISTORY_LABEL, HISTORY_TONE, useInvestigationOwner, useInvestigationHistory, type HistoryEntry } from './history'
import { useServiceHealth, type ServiceHealth } from './hubStatus'
import { Breadcrumbs, SourceLabel } from './labels'
import '../okAiHub.css'
import './aiHub.css'

export function HistoryRows({ entries, limit, product = false }: { entries: readonly HistoryEntry[]; limit?: number; product?: boolean }) {
  if (!entries.length) return <p className="okai-empty">No investigations in this session yet. Start one from <a href="#/ask-okai">Ask OKAI</a>.</p>
  return <ul className="okai-history">{entries.slice(0, limit).map((entry) => <li key={entry.key}>
    <div>
      <strong>{entry.workload}</strong>
      <small>{entry.namespace} · {entry.scenarioTitle}</small>
    </div>
    <span className="okai-status" data-tone={HISTORY_TONE[entry.state]}>{HISTORY_LABEL[entry.state]}</span>
    <small className="okai-history-meta"><time dateTime={entry.startedAt}>{formatObservedAt(entry.startedAt)}</time> · {formatDuration(entry.durationMs)}</small>
    {entry.investigationId ? <a className="text-button" href={`#/ask-okai/result/${entry.investigationId}`} aria-label={`Open result for ${entry.workload}`}>Open result</a>
      : <span className="okai-history-none">{product ? 'Session only' : 'No result'}</span>}
  </li>)}</ul>
}

export function AskCard({ health, product = false }: { health: ServiceHealth; product?: boolean }) {
  return (
    <article className="panel okai-hub-card" aria-labelledby="okai-hub-ask">
      <header>
        <h2 id="okai-hub-ask">Ask OKAI</h2>
        <span className={`okai-hub-status${health.state === 'available' ? ' okai-hub-status--available' : health.state === 'checking' ? '' : ' okai-hub-status--unavailable'}`}>
          {health.state === 'available' ? 'Available' : health.state === 'checking' ? 'Checking' : health.state === 'denied' ? 'Access denied' : 'Unavailable'}</span>
      </header>
      <p>{product ? 'Discuss a single Deployment. Open the source to check observations behind an answer.' :
        'Investigate one Kubernetes workload. Every finding is backed by verified evidence, or OK AI abstains.'}</p>
      <div className="okai-hub-actions">
        <a className="primary-button okai-hub-action" href="#/ask-okai">Open Ask OKAI</a>
        {!product && <a className="text-button" href="#/workloads">Investigate from Workloads</a>}
      </div>
    </article>
  )
}

// Share the original Hub components without importing fixture transports or pilot qualification claims.
export default function ProductHub({ endSession }: { endSession: () => void }) {
  const owner = useInvestigationOwner()
  return owner ? <Overview key={owner} endSession={endSession}/> : <p role="status">Sign in to open OK AI.</p>
}

function Overview({ endSession }: { endSession: () => void }) {
  const history = useInvestigationHistory()
  const health = useServiceHealth(endSession, true)
  const [all, setAll] = useState(location.hash === '#/ok-ai/history')
  useEffect(() => {
    const update = () => setAll(location.hash === '#/ok-ai/history')
    window.addEventListener('hashchange', update)
    return () => window.removeEventListener('hashchange', update)
  }, [])
  const profile = health.state === 'available' && health.product
  return <section className="okai-hub" aria-labelledby="okai-hub-title">
    {all && <Breadcrumbs items={[{ label: 'OK AI Hub', href: '#/ok-ai' }, { label: 'Investigation history' }]}/>}
    <header className="page-title"><div>
      <p className="eyebrow">Intelligence</p>
      <h1 id="okai-hub-title">{all ? 'Investigation history' : 'OK AI Hub'}</h1>
    </div></header>
    {!profile ? <p role="status">{health.state === 'checking' ? 'Checking access…' : 'Investigations unavailable for this session.'}</p> : <>
      {!all && <div className="okai-hub-grid">
        <AskCard product health={health}/>
        <article className="panel okai-hub-card">
          <header><h2>Model profile</h2><SourceLabel kind="backend"/></header>
          <strong>{profile.provider} · {profile.model}</strong>
          <p>{profile.mode === 'sample' ? 'Synthetic example only. Questions are interpreted locally.' : 'Private model · read-only observations'}</p>
          <a className="text-button" href="#/settings">Provider settings</a>
        </article>
      </div>}
      <section className="panel" aria-labelledby="okai-recent">
        <div className="okai-section-head"><h2 id="okai-recent">{all ? 'This session' : 'Recent investigations'}</h2>
          {!all && <a className="text-button" href="#/ok-ai/history">View history</a>}</div>
        <HistoryRows product entries={history} limit={all ? undefined : 3}/>
        <small>Only activity summaries remain after a conversation closes.</small>
      </section>
    </>}
  </section>
}
