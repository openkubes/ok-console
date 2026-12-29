import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { csrfToken } from '../../auth/authClient'
import type { PlatformSnapshot } from '../../domain/contracts'
import { Drawer } from '../../ui/Drawer'
import { StateMessage } from '../../ui/StateMessage'
import { useResourceInventory } from '../resourceExplorer/useResourceInventory'
import type { Target } from './useTargets'

// App Catalog M2 (Preview): preflight with a safe preview, confirmed install, upgrade with diff, controlled uninstall,
// status, history and explicit re-check (docs/architecture/app-catalog-m2.md). Values come from Git only; there is no
// values input. Every target action runs with the user's own Developer access; Kubernetes stays the authority.

const API = '/api/console/v0/catalog/deployments'
type Identity = { group: string, kind: string, namespace: string, name: string }
type FieldChange = { path: string, before?: unknown, after?: unknown }
type PreviewObject = { identity: Identity, apiVersion: string, change: 'create' | 'change' | 'delete' | 'unchanged', fields: FieldChange[] }
export type Preview = { planId: string, expiresAt: string, action: 'install' | 'upgrade' | 'uninstall', release: string, namespace: string, clusterId: string,
  commit: string | null, tree: string | null, chartDigest: string | null, chart: { name: string, version: string } | null, environment: string | null,
  values: { path: string, digest: string }[], confirmedChartDigest: string | null, objectSetDigest: string | null, revision: number | null,
  kubernetesVersion: string | null, removedTestHooks: number, preview: PreviewObject[] }
export type DeploymentRecord = { id: string, clusterId: string, namespace: string, release: string, sourceId: string, app: string, environment: string | null,
  commit: string | null, tree: string | null, chartDigest: string | null, values: { path: string, digest: string }[], confirmedChartDigest: string | null,
  objectSetDigest: string | null, revision: number | null, objects: { identity: Identity, uid: string }[], state: string, changedAt: string }
type HistoryEvent = { operationId: string, type: string, action: string, actor: string, commit: string | null, environment: string | null, ref: string | null,
  outcome: string | null, code: string | null, revisionBefore: number | null, revisionAfter: number | null, observedStatus: string | null,
  remaining: Identity[], requestedSeconds: number | null, actualSeconds: number | null, at: string }
type Result = { deploymentId: string, state: string, outcome?: string, code?: string | null, revision?: number | null, remaining?: Identity[], match?: string | null, reason?: string | null }
export type Failure = { status: number, code: string, message: string, details?: string[] }

class LifecycleFailure extends Error { constructor(readonly failure: Failure) { super(failure.message) } }
async function call<T>(path: string, init: RequestInit = {}, onSessionEnded?: () => void): Promise<T> {
  const write = init.method === 'POST'
  const response = await fetch(`${API}${path}`, { ...init, credentials: 'same-origin', headers: { Accept: 'application/json',
    ...(init.body ? { 'Content-Type': 'application/json' } : {}), ...(write ? { 'X-CSRF-Token': csrfToken(document.cookie) ?? '' } : {}) } })
  const payload = await response.json().catch(() => null)
  if (response.status === 401) onSessionEnded?.()
  if (!response.ok) throw new LifecycleFailure({ status: response.status, code: payload?.error?.code ?? 'UNAVAILABLE',
    message: payload?.error?.message ?? 'The request could not be completed.', details: Array.isArray(payload?.error?.details) ? payload.error.details : undefined })
  return payload.data as T
}
const post = <T,>(path: string, body: unknown, onSessionEnded: () => void) => call<T>(path, { method: 'POST', body: JSON.stringify(body) }, onSessionEnded)
const short = (value: string | null | undefined, length = 12) => value ? value.replace(/^sha256:/, '').slice(0, length) : '—'
const label = (identity: Identity) => `${identity.kind}/${identity.name}`
const show = (value: unknown) => value === undefined ? '—' : typeof value === 'string' ? value : JSON.stringify(value)
const STATE_LABEL: Record<string, string> = { NeedsAttention: 'Needs attention', Installing: 'Installing…', Upgrading: 'Upgrading…', Uninstalling: 'Uninstalling…' }
// Refusals that come from the deployment's current state (#374): the shown record is out of date, so it is read again.
const STATE_CODES = new Set(['CATALOG_OPERATION_IN_PROGRESS', 'CATALOG_RECHECK_REQUIRED', 'CATALOG_RELEASE_UNINSTALLED', 'CATALOG_RELEASE_FAILED'])

function FailureView({ failure }: { failure: Failure }) {
  return <StateMessage kind={failure.status === 403 ? 'denied' : failure.status === 409 ? 'stale' : 'unavailable'} title={failure.code.replaceAll('_', ' ').toLowerCase()}>
    {failure.message}{failure.details?.length ? <ul className="catalog-problems">{failure.details.map(item => <li key={item}>{item}</li>)}</ul> : null}
  </StateMessage>
}

/** The safe preview: what is pinned and confirmed, and per object what changes. */
export function PreviewView({ preview }: { preview: Preview }) {
  const counts = preview.preview.reduce<Record<string, number>>((sum, item) => ({ ...sum, [item.change]: (sum[item.change] ?? 0) + 1 }), {})
  return <section className="catalog-preview" aria-label="Preview">
    <dl className="catalog-facts">
      <div><dt>Release</dt><dd>{preview.release} in {preview.namespace}{preview.revision ? ` (revision ${preview.revision})` : ''}</dd></div>
      {preview.commit && <div><dt>Commit</dt><dd><code>{preview.commit}</code></dd></div>}
      {preview.tree && <div><dt>App tree</dt><dd><code>{preview.tree}</code></dd></div>}
      {preview.chart && <div><dt>Chart</dt><dd>{preview.chart.name} {preview.chart.version} · <code className="catalog-digest">{preview.chartDigest}</code></dd></div>}
      {preview.environment && <div><dt>Environment</dt><dd>{preview.environment}</dd></div>}
      {preview.values.length > 0 && <div><dt>Values (Git)</dt><dd><ul className="catalog-values">{preview.values.map(value => <li key={value.path}><code>{value.path}</code> <code className="catalog-digest">{short(value.digest, 16)}</code></li>)}</ul></dd></div>}
      {preview.confirmedChartDigest && <div><dt>Confirmed chart</dt><dd><code className="catalog-digest">{preview.confirmedChartDigest}</code></dd></div>}
      {preview.objectSetDigest && <div><dt>Object set</dt><dd><code className="catalog-digest">{preview.objectSetDigest}</code></dd></div>}
      {preview.kubernetesVersion && <div><dt>Kubernetes</dt><dd>{preview.kubernetesVersion}</dd></div>}
    </dl>
    <p className="catalog-git-note" role="note">{Object.entries(counts).map(([change, count]) => `${count} ${change}`).join(' · ')}
      {preview.removedTestHooks ? ` · ${preview.removedTestHooks} test hook(s) removed, never run` : ''}. Values come from Git only.</p>
    {preview.preview.map(item => <details key={`${item.identity.kind}/${item.identity.name}`} className={`catalog-file catalog-change-${item.change}`} open={item.change === 'change'}>
      <summary><span><strong>{item.change}</strong> <code>{label(item.identity)}</code></span><span className="catalog-roles">{item.apiVersion}</span></summary>
      {item.fields.length > 0 && <table className="catalog-diff"><thead><tr><th scope="col">Field</th>{item.change !== 'create' && <th scope="col">Before</th>}<th scope="col">After</th></tr></thead>
        <tbody>{item.fields.map(field => <tr key={field.path}><td><code>{field.path}</code></td>{item.change !== 'create' && <td><code>{show(field.before)}</code></td>}<td><code>{show(field.after)}</code></td></tr>)}</tbody></table>}
    </details>)}
  </section>
}

/** Confirmation of a preview: install directly, upgrade and uninstall with the typed release name. */
function Confirm({ preview, onDone, onRefused, onSessionEnded }: { preview: Preview, onDone: (result: Result) => void, onRefused?: (failure: Failure) => boolean,
  onSessionEnded: () => void }) {
  const [typed, setTyped] = useState('')
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState<Failure | null>(null)
  const needsName = preview.action !== 'install'
  const verb = preview.action === 'install' ? 'Install' : preview.action === 'upgrade' ? 'Upgrade' : 'Uninstall'
  const confirm = () => {
    setBusy(true)
    setFailure(null)
    post<Result>('/confirm', { planId: preview.planId, ...(needsName ? { typedName: typed } : {}) }, onSessionEnded)
      .then(onDone, (error: LifecycleFailure) => { if (!onRefused?.(error.failure)) setFailure(error.failure) }).finally(() => setBusy(false))
  }
  return <div className="catalog-confirm">
    {needsName && <label>Type <code>{preview.release}</code> to confirm<input value={typed} onChange={event => setTyped(event.target.value)} autoComplete="off" spellCheck={false}/></label>}
    <p className="addon-muted">Confirms exactly this preview (single use, valid until {new Date(preview.expiresAt).toLocaleTimeString()}). It runs with your own access and can take a few minutes.</p>
    <button type="button" className="primary-button" disabled={busy || (needsName && typed !== preview.release)} onClick={confirm}>{busy ? `${verb} running…` : `${verb} ${preview.release}`}</button>
    {failure && <FailureView failure={failure}/>}
  </div>
}

function ResultView({ result }: { result: Result }) {
  const ok = result.state === 'Deployed' || result.state === 'Uninstalled'
  return <StateMessage kind={ok ? 'empty' : 'stale'} title={STATE_LABEL[result.state] ?? result.state}>
    {result.outcome === 'failed_restored' ? `The operation failed; Helm restored the previous content as revision ${result.revision}.`
      : result.outcome === 'succeeded' ? `Done${result.revision ? ` (revision ${result.revision})` : ''}.`
        : result.outcome ? `Outcome: ${result.outcome.replaceAll('_', ' ')}${result.code ? ` (${result.code})` : ''}.` : ''}
    {result.remaining?.length ? <> Still present: {result.remaining.map(label).join(', ')}.</> : null}
    {result.state === 'NeedsAttention' ? ' Resolve it with your own tools, then re-check.' : ''}
  </StateMessage>
}

/** In the app drawer: preview and confirm an install into one of your own namespaces. */
export function DeployPanel({ sourceId, app, refName, environments, targets, fixedNamespace = null, onSessionEnded, onDeployed }: { sourceId: string, app: string,
  refName: string, environments: string[], targets: Target[], fixedNamespace?: string | null, onSessionEnded: () => void, onDeployed: () => void }) {
  // An app with a fixed namespace offers only that namespace, and only where you have access to it (the server checks both).
  const namespacesOf = (id: string) => {
    const own = targets.find(item => item.clusterId === id)?.namespaces ?? []
    return fixedNamespace ? own.filter(item => item === fixedNamespace) : own
  }
  const [clusterId, setClusterId] = useState(() => (fixedNamespace ? targets.find(item => item.namespaces.includes(fixedNamespace)) : null)?.clusterId ?? targets[0]?.clusterId ?? '')
  const namespaces = namespacesOf(clusterId)
  const [namespace, setNamespace] = useState(namespaces[0] ?? '')
  const [environment, setEnvironment] = useState(environments[0] ?? '')
  const [preview, setPreview] = useState<Preview | null>(null)
  const [result, setResult] = useState<Result | null>(null)
  const [failure, setFailure] = useState<Failure | null>(null)
  const [busy, setBusy] = useState(false)
  const request = useRef(0)
  if (!targets.length) return <p className="catalog-git-note" role="note">To deploy, you need your own Developer assignment on a cluster. The catalog stays read-only.</p>
  // A preview belongs to the target it was requested for: the selectors are locked while it is checked, a selection
  // change discards it, and a late answer for an earlier selection is dropped (the server binds the plan anyway).
  const select = (next: { clusterId?: string, namespace?: string, environment?: string }) => {
    request.current += 1
    if (next.clusterId !== undefined) { setClusterId(next.clusterId); setNamespace(namespacesOf(next.clusterId)[0] ?? '') }
    if (next.namespace !== undefined) setNamespace(next.namespace)
    if (next.environment !== undefined) setEnvironment(next.environment)
    setPreview(null); setResult(null); setFailure(null); setBusy(false)
  }
  const run = () => {
    const current = ++request.current
    setBusy(true); setFailure(null); setPreview(null); setResult(null)
    post<Preview>('/preflight', { action: 'install', clusterId, namespace, sourceId, app, ref: refName, ...(environment ? { environment } : {}) }, onSessionEnded)
      .then(next => { if (current === request.current) setPreview(next) }, (error: LifecycleFailure) => { if (current === request.current) setFailure(error.failure) })
      .finally(() => { if (current === request.current) setBusy(false) })
  }
  const shown = preview && preview.clusterId === clusterId && preview.namespace === namespace ? preview : null
  return <section className="catalog-deploy" aria-label="Deploy">
    <h3>Deploy <span className="catalog-badge">Preview</span></h3>
    <div className="catalog-toolbar">
      <label>Cluster<select value={clusterId} disabled={busy} onChange={event => select({ clusterId: event.target.value })}>
        {targets.map(item => <option key={item.clusterId} value={item.clusterId}>{item.clusterId.replace(/^cluster-/, '')}</option>)}</select></label>
      <label>Namespace<select value={namespace} disabled={busy || !namespaces.length} onChange={event => select({ namespace: event.target.value })}>{namespaces.map(item => <option key={item} value={item}>{item}</option>)}</select></label>
      {environments.length > 0 && <label>Environment<select value={environment} disabled={busy} onChange={event => select({ environment: event.target.value })}>{environments.map(item => <option key={item} value={item}>{item}</option>)}</select></label>}
    </div>
    {fixedNamespace && !namespaces.length && <p className="catalog-git-note" role="note">This app installs only into namespace <code>{fixedNamespace}</code>. You have no Developer access to it on this cluster, so it cannot be previewed here.</p>}
    <button type="button" className="secondary-button" disabled={busy || !namespace} onClick={run}>{busy ? 'Checking…' : 'Preview install'}</button>
    {failure && <FailureView failure={failure}/>}
    {shown && !result && <><PreviewView preview={shown}/><Confirm preview={shown} onSessionEnded={onSessionEnded} onDone={next => { setResult(next); onDeployed() }}/></>}
    {result && <ResultView result={result}/>}
  </section>
}

// Inventory kinds by object kind (status by recorded identity and UID, §10).
const INVENTORY_KIND: Record<string, string> = { Deployment: 'deployments', StatefulSet: 'statefulsets', DaemonSet: 'daemonsets', ReplicaSet: 'replicasets',
  Job: 'jobs', CronJob: 'cronjobs', Service: 'services', Pod: 'pods', HorizontalPodAutoscaler: 'horizontalpodautoscalers' }
type InventoryKind = { status: string, truncated: boolean, items: { name: string, namespace?: string | null, uid?: string | null }[] }

function ObjectStatus({ record, data, generation, onSessionEnded }: { record: DeploymentRecord, data: PlatformSnapshot, generation: number, onSessionEnded: () => void }) {
  const cluster = data.clusters.find(item => item.id === record.clusterId)
  const inventory = useResourceInventory(data, generation, cluster, onSessionEnded)
  const kinds = (inventory.live?.kinds ?? {}) as unknown as Record<string, InventoryKind | undefined>
  const statusOf = (object: { identity: Identity, uid: string }) => {
    const key = INVENTORY_KIND[object.identity.kind]
    if (!key) return 'Not in inventory'
    const kind = kinds[key]
    if (!inventory.live || !kind || kind.status !== 'observed') return 'Unknown'
    const match = kind.items.find(item => item.name === object.identity.name && item.namespace === record.namespace)
    if (!match) return kind.truncated ? 'Unknown' : 'Not observed'
    return match.uid ? (match.uid === object.uid ? 'Observed (UID verified)' : 'Name only, not verified') : 'Name only, not verified'
  }
  return <table className="catalog-diff"><thead><tr><th scope="col">Object</th><th scope="col">Recorded UID</th><th scope="col">Inventory</th></tr></thead>
    <tbody>{record.objects.map(object => <tr key={label(object.identity)}><td><code>{label(object.identity)}</code></td><td><code>{short(object.uid, 8)}</code></td><td>{statusOf(object)}</td></tr>)}</tbody></table>
}

type Mode = { kind: 'history' } | { kind: 'upgrade' } | { kind: 'uninstall' }
function DeploymentDrawer({ record, data, generation, onClose, onChanged, onSessionEnded }: { record: DeploymentRecord, data: PlatformSnapshot, generation: number,
  onClose: () => void, onChanged: () => void, onSessionEnded: () => void }) {
  const [history, setHistory] = useState<HistoryEvent[] | null>(null)
  const [mode, setMode] = useState<Mode>({ kind: 'history' })
  const [ref, setRef] = useState('')
  const [environment, setEnvironment] = useState(record.environment ?? '')
  const [preview, setPreview] = useState<Preview | null>(null)
  const [result, setResult] = useState<Result | null>(null)
  const [failure, setFailure] = useState<Failure | null>(null)
  const [busy, setBusy] = useState(false)
  const load = useCallback(() => {
    call<{ events: HistoryEvent[] }>(`/${record.id}/history`, {}, onSessionEnded).then(next => setHistory(next.events), (error: LifecycleFailure) => setFailure(error.failure))
  }, [record.id, onSessionEnded])
  useEffect(() => { load() }, [load])
  // Upgrade and uninstall are offered only for a deployed release; after an operation the result and history stay (#374).
  const active = record.state === 'Deployed' && (!result || result.state === 'Deployed')
  const done = (next: Result) => { setResult(next); setPreview(null); setMode({ kind: 'history' }); onChanged(); load() }
  const refused = (next: Failure) => {
    if (!STATE_CODES.has(next.code)) return false
    setFailure(next); setPreview(null); setMode({ kind: 'history' }); onChanged(); load()
    return true
  }
  const preflight = (action: 'upgrade' | 'uninstall') => {
    setBusy(true); setFailure(null); setPreview(null); setResult(null)
    post<Preview>('/preflight', { action, deploymentId: record.id, ...(action === 'upgrade' ? { ...(ref ? { ref } : {}), ...(environment ? { environment } : {}) } : {}) }, onSessionEnded)
      .then(setPreview, (error: LifecycleFailure) => { if (!refused(error.failure)) setFailure(error.failure) }).finally(() => setBusy(false))
  }
  const recheck = () => {
    setBusy(true); setFailure(null)
    post<Result>(`/${record.id}/recheck`, {}, onSessionEnded).then(done, (error: LifecycleFailure) => setFailure(error.failure)).finally(() => setBusy(false))
  }
  return <Drawer id="catalog-deployment" eyebrow={`${record.clusterId.replace(/^cluster-/, '')} / ${record.namespace}`} title={record.release} closeLabel={`Close ${record.release}`} onClose={onClose}>
    <div className="catalog-detail">
      <dl className="catalog-facts">
        <div><dt>State</dt><dd><span className={`catalog-badge catalog-state-${record.state}`}>{STATE_LABEL[record.state] ?? record.state}</span>{record.revision ? ` · revision ${record.revision}` : ''}</dd></div>
        <div><dt>App</dt><dd>{record.app}{record.environment ? ` · ${record.environment}` : ''}</dd></div>
        {record.commit && <div><dt>Commit</dt><dd><code>{record.commit}</code></dd></div>}
        {record.objectSetDigest && <div><dt>Object set</dt><dd><code className="catalog-digest">{record.objectSetDigest}</code></dd></div>}
      </dl>
      <div className="catalog-actions catalog-actions-start">
        {active && <><button type="button" className="secondary-button" onClick={() => { setMode({ kind: 'upgrade' }); setPreview(null); setResult(null); setFailure(null) }}>Upgrade…</button>
          <button type="button" className="secondary-button" onClick={() => { setMode({ kind: 'uninstall' }); setPreview(null); setResult(null); setFailure(null) }}>Uninstall…</button></>}
        {record.state === 'NeedsAttention' && <button type="button" className="secondary-button" disabled={busy} onClick={recheck}>{busy ? 'Re-checking…' : 'Re-check'}</button>}
        {active && mode.kind !== 'history' && <button type="button" className="text-button" onClick={() => { setMode({ kind: 'history' }); setPreview(null) }}>Back to history</button>}
      </div>
      {record.state === 'NeedsAttention' && <p className="catalog-git-note" role="note">The Console could not verify this deployment. Resolve it with your own tools if needed, then re-check with your own access. Nothing is repaired automatically.</p>}
      {active && mode.kind === 'upgrade' && <section aria-label="Upgrade">
        <div className="catalog-toolbar">
          <label>Revision (tag or branch)<input value={ref} onChange={event => setRef(event.target.value)} placeholder="source default"/></label>
          <label>Environment<input value={environment} onChange={event => setEnvironment(event.target.value)} placeholder="none"/></label>
        </div>
        <button type="button" className="secondary-button" disabled={busy} onClick={() => preflight('upgrade')}>{busy ? 'Checking…' : 'Preview upgrade'}</button>
      </section>}
      {active && mode.kind === 'uninstall' && !preview && <button type="button" className="secondary-button" disabled={busy} onClick={() => preflight('uninstall')}>{busy ? 'Checking…' : 'Preview uninstall'}</button>}
      {failure && <FailureView failure={failure}/>}
      {active && preview && <><PreviewView preview={preview}/><Confirm preview={preview} onDone={done} onRefused={refused} onSessionEnded={onSessionEnded}/></>}
      {result && <ResultView result={result}/>}
      <h3>Objects</h3>
      <ObjectStatus record={record} data={data} generation={generation} onSessionEnded={onSessionEnded}/>
      <h3>History</h3>
      {!history && !failure && <StateMessage kind="loading">Reading the history…</StateMessage>}
      {history && <ol className="catalog-history">{history.filter(event => !event.type.startsWith('anchor_') && event.type !== 'token_issued').map((event, index) => <li key={`${event.operationId}-${index}`}>
        <span>{new Date(event.at).toLocaleString()}</span> <strong>{event.type.replaceAll('_', ' ')}</strong> {event.action} by {event.actor}
        {event.outcome ? ` · ${event.outcome.replaceAll('_', ' ')}` : ''}{event.code ? ` (${event.code})` : ''}
        {event.revisionAfter ? ` · revision ${event.revisionBefore ?? '—'} → ${event.revisionAfter}` : ''}{event.commit ? <> · <code>{short(event.commit)}</code></> : null}
      </li>)}</ol>}
    </div>
  </Drawer>
}

/** Deployments the reader may see, with their state; details, actions and history in a drawer. */
export function DeploymentsTab({ data, generation, onSessionEnded }: { data: PlatformSnapshot, generation: number, onSessionEnded: () => void }) {
  const [records, setRecords] = useState<DeploymentRecord[] | null>(null)
  const [failure, setFailure] = useState<Failure | null>(null)
  const [open, setOpen] = useState<string | null>(null)
  const load = useCallback(() => {
    call<{ deployments: DeploymentRecord[] }>('', {}, onSessionEnded).then(next => { setRecords(next.deployments); setFailure(null) }, (error: LifecycleFailure) => setFailure(error.failure))
  }, [onSessionEnded])
  useEffect(() => { load() }, [load])
  const current = useMemo(() => records?.find(item => item.id === open) ?? null, [records, open])
  if (failure) return <FailureView failure={failure}/>
  if (!records) return <StateMessage kind="loading">Reading deployments…</StateMessage>
  return <>
    {records.length === 0 ? <StateMessage kind="empty" title="No deployments">Deploy an app from its page in the catalog.</StateMessage>
      : <table className="catalog-sources-table"><thead><tr><th scope="col">Release</th><th scope="col">Cluster / namespace</th><th scope="col">App</th><th scope="col">Commit</th><th scope="col">Revision</th><th scope="col">State</th><th scope="col"><span className="visually-hidden">Actions</span></th></tr></thead>
        <tbody>{records.map(record => <tr key={record.id}>
          <td>{record.release}</td><td>{record.clusterId.replace(/^cluster-/, '')} / {record.namespace}</td><td>{record.app}{record.environment ? ` · ${record.environment}` : ''}</td>
          <td><code>{short(record.commit)}</code></td><td>{record.revision ?? '—'}</td>
          <td><span className={`catalog-badge catalog-state-${record.state}`}>{STATE_LABEL[record.state] ?? record.state}</span></td>
          <td><button type="button" className="text-button" onClick={() => setOpen(record.id)}>Open {record.release}</button></td></tr>)}</tbody></table>}
    {current && <DeploymentDrawer record={current} data={data} generation={generation} onClose={() => setOpen(null)} onChanged={load} onSessionEnded={onSessionEnded}/>}
  </>
}
