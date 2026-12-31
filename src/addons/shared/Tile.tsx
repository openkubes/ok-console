import type { ReactNode } from 'react'
import './shared.css'

export type Tone = 'ready' | 'pending' | 'failed' | 'unknown'
const MARK: Record<Tone, string> = { ready: '✓', pending: '!', failed: '✕', unknown: '–' }

/** A stat tile: a label, one figure and a status word with a mark, so state never relies on colour alone. */
export function Tile({ label, value, tone, verdict, title, children }: { label: string, value: string, tone: Tone, verdict: string, title?: string, children?: ReactNode }) {
  return <article className={`addon-tile addon-tone-${tone}`} aria-label={label}>
    <header><h3>{label}</h3><span className={`status status-${tone}`}><span aria-hidden="true">{MARK[tone]}</span> {verdict}</span></header>
    <strong className="addon-figure" title={title}>{value}</strong>
    {children && <p>{children}</p>}
  </article>
}
