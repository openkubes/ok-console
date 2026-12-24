import type { ReactNode } from 'react'
import './ui.css'

export type StateKind = 'loading' | 'empty' | 'unavailable' | 'denied' | 'stale'

// One look for the non-data states of Console views. Denied is an alert (the user cannot proceed); the others are
// polite status messages. The wording stays with each view: it reflects that view's server decision.
export function StateMessage({ kind, children }: { kind: StateKind, children: ReactNode }) {
  return <p className={`ui-state ui-state-${kind}`} role={kind === 'denied' ? 'alert' : 'status'}>
    <span className="ui-state-mark" aria-hidden="true">{kind === 'loading' ? '…' : kind === 'denied' ? '✕' : kind === 'stale' ? '◷' : kind === 'unavailable' ? '!' : '∅'}</span>
    <span>{children}</span>
  </p>
}
