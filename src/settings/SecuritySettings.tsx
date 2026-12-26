import { useEffect, useState, type FormEvent } from 'react'
import { csrfToken } from '../auth/authClient'

// Settings → Security (presentation of the Codex UAM contract, security-settings/API-CONTRACT.md). The server owns the
// policy, its deployment floor, authorization, reauthentication and session invalidation; this view shows the
// effective policy and, only when the server says it is editable, submits one draft with fresh proof. Password and
// one-time code live in component state for a single submission and are cleared whatever the outcome. Nothing is stored.

const securityPath = '/api/console/v0/settings/security'
const oidcReauthPath = '/api/console/v0/auth/oidc/reauth/security'

export type SecurityPolicy = {
  management: 'deployment' | 'console'
  deploymentProfile: string
  localEnabled: boolean
  localTotp: 'required' | 'disabled'
  oidcEnabled: boolean
  requiredAmr: string[]
  idleMinutes: number
  maximumMinutes: number
  revision: string
  limits: { maximumIdleMinutes: number; maximumLifetimeMinutes: number; minimumLocalTotp: 'required' | 'disabled' }
  editable: boolean
  reauthentication: 'local-totp' | 'oidc'
}
type Load = { state: 'loading' } | { state: 'absent' } | { state: 'denied' } | { state: 'unavailable' } | { state: 'ready'; policy: SecurityPolicy }
type Draft = { localTotp: 'required' | 'disabled'; idleMinutes: string; maximumMinutes: string }

const PROFILES: Record<string, string> = { 'isolated-local': 'Isolated local development', 'shared-dev': 'Shared development', production: 'Production' }
const AMR: Record<string, string> = { pwd: 'Password', otp: 'One-time code', mfa: 'Multi-factor', hwk: 'Hardware key', swk: 'Software key' }
const minutes = (value: number) => value % 60 === 0 ? `${value / 60} h` : value > 60 ? `${Math.floor(value / 60)} h ${value % 60} min` : `${value} min`
const whole = (value: string) => /^[1-9][0-9]{0,3}$/.test(value) ? Number(value) : NaN

const valid = (policy: unknown): policy is SecurityPolicy => {
  const value = policy as SecurityPolicy | undefined
  return Boolean(value && ['deployment', 'console'].includes(value.management) && typeof value.revision === 'string'
    && Number.isSafeInteger(value.idleMinutes) && Number.isSafeInteger(value.maximumMinutes) && Array.isArray(value.requiredAmr)
    && value.limits && Number.isSafeInteger(value.limits.maximumIdleMinutes) && Number.isSafeInteger(value.limits.maximumLifetimeMinutes)
    && ['local-totp', 'oidc'].includes(value.reauthentication))
}

// The authorization URL is the identity provider's; only HTTPS (or loopback HTTP for local development) is followed.
const safeAuthorizationUrl = (value: unknown) => {
  const url = typeof value === 'string' ? URL.parse(value) : null
  if (!url || url.username || url.password) return null
  return url.protocol === 'https:' || (url.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) ? url.href : null
}

const REJECTIONS: Record<number, string> = {
  400: 'The Console rejected these values. Check the limits and try again.',
  401: 'Your session ended. Sign in again to change Security settings.',
  403: 'The password or one-time code was not accepted, or this session may not change Security settings.',
  409: 'Someone changed the Security settings meanwhile. Review the current values and try again.',
  428: 'This change needs a fresh sign-in with your identity provider.',
  429: 'Too many attempts. Wait a moment before trying again.',
}

export function SecuritySettings({ endSession }: { endSession?: () => void }) {
  const [load, setLoad] = useState<Load>({ state: 'loading' })
  const [reloads, setReloads] = useState(0)
  useEffect(() => {
    const controller = new AbortController()
    fetch(securityPath, { signal: controller.signal, cache: 'no-store', credentials: 'same-origin', redirect: 'error' })
      .then(async response => {
        if (response.status === 404) return setLoad({ state: 'absent' })
        if (response.status === 401 || response.status === 403) return setLoad({ state: 'denied' })
        const body = response.ok ? await response.json() : undefined
        setLoad(valid(body?.data) ? { state: 'ready', policy: body.data } : { state: 'unavailable' })
      })
      .catch(() => { if (!controller.signal.aborted) setLoad({ state: 'unavailable' }) })
    return () => controller.abort()
  }, [reloads])

  return <section className="panel settings-panel security-settings" aria-labelledby="settings-security-title" aria-busy={load.state === 'loading'}>
    <div className="panel-title">
      <div><span className="eyebrow">Super Admin</span><h2 id="settings-security-title">Security</h2></div>
      {load.state === 'ready' && <span className={`status ${load.policy.editable ? 'status-ready' : 'status-unknown'}`}>
        {load.policy.management === 'console' ? 'Managed in the Console' : 'Managed by deployment'}</span>}
    </div>
    {load.state === 'loading' && <p role="status">Loading the effective Security policy…</p>}
    {load.state === 'denied' && <p className="capability-preview-note" role="status"><strong>Access denied</strong>
      <span>Only a Super Admin signed in with multi-factor authentication can view Security settings.</span></p>}
    {load.state === 'unavailable' && <p className="capability-preview-note" role="status"><strong>Security settings are unavailable</strong>
      <span>The Console could not read the effective policy. Nothing was changed.</span>
      <button type="button" className="secondary-button" onClick={() => { setLoad({ state: 'loading' }); setReloads(n => n + 1) }}>Retry</button></p>}
    {load.state === 'absent' && <p className="capability-preview-note" role="status"><strong>No Security policy is configured for this installation</strong>
      <span>The built-in session limits apply: Local sign-in ends after 5 minutes idle or 15 minutes in total, single sign-on after 15
        minutes idle or 60 minutes in total. An administrator enables a Security policy through the deployment (Helm or GitOps).</span></p>}
    {load.state === 'ready' && <PolicyView policy={load.policy} endSession={endSession}
      reload={() => { setLoad({ state: 'loading' }); setReloads(n => n + 1) }}/>}
  </section>
}

function PolicyView({ policy, endSession, reload }: { policy: SecurityPolicy; endSession?: () => void; reload: () => void }) {
  return <>
    <dl className="security-facts" aria-label="Effective policy">
      <div><dt>Authority</dt><dd>{policy.management === 'console' ? 'Console, within deployment limits' : 'Deployment (Helm or GitOps)'}</dd></div>
      <div><dt>Deployment profile</dt><dd>{PROFILES[policy.deploymentProfile] ?? policy.deploymentProfile}</dd></div>
      <div><dt>Local sign-in</dt><dd>{!policy.localEnabled ? 'Disabled'
        : policy.localTotp === 'required' ? 'TOTP Required: password and authenticator code' : 'TOTP Disabled: password only'}</dd></div>
      <div><dt>Single sign-on</dt><dd>{!policy.oidcEnabled ? 'Disabled'
        : `Requires ${policy.requiredAmr.map(value => AMR[value] ?? value).join(' + ') || 'signed assurance'}`}</dd></div>
      <div><dt>Idle timeout</dt><dd>{minutes(policy.idleMinutes)}</dd></div>
      <div><dt>Maximum session</dt><dd>{minutes(policy.maximumMinutes)} <small>from sign-in</small></dd></div>
    </dl>
    <p className="settings-hint">Deployment limits: idle up to {minutes(policy.limits.maximumIdleMinutes)}, session up to {minutes(policy.limits.maximumLifetimeMinutes)}
      {policy.limits.minimumLocalTotp === 'required' ? ', Local authenticator code always required' : ''}. These settings never change Kubernetes credential
      lifetimes, break-glass access or authorization withdrawal. Revision <code>{policy.revision.slice(0, 12)}</code>.</p>
    {policy.editable && policy.management === 'console'
      ? <PolicyForm key={policy.revision} policy={policy} endSession={endSession} reload={reload}/>
      : <p className="capability-preview-note"><strong>Read-only</strong>
        <span>{policy.management === 'deployment' ? 'The deployment owns this policy. Change it in Helm or GitOps; the Console applies it at the next rollout.'
          : 'This session cannot change the policy.'}</span></p>}
  </>
}

function PolicyForm({ policy, endSession, reload }: { policy: SecurityPolicy; endSession?: () => void; reload: () => void }) {
  const [draft, setDraft] = useState<Draft>({ localTotp: policy.localTotp, idleMinutes: String(policy.idleMinutes), maximumMinutes: String(policy.maximumMinutes) })
  const [password, setPassword] = useState('')
  const [code, setCode] = useState('')
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState('')
  const [done, setDone] = useState(false)
  const idle = whole(draft.idleMinutes)
  const maximum = whole(draft.maximumMinutes)
  const local = policy.reauthentication === 'local-totp'
  const lockedTotp = policy.limits.minimumLocalTotp === 'required'
  const problem = !(idle >= 1 && idle <= policy.limits.maximumIdleMinutes) ? `Idle timeout must be 1 to ${policy.limits.maximumIdleMinutes} minutes.`
    : !(maximum >= 1 && maximum <= policy.limits.maximumLifetimeMinutes) ? `Maximum session must be 1 to ${policy.limits.maximumLifetimeMinutes} minutes.`
      : idle > maximum ? 'Idle timeout cannot be longer than the maximum session.' : ''
  const changed = draft.localTotp !== policy.localTotp || idle !== policy.idleMinutes || maximum !== policy.maximumMinutes
  // Relaxing the policy needs a fresh authenticator code; tightening it (such as turning TOTP back on) needs only the password.
  const relaxes = (draft.localTotp === 'disabled' && policy.localTotp === 'required') || idle > policy.idleMinutes || maximum > policy.maximumMinutes
  const codeOk = relaxes ? /^[0-9]{6}$/.test(code) : code === '' || /^[0-9]{6}$/.test(code)
  const ready = changed && !problem && !busy && (!local || (password.length > 0 && codeOk))

  const submit = async (event: FormEvent) => {
    event.preventDefault()
    if (!ready) return
    const csrf = csrfToken(document.cookie)
    const body = { revision: policy.revision, localTotp: draft.localTotp, idleMinutes: idle, maximumMinutes: maximum }
    const proof = local ? { password, ...(code ? { code } : {}) } : {}
    setPassword(''); setCode(''); setMessage(''); setBusy(true)
    try {
      if (!csrf) throw new Error(REJECTIONS[401])
      const response = await fetch(local ? securityPath : oidcReauthPath, {
        method: local ? 'PUT' : 'POST', cache: 'no-store', credentials: 'same-origin', redirect: 'error',
        headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrf }, body: JSON.stringify({ ...body, ...proof }),
      })
      if (!response.ok) throw new Error(REJECTIONS[response.status] ?? 'The Console could not apply the change. Nothing was changed.')
      const result = await response.json()
      if (local) {
        if (result?.data?.signInRequired !== true) throw new Error('The Console returned an unexpected answer. Reload to check the current policy.')
        setDone(true)
        return
      }
      const target = safeAuthorizationUrl(result?.data?.authorizationUrl)
      if (!target) throw new Error('The identity provider address was not accepted. Nothing was changed.')
      window.location.assign(target)
    } catch (error) {
      setMessage(error instanceof Error ? error.message : 'The change failed. Nothing was changed.')
      setBusy(false)
    }
  }

  if (done) return <div className="security-done" role="status">
    <strong>Security settings saved. Every session has ended, including this one.</strong>
    <span>Sign in again to continue.</span>
    <button type="button" className="primary-button" onClick={() => endSession ? endSession() : window.location.assign('/')}>Sign in again</button>
  </div>

  return <form className="settings-form security-form" onSubmit={event => void submit(event)} aria-label="Change Security settings">
    <fieldset disabled={busy}>
      <legend>Policy</legend>
      <div className="form-grid">
        {policy.localEnabled && <label><span>TOTP for Local users</span>
          <select value={draft.localTotp} disabled={lockedTotp} onChange={event => setDraft({ ...draft, localTotp: event.target.value as Draft['localTotp'] })}>
            <option value="required">TOTP Required</option>
            {!lockedTotp && <option value="disabled">TOTP Disabled</option>}
          </select>
          <small>{lockedTotp ? 'The deployment requires it.' : draft.localTotp === 'required'
            ? 'Every Local user, Super Admins included, sets up an authenticator and enters a code at each sign-in.'
            : 'Local users sign in with their password only. Single sign-on users follow their identity provider.'}</small></label>}
        <label><span>Idle timeout (minutes)</span>
          <input type="number" inputMode="numeric" min={1} max={policy.limits.maximumIdleMinutes} step={1} value={draft.idleMinutes}
            onChange={event => setDraft({ ...draft, idleMinutes: event.target.value })}/>
          <small>Up to {policy.limits.maximumIdleMinutes}.</small></label>
        <label><span>Maximum session (minutes)</span>
          <input type="number" inputMode="numeric" min={1} max={policy.limits.maximumLifetimeMinutes} step={1} value={draft.maximumMinutes}
            onChange={event => setDraft({ ...draft, maximumMinutes: event.target.value })}/>
          <small>Counted from sign-in. Up to {policy.limits.maximumLifetimeMinutes}.</small></label>
      </div>
      {problem && <p className="security-problem" role="alert">{problem}</p>}
    </fieldset>
    <fieldset disabled={busy}>
      <legend>Confirm it is you</legend>
      {local ? <div className="form-grid">
        <label><span>Current password</span>
          <input type="password" autoComplete="current-password" value={password} onChange={event => setPassword(event.target.value)}/></label>
        <label><span>Authenticator code{relaxes ? '' : ' (optional)'}</span>
          <input inputMode="numeric" autoComplete="one-time-code" pattern="[0-9]{6}" maxLength={6} value={code}
            onChange={event => setCode(event.target.value.replace(/\D/g, ''))}/>
          <small>{relaxes ? 'Relaxing the policy needs a new code from your authenticator.'
            : 'Tightening the policy needs only your password.'}</small></label>
      </div> : <p className="settings-hint">Saving sends you to your identity provider for a fresh sign-in. The change is applied only after it confirms
        the same account with the required assurance.</p>}
    </fieldset>
    <p className="security-warning"><strong>Saving signs everyone out.</strong> Every Console session ends, including yours, and users sign in again under
      the new policy.</p>
    {message && <p className="security-problem" role="alert">{message}</p>}
    <div className="settings-actions">
      <button type="button" className="secondary-button" disabled={busy} onClick={reload}>Discard</button>
      <button type="submit" className="primary-button" disabled={!ready}>{busy ? 'Saving…' : local ? 'Save and sign everyone out' : 'Continue to sign-in'}</button>
    </div>
  </form>
}
