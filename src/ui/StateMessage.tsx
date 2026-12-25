import type { ReactNode } from 'react'
import './ui.css'

export type StateKind = 'loading' | 'empty' | 'unavailable' | 'denied' | 'stale'

// One look for the non-data states of Console views. Denied is an alert (the user cannot proceed); the others are
// polite status messages. The wording stays with each view: it reflects that view's server decision.
// A `title` turns the message into a page-level state (an empty list, an unavailable inventory) with its own heading.
export function StateMessage({ kind, title, children }: { kind: StateKind, title?: string, children: ReactNode }) {
  return <div className={`ui-state ui-state-${kind}${title ? ' ui-state-block' : ''}`} role={kind === 'denied' ? 'alert' : 'status'}>
    <span className="ui-state-mark" aria-hidden="true">{kind === 'loading' ? '…' : kind === 'denied' ? '✕' : kind === 'stale' ? '◷' : kind === 'unavailable' ? '!' : '∅'}</span>
    <div className="ui-state-body">{title && <h2 className="ui-state-title">{title}</h2>}<p>{children}</p></div>
  </div>
}
