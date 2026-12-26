import { useEffect, useRef, type ReactNode, type RefObject } from 'react'
import './governedFixture.css'

// WP15 presentation only. Both clients keep their own authorization and transport.
export function Conversation({ messages }: { messages: readonly { question: string; answer?: ReactNode }[] }) {
  const log = useRef<HTMLDivElement>(null)
  const answered = Boolean(messages.at(-1)?.answer)
  useEffect(() => {
    if (log.current) log.current.scrollTop = log.current.scrollHeight
  }, [messages.length, answered])
  if (!messages.length) return null
  return <div ref={log} role="log" aria-label="Conversation">
    {messages.map((item, index) => <div key={index} className="wp15-exchange">
      <div className="wp15-question"><strong>You</strong><span>{item.question}</span></div>
      {item.answer && <div className="wp15-answer"><strong>OK AI</strong><span>{item.answer}</span></div>}
    </div>)}
  </div>
}

export function Composer({ input, follow, draft, change, send, disabled, action, placeholder, children }: {
  input: RefObject<HTMLInputElement | null>; follow: boolean; draft: string; change: (value: string) => void
  send: () => void; disabled: boolean; action: string; placeholder: string; children: ReactNode
}) {
  return <form onSubmit={event => { event.preventDefault(); send() }}>
    <label htmlFor="question">{follow ? 'Follow-up question' : 'Your question'}</label>
    <div className="wp15-compose">
      <input id="question" ref={input} value={draft} onChange={event => change(event.target.value)} maxLength={500}
        autoComplete="off" spellCheck={false} placeholder={placeholder}/>
      <button type="submit" className="primary-button" disabled={!draft.trim() || disabled}>{action}</button>
    </div>
    <small>{children}</small>
  </form>
}
