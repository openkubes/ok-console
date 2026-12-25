import { useCallback, useEffect, useRef, useState } from 'react'
import { csrfToken } from '../auth/authClient'
import { Composer, Conversation } from './aiHub/Conversation'
import { recordInvestigation, useInvestigationOwner } from './aiHub/history'
import { Breadcrumbs, SourceLabel } from './aiHub/labels'
import './askOkai.css'
import './aiHub/aiHub.css'

type Answer = { question: string; text: string; kind: 'interpretation' | 'abstention' }
type Observation = { text: string; qualification: string; citations: string[] }
type Proposal = {
  id: string; decision: string; expires: number; provider: string; model: string; endpoint: string
  target: { cluster: string; namespace: string; workload: { name: string } }
  evidenceMode: 'sample' | 'observed'
}
const root = '/api/console/v0/investigations'
export default function ObservedAsk({ endSession }: { endSession: () => void }) {
  const owner = useInvestigationOwner()
  return owner ? <Chat key={owner} owner={owner} endSession={endSession}/> : <p role="status">Sign in to ask OKAI.</p>
}

function Chat({ owner, endSession }: { owner: string; endSession: () => void }) {
  const started = useRef(0)
  const deadline = useRef(0)
  const input = useRef<HTMLInputElement>(null)
  const [proposal, setProposal] = useState<Proposal>()
  const [messages, setMessages] = useState<Answer[]>([])
  const [observation, setObservation] = useState<Observation>()
  const [question, setQuestion] = useState('')
  const [notice, setNotice] = useState('')
  const [source, setSource] = useState('')
  const [busy, setBusy] = useState(false)
  const generation = useRef(0)
  const active = useRef<AbortController | null>(null)
  const reset = useCallback((message: string) => {
    generation.current++
    active.current?.abort()
    setMessages([]); setObservation(undefined); setProposal(undefined); setSource(''); setQuestion(''); setNotice(message); setBusy(false)
  }, [])
  const request = useCallback(async (suffix: string, signal: AbortSignal, body?: object) => {
    if (!owner || owner !== csrfToken(document.cookie) || document.hidden) throw new Error()
    const result = await fetch(root + suffix, { signal, redirect: 'error', cache: 'no-store',
      ...(body && { method: 'POST', headers: { 'X-CSRF-Token': owner, 'Content-Type': 'application/json' }, body: JSON.stringify(body) }) })
    if (!signal.aborted && result.status === 401 && owner === csrfToken(document.cookie)) endSession()
    if (!result.ok) throw new Error()
    const { data } = await result.json()
    if (signal.aborted || owner !== csrfToken(document.cookie) || document.hidden || Date.now() >= data.expires) throw new Error()
    return data
  }, [owner, endSession])
  const open = useCallback(async () => {
    reset('Verifying access and scope…')
    const seq = generation.current
    const controller = new AbortController()
    active.current = controller
    setBusy(true)
    try {
      const list = await request('/scenarios', controller.signal)
      const next: Proposal = await request('', controller.signal, { scenarioId: list.scenarios[0].id })
      if (seq !== generation.current) return
      if (!Number.isFinite(next.expires) || !['observed', 'sample'].includes(next.evidenceMode)
        || (next.provider === 'ollama') !== (next.evidenceMode === 'observed')) throw new Error()
      started.current = performance.now()
      deadline.current = started.current + Math.min(next.expires - Date.now(), 60000)
      setProposal(next); setQuestion(''); setNotice(''); setBusy(false)
    } catch { if (seq === generation.current) reset('Investigation unavailable. Verify access, provider and observation freshness.') }
  }, [request, reset])
  useEffect(() => {
    void open()
    const hide = () => { if (document.hidden) reset('Investigation closed while hidden.') }
    const leave = () => reset('Investigation closed.')
    window.addEventListener('pagehide', leave)
    document.addEventListener('visibilitychange', hide)
    return () => {
      leave()
      window.removeEventListener('pagehide', leave)
      document.removeEventListener('visibilitychange', hide)
    }
  }, [open, reset])
  useEffect(() => {
    if (!proposal) return
    const poll = new AbortController()
    let checking = false
    const expire = () => reset('Access expired or changed. Start a new investigation.')
    const expiry = window.setTimeout(expire, Math.max(0, Math.min(proposal.expires - Date.now(), deadline.current - performance.now())))
    const timer = window.setInterval(async () => {
      if (Date.now() >= proposal.expires || performance.now() >= deadline.current || owner !== csrfToken(document.cookie)) return expire()
      if (checking) return
      checking = true
      try { await request('/' + proposal.id, poll.signal) }
      catch { if (!poll.signal.aborted) expire() }
      finally { checking = false }
    }, 3000)
    return () => { poll.abort(); clearInterval(timer); clearTimeout(expiry) }
  }, [proposal, request, reset, owner])

  useEffect(() => {
    if (!busy && messages.length) input.current?.focus({ preventScroll: true })
  }, [busy, messages.length])

  async function send(citation = false) {
    if (!proposal || busy || Date.now() >= proposal.expires || performance.now() >= deadline.current) return
    if (!citation && !question.trim()) return
    const seq = generation.current
    const controller = new AbortController()
    active.current = controller
    setBusy(true); setNotice(citation ? 'Verifying source…' : 'Waiting for the model…')
    try {
      const data = await request('/' + proposal.id + (citation ? '/evidence/replicas' : '/turn'), controller.signal,
        citation ? undefined : { question, ...(!messages.length && { decision: proposal.decision }),
          ...(proposal.provider !== 'ollama' && { consent: true }) })
      if (seq !== generation.current) return
      if (Date.now() >= proposal.expires || performance.now() >= deadline.current || data.expires !== proposal.expires) {
        return reset('Investigation expired.')
      }
      if (citation) setSource(JSON.stringify(data, null, 2))
      else {
        if (data.id !== proposal.id || data.messages.length !== messages.length + 1) throw new Error()
        if (!messages.length) recordInvestigation(owner, {
          workload: 'Deployment', namespace: proposal.evidenceMode === 'sample' ? 'Synthetic' : 'Observed',
          scenarioTitle: 'Ask OKAI', startedAt: new Date(Date.now() - (performance.now() - started.current)).toISOString(),
          durationMs: performance.now() - started.current, state: data.observation ? 'completed' : 'abstained',
        })
        setObservation(data.observation); setSource(''); setMessages(data.messages); setQuestion('')
      }
      setBusy(false); setNotice('')
    } catch { if (seq === generation.current) reset('Access, evidence or model unavailable. No answer was accepted.') }
  }
  const follow = messages.length > 0
  const sample = proposal?.evidenceMode === 'sample'
  return <div className="okai-view wp15">
    <Breadcrumbs items={[{ label: 'OK AI Hub', href: '#/ok-ai' }, { label: 'Ask OKAI' }]}/>
    <div className="page-title"><div><h1>Ask OKAI</h1></div></div>
    <section className="panel okai-picker" aria-label="Investigation">
      {proposal && <>
        <div className="okai-fixture-label">
          <SourceLabel kind="backend">{sample ? 'Synthetic example' : 'Read-only observation'}</SourceLabel>
          <span>{proposal.provider} · {proposal.model} · {proposal.endpoint}</span>
        </div>
        <dl className="okai-context-card">
          <div><dt>Cluster</dt><dd>{proposal.target.cluster}</dd></div>
          <div><dt>Namespace</dt><dd>{proposal.target.namespace}</dd></div>
          <div><dt>Deployment</dt><dd>{proposal.target.workload.name}</dd></div>
        </dl>
        {observation && <section aria-label="Snapshot evidence">
          <div className="wp15-actions">
            <strong>{observation.text}</strong>
            {observation.citations.includes('replicas') && <button type="button" className="secondary-button" disabled={busy}
              onClick={() => source ? setSource('') : void send(true)}>{source ? 'Hide source' : 'View source'}</button>}
          </div>
          <small>{observation.qualification}</small>
        </section>}
        {source && <pre style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{source}</pre>}
        <Conversation messages={messages.map(message => ({ question: message.question, answer: <>
          <small>{message.kind === 'interpretation' ? 'Model interpretation · unverified' : 'Insufficient evidence'}</small>
          <br/>{message.text}
        </> }))}/>
        {messages.length < 20 && <Composer input={input} draft={question} change={setQuestion} follow={follow}
          disabled={busy} send={() => void send()} action={(follow ? 'Send to ' : 'Approve and ask ') + proposal.provider}
          placeholder={follow ? 'Ask about the same evidence…' : 'Ask about this Deployment…'}>
          {sample ? 'Each send shares topic, intent, language and style labels from this and recent questions, plus synthetic comparisons. Your wording and cluster data stay private.'
            : 'Each send shares your question, recent turns and snapshot comparisons with the private model. Do not enter secrets.'}
        </Composer>}
        <div className="wp15-actions">
          <button type="button" className="secondary-button" onClick={() => reset('Investigation closed.')}>{busy ? 'Cancel' : follow ? 'Close' : 'Deny'}</button>
          <small>Keep this tab visible. Access expires at {new Date(proposal.expires).toLocaleTimeString()}.</small>
        </div>
      </>}
      <p role="status">{notice}</p>
      {!proposal && !busy && <button className="primary-button" onClick={() => void open()}>Start new investigation</button>}
    </section>
  </div>
}
