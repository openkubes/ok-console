import { useCallback, useEffect, useRef, useState } from 'react'
import { csrfToken } from '../auth/authClient'
import { PageHeader } from '../ui/PageHeader'

type Answer = { question: string; text: string; qualification?: string; citations: string[] }
type Proposal = {
  id: string; decision: string; expires: number; provider: string; model: string; endpoint: string
  target: { cluster: string; namespace: string; workload: { name: string } }
  questions?: string[]
}
const root = '/api/console/v0/investigations'
export default function ObservedAsk({ endSession }: { endSession: () => void }) {
  const [owner] = useState(() => csrfToken(document.cookie))
  const [proposal, setProposal] = useState<Proposal>()
  const [messages, setMessages] = useState<Answer[]>([])
  const [question, setQuestion] = useState('')
  const [notice, setNotice] = useState('')
  const [source, setSource] = useState('')
  const [busy, setBusy] = useState(false)
  const generation = useRef(0)
  const active = useRef<AbortController | null>(null)
  const reset = useCallback((message: string) => {
    generation.current++
    active.current?.abort()
    setMessages([]); setProposal(undefined); setSource(''); setQuestion(''); setNotice(message); setBusy(false)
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
      setProposal(next); setQuestion(next.questions?.[0] ?? ''); setNotice(''); setBusy(false)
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
    const deadline = window.setTimeout(expire, Math.max(0, proposal.expires - Date.now()))
    const timer = window.setInterval(async () => {
      if (Date.now() >= proposal.expires || owner !== csrfToken(document.cookie)) return expire()
      if (checking) return
      checking = true
      try { await request('/' + proposal.id, poll.signal) }
      catch { if (!poll.signal.aborted) expire() }
      finally { checking = false }
    }, 3000)
    return () => { poll.abort(); clearInterval(timer); clearTimeout(deadline) }
  }, [proposal, request, reset, owner])

  async function send(citation = false) {
    if (!proposal || busy || Date.now() >= proposal.expires) return
    const seq = generation.current
    const controller = new AbortController()
    active.current = controller
    setBusy(true); setNotice(citation ? 'Verifying source…' : 'Waiting for the model…')
    try {
      const data = await request('/' + proposal.id + (citation ? '/evidence/replicas' : '/turn'), controller.signal,
        citation ? undefined : { question, ...(!messages.length && { decision: proposal.decision }),
          ...(proposal.provider !== 'ollama' && { consent: true }) })
      if (seq !== generation.current || Date.now() >= proposal.expires) return
      if (citation) setSource(JSON.stringify(data, null, 2))
      else { setMessages(data.messages); setQuestion(proposal.questions?.[0] ?? '') }
      setBusy(false); setNotice('')
    } catch { if (seq === generation.current) reset('Access, evidence or model unavailable. No answer was accepted.') }
  }
  return <>
    <PageHeader eyebrow="OK AI" title="Ask OKAI" description="Read-only Deployment investigation"/>
    <section className="panel settings-panel">
      {proposal && <>
        <h2>{proposal.target.cluster} / {proposal.target.namespace} / Deployment / {proposal.target.workload.name}</h2>
        <p>{proposal.provider} · {proposal.model} · {proposal.endpoint}</p>
        <p>{proposal.questions ? 'Synthetic test only. Only a fixed sample question and example counts are sent.'
          : 'Approval shares your question, replica counts and observation time with this model. Do not enter secrets.'}</p>
        <div aria-live="polite">{messages.map((message, index) => <div key={index}>
          <strong>{message.question}</strong><p>{message.text}</p><small>{message.qualification}</small>
          {message.citations.includes('replicas') && <button className="secondary-button" disabled={busy} onClick={() => void send(true)}>View source</button>}
        </div>)}</div>
        {source && <pre style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{source}</pre>}
        <form className="settings-form" onSubmit={event => { event.preventDefault(); void send() }}>
          <label>{messages.length ? 'Follow-up question' : 'Question'}
            {proposal.questions ? <select disabled={busy} value={question} onChange={event => setQuestion(event.target.value)}>
              {proposal.questions.map(item => <option key={item}>{item}</option>)}</select>
              : <input required autoComplete="off" disabled={busy} maxLength={500} value={question} onChange={event => setQuestion(event.target.value)}/>}
          </label>
          <div className="settings-actions">
            <button type="submit" className="primary-button" disabled={busy || !question.trim()}>{messages.length ? 'Send to ' + proposal.provider : 'Approve and ask ' + proposal.provider}</button>
            <button type="button" className="secondary-button" onClick={() => reset('Investigation closed.')}>{busy ? 'Cancel' : messages.length ? 'Close' : 'Deny'}</button>
          </div>
        </form>
      </>}
      <p role="status">{notice}</p>
      {!proposal && !busy && <button className="primary-button" onClick={() => void open()}>Start new investigation</button>}
    </section>
  </>
}
