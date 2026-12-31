import { useEffect, useRef, useState, type KeyboardEvent, type RefObject } from 'react'
import { Breadcrumbs, SourceLabel } from '../aiHub/labels'
import '../aiHub/aiHub.css'
import '../askOkai.css'
import './conversationWorkspace.css'
import { offerAskRecommendation } from '../../skills/askRecommendation'

// Conversational Ask OKAI workspace (presentation only). It restores the OK AI Hub language: breadcrumbs, source labels,
// context card, banners and the WP15 conversation pattern. It holds no authority and no state: the controller
// (ObservedAsk.tsx) owns the session, CSRF, consent, authorization polling, expiry, the draft and every request, and
// passes only what may be shown. Verified evidence stays outside the conversation log; model prose never carries a source.

export type WorkspaceTarget = { cluster: string; namespace: string; workload: { name: string; kind?: string } }
export type WorkspaceProvider = { provider: string; model: string; endpoint?: string }
/** Model text is a plain, unverified interpretation (or an abstention), never a cited finding. */
export type WorkspaceMessage = { question: string; text?: string; kind?: 'interpretation' | 'abstention' | 'scope' | 'guidance' | 'invalid' }
/** All evidence: the server-verified observation of the approved snapshot, the only place a source is offered. */
export type WorkspaceObservation = { text: string; qualification?: string; citations: string[] }
export type WorkspaceEnd = 'expired' | 'unavailable' | 'closed'
export type WorkspacePhase = 'starting' | 'ready' | 'waiting' | WorkspaceEnd

export type ConversationWorkspaceProps = {
  phase: WorkspacePhase
  target?: WorkspaceTarget
  provider?: WorkspaceProvider
  messages: readonly WorkspaceMessage[]
  observation?: WorkspaceObservation
  /** Epoch milliseconds when access ends (the earlier of the server expiry and the local ceiling). */
  expires?: number
  followUpsLeft: number
  /** observed: snapshot comparisons go to a private model. sample: only labels and synthetic comparisons. */
  evidenceMode?: 'observed' | 'sample' | 'general'
  /** Exact disclosure owned by the controller, shown beside every send. */
  disclosure?: string
  draft: string
  inputRef?: RefObject<HTMLTextAreaElement | null>
  /** A server-verified source opened by the user (rendered as text, never as HTML). */
  source?: string
  sourcePending?: boolean
  notice?: string
  onDraftChange: (value: string) => void
  onSend: () => void
  onCancel: () => void
  onClose: () => void
  onToggleSource: () => void
  onRestart: () => void
  onGeneral?: () => void
}

const PROVIDER_NAMES: Record<string, string> = { ollama: 'Ollama', anthropic: 'Anthropic', openai: 'OpenAI', 'openai-compatible': 'OpenAI-compatible' }
const providerName = (id: string) => PROVIDER_NAMES[id] ?? id
const MAX_QUESTION = 500

const LABELS = {
  interpretation: 'Model interpretation · unverified',
  guidance: 'Possible explanation · unverified',
  abstention: 'Model declined',
  scope: 'Outside this discussion',
  invalid: 'Response validation failed',
}

const ENDINGS: Record<WorkspaceEnd, { tone: string; title: string }> = {
  expired: { tone: 'warning', title: 'Conversation expired' },
  unavailable: { tone: 'warning', title: 'Ask OKAI is unavailable' },
  closed: { tone: 'info', title: 'Conversation closed' },
}

function useRemaining(expires?: number) {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (!expires) return
    const timer = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [expires])
  return expires ? Math.max(0, Math.ceil((expires - now) / 1000)) : undefined
}

// The verified source as readable rows (dotted path, value), rendered as text. Anything that is not a JSON object
// stays a preformatted text block.
function sourceRows(source: string): [string, string][] | null {
  let value: unknown
  try { value = JSON.parse(source) } catch { return null }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const rows: [string, string][] = []
  const walk = (node: unknown, path: string) => {
    if (node && typeof node === 'object') for (const [key, child] of Object.entries(node)) walk(child, path ? `${path}.${key}` : key)
    else rows.push([path, String(node)])
  }
  walk(value, '')
  return rows.length && rows.length <= 64 ? rows : null
}

const clock = (seconds: number) => `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`

export function ConversationWorkspace(props: ConversationWorkspaceProps) {
  const { phase, target, provider, messages, observation, followUpsLeft, evidenceMode, disclosure, draft, source, sourcePending, notice } = props
  const log = useRef<HTMLDivElement>(null)
  const live = phase === 'ready' || phase === 'waiting'
  const remaining = useRemaining(live ? props.expires : undefined)
  const ended = phase in ENDINGS ? ENDINGS[phase as WorkspaceEnd] : undefined
  const follow = messages.length > 0
  const waiting = phase === 'waiting' && !sourcePending
  const canAsk = phase === 'ready' && followUpsLeft > 0
  const sample = evidenceMode === 'sample'
  const general = evidenceMode === 'general'
  const name = provider ? providerName(provider.provider) : ''
  const thread = waiting && draft ? [...messages, { question: draft }] : messages

  useEffect(() => { if (log.current) log.current.scrollTop = log.current.scrollHeight }, [thread.length, phase])

  const send = () => { if (canAsk && draft.trim()) props.onSend() }
  const onKey = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) { event.preventDefault(); send() }
  }

  return <section className="okai-view okai-workspace-view" aria-labelledby="okai-workspace-title">
    <Breadcrumbs items={[{ label: 'OK AI Hub', href: '#/ok-ai' }, { label: 'Ask OKAI' }]}/>
    <header className="page-title okai-workspace-title">
      <div className="page-title-copy"><p className="eyebrow">OK AI</p>
        <h1 id="okai-workspace-title">Ask OKAI</h1>
        <p>{general ? 'Discuss Kubernetes concepts and possible causes without a workload snapshot.'
          : 'Ask about one approved workload. Only the verified observation is evidence.'}</p></div>
      {props.onGeneral && <div className="page-title-actions okai-mode" role="group" aria-label="Conversation mode">
        {([['workload', 'This workload', props.onRestart], ['general', 'General discussion', props.onGeneral]] as const).map(([mode, label, start]) => {
          const current = (mode === 'general') === general
          return <button key={mode} type="button" className={`filter-chip${current ? ' active' : ''}`} aria-pressed={current}
            disabled={phase === 'waiting' || phase === 'starting' || (current && !ended)} onClick={start}>{label}</button>
        })}
      </div>}
    </header>
    {props.onGeneral && <p className="okai-mode-hint">{general ? 'General discussion uses no snapshot and lasts up to 10 minutes.'
      : 'Workload answers use one approved snapshot for up to 60 seconds.'} Switching starts a new conversation and clears this one.</p>}

    {target && <dl className="okai-context-card" aria-label="Investigation target">
      <div><dt>Cluster</dt><dd>{target.cluster}</dd></div>
      <div><dt>Namespace</dt><dd>{target.namespace}</dd></div>
      <div><dt>{target.workload.kind ?? 'Deployment'}</dt><dd>{target.workload.name}</dd></div>
    </dl>}

    <div className="okai-workspace">
      <section className="panel okai-conversation" aria-label="Conversation">
        <header className="okai-conversation-head">
          {provider ? <span className="okai-model-chip" title={provider.endpoint}><strong>{name}</strong><span>{provider.model}</span></span>
            : <span className="okai-model-chip"><span>{phase === 'starting' ? 'Verifying access…' : 'No model'}</span></span>}
          {evidenceMode && <span className="okai-conversation-meta">
            <SourceLabel kind="backend">{general ? 'General discussion' : sample ? 'Synthetic example' : 'Read-only observation'}</SourceLabel>
          </span>}
        </header>

        {observation && live && <section className="okai-observation okai-observation--pinned" aria-label="Snapshot evidence">
          <span className="okai-observation-head"><strong>Verified observation</strong>
            {observation.citations.includes('replicas') && <button type="button" className="okai-citation" disabled={sourcePending}
              aria-expanded={Boolean(source)} onClick={props.onToggleSource}>{source ? 'Hide source' : 'View source'}</button>}</span>
          <p>{observation.text}</p>
          {observation.qualification && <p className="okai-qualifier">{observation.qualification}</p>}
          {sourcePending ? <p className="okai-progress okai-qualifier" role="status">Verifying source…</p>
            : source && (sourceRows(source) ? <dl className="okai-source-rows" aria-label="Replica snapshot source">
              {sourceRows(source)!.map(([key, value]) => <div key={key}><dt>{key}</dt><dd>{value}</dd></div>)}</dl>
              : <pre className="okai-source-detail" aria-label="Replica snapshot source">{source}</pre>)}
        </section>}

        {ended ? <div className="okai-banner okai-workspace-end" data-tone={ended.tone} role="status">
          <div><strong>{ended.title}</strong><span>{notice || 'Nothing from this conversation is kept in the browser.'}</span></div>
          <button type="button" className="primary-button" onClick={props.onRestart}>Start new investigation</button>
        </div> : <>
          {thread.length > 0 ? <div className="okai-thread" ref={log} role="log" aria-label="Conversation" aria-live="polite">
            {thread.map((message, index) => <article className="okai-turn" key={index}>
              <div className="okai-bubble okai-bubble--you"><span className="okai-bubble-author">You</span><p>{message.question}</p></div>
              {'text' in message && message.text !== undefined ? <div className="okai-bubble okai-bubble--okai" data-kind={message.kind}>
                <span className="okai-bubble-author">{LABELS[message.kind ?? 'interpretation']}</span>
                <p className="okai-explanation">{message.text}</p>
                {import.meta.env.DEV && import.meta.env.MODE === 'skills-local'
                  && 'suggestion' in message && message.suggestion === 'kubernetes.troubleshooting' &&
                  <a className="text-button" href="#/gitops-skills/troubleshooting"
                    onClick={(event) => offerAskRecommendation('kubernetes.troubleshooting', '#/gitops-skills/troubleshooting', event)}>Review Kubernetes Troubleshooting</a>}
              </div> : <div className="okai-bubble okai-bubble--okai okai-bubble--pending">
                <span className="okai-bubble-author">{name || 'Model'}</span><p className="okai-progress">Waiting for the model…</p>
              </div>}
            </article>)}
          </div> : <div className="okai-thread okai-thread--empty">
            {phase === 'starting' ? <p className="okai-progress okai-thread-note">Verifying access, scope and the current observation…</p>
              : general ? <div className="okai-thread-empty"><strong>Ask a Kubernetes question</strong>
                <span>For example, how can readiness and availability differ during a rollout?</span></div>
              : <div className="okai-thread-empty"><strong>Ask about this {target?.workload.kind ?? 'Deployment'}</strong>
                <span>For example: are the replicas where they should be, and what would you check next?</span></div>}
          </div>}

          {provider && <form className="okai-composer" onSubmit={event => { event.preventDefault(); send() }} aria-label="Ask a question">
            {!follow && <p className="okai-approval"><strong>Approval required.</strong> {general
              ? 'Start a fresh discussion without evidence or earlier messages'
              : sample ? 'Use the synthetic example' : 'Read the approved observation'} with {name} · {provider.model}.</p>}
            {followUpsLeft > 0 ? <div className="okai-composer-row">
              <textarea ref={props.inputRef} aria-label={follow ? 'Follow-up question' : 'Your question'} rows={2} maxLength={MAX_QUESTION}
                value={waiting ? '' : draft} disabled={phase !== 'ready'} autoComplete="off" spellCheck={false} onKeyDown={onKey}
                onChange={event => props.onDraftChange(event.target.value)}
                placeholder={general ? 'Ask about Kubernetes…' : follow ? 'Ask about the same evidence…' : 'Ask about this Deployment…'}/>
              <button type="submit" className="primary-button" disabled={!canAsk || !draft.trim()}>
                {(follow ? 'Send to ' : 'Approve and ask ') + name}</button>
            </div> : <p className="okai-composer-notice">This conversation reached its turn limit. Start a new investigation to continue.</p>}
            {disclosure && <p className="okai-disclosure" data-mode={evidenceMode}>{disclosure}</p>}
            <div className="okai-composer-meta">
              <button type="button" className="text-button" onClick={phase === 'waiting' ? props.onCancel : props.onClose}>
                {phase === 'waiting' ? 'Cancel' : follow ? 'Close' : 'Deny'}</button>
              <span>{draft.length}/{MAX_QUESTION}</span>
              {remaining !== undefined && <span>Access · {clock(remaining)} left</span>}
              {follow && <span>{followUpsLeft} turns left</span>}
              <span>Keep this tab visible</span>
            </div>
          </form>}
          {notice && !ended && <p className="okai-composer-notice okai-workspace-notice" role="status">{notice}</p>}
        </>}
      </section>

      <aside className="okai-workspace-aside" aria-label="Conversation details">
        <section className="panel">
          <div className="okai-section-head"><h2>Model</h2></div>
          <p className="okai-aside-text">{provider ? `${name} · ${provider.model}` : 'Shown once access is verified.'}</p>
          {provider?.endpoint && <p className="okai-aside-text okai-mono">{provider.endpoint}</p>}
          <p className="okai-aside-text"><a href="#/settings">Provider settings</a></p>
        </section>
        <section className="panel">
          <div className="okai-section-head"><h2>Limits</h2></div>
          <ul className="okai-limits">
            <li>Read-only. OK AI changes nothing in the cluster.</li>
            <li>Only the verified observation is evidence. Model text can be wrong.</li>
            <li>{general ? 'No snapshot, prior investigation or citations are included.' : sample ? 'The hosted model receives labels and synthetic comparisons, never your wording or cluster data.'
              : 'The private model receives your question, recent turns and the approved snapshot comparisons.'}</li>
            <li>Hiding this tab, signing out or changing the provider ends the conversation.</li>
            <li>Nothing from the conversation is stored in the browser.</li>
          </ul>
        </section>
      </aside>
    </div>
  </section>
}
