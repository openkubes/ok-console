import { useEffect, useState } from 'react'
import { SourceLabel } from './labels'
import { SIGNALS } from './signals'

const clock = (ms: number) => {
  const seconds = Math.max(0, Math.floor(ms / 1000))
  return `${String(Math.floor(seconds / 60)).padStart(2, '0')}:${String(seconds % 60).padStart(2, '0')}`
}

// Progress for a running investigation. The diagnostics contract reports no per-signal activity, so the panel
// shows the authorized signal scope and the bounded run, never provider reasoning.
export function InvestigationProgress({ workload, startedAt, deadlineMs, message, signals, coverageOnly = false, onCancel }: {
  workload?: string; startedAt: number; deadlineMs: number; message: string; signals: boolean; coverageOnly?: boolean; onCancel?: () => void
}) {
  const [now, setNow] = useState(() => performance.now())
  useEffect(() => {
    const timer = window.setInterval(() => setNow(performance.now()), 250)
    return () => window.clearInterval(timer)
  }, [])
  return <section className="okai-run" aria-label="Investigation progress">
    <header>
      <div>
        <p className="eyebrow">Investigating</p>
        <h2>{workload ?? 'Selected scenario'}</h2>
      </div>
      {onCancel && <button type="button" className="secondary-button okai-cancel" onClick={onCancel}>Cancel</button>}
    </header>
    <p className="okai-progress" role="status">{message}</p>
    {signals && <div className="okai-run-scope">
      {coverageOnly
        ? <><div className="okai-run-scope-head"><strong>Historical window</strong></div>
          <p>Only observation coverage is checked for this window. No current resource is read.</p></>
        : <><div className="okai-run-scope-head"><strong>Signal kinds</strong></div>
          <ul>{SIGNALS.map(({ type, label }) => <li key={type}><span aria-hidden="true" className="okai-run-dot"/>{label}</li>)}</ul>
          <p>Kinds the diagnostics contract can read. The result lists the observations actually collected for this target.</p></>}
      <p>Per-signal progress is not reported by the current diagnostics contract. <SourceLabel kind="future"/></p>
    </div>}
    <dl className="okai-metadata">
      <div><dt>Elapsed / deadline</dt><dd><span className="okai-mono">{clock(now - startedAt)} / {clock(deadlineMs)}</span></dd></div>
      <div><dt>Writes</dt><dd>0 · read-only enforced</dd></div>
      <div><dt>On cancel</dt><dd>Request stopped · late result discarded</dd></div>
    </dl>
  </section>
}
