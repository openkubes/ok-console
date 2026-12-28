import { useEffect, useState, type FormEvent } from 'react'
import { csrfToken } from '../auth/authClient'
import { platformSettingsPath, publishVirtualMachinesVisible, readPlatformSettings, validPlatformSettings, type PlatformSettings } from '../platformSettings'

// Settings → Display (Console v1.2.4 WP02, F06): the Console-wide "Show Virtual Machines" switch. The server owns the
// value, authorization and reauthentication; this view shows the current value and its last change, and a Local Super
// Admin submits one change with the current password and a fresh authenticator code. Both live in component state for
// a single submission and are cleared whatever the outcome. Nothing is stored in the browser.
type Load = { state: 'loading' } | { state: 'unavailable' } | { state: 'ready'; settings: PlatformSettings }

const REJECTIONS: Record<number, string> = {
  400: 'Enter your current password and the 6-digit code from your authenticator app.',
  401: 'The password or one-time code was not accepted. Use a new code; if it keeps failing, sign in again.',
  403: 'This session may not change the setting.',
  409: 'Someone changed this setting meanwhile. Review the current value and try again.',
  428: 'Federated Super Admins cannot change this setting yet. Use a Local Super Admin account.',
  429: 'Too many attempts. Wait a moment before trying again.',
}
const MFA_REQUIRED = 'This change needs a Super Admin session signed in with an authenticator code, and an authenticator app on the account.'

export function DisplaySettings() {
  const [load, setLoad] = useState<Load>({ state: 'loading' })
  const [reloads, setReloads] = useState(0)
  useEffect(() => {
    const controller = new AbortController()
    void readPlatformSettings(controller.signal).then(settings => {
      if (!controller.signal.aborted) setLoad(settings ? { state: 'ready', settings } : { state: 'unavailable' })
    })
    return () => controller.abort()
  }, [reloads])
  const reload = () => { setLoad({ state: 'loading' }); setReloads(n => n + 1) }

  return <section className="panel settings-panel display-settings" aria-labelledby="settings-display-title" aria-busy={load.state === 'loading'}>
    <div className="panel-title">
      <div><span className="eyebrow">Super Admin</span><h2 id="settings-display-title">Display</h2></div>
    </div>
    {load.state === 'loading' && <p role="status">Loading the display settings…</p>}
    {load.state === 'unavailable' && <p className="capability-preview-note" role="status"><strong>Display settings are unavailable</strong>
      <span>Virtual Machines stay hidden until the Console can read this setting.</span>
      <button type="button" className="secondary-button" onClick={reload}>Retry</button></p>}
    {load.state === 'ready' && <VirtualMachinesSetting settings={load.settings} reload={reload}/>}
  </section>
}

function VirtualMachinesSetting({ settings, reload }: { settings: PlatformSettings; reload: () => void }) {
  const [wanted, setWanted] = useState(settings.showVirtualMachines)
  const [password, setPassword] = useState('')
  const [code, setCode] = useState('')
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState<string>()
  const editable = settings.canManage && settings.reauthentication === 'local-totp'
  const changing = editable && wanted !== settings.showVirtualMachines
  const last = settings.updatedAt && settings.updatedBy
    ? `Last changed by ${settings.updatedBy} on ${new Date(settings.updatedAt).toLocaleString()}.`
    : 'Never changed: off by default, also after an upgrade.'

  const submit = async (event: FormEvent) => {
    event.preventDefault()
    if (!changing || busy) return
    setBusy(true); setMessage(undefined)
    try {
      const response = await fetch(platformSettingsPath, { method: 'PUT', credentials: 'same-origin', cache: 'no-store', redirect: 'error',
        headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken(document.cookie) ?? '' },
        body: JSON.stringify({ revision: settings.revision, showVirtualMachines: wanted, password, code }) })
      const body = await response.json().catch(() => undefined)
      if (response.ok && validPlatformSettings(body?.data)) {
        publishVirtualMachinesVisible(body.data.showVirtualMachines)
        reload()
        return
      }
      setMessage(body?.error?.code === 'MFA_REQUIRED' ? MFA_REQUIRED : REJECTIONS[response.status] ?? 'The Console could not save this setting. Try again.')
      if (response.status === 409) setWanted(settings.showVirtualMachines)
    } catch { setMessage('The Console could not save this setting. Try again.') }
    finally { setPassword(''); setCode(''); setBusy(false) }
  }

  return <form className="settings-form display-form" onSubmit={event => void submit(event)} aria-label="Change display settings">
    <fieldset disabled={!editable || busy}>
      <legend>Virtual Machines</legend>
      <label className="display-switch">
        <input type="checkbox" role="switch" checked={wanted} aria-describedby="display-vm-help display-vm-last"
          onChange={event => { setWanted(event.target.checked); setMessage(undefined) }}/>
        <span><strong>Show Virtual Machines</strong>
          <small id="display-vm-help">Shows the Virtual Machines page and the cluster tab to users who may see VMs, for every registered
            cluster. It does not change VM collection or anyone's permissions.</small></span>
      </label>
      <p id="display-vm-last" className="settings-hint">{last}</p>
      {changing && <div className="form-grid">
        <label><span>Current password</span>
          <input type="password" autoComplete="current-password" required value={password} onChange={event => setPassword(event.target.value)}/></label>
        <label><span>Authenticator code</span>
          <input inputMode="numeric" autoComplete="one-time-code" required pattern="[0-9]{6}" maxLength={6} value={code}
            onChange={event => setCode(event.target.value.replace(/\D/g, ''))}/></label>
      </div>}
    </fieldset>
    {!settings.canManage && <p className="capability-preview-note"><strong>Read-only</strong>
      <span>Only a Super Admin signed in with an authenticator code can change this setting.</span></p>}
    {settings.canManage && settings.reauthentication === 'oidc-unavailable' && <p className="capability-preview-note"><strong>Use a Local Super Admin</strong>
      <span>{REJECTIONS[428]}</span></p>}
    {message && <p className="security-problem" role="alert">{message}</p>}
    {changing && <div className="settings-actions">
      <button type="button" className="secondary-button" disabled={busy} onClick={() => { setWanted(settings.showVirtualMachines); setMessage(undefined) }}>Discard</button>
      <button type="submit" className="primary-button" disabled={busy || !password || code.length !== 6}>{busy ? 'Saving…' : 'Save'}</button>
    </div>}
  </form>
}
