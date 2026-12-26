import { useCallback, useEffect, useRef, useState } from 'react'
import { csrfToken } from '../auth/authClient'
import { recordInvestigation, useInvestigationOwner } from './aiHub/history'
import { ConversationWorkspace, type WorkspaceEnd, type WorkspaceMessage } from './workspace/ConversationWorkspace'

type Answer = Required<WorkspaceMessage>
type Observation = { text: string; qualification: string; citations: string[] }
type Proposal = {
  id: string; decision: string; expires: number; provider: string; model: string; endpoint: string
  target?: { cluster: string; namespace: string; workload: { name: string } }
  evidenceMode: 'sample' | 'observed' | 'general'
}
const root = '/api/console/v0/investigations'
export default function ObservedAsk({ endSession }: { endSession: () => void }) {
  const owner = useInvestigationOwner()
  return owner ? <Chat key={owner} owner={owner} endSession={endSession}/> : <p role="status">Sign in to ask OKAI.</p>
}

function Chat({ owner, endSession }: { owner: string; endSession: () => void }) {
  const started = useRef(0)
  const deadline = useRef(0)
  const input = useRef<HTMLTextAreaElement>(null)
  const [proposal, setProposal] = useState<Proposal>()
  const [messages, setMessages] = useState<Answer[]>([])
  const [observation, setObservation] = useState<Observation>()
  const [question, setQuestion] = useState('')
  const [notice, setNotice] = useState('')
  const [source, setSource] = useState('')
  const [busy, setBusy] = useState(false)
  // Presentation only: how the last reset ended, whether the pending request is a source check, and the displayed access end.
  const [ending, setEnding] = useState<WorkspaceEnd>('closed')
  const [checkingSource, setCheckingSource] = useState(false)
  const [endsAt, setEndsAt] = useState(0)
  const generation = useRef(0)
  const active = useRef<AbortController | null>(null)
  const reset = useCallback((message: string, end: WorkspaceEnd = 'closed') => {
    generation.current++
    setEnding(end)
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
  const open = useCallback(async (general = false) => {
    reset('Verifying access and scope…')
    const seq = generation.current
    const controller = new AbortController()
    active.current = controller
    setBusy(true)
    try {
      const list = await request('/scenarios', controller.signal)
      if (seq !== generation.current) return
      const scenario = list.scenarios[0]
      const scenarioId = general ? scenario.guidanceId : scenario.id
      if (!scenarioId) throw new Error()
      const next: Proposal = await request('', controller.signal, { scenarioId })
      if (seq !== generation.current) return
      const mode = general ? 'general' : next.provider === 'ollama' ? 'observed' : 'sample'
      if (!Number.isFinite(next.expires) || next.evidenceMode !== mode ||
          (general ? next.target !== undefined : !next.target)) throw new Error()
      started.current = performance.now()
      const duration = Math.min(next.expires - Date.now(), general ? 600_000 : 60_000)
      deadline.current = started.current + duration
      setEndsAt(Math.min(next.expires, Date.now() + duration))
      setProposal(next); setQuestion(''); setNotice(''); setBusy(false)
    } catch { if (seq === generation.current) reset('Investigation unavailable. Verify access, provider and observation freshness.', 'unavailable') }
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
    const expire = () => reset('Access expired or changed. Start a new investigation.', 'expired')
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

  const general = proposal?.evidenceMode === 'general'
  const hosted = proposal?.provider !== 'ollama'

  async function send(citation = false) {
    if (general && citation) return
    if (!proposal || busy || Date.now() >= proposal.expires || performance.now() >= deadline.current) return
    if (!citation && !question.trim()) return
    const seq = generation.current
    const controller = new AbortController()
    active.current = controller
    setBusy(true); setCheckingSource(citation); setNotice(citation ? 'Verifying source…' : 'Waiting for the model…')
    try {
      const data = await request('/' + proposal.id + (citation ? '/evidence/replicas' : '/turn'), controller.signal,
        citation ? undefined : { question: question.replace(/\s+/g, ' ').trim(), ...(!messages.length && { decision: proposal.decision }),
          ...(proposal.provider !== 'ollama' && { consent: true }) })
      if (seq !== generation.current) return
      if (Date.now() >= proposal.expires || performance.now() >= deadline.current || data.expires !== proposal.expires) {
        return reset('Investigation expired.', 'expired')
      }
      if (citation) setSource(JSON.stringify(data, null, 2))
      else {
        if (data.id !== proposal.id || data.messages.length !== messages.length + 1) throw new Error()
        if (general && (data.observation || data.target || data.messages.some((m: Answer) => m.kind === 'interpretation'))) throw new Error()
        if (!general && !messages.length) recordInvestigation(owner, {
          workload: 'Deployment', namespace: proposal.evidenceMode === 'sample' ? 'Synthetic' : 'Observed',
          scenarioTitle: 'Ask OKAI', startedAt: new Date(Date.now() - (performance.now() - started.current)).toISOString(),
          durationMs: performance.now() - started.current, state: data.observation || data.messages[0]?.kind === 'guidance' ? 'completed' : 'abstained',
        })
        setObservation(data.observation); setSource(''); setMessages(data.messages); setQuestion('')
      }
      setBusy(false); setNotice('')
    } catch { if (seq === generation.current) reset('Access, evidence or model unavailable. No answer was accepted.', 'unavailable') }
  }
  return <ConversationWorkspace
    phase={proposal ? (busy ? 'waiting' : 'ready') : busy ? 'starting' : ending}
    target={proposal?.target} provider={proposal} evidenceMode={proposal?.evidenceMode}
    messages={messages} observation={observation} expires={proposal ? endsAt : undefined} followUpsLeft={20 - messages.length}
    disclosure={proposal && (hosted
      ? 'Each send shares topic, intent, language and style labels from this and recent questions' +
        (general ? ' only.' : ', plus synthetic comparisons.') + ' Your wording and cluster data stay private.'
      : (general ? 'Each send shares this question and recent general turns' : 'Each send shares your question, recent turns and snapshot comparisons') +
        ' with the private model. Do not enter secrets.')}
    draft={question} inputRef={input} source={source || undefined} sourcePending={busy && checkingSource}
    notice={proposal ? undefined : notice}
    onDraftChange={setQuestion} onSend={() => void send()} onCancel={() => reset('Investigation closed.')}
    onClose={() => reset('Investigation closed.')} onToggleSource={() => source ? setSource('') : void send(true)}
    onRestart={() => void open()} onGeneral={() => void open(true)}/>
}
