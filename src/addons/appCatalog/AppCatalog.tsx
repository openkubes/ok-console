import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react'
import { csrfToken } from '../../auth/authClient'
import { Drawer } from '../../ui/Drawer'
import { PageHeader } from '../../ui/PageHeader'
import { StateMessage } from '../../ui/StateMessage'
import { Tabs } from '../../ui/Tabs'
import type { AddOnPageProps } from '../contract'
import { DeployPanel, DeploymentsTab } from './Deployments'
import { useTargets, type Target } from './useTargets'
import './appCatalog.css'

// App Catalog M1: Git sources and their apps, read-only at an exact commit (docs/architecture/app-catalog-git-connector.md).
// M2 (Preview, docs/architecture/app-catalog-m2.md): where the installation enables it, a user with their own Developer
// assignment previews and confirms install, upgrade and uninstall with their own access. Values come from Git only.

const API = '/api/console/v0/catalog'
type Problem = { code: string, message: string }
type Source = { id: string, name: string, url: string, defaultRef: string, commit: string | null, refKind: string | null, appCount: number,
  invalidCount: number, truncated: boolean, problem: Problem | null }
type Chart = { kind: 'external', repository: string, name: string, version: string, digest: string } | { kind: 'local', path: string }
type App = { name: string, title: string, description: string, categories: string[], valid: boolean, problems: string[], chart: Chart | null,
  environments: string[], sourceId: string, sourceName: string, commit: string | null }
type Catalog = { sources: Source[], apps: App[], canManageSources: boolean }
type FileView = { path: string, roles: string[], content?: string, digest?: string, problem?: string, webUrl: string | null }
type Detail = { source: { id: string, name: string, url: string, defaultRef: string }, resolved: { ref: string, commit: string, kind: string },
  refs: { tags: { name: string }[], branches: { name: string }[] },
  app: App & { files: FileView[], readme: string | null, readmeUrl: string | null, install: { releaseName: string, namespace: string, scope: string } | null,
    requires: { kubernetes?: string } | null } }
type ManagedSource = { id: string, name: string, url: string, defaultRef: string, username: string, credentialConfigured: boolean,
  caConfigured: boolean, revision: string, changedAt: string }
type Failure = { status: number, code: string, message: string, details?: { field: string, reason: string }[] }

class RequestFailure extends Error {
  constructor(readonly failure: Failure) { super(failure.message) }
}

async function request<T>(path: string, init: RequestInit = {}, onSessionEnded?: () => void): Promise<T> {
  const write = init.method && init.method !== 'GET'
  const response = await fetch(`${API}${path}`, { ...init, credentials: 'same-origin', headers: { Accept: 'application/json',
    ...(init.body ? { 'Content-Type': 'application/json' } : {}), ...(write ? { 'X-CSRF-Token': csrfToken(document.cookie) ?? '' } : {}) } })
  const payload = await response.json().catch(() => null)
  if (response.status === 401) onSessionEnded?.()
  if (!response.ok) throw new RequestFailure({ status: response.status, code: payload?.error?.code ?? 'UNAVAILABLE',
    message: payload?.error?.message ?? 'The App Catalog is unavailable.', details: payload?.error?.details })
  return payload.data as T
}

const short = (commit: string | null) => commit ? commit.slice(0, 12) : '—'
const chartLabel = (chart: Chart | null) => !chart ? 'No chart' : chart.kind === 'external' ? `${chart.name} ${chart.version}` : `Local chart (${chart.path})`

function AppCard({ app, onOpen }: { app: App, onOpen: () => void }) {
  return <article className="capability-card catalog-card" aria-labelledby={`catalog-${app.sourceId}-${app.name}`}>
    <header><h3 id={`catalog-${app.sourceId}-${app.name}`}>{app.title || app.name}</h3>
      {!app.valid && <span className="catalog-badge catalog-badge-invalid">Invalid metadata</span>}</header>
    <p>{app.valid ? app.description : app.problems[0]}</p>
    <dl><div><dt>Chart</dt><dd>{chartLabel(app.chart)}</dd></div><div><dt>Source</dt><dd>{app.sourceName} @ <code>{short(app.commit)}</code></dd></div></dl>
    <footer><button type="button" className="text-button" onClick={onOpen}>View {app.title || app.name}</button></footer>
  </article>
}

function AppDetail({ app, targets, onClose, onDeployed, onSessionEnded }: { app: App, targets: Target[] | null, onClose: () => void, onDeployed: () => void, onSessionEnded: () => void }) {
  const [ref, setRef] = useState<string | undefined>(undefined)
  const [detail, setDetail] = useState<Detail | null>(null)
  const [failure, setFailure] = useState<Failure | null>(null)
  useEffect(() => {
    let active = true
    setFailure(null)
    request<Detail>(`/apps/${app.sourceId}/${app.name}${ref ? `?ref=${encodeURIComponent(ref)}` : ''}`, {}, onSessionEnded)
      .then(next => { if (active) setDetail(next) }, (error: RequestFailure) => { if (active) setFailure(error.failure) })
    return () => { active = false }
  }, [app.sourceId, app.name, ref, onSessionEnded])
  const view = detail?.app
  const refs = detail ? [...new Set([detail.source.defaultRef, ...detail.refs.tags.map(tag => tag.name), ...detail.refs.branches.map(branch => branch.name)])] : []
  return <Drawer id="catalog-app" eyebrow={app.sourceName} title={app.title || app.name} closeLabel={`Close ${app.title || app.name}`} onClose={onClose}>
    <div className="catalog-detail">
      {detail && <label className="catalog-ref">Revision<select value={ref ?? detail.source.defaultRef} onChange={event => setRef(event.target.value)}>
        {refs.map(name => <option key={name} value={name}>{name}{name === detail.source.defaultRef ? ' (default)' : ''}</option>)}</select>
        <small>Resolved to commit <code>{detail.resolved.commit}</code></small></label>}
      {failure && <StateMessage kind={failure.status === 404 ? 'empty' : 'unavailable'}>{failure.message}</StateMessage>}
      {!detail && !failure && <StateMessage kind="loading">Reading the app at its commit…</StateMessage>}
      {view && <>
        <p className="catalog-git-note" role="note">{targets ? 'Configuration comes from Git only. To change it, change Git.' : 'Read-only. To change configuration, change Git.'}</p>
        {!view.valid && <StateMessage kind="unavailable" title="Invalid metadata"><ul className="catalog-problems">{view.problems.map(problem => <li key={problem}>{problem}</li>)}</ul></StateMessage>}
        {view.valid && view.description && <p>{view.description}</p>}
        <dl className="catalog-facts">
          {view.chart?.kind === 'external' && <>
            <div><dt>Chart</dt><dd>{view.chart.name} {view.chart.version}</dd></div>
            <div><dt>Repository</dt><dd><code>{view.chart.repository}</code></dd></div>
            <div><dt>Digest</dt><dd><code className="catalog-digest">{view.chart.digest}</code></dd></div></>}
          {view.chart?.kind === 'local' && <div><dt>Chart</dt><dd>In Git: <code>{view.chart.path}</code></dd></div>}
          {view.install && <div><dt>Install</dt><dd>{view.install.releaseName} · {view.install.namespace === 'selectable' ? 'namespace chosen at install' : `namespace ${view.install.namespace}`} · {view.install.scope}</dd></div>}
          {view.requires?.kubernetes && <div><dt>Kubernetes</dt><dd>{view.requires.kubernetes}</dd></div>}
          {view.environments.length > 0 && <div><dt>Environments</dt><dd>{view.environments.join(', ')}</dd></div>}
        </dl>
        <h3>Files</h3>
        {view.files.map(file => <details key={file.path} className="catalog-file">
          <summary><code>{file.path}</code><span className="catalog-roles">{file.roles.join(', ')}</span></summary>
          {file.problem ? <p className="addon-muted">{file.problem}</p> : <>
            <p className="catalog-file-meta"><code className="catalog-digest">{file.digest}</code>{file.webUrl && <a href={file.webUrl} target="_blank" rel="noreferrer noopener">Open in Git</a>}</p>
            <pre tabIndex={0} aria-label={`${file.path} content`}>{file.content}</pre></>}
        </details>)}
        {view.readme && <><h3>README</h3><pre className="catalog-readme" tabIndex={0}>{view.readme}</pre></>}
        {targets && view.valid && view.install && <DeployPanel key={detail.resolved.commit} sourceId={app.sourceId} app={app.name} refName={ref ?? detail.source.defaultRef}
          environments={view.environments} targets={targets} fixedNamespace={view.install.namespace === 'selectable' ? null : view.install.namespace}
          onSessionEnded={onSessionEnded} onDeployed={onDeployed}/>}
      </>}
    </div>
  </Drawer>
}

function CatalogTab({ catalog, onOpen }: { catalog: Catalog, onOpen: (app: App) => void }) {
  const [query, setQuery] = useState('')
  const [source, setSource] = useState('')
  const apps = useMemo(() => {
    const needle = query.trim().toLowerCase()
    return catalog.apps.filter(app => (!source || app.sourceId === source)
      && (!needle || `${app.name} ${app.title} ${app.description} ${app.categories.join(' ')}`.toLowerCase().includes(needle)))
  }, [catalog.apps, query, source])
  return <>
    <section className="catalog-sources-strip" aria-label="Sources">{catalog.sources.map(item => <div key={item.id} className="catalog-source-chip">
      <strong>{item.name}</strong><span>{item.defaultRef} → <code>{short(item.commit)}</code></span>
      <span>{item.appCount} {item.appCount === 1 ? 'app' : 'apps'}{item.invalidCount ? `, ${item.invalidCount} invalid` : ''}</span>
      {item.problem && <span className="catalog-badge catalog-badge-invalid" title={item.problem.message}>{item.problem.code.replaceAll('_', ' ').toLowerCase()}</span>}
    </div>)}</section>
    <div className="catalog-toolbar">
      <label>Search<input type="search" value={query} onChange={event => setQuery(event.target.value)} placeholder="Name, category…"/></label>
      {catalog.sources.length > 1 && <label>Source<select value={source} onChange={event => setSource(event.target.value)}>
        <option value="">All sources</option>{catalog.sources.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}</select></label>}
    </div>
    {apps.length === 0
      ? <StateMessage kind="empty" title="No apps">{catalog.apps.length ? 'No app matches the filter.' : 'The sources contain no apps under apps/<name>/openkubes-app.yaml.'}</StateMessage>
      : <section className="capability-grid catalog-grid" aria-label="Apps">{apps.map(app => <AppCard key={`${app.sourceId}/${app.name}`} app={app} onOpen={() => onOpen(app)}/>)}</section>}
  </>
}

type Draft = { name: string, url: string, defaultRef: string, username: string, credential: string, ca: string }
const EMPTY: Draft = { name: '', url: '', defaultRef: 'main', username: '', credential: '', ca: '' }

function SourceForm({ editing, onDone, onCancel, onSessionEnded }: { editing: ManagedSource | null, onDone: (message: string) => void, onCancel: () => void, onSessionEnded: () => void }) {
  const [draft, setDraft] = useState<Draft>(editing ? { name: editing.name, url: editing.url, defaultRef: editing.defaultRef, username: editing.username, credential: '', ca: '' } : EMPTY)
  const [removeCredential, setRemoveCredential] = useState(false)
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState<Failure | null>(null)
  const field = (name: keyof Draft) => failure?.details?.find(detail => detail.field === name)?.reason
  const submit = async (event: FormEvent) => {
    event.preventDefault()
    setBusy(true)
    setFailure(null)
    const body: Record<string, unknown> = { name: draft.name, url: draft.url, defaultRef: draft.defaultRef, username: draft.username || undefined }
    if (removeCredential) body.credential = null
    else if (draft.credential) body.credential = draft.credential
    if (draft.ca) body.ca = draft.ca
    try {
      const result = await request<{ test: { commit: string, appCount: number } }>(editing ? `/sources/${editing.id}` : '/sources',
        { method: editing ? 'PUT' : 'POST', body: JSON.stringify(editing ? { ...body, revision: editing.revision } : body) }, onSessionEnded)
      onDone(`${draft.name}: tested at commit ${short(result.test.commit)} with ${result.test.appCount} ${result.test.appCount === 1 ? 'app' : 'apps'}, and saved.`)
    } catch (error) { setFailure((error as RequestFailure).failure) } finally { setBusy(false) }
  }
  const set = (name: keyof Draft) => (event: { target: { value: string } }) => setDraft(current => ({ ...current, [name]: event.target.value }))
  return <form className="settings-form catalog-source-form" autoComplete="off" onSubmit={event => void submit(event)} aria-label={editing ? `Change ${editing.name}` : 'Add a source'}>
    <div className="form-grid">
      <label><span>Name</span><input required value={draft.name} onChange={set('name')} maxLength={40} aria-invalid={Boolean(field('name'))}/>{field('name') && <small role="alert">{field('name')}</small>}</label>
      <label><span>Repository URL (HTTPS)</span><input required value={draft.url} onChange={set('url')} placeholder="https://git.example.com/platform/catalog.git" aria-invalid={Boolean(field('url'))}/>{field('url') && <small role="alert">{field('url')}</small>}</label>
      <label><span>Default revision</span><input required value={draft.defaultRef} onChange={set('defaultRef')} aria-invalid={Boolean(field('defaultRef'))}/><small>{field('defaultRef') ?? 'A tag, branch or commit. Tags are the recommended pin.'}</small></label>
      <label><span>Username</span><input value={draft.username} onChange={set('username')} placeholder="git" aria-invalid={Boolean(field('username'))}/>{field('username') && <small role="alert">{field('username')}</small>}</label>
      <label><span>Read token</span><input type="password" value={draft.credential} onChange={set('credential')} disabled={removeCredential} autoComplete="new-password" maxLength={4096}
        placeholder={editing?.credentialConfigured ? 'Configured — enter a new one to replace it' : 'Empty for a public repository'}/>
        <small>{field('credential') ?? 'Write-only: stored sealed and never shown again. Use a read-only token.'}</small></label>
      <label><span>CA certificates (PEM, optional)</span><textarea value={draft.ca} onChange={set('ca')} rows={3} placeholder={editing?.caConfigured ? 'Configured — paste to replace' : 'Only for a private certificate authority'}/>{field('ca') && <small role="alert">{field('ca')}</small>}</label>
    </div>
    {editing?.credentialConfigured && <label className="catalog-check"><input type="checkbox" checked={removeCredential} onChange={event => setRemoveCredential(event.target.checked)}/> Remove the stored token</label>}
    {failure && <p className="catalog-form-error" role="alert">{failure.message}</p>}
    <div className="settings-actions">
      <button type="submit" className="primary-button" disabled={busy}>{busy ? 'Testing…' : 'Test and save'}</button>
      <button type="button" className="secondary-button" disabled={busy} onClick={onCancel}>Cancel</button>
    </div>
  </form>
}

function SourcesTab({ onChanged, onSessionEnded }: { onChanged: () => void, onSessionEnded: () => void }) {
  const [sources, setSources] = useState<ManagedSource[] | null>(null)
  const [failure, setFailure] = useState<Failure | null>(null)
  const [editing, setEditing] = useState<ManagedSource | 'new' | null>(null)
  const [message, setMessage] = useState('')
  const load = useCallback(() => request<{ sources: ManagedSource[] }>('/sources', {}, onSessionEnded)
    .then(data => setSources(data.sources), (error: RequestFailure) => setFailure(error.failure)), [onSessionEnded])
  useEffect(() => { void load() }, [load])
  const done = (text: string) => { setEditing(null); setMessage(text); void load(); onChanged() }
  const act = async (source: ManagedSource, action: 'refresh' | 'remove') => {
    setMessage('')
    try {
      if (action === 'remove') {
        if (!window.confirm(`Remove the source ${source.name}? Its apps disappear from the catalog; the Git repository is not changed.`)) return
        await request(`/sources/${source.id}?revision=${source.revision}`, { method: 'DELETE' }, onSessionEnded)
        done(`${source.name} removed.`)
      } else {
        const result = await request<{ commit: string | null, problem: Problem | null }>(`/sources/${source.id}/refresh`, { method: 'POST' }, onSessionEnded)
        setMessage(result.problem ? `${source.name}: ${result.problem.message}` : `${source.name} resolved to ${short(result.commit)}.`)
        onChanged()
      }
    } catch (error) { setMessage((error as RequestFailure).failure.message) }
  }
  if (failure) return <StateMessage kind={failure.status === 403 ? 'denied' : 'unavailable'}>{failure.message}</StateMessage>
  if (!sources) return <StateMessage kind="loading">Loading sources…</StateMessage>
  return <>
    <p className="settings-hint">A source is a Git repository with apps under <code>apps/&lt;name&gt;/openkubes-app.yaml</code>. Each change is tested before it is saved and is audited. HTTPS only.</p>
    {message && <p role="status" className="catalog-status">{message}</p>}
    {editing ? <SourceForm editing={editing === 'new' ? null : editing} onDone={done} onCancel={() => setEditing(null)} onSessionEnded={onSessionEnded}/> : <>
      {sources.length === 0 ? <StateMessage kind="empty" title="No sources">Add a Git repository to fill the catalog.</StateMessage>
        : <table className="catalog-sources-table"><thead><tr><th scope="col">Name</th><th scope="col">Repository</th><th scope="col">Default revision</th><th scope="col">Access</th><th scope="col"><span className="sr-only">Actions</span></th></tr></thead>
          <tbody>{sources.map(source => <tr key={source.id}>
            <th scope="row">{source.name}</th><td><code>{source.url}</code></td><td>{source.defaultRef}</td>
            <td>{source.credentialConfigured ? 'Token configured' : 'Public'}{source.caConfigured ? ' · private CA' : ''}</td>
            <td className="catalog-actions"><button type="button" className="text-button" onClick={() => void act(source, 'refresh')}>Refresh</button>
              <button type="button" className="text-button" onClick={() => { setMessage(''); setEditing(source) }}>Change</button>
              <button type="button" className="text-button" onClick={() => void act(source, 'remove')}>Remove</button></td>
          </tr>)}</tbody></table>}
      <div className="settings-actions"><button type="button" className="primary-button" onClick={() => { setMessage(''); setEditing('new') }}>Add source</button></div>
    </>}
  </>
}

type TabName = 'Catalog' | 'Deployments' | 'Sources'
export default function AppCatalog({ data, generation, onSessionEnded }: AddOnPageProps) {
  const [catalog, setCatalog] = useState<Catalog | null>(null)
  const [failure, setFailure] = useState<Failure | null>(null)
  const [tab, setTab] = useState<TabName>('Catalog')
  // Deployments exist only where the installation enables them (native personal access); otherwise read-only as in M1.
  const lifecycle = useTargets(onSessionEnded)
  const [open, setOpen] = useState<App | null>(null)
  const loads = useRef(0)
  const load = useCallback(() => {
    const current = ++loads.current
    request<Catalog>('', {}, onSessionEnded).then(next => { if (current === loads.current) { setCatalog(next); setFailure(null) } },
      (error: RequestFailure) => { if (current === loads.current) setFailure(error.failure) })
  }, [onSessionEnded])
  useEffect(() => { load() }, [load])
  const tabs: TabName[] = ['Catalog', ...(lifecycle.available ? ['Deployments' as const] : []), ...(catalog?.canManageSources ? ['Sources' as const] : [])]
  return <div className="app-catalog">
    <PageHeader eyebrow="Add-on" title="App Catalog" description="Applications defined in Git, each shown read-only at an exact commit. Git is the source of truth."/>
    {failure && <StateMessage kind={failure.status === 403 ? 'denied' : 'unavailable'}>{failure.message}</StateMessage>}
    {!catalog && !failure && <StateMessage kind="loading">Reading the catalog sources…</StateMessage>}
    {catalog && <Tabs id="app-catalog" label="App Catalog" tabs={tabs} value={tab} onChange={setTab}>
      {tab === 'Catalog' ? catalog.sources.length === 0
        ? <StateMessage kind="empty" title="No sources yet">{catalog.canManageSources ? 'Add a Git source on the Sources tab.' : 'A Super Admin adds Git sources for this catalog.'}</StateMessage>
        : <CatalogTab catalog={catalog} onOpen={setOpen}/>
        : tab === 'Deployments' ? <DeploymentsTab data={data} generation={generation} onSessionEnded={onSessionEnded}/>
          : <SourcesTab onChanged={load} onSessionEnded={onSessionEnded}/>}
    </Tabs>}
    {open && <AppDetail app={open} targets={lifecycle.available ? lifecycle.targets : null} onClose={() => setOpen(null)} onDeployed={() => undefined} onSessionEnded={onSessionEnded}/>}
  </div>
}
