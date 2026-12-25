import { useEffect, useRef, useState } from 'react'
import { currentHistoryOwner, useInvestigationOwner } from './history'
import { InvestigationProgress } from './InvestigationProgress'
import { Breadcrumbs, SourceLabel } from './labels'
import './governedFixture.css'

type Decision = { state: 'pending'; limit: number; result: string; nonce: string; expires: number; action: string; target: string[] }
type Citation = { state: 'citation'; id: string; type: string; source: string; captured: string }
type Answer = { state: 'observed'; expires: number; text: string; support: string[]; counter: string[]; detail?: Citation }
type View = Decision | Answer | { state: 'asking'; started: number } |
  { state: 'idle' | 'reading' | 'cancelled' | 'denied' | 'unavailable' | 'expired' | 'abstained' }
type Turn = { id: string; owner: string; controller: AbortController; expires: number; deadline: number }
const target = ['okai-wp06-a', 'okai-diagnostics-synthetic', 'wp14-history']
const tool = 'read_investigation_evidence'
const notices = {
  denied: 'Read denied. No evidence was retrieved.',
  cancelled: 'Cancelled. Late responses will be discarded.',
  expired: 'This turn expired. Ask again for a new proposal.',
  unavailable: 'Investigation unavailable. Check your fixture session and local model, then try again.',
  abstained: 'Abstained. The verified historical record is insufficient to answer.',
}

function send(turn: Turn, action: string, nonce?: string, question?: string) {
  return fetch('/__wp15', { method: 'POST', credentials: 'same-origin', redirect: 'error', cache: 'no-store',
    headers: { 'x-csrf-token': turn.owner, 'x-wp15-turn': turn.id, 'x-wp15-action': action,
      ...(question ? { 'x-wp15-question': btoa(String.fromCharCode(...new TextEncoder().encode(question)))
        .replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '') } : {}),
      ...(nonce ? { 'x-wp15-decision': nonce } : {}) },
    signal: action === 'cancel' ? AbortSignal.timeout(3000) :
      AbortSignal.any([turn.controller.signal, AbortSignal.timeout(action === 'ask' ? 85000 : ['approve', 'follow'].includes(action) ? 30000 : 5500)]) })
}

function valid(turn: Turn) {
  return turn.owner === currentHistoryOwner() && !document.hidden && location.hash === '#/ask-okai'
    && Date.now() < turn.expires && performance.now() < turn.deadline
}

function dispose(turn: Turn | undefined) {
  if (!turn || turn.controller.signal.aborted) return
  turn.controller.abort()
  if (turn.owner === currentHistoryOwner()) void send(turn, 'cancel').catch(() => {})
}

export default function GovernedFixture({ onAccessDenied }: { onAccessDenied: () => void }) {
  const owner = useInvestigationOwner()
  return owner ? <TurnPanel key={owner} owner={owner} onAccessDenied={onAccessDenied}/>
    : <p role="alert">Your fixture session is unavailable.</p>
}

function TurnPanel({ owner, onAccessDenied }: { owner: string; onAccessDenied: () => void }) {
  const active = useRef<Turn | undefined>(undefined)
  const [view, setView] = useState<View>({ state: 'idle' })
  const [opening, setOpening] = useState(false)
  const [draft, setDraft] = useState('')
  const [messages, setMessages] = useState<{ question: string; answer?: string }[]>([])
  const [limit, setLimit] = useState(3)
  const log = useRef<HTMLDivElement>(null)
  const [remaining, setRemaining] = useState(0)
  const input = useRef<HTMLInputElement>(null)
  function end(state: 'idle' | 'cancelled' | 'unavailable' | 'expired' | 'denied' | 'abstained') {
    const turn = active.current
    active.current = undefined
    dispose(turn)
    setOpening(false)
    setMessages([])
    setDraft('')
    setView({ state })
  }
  useEffect(() => {
    const check = () => {
      if (active.current) setRemaining(Math.ceil(Math.max(0, Math.min(active.current.expires - Date.now(), active.current.deadline - performance.now())) / 1000))
      if (active.current && !valid(active.current)) end('expired')
    }
    const hide = () => { if (active.current) end('expired') }
    const timer = setInterval(check, 250)
    document.addEventListener('visibilitychange', check)
    window.addEventListener('pagehide', hide)
    return () => {
      clearInterval(timer)
      document.removeEventListener('visibilitychange', check)
      window.removeEventListener('pagehide', hide)
      const turn = active.current
      active.current = undefined
      dispose(turn)
    }
  }, [])

  useEffect(() => {
    if (!['pending','observed','reading'].includes(view.state)) return
    const turn = active.current
    if (!turn) return
    let stopped = false
    const timer = setInterval(async () => {
      const response = await send(turn, 'check').catch(() => null)
      if (!stopped && active.current === turn && !response?.ok) end('unavailable')
    }, 2000)
    return () => { stopped = true; clearInterval(timer) }
  }, [view.state])

  useEffect(() => {
    if (log.current) log.current.scrollTop = log.current.scrollHeight
    if (view.state === 'observed') input.current?.focus({ preventScroll: true })
  }, [view.state, messages.length])

  async function run(action: string) {
    const question = ['ask', 'follow'].includes(action) ? draft.trim() : undefined
    if (question !== undefined) {
      if (!question || question.length > 500 || messages.length >= limit || opening) return
      setMessages(items => [...items, { question }])
      setDraft('')
    }
    if (action === 'ask') {
      if (active.current || currentHistoryOwner() !== owner) return
      active.current = { id: crypto.randomUUID(), owner, controller: new AbortController(),
        expires: Date.now() + 85000, deadline: performance.now() + 85000 }
      setView({ state: 'asking', started: performance.now() })
    } else if (view.state === 'pending' || action === 'follow') {
      if (action === 'approve' && active.current && valid(active.current) && limit === 20) {
        // No evidence is visible here. Bound the wait independently of the server's one-use approval deadline.
        active.current.expires = Date.now() + 30000
        active.current.deadline = performance.now() + 30000
      }
      setView({ state: 'reading' })
    }
    else setOpening(true)
    const turn = active.current
    if (!turn || !valid(turn)) return end('expired')
    try {
      const response = await send(turn, action, view.state === 'pending' ? view.nonce : undefined, question)
      if (turn !== active.current) return
      if (response.status === 401 || response.status === 403) onAccessDenied()
      if (!response.ok) throw new Error()
      const data: Decision | Citation | Answer | { state: 'denied' | 'abstained' } = await response.json()
      if (turn !== active.current) return
      if (!valid(turn)) return end('expired')
      if (action === 'ask' && data.state === 'pending' && data.action === tool && data.nonce
        && JSON.stringify(data.target) === JSON.stringify(target) && data.expires > Date.now()) {
        if (![3, 20].includes(data.limit)) return end('unavailable')
        setLimit(data.limit)
        turn.expires = Math.min(data.expires, Date.now() + (data.limit === 20 ? 120000 : 30000))
        turn.deadline = performance.now() + turn.expires - Date.now()
        setRemaining(Math.ceil((turn.expires - Date.now()) / 1000))
        setView(data)
      } else if (['approve', 'follow'].includes(action) && data.state === 'observed') {
        if (!Number.isFinite(data.expires) || data.expires <= Date.now()) return end('expired')
        if (action === 'approve') {
          turn.expires = data.expires
          turn.deadline = performance.now() + data.expires - Date.now()
          setRemaining(Math.ceil((turn.expires - Date.now()) / 1000))
        } else if (data.expires !== turn.expires) return end('expired')
        setMessages(items => items.map((item, index) => index === items.length - 1 ? { ...item, answer: data.text } : item))
        setView(data)
      }
      else if (action === 'follow' && data.state === 'abstained' && view.state === 'observed' &&
          'index' in data && data.index === messages.length + 1) {
        setMessages(items => items.map((item, index) => index === items.length - 1 ? { ...item, answer: notices.abstained } : item))
        setView(view)
      }
      else if (data.state === 'denied' || data.state === 'abstained') end(data.state)
      else if (view.state === 'observed' && data.state === 'citation' && data.id === action) {
        setOpening(false)
        setView({ ...view, detail: data })
      } else end('unavailable')
    } catch { if (active.current === turn) end('unavailable') }
  }

  return <div className="okai-view wp15">
    <Breadcrumbs items={[{ label: 'OK AI Hub', href: '#/ok-ai' }, { label: 'Ask OKAI' }]}/>
    <div className="page-title"><div><h1>Ask OKAI</h1>
      <p>Ask about the recorded Deployment and its two snapshots · Local GPT-OSS 20B</p></div></div>
    <section className="panel okai-picker" aria-label="Investigation">
      <div className="okai-fixture-label"><SourceLabel kind="recorded">Recorded synthetic evidence</SourceLabel>
        <span>Read-only · No cluster access</span></div>
      <dl className="okai-context-card">{['Cluster', 'Namespace', 'Deployment'].map((name, i) =>
        <div key={name}><dt>{name}</dt><dd>{target[i]}</dd></div>)}</dl>
      {messages.length > 0 && <div ref={log} role="log" aria-label="Conversation">
        {messages.map((item, index) => <div key={index} className="wp15-exchange">
          <div className="wp15-question"><strong>You</strong><span>{item.question}</span></div>
          {item.answer && <div className="wp15-answer"><strong>OK AI</strong><span>{item.answer}</span></div>}
        </div>)}
      </div>}
      {(view.state === 'idle' || view.state in notices || (view.state === 'observed' && messages.length < limit)) &&
        <form onSubmit={event => { event.preventDefault(); void run(messages.length ? 'follow' : 'ask') }}>
          <label htmlFor="question">{messages.length ? 'Follow-up question' : 'Your question'}</label>
          <div className="wp15-compose">
            <input id="question" ref={input} value={draft} onChange={event => setDraft(event.target.value)} maxLength={500}
              autoComplete="off" spellCheck={false} placeholder={messages.length ? 'Ask about the same evidence…' : 'Ask about the recorded observations…'}/>
            <button type="submit" className="primary-button" disabled={!draft.trim() || opening}>{messages.length ? 'Send' : 'Ask OK AI'}</button>
          </div>
          <small>{messages.length ? 'Uses the same approved evidence. No additional read.' : 'Synthetic data only. Do not enter secrets. Each new lookup needs your approval.'}</small>
        </form>}
      {(view.state === 'pending' || view.state === 'observed') && <p className="wp15-time">
        {view.state === 'pending' ? 'Approval' : 'Evidence'} · {Math.floor(remaining / 60)}:{String(remaining % 60).padStart(2, '0')} left
        {' · '}{limit - messages.length} follow-ups left · Keep this tab visible</p>}
      {view.state in notices && <p role="status">{notices[view.state as keyof typeof notices]}</p>}
    </section>
    {view.state === 'asking' && <InvestigationProgress signals={false} startedAt={view.started} deadlineMs={85000}
      message="Waiting for a local tool proposal. The proposed lookup has not run." onCancel={() => end('cancelled')}/>}
    {view.state === 'reading' && <p role="status">Checking access and interpreting your question… <button className="secondary-button" onClick={() => end('cancelled')}>Cancel</button></p>}
    {view.state === 'pending' && <section className="panel" aria-label="Operator approval" aria-live="polite">
      <p className="eyebrow">Operator approval required</p><h2>Read evidence once?</h2>
      <p>OKAI will read the supporting and opposing observations for this Deployment. No new collection or changes.</p>
      <code>{view.action}() · {view.result}</code>
      <div className="wp15-actions"><button className="primary-button" onClick={() => void run('approve')}>Approve one read</button>
        <button className="secondary-button" onClick={() => void run('deny')}>Deny</button>
        <small>Approval expires at {new Date(view.expires).toLocaleTimeString()}.</small></div>
    </section>}
    {view.state === 'observed' && <section className="panel" aria-label="Verified answer">
      <div className="okai-summary-heading"><h2>Verified evidence</h2><span className="okai-status" data-tone="success">Verified history</span></div>

      <div className="wp15-refs">{[view.support, view.counter].map((ids, i) => <div key={i}>
        <h3>{i ? 'Counter-evidence' : 'Supporting evidence'}</h3>
        {ids.map(id => <button key={id} disabled={opening} className="secondary-button" onClick={() => void run(id)}>{id}</button>)}
      </div>)}</div>
      <div aria-live="polite">{opening ? 'Checking citation access…' : view.detail &&
        <dl className="okai-metadata">
          <div><dt>Citation</dt><dd>{view.detail.id}</dd></div>
          <div><dt>Source</dt><dd>{view.detail.source}</dd></div>
          <div><dt>Observation</dt><dd>{view.detail.type}</dd></div>
          <div><dt>Captured (UTC)</dt><dd><time dateTime={view.detail.captured}>{new Date(view.detail.captured).toISOString().replace('T', ' ').slice(0, 19)}</time></dd></div>
        </dl>}</div>
      <div className="okai-notice">Diagnosis abstained · Current health unknown · No continuous coverage</div>
      <div className="wp15-actions"><button className="secondary-button" onClick={() => end('idle')}>End conversation</button></div>
    </section>}
  </div>
}
