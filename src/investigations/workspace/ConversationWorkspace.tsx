import { useEffect, useRef, useState, type KeyboardEvent } from 'react'
import { Breadcrumbs, SourceLabel } from '../aiHub/labels'
import '../aiHub/aiHub.css'
import '../askOkai.css'
import './conversationWorkspace.css'

// Conversational Ask OKAI workspace (presentation only). It restores the OK AI Hub language: breadcrumbs, source labels,
// context card, banners and the WP15 conversation pattern. It holds no authority: the functional component owns
// sessions, CSRF, authorization polling, expiry, approval and every request, and passes only what may be shown.
// The draft question is the only local state; it is cleared on send and whenever the conversation ends.

export type WorkspaceTarget = { cluster: string; namespace: string; workload: { name: string; kind?: string } }
export type WorkspaceProvider = { provider: string; model: string; endpoint?: string }
/** Model text is a plain, unverified interpretation (or an abstention), never a cited finding. */
export type WorkspaceMessage = { question: string; text?: string; kind?: 'interpretation' | 'abstention'; focus?: string }
/** All evidence: the server-verified observation of the approved snapshot, the only place a source is offered. */
export type WorkspaceObservation = { text: string; qualification?: string; citations: string[] }
export type WorkspaceEnd = 'expired' | 'denied' | 'unavailable' | 'closed'
export type WorkspacePhase = 'starting' | 'ready' | 'waiting' | WorkspaceEnd

export type ConversationWorkspaceProps = {
  phase: WorkspacePhase
  target?: WorkspaceTarget
  provider?: WorkspaceProvider
  messages: readonly WorkspaceMessage[]
  observation?: WorkspaceObservation
  /** Epoch milliseconds when the approved evidence or proposal expires. */
  expires?: number
  followUpsLeft?: number
  /** observed: verified cluster observations go to a private model. sample: only a server-built plan and a fixed example. */
  evidenceMode: 'observed' | 'sample'
  /** A server-verified citation opened by the user (rendered as text, never as HTML). */
  citation?: { id: string; detail: string }
  citationPending?: boolean
  notice?: string
  onSend: (question: string) => void
  onCancel: () => void
  onOpenCitation: (id: string) => void
  onRestart: () => void
}

const PROVIDER_NAMES: Record<string, string> = { ollama: 'Ollama', anthropic: 'Anthropic', openai: 'OpenAI', 'openai-compatible': 'OpenAI-compatible' }
const providerName = (id: string) => PROVIDER_NAMES[id] ?? id
const MAX_QUESTION = 500
const SOURCE_LABELS: Record<string, string> = { replicas: 'Replica snapshot' }

const ENDINGS: Record<WorkspaceEnd, { tone: string; title: string; detail: string }> = {
  expired: { tone: 'warning', title: 'Conversation expired', detail: 'Access or the approved evidence expired. Start a new conversation to ask again.' },
  denied: { tone: 'danger', title: 'Access denied', detail: 'This session may not use Ask OKAI for this workload. No data was sent to a model.' },
  unavailable: { tone: 'warning', title: 'Ask OKAI is unavailable', detail: 'Access, evidence or the model could not be verified. No answer was accepted.' },
  closed: { tone: 'info', title: 'Conversation closed', detail: 'Nothing from this conversation is kept in the browser.' },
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

const clock = (seconds: number) => `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`

export function ConversationWorkspace(props: ConversationWorkspaceProps) {
  const { phase, target, provider, messages, observation, followUpsLeft, evidenceMode, citation, citationPending, notice } = props
  const [draft, setDraft] = useState('')
  const log = useRef<HTMLDivElement>(null)
  const remaining = useRemaining(phase === 'ready' || phase === 'waiting' ? props.expires : undefined)
  const ended = phase in ENDINGS ? ENDINGS[phase as WorkspaceEnd] : undefined
  const firstTurn = messages.length === 0
  const canAsk = phase === 'ready' && (followUpsLeft === undefined || followUpsLeft > 0)
  const question = draft

  useEffect(() => { if (ended) setDraft('') }, [ended])
  useEffect(() => { log.current?.scrollTo?.({ top: log.current.scrollHeight }) }, [messages.length, phase])

  const send = () => {
    const value = question.trim()
    if (!canAsk || !value) return
    props.onSend(value)
    setDraft('')
  }
  const onKey = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) { event.preventDefault(); send() }
  }
  // Exact disclosure owned by the functional component (ObservedAsk.tsx); keep the two in step.
  const shared = evidenceMode === 'sample'
    ? 'Each send shares topic, intent, language and style labels from this and recent questions, plus synthetic comparisons. Your wording and cluster data stay private.'
    : 'Each send shares your question, recent turns and snapshot comparisons with the private model. Do not enter secrets.'

  return <section className="okai-view okai-workspace-view" aria-labelledby="okai-workspace-title">
    <Breadcrumbs items={[{ label: 'OK AI Hub', href: '#/ok-ai' }, { label: 'Ask OKAI' }]}/>
    <header className="page-title okai-workspace-title">
      <div className="page-title-copy"><p className="eyebrow">OK AI</p>
        <h1 id="okai-workspace-title">Ask OKAI</h1>
        <p>Ask about one approved workload. Every answer cites verified observations, or OK AI abstains.</p></div>
      <div className="page-title-actions">
        <button type="button" className="secondary-button" onClick={props.onRestart} disabled={phase === 'starting'}>New conversation</button>
      </div>
    </header>

    {target && <dl className="okai-context-card" aria-label="Investigation target">
      <div><dt>Cluster</dt><dd>{target.cluster}</dd></div>
      <div><dt>Namespace</dt><dd>{target.namespace}</dd></div>
      <div><dt>{target.workload.kind ?? 'Deployment'}</dt><dd>{target.workload.name}</dd></div>
    </dl>}

    <div className="okai-workspace">
      <section className="panel okai-conversation" aria-label="Conversation">
        <header className="okai-conversation-head">
          {provider ? <span className="okai-model-chip" title={provider.endpoint}>
            <strong>{providerName(provider.provider)}</strong><span>{provider.model}</span></span>
            : <span className="okai-model-chip"><span>Model pending</span></span>}
          <span className="okai-conversation-meta">
            <span className="okai-status" data-tone={evidenceMode === 'observed' ? 'success' : undefined}>{evidenceMode === 'observed' ? 'Observed data' : 'Sample only'}</span>
            <span className="okai-status">Read-only</span>
          </span>
        </header>

        <div className="okai-thread" ref={log} role="log" aria-label="Messages" aria-live="polite">
          {phase === 'starting' && <p className="okai-progress okai-thread-note">Verifying access, scope and the current observation…</p>}
          {phase !== 'starting' && firstTurn && !ended && <div className="okai-thread-empty">
            <strong>Start with a question about this {target?.workload.kind ?? 'Deployment'}</strong>
            <span>For example: is it running the expected number of replicas, and since when?</span>
          </div>}
          {observation && <section className="okai-observation" aria-label="Verified observation">
            <span className="okai-observation-head"><strong>Verified observation</strong><SourceLabel kind="backend"/></span>
            <p>{observation.text}</p>
            {observation.qualification && <p className="okai-qualifier">{observation.qualification}</p>}
            {observation.citations.length > 0 && <div className="okai-citations" aria-label="Sources">
              {observation.citations.map(id => <button type="button" key={id} className="okai-citation" disabled={citationPending}
                aria-pressed={citation?.id === id} onClick={() => props.onOpenCitation(id)}>View source · {SOURCE_LABELS[id] ?? id}</button>)}
            </div>}
          </section>}
          {messages.map((message, index) => <article className="okai-turn" key={index} aria-label={`Exchange ${index + 1}`}>
            <div className="okai-bubble okai-bubble--you"><span className="okai-bubble-author">You</span><p>{message.question}</p></div>
            {message.text !== undefined && <div className="okai-bubble okai-bubble--okai">
              <span className="okai-bubble-author">OK AI · {message.kind === 'abstention' ? 'Abstained' : 'Interpretation, not verified'}</span>
              <p className="okai-explanation">{message.text}</p>
              {message.focus && <span className="okai-focus">Focus · {message.focus}</span>}
            </div>}
          </article>)}
          {phase === 'waiting' && <div className="okai-bubble okai-bubble--okai okai-bubble--pending">
            <span className="okai-bubble-author">OK AI</span>
            <p className="okai-progress">Waiting for the model…</p>
            <button type="button" className="secondary-button okai-cancel" onClick={props.onCancel}>Cancel</button>
          </div>}
        </div>

        {ended ? <div className="okai-banner okai-workspace-end" data-tone={ended.tone} role="status">
          <div><strong>{ended.title}</strong><span>{notice || ended.detail}</span></div>
          <button type="button" className="primary-button" onClick={props.onRestart}>Start new conversation</button>
        </div>
          : <form className="okai-composer" onSubmit={event => { event.preventDefault(); send() }} aria-label="Ask a question">
            {phase !== 'starting' && provider && (evidenceMode === 'sample'
              ? <p className="okai-approval"><strong>Consent for this question.</strong> Sending to {providerName(provider.provider)} · {provider.model}: {shared}</p>
              : firstTurn && <p className="okai-approval"><strong>Approval required.</strong> Sending your first question approves one read of
                this workload's current observation for {providerName(provider.provider)} · {provider.model}. {shared}</p>)}
            <div className="okai-composer-row">
              <textarea aria-label={firstTurn ? 'Question' : 'Follow-up question'} rows={2} maxLength={MAX_QUESTION} value={draft}
                  disabled={!canAsk} autoComplete="off" spellCheck={false} onKeyDown={onKey} onChange={event => setDraft(event.target.value)}
                  placeholder={firstTurn ? 'Ask about this workload…' : 'Ask a follow-up about the same evidence…'}/>
              <button type="submit" className="primary-button" disabled={!canAsk || !question.trim()}>
                {evidenceMode === 'sample' ? 'Consent and send' : firstTurn ? 'Approve and ask' : 'Send'}</button>
            </div>
            <p className="okai-composer-meta">
              <span>{draft.length}/{MAX_QUESTION}</span>
              {remaining !== undefined && <span>{firstTurn ? 'Approval' : 'Evidence'} · {clock(remaining)} left</span>}
              {followUpsLeft !== undefined && !firstTurn && <span>{followUpsLeft} follow-ups left</span>}
              {evidenceMode === 'sample' && <span>Do not enter secrets</span>}
            </p>
            {notice && !ended && <p className="okai-composer-notice" role="status">{notice}</p>}
          </form>}
      </section>

      <aside className="okai-workspace-aside" aria-label="Conversation details">
        <section className="panel">
          <div className="okai-section-head"><h2>Data shared</h2></div>
          <p className="okai-aside-text">{provider ? shared : 'Shown once the model is known.'}</p>
          {provider?.endpoint && <p className="okai-aside-text okai-mono">{provider.endpoint}</p>}
        </section>
        <section className="panel" aria-live="polite">
          <div className="okai-section-head"><h2>Source</h2>{citation && <SourceLabel kind="backend"/>}</div>
          {citationPending ? <p className="okai-progress okai-aside-text">Checking citation access…</p>
            : citation ? <pre className="okai-source-detail" aria-label={`Source ${citation.id}`}>{citation.detail}</pre>
              : <p className="okai-aside-text">Open a source on an answer to verify the observation and its capture time.</p>}
        </section>
        <section className="panel">
          <div className="okai-section-head"><h2>Limits</h2></div>
          <ul className="okai-limits">
            <li>Read-only. OK AI changes nothing in the cluster.</li>
            <li>Only the verified observation is evidence. Model text is an unverified interpretation.</li>
            <li>Nothing here establishes present health or root cause.</li>
            <li>Hiding this tab or signing out ends the conversation.</li>
            <li>Nothing is stored in the browser.</li>
          </ul>
        </section>
      </aside>
    </div>
  </section>
}
