import { useEffect, useRef, useState } from 'react'
import { csrfToken } from '../auth/authClient'
import { AI_PROVIDERS, type AiProviderId } from './aiProviders'

type Profile = { provider: AiProviderId; model: string; endpoint: string }
type Configuration = {
  mode: 'console' | 'deployment'; revision: string; profiles: Profile[]; active: Profile | null
  blocked: boolean; keyConfigured: boolean; status: { ok: boolean; at: string } | null
}
const path = '/api/console/v0/settings/okai'
const distinct = (items: string[]) => [...new Set(items)]
const label = (id: string) => AI_PROVIDERS.find(item => item.id === id)?.name

export function ProviderSettings({ changed, endSession }: { changed: () => void; endSession: () => void }) {
  const [config, setConfig] = useState<Configuration>()
  const [choice, setChoice] = useState<Profile>()
  const [notice, setNotice] = useState('Checking access…')
  const [busy, setBusy] = useState(false)
  const key = useRef<HTMLInputElement>(null)
  const work = useRef<AbortController | null>(null)
  const [owner] = useState(() => csrfToken(document.cookie))
  useEffect(() => {
    const controller = new AbortController()
    const clear = () => { if (key.current) key.current.value = '' }
    window.addEventListener('pagehide', clear)
    void fetch(path, { cache: 'no-store', redirect: 'error', signal: controller.signal }).then(async response => {
      if (controller.signal.aborted) return
      if (response.status === 401) return endSession()
      if (response.status === 403) return setNotice('Only an authorized Super Admin can manage OKAI.')
      if (!response.ok) { await response.text(); throw new Error() }
      const current: Configuration = await response.json()
      if (controller.signal.aborted || owner !== csrfToken(document.cookie)) return
      setConfig(current)
      setChoice(current.active ?? current.profiles[0])
      setNotice('')
    }).catch(() => { if (!controller.signal.aborted) setNotice('Provider settings unavailable.') })
    return () => { controller.abort(); work.current?.abort(); window.removeEventListener('pagehide', clear) }
  }, [owner, endSession])
  if (!config || !choice) return <p role="status">{notice}</p>
  const locked = config.mode === 'deployment'
  const { active, status, profiles } = config
  const candidates = profiles.filter(p => p.provider === choice.provider)
  const select = (p: Profile) => {
    if (key.current) key.current.value = ''
    setChoice(p)
    setNotice('')
  }
  async function submit(action: 'test' | 'save' | 'remove') {
    if (!config || !choice || busy || !owner || csrfToken(document.cookie) !== owner) return
    const controller = new AbortController()
    work.current = controller
    setBusy(true)
    setNotice(action === 'remove' ? 'Removing…' : 'Checking the model with a synthetic question…')
    const body = JSON.stringify({ action, revision: config.revision, provider: choice.provider, model: choice.model,
      endpoint: choice.endpoint, ...(action !== 'remove' && key.current?.value ? { key: key.current.value } : {}) })
    if (key.current) key.current.value = ''
    try {
      const response = await fetch(path, { method: 'POST', signal: controller.signal, cache: 'no-store', redirect: 'error',
        headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': owner }, body })
      if (controller.signal.aborted || owner !== csrfToken(document.cookie)) return
      if (response.status === 401) return endSession()
      if (response.status === 403) { setConfig(undefined); setNotice('Access denied.'); return }
      if (response.status === 409) { setNotice('Settings changed. Reload this page.'); return }
      if (!response.ok) { await response.text(); throw new Error() }
      const updated: Configuration = await response.json()
      if (controller.signal.aborted || owner !== csrfToken(document.cookie)) return
      setConfig(updated)
      setNotice(action === 'save' ? 'Model verified and activated.' : action === 'remove' ? 'Configuration and stored key removed.'
        : 'Model responded. Testing does not save credentials. Re-enter a new key to activate it.')
      if (action !== 'test') changed()
    } catch { if (!controller.signal.aborted) setNotice('Unable to verify or save. Check the connection and reload for current status.') }
    finally { if (!controller.signal.aborted) setBusy(false) }
  }
  return <section className="panel settings-panel">
    <h2>OK AI</h2>
    <p>{locked ? 'Managed by deployment' : 'Managed by Super Admins'} · {active ? <>Active — {label(active.provider)} / {active.model}</> : 'Inactive'}</p>
    <p>{config.blocked ? 'Deployment policy no longer permits the stored configuration.' : status
      ? (status.ok ? 'Connected' : 'Unavailable') + ' at ' + new Date(status.at).toLocaleString() : 'No recent connection check'}</p>
    <form className="settings-form" autoComplete="off" onSubmit={event => event.preventDefault()}>
      <fieldset disabled={busy || locked}>
        <legend>Approved connections</legend>
        <div className="form-grid">
          <label>Provider<select value={choice.provider} onChange={event => select(profiles.find(p => p.provider === event.target.value)!)}>
            {distinct(profiles.map(p => p.provider)).map(id => <option key={id} value={id}>{label(id)}</option>)}</select></label>
          <label>API endpoint<select value={choice.endpoint} onChange={event => select(candidates.find(p => p.endpoint === event.target.value)!)}>
            {distinct(candidates.map(p => p.endpoint)).map(endpoint => <option key={endpoint}>{endpoint}</option>)}</select></label>
          <label>Model<select value={choice.model} onChange={event => select(candidates.find(p => p.endpoint === choice.endpoint && p.model === event.target.value)!)}>
            {candidates.filter(p => p.endpoint === choice.endpoint).map(p => <option key={p.model}>{p.model}</option>)}</select></label>
          {!locked && choice.provider !== 'ollama' && <label>API key<input ref={key} type="password" maxLength={2048} autoComplete="new-password"
            placeholder={config.keyConfigured && active?.endpoint === choice.endpoint && active.provider === choice.provider ? 'Leave empty to keep current key' : 'Enter a new key'}/></label>}
        </div>
      </fieldset>
      <p className="settings-hint">{choice.provider !== 'ollama' ? 'Synthetic questions only. No cluster data.' :
        'Approved questions and observed replica counts go to this endpoint.'} Testing and saving each run one synthetic inference. Switching providers replaces the previous configuration and key.</p>
      <div className="settings-actions">
        <button type="button" className="secondary-button" disabled={busy} onClick={() => void submit('test')}>Test connection</button>
        {!locked && <button type="button" className="primary-button" disabled={busy} onClick={() => void submit('save')}>Save and activate</button>}
        {!locked && (active || config.blocked) && <button type="button" className="secondary-button" disabled={busy}
          onClick={() => { if (window.confirm('Remove this configuration and key and deactivate investigations?')) void submit('remove') }}>Remove and deactivate</button>}
      </div>
    </form>
    <p role="status">{notice}</p>
  </section>
}
