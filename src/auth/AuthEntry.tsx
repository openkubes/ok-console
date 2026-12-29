import { useState, type FormEvent, type ReactNode } from 'react'
import { localUsersEnabled } from '../identity/localUsersClient'
import { ConsoleAuthError, MfaEnrolmentRequiredError, confirmMfa, enrolMfa, type AuthMode, type LocalAccessCredentials, type MfaEnrolment } from './authClient'
import { PoweredBy, useBrandTerms, useBranding } from '../branding/BrandingContext'
import { TotpQrCode } from './TotpQrCode'

export type PrototypeSession = {
  method: 'oidc' | 'local'
  /** Server-side exceptional-access method of a restored BFF session; absent for prototype and ordinary local sessions. */
  exceptionalMethod?: 'Bootstrap' | 'BreakGlass'
  /** Console permissions of a restored BFF session (navigation hints only; the server decides). Absent for prototype sessions. */
  permissions?: readonly string[]
  identity: string
  source: string
  assurance: string
  expiresIn: string
  reason?: string
}

type AuthStage = 'entry' | 'oidc-redirect' | 'oidc-review' | 'local' | 'local-review' | 'ordinary'
type AuthIconName = 'arrow' | 'check' | 'eye' | 'key' | 'lock' | 'shield' | 'user' | 'clusters' | 'gitops' | 'spark'

const providers = [
  { id: 'openkubes', name: 'OpenKubes Identity', detail: 'Recommended · OIDC federation' },
  { id: 'enterprise', name: 'Enterprise OIDC', detail: 'Configured organization provider' },
]

function AuthIcon({ name, size = 18 }: { name: AuthIconName; size?: number }) {
  const paths: Record<AuthIconName, ReactNode> = {
    arrow: <><path d="M5 12h14m-5-5 5 5-5 5"/></>,
    check: <><path d="m5 12 4 4L19 6"/></>,
    eye: <><path d="M2.5 12s3.5-6 9.5-6 9.5 6 9.5 6-3.5 6-9.5 6-9.5-6-9.5-6Z"/><circle cx="12" cy="12" r="2.5"/></>,
    key: <><circle cx="8" cy="15" r="4"/><path d="m11 12 8-8m-3 3 2 2"/></>,
    lock: <><rect x="5" y="10" width="14" height="11" rx="2"/><path d="M8 10V7a4 4 0 0 1 8 0v3"/></>,
    shield: <><path d="M12 3 20 6v5c0 5-3.5 8.5-8 10-4.5-1.5-8-5-8-10V6l8-3Z"/><path d="m9 12 2 2 4-5"/></>,
    user: <><circle cx="12" cy="8" r="4"/><path d="M5 21a7 7 0 0 1 14 0"/></>,
    clusters: <><path d="m12 3 8 4.5-8 4.5-8-4.5L12 3Z"/><path d="m4 12 8 4.5 8-4.5"/><path d="m4 16.5 8 4.5 8-4.5"/></>,
    gitops: <><circle cx="6" cy="6" r="2.5"/><circle cx="6" cy="18" r="2.5"/><circle cx="18" cy="9" r="2.5"/><path d="M6 8.5v7M18 11.5c0 3-3 4-9.5 5"/></>,
    spark: <><path d="m12 3 1.6 4.4L18 9l-4.4 1.6L12 15l-1.6-4.4L6 9l4.4-1.6L12 3Z"/><path d="m18 15 .8 2.2L21 18l-2.2.8L18 21l-.8-2.2L15 18l2.2-.8L18 15Z"/></>,
  }
  return <svg aria-hidden="true" width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">{paths[name]}</svg>
}

function AuthorityName() {
  return <>{useBrandTerms().authorityName}</>
}

function BrandShortName() {
  return <>{useBranding().productShortName}</>
}

const PILLARS: Array<[AuthIconName, string]> = [['clusters', 'Multi-Cluster'], ['lock', 'Secure Access'], ['gitops', 'GitOps Native'], ['spark', 'AI-Native Vision']]

function BrandedLoginShell({ authMode, children }: { authMode: AuthMode; children: ReactNode }) {
  const live = authMode !== 'prototype'
  const branding = useBranding()
  const { headline, positioning } = branding.login
  return <main className="auth-shell">
    <section className="auth-story" aria-label={`${branding.productShortName} trust model`}>
      <div className="auth-brand"><img src={branding.logoUrl} alt={branding.logoAlt}/><span><strong>{branding.productShortName}</strong><small>{branding.productTagline}</small></span></div>
      {positioning && <p className="auth-positioning">{positioning.map((line, index) => <span key={index}>{line}</span>)}</p>}
      <div className="auth-story-copy">{!positioning && <span className="auth-kicker">{branding.login.kicker}</span>}<h2>{headline.map((line, index) => index === headline.length - 1 ? <em key={index}>{line}</em> : <span key={index}>{line}<br/></span>)}</h2><p>{branding.login.text}</p></div>
      {/* Product pillars. "AI-Native Vision" names a direction, not an available AI feature. */}
      <ul className="auth-pillars" aria-label="Product pillars">{PILLARS.map(([icon, label]) => <li key={label}><AuthIcon name={icon} size={17}/>{label}</li>)}</ul>
      <p className="auth-story-foot">{branding.source === 'default' ? 'One engine. One CLI. One Console.' : live ? `${branding.productName} · Secure entry` : `${branding.productName} Prototype`}</p>
    </section>
    <section className="auth-panel" aria-label={`Sign in to ${branding.productShortName}`}>
      <div className="auth-card">
        <div className="auth-environment"><span className="auth-live-dot"/>{live
          // A live installation names no environment it cannot verify; the sign-in method stays visible on every screen size.
          ? <span><small>Sign-in</small><strong>{authMode === 'local' ? 'Local authentication' : authMode === 'bootstrap' ? 'Bootstrap authentication' : 'Federated authentication'}</strong></span>
          : <><span><small>Environment</small><strong>Community preview</strong></span><em>Prototype · no live auth</em></>}</div>

        {children}
      </div>
      <footer className="auth-panel-footer"><span>Privacy</span><span>Security</span><span>{branding.productShortName}</span><small>console.openkubes.io/v0alpha1</small></footer>
      <PoweredBy className="auth-powered-by"/>
    </section>
  </main>
}

function SessionReview({ session, title, onEnter, onBack }: { session: PrototypeSession; title: string; onEnter: () => void; onBack: () => void }) {
  return <>
    <div className="auth-heading auth-success-heading"><span className="auth-success-mark"><AuthIcon name="check" size={20}/></span><div><span className="auth-kicker">Identity verified · prototype</span><h1>{title}</h1><p>Review the identity context before entering this Console environment.</p></div></div>
    <dl className="auth-session-review">
      <div><dt>Identity</dt><dd>{session.identity}</dd></div>
      <div><dt>Source</dt><dd>{session.source}</dd></div>
      <div><dt>Assurance</dt><dd>{session.assurance}</dd></div>
      <div><dt>Session</dt><dd>{session.expiresIn}</dd></div>
      <div><dt>Environment</dt><dd><span className="auth-live-dot"/>Community preview</dd></div>
      {session.reason && <div><dt>Audit reason</dt><dd>{session.reason}</dd></div>}
    </dl>
    <div className="auth-boundary"><AuthIcon name="shield"/><div><strong>Identity is not authority</strong><p>Signing in does not approve a Contract, grant an operation, or bypass Policy and point-of-use authorization.</p></div></div>
    <button className="auth-primary" type="button" onClick={onEnter}>Enter Console <AuthIcon name="arrow"/></button>
    <button className="auth-text-button" type="button" onClick={onBack}>Use a different sign-in method</button>
  </>
}

function ExceptionalAuthEntry({ onAuthenticated, authMode = 'prototype', onStartOidc, onAuthenticateLocal, onAuthenticateOrdinary, exceptionalAccess = true, serviceError, onRetry }: {
  onAuthenticated: (session: PrototypeSession) => void
  authMode?: AuthMode
  onStartOidc?: () => void
  onAuthenticateOrdinary?: (credentials: LocalAccessCredentials) => Promise<PrototypeSession>
  exceptionalAccess?: boolean
  onAuthenticateLocal?: (credentials: LocalAccessCredentials) => Promise<PrototypeSession>
  serviceError?: string
  onRetry?: () => void
}) {
  const [stage, setStage] = useState<AuthStage>('entry')
  const [provider, setProvider] = useState(providers[0])
  const [username, setUsername] = useState('')
  const [password, setPassword] = useState('')
  const [reason, setReason] = useState('')
  const [acknowledged, setAcknowledged] = useState(false)
  const [showPassword, setShowPassword] = useState(false)
  const [error, setError] = useState('')
  const [authenticating, setAuthenticating] = useState(false)
  const live = authMode !== 'prototype'
  const oidcEnabled = authMode === 'oidc' || authMode === 'breakglass'
  const localEnabled = (authMode === 'bootstrap' || authMode === 'breakglass') && exceptionalAccess
  const availableProviders = live ? (oidcEnabled ? providers.slice(0, 1) : []) : providers
  const localTitle = authMode === 'bootstrap' ? 'Bootstrap access' : authMode === 'breakglass' ? 'Break-glass access' : 'Bootstrap / break-glass'
  const localSource = authMode === 'bootstrap' ? 'Local Bootstrap' : authMode === 'breakglass' ? 'Local Break-glass' : 'Local bootstrap / break-glass'
  const localReviewTitle = authMode === 'bootstrap' ? 'Review bootstrap session' : 'Review break-glass session'

  const oidcSession: PrototypeSession = {
    method: 'oidc',
    identity: import.meta.env.VITE_CONSOLE_PUBLIC_DEMO === 'true' && authMode === 'prototype' ? 'Demo Visitor' : 'Arash Kaffamanesh',
    source: provider.name,
    assurance: 'OIDC · MFA',
    expiresIn: '60 minutes · in-memory prototype',
  }
  const localSession: PrototypeSession = {
    method: 'local',
    identity: username,
    source: localSource,
    assurance: 'Password · elevated review required',
    expiresIn: '15 minutes · in-memory prototype',
    reason,
  }
  const localReady = username.trim().length > 0 && password.length > 0 && reason.trim().length >= 12 && acknowledged

  const reset = () => {
    setStage('entry')
    setPassword('')
    setReason('')
    setAcknowledged(false)
    setError('')
  }

  const reviewLocal = async (event: FormEvent) => {
    event.preventDefault()
    if (!localReady || authenticating) return
    if (localEnabled) {
      setAuthenticating(true)
      setError('')
      try {
        const authenticated = await onAuthenticateLocal?.({ username, password, reason: reason.trim() })
        if (!authenticated) throw new ConsoleAuthError('Exceptional local access is not enabled.', false)
        setPassword('')
        onAuthenticated(authenticated)
      } catch (failure) {
        setPassword('')
        setError(failure instanceof ConsoleAuthError ? failure.message : 'Exceptional local access could not be completed.')
      } finally {
        setAuthenticating(false)
      }
      return
    }
    if (username.trim().toLowerCase() === 'blocked') {
      setError('Access denied by the deterministic prototype policy. No account lookup or authentication request was made.')
      return
    }
    setError('')
    setPassword('')
    setStage('local-review')
  }

  return <>
    {stage === 'entry' && <>
      {authMode === "prototype" && import.meta.env.VITE_CONSOLE_PUBLIC_DEMO === "true" && <div role="note" aria-label="Simulated demo" className="auth-privacy"><strong>SIMULATED DEMO</strong> · Sample data only. No live infrastructure connected.</div>}
      <div className="auth-heading"><span className="auth-kicker">Welcome</span><h1>Welcome to <BrandShortName/></h1><p>{authMode === 'bootstrap' ? 'Use the reviewed bootstrap account to establish the platform before federation is configured.' : <>Sign in with a configured identity provider. Your provider verifies identity; <AuthorityName/> evaluates authority separately.</>}</p></div>
      {serviceError && <div className="auth-error" role="alert">{serviceError}{onRetry && <button type="button" className="auth-text-button" onClick={onRetry}>Retry session check</button>}</div>}
      {availableProviders.length > 0 && <div className="auth-provider-list" aria-label="Configured identity providers">
        {availableProviders.map((item, index) => <button type="button" className="auth-provider" key={item.id} onClick={() => { setProvider(item); setStage('oidc-redirect') }}><span className="auth-provider-mark">{index === 0 ? 'OK' : 'ID'}</span><span><strong>Continue with {item.name}</strong><small>{item.detail}</small></span><AuthIcon name="arrow"/></button>)}
      </div>}
      {authMode === 'breakglass' && onAuthenticateOrdinary && (
        <button type="button" className="auth-local-entry" onClick={() => setStage('ordinary')}>
          <AuthIcon name="user"/>
          <span><strong>Sign in with a Local account</strong></span>
          <AuthIcon name="arrow" size={16}/>
        </button>
      )}
      {(!live || localEnabled) && <>
        <div className="auth-divider"><span>Exceptional access</span></div>
        <button type="button" className="auth-local-entry" onClick={() => setStage('local')}><AuthIcon name="key"/><span><strong>Use a local account</strong><small>{authMode === 'bootstrap' ? 'Bootstrap only · audited' : authMode === 'breakglass' ? 'Break-glass only · audited' : 'Bootstrap / break-glass only · audited'}</small></span><AuthIcon name="arrow" size={16}/></button>
      </>}
      <p className="auth-privacy"><AuthIcon name="lock" size={14}/>No fleet or infrastructure data is exposed before sign-in.</p>
    </>}

    {stage === 'ordinary' && authMode === 'breakglass' && onAuthenticateOrdinary &&
      <OrdinaryLocalLogin onAuthenticated={onAuthenticated} onAuthenticateLocal={onAuthenticateOrdinary} onBack={reset}/>}
    {stage === 'oidc-redirect' && <>
      <button className="auth-back" type="button" onClick={reset}>← All sign-in methods</button>
      <div className="auth-heading"><span className="auth-kicker">Federated sign-in</span><h1>Continue to {provider.name}</h1><p>{oidcEnabled ? 'The Console redirects to the configured provider.' : 'The production Console will redirect to the configured provider.'} <AuthorityName/> never receives your provider password.</p></div>
      <div className="auth-flow-card"><span className="auth-provider-mark">OK</span><div><small>Protocol</small><strong>Authorization Code + PKCE</strong></div><div><small>Return</small><strong>Server-side session boundary</strong></div></div>
      <ol className="auth-flow-steps"><li><span>1</span><div><strong>Redirect to identity provider</strong><p>Provider performs authentication and MFA.</p></div></li><li><span>2</span><div><strong>Validate secure return</strong><p>State, nonce, issuer, audience, and PKCE are checked server-side.</p></div></li><li><span>3</span><div><strong>Create bounded Console session</strong><p>No token is stored in browser storage.</p></div></li></ol>
      <button className="auth-primary" type="button" onClick={() => oidcEnabled ? onStartOidc?.() : setStage('oidc-review')}>{oidcEnabled ? 'Continue to identity provider' : 'Simulate identity provider return'} <AuthIcon name="arrow"/></button>
      <p className="auth-simulation">{oidcEnabled ? 'Secure redirect · server-side PKCE, State, Nonce, and session boundary' : 'Simulation only · no redirect, token, cookie, or network request'}</p>
    </>}

    {stage === 'oidc-review' && <SessionReview session={oidcSession} title="Identity verified" onEnter={() => onAuthenticated(oidcSession)} onBack={reset}/>}

    {stage === 'local' && <>
      <button className="auth-back" type="button" onClick={reset}>← Back to sign-in</button>
      <div className="auth-heading"><span className="auth-kicker auth-kicker-warning">Exceptional access</span><h1>{localTitle}</h1><p>Use a local account only when federation is not yet configured or unavailable.</p></div>
      <div className="auth-warning"><AuthIcon name="shield"/><div><strong>This is not the everyday login path</strong><p>{localEnabled ? 'This attempt is rate-limited, short-lived, reason-bound, and recorded as durable audit Evidence by the BFF.' : 'A production attempt requires rate limiting, MFA where available, short expiry, immutable audit evidence, and an operational reason.'}</p></div></div>
      <form className="auth-local-form" onSubmit={reviewLocal}>
        <label><span>Local username</span><input value={username} onChange={(event) => setUsername(event.target.value)} autoComplete="username" autoCapitalize="none" spellCheck={false} maxLength={128} placeholder="bootstrap-admin"/></label>
        <label><span>Password</span><span className="auth-password"><input type={showPassword ? 'text' : 'password'} value={password} onChange={(event) => setPassword(event.target.value)} autoComplete="current-password" maxLength={1024} placeholder="Enter local password"/><button type="button" onClick={() => setShowPassword((value) => !value)} aria-label={showPassword ? 'Hide password' : 'Show password'}><AuthIcon name="eye" size={17}/></button></span></label>
        <label><span>Operational reason</span><textarea value={reason} onChange={(event) => setReason(event.target.value)} placeholder="Why is federated access unavailable?" rows={3} minLength={12} maxLength={512}/><small>12–512 characters · immutable audit evidence · do not include secrets</small></label>
        <label className="auth-ack"><input type="checkbox" checked={acknowledged} onChange={(event) => setAcknowledged(event.target.checked)}/><span>I acknowledge this exceptional access would be time-bound and audited.</span></label>
        {error && <div className="auth-error" role="alert">{error}</div>}
        <button className="auth-primary" type="submit" disabled={!localReady || authenticating}>{localEnabled ? (authenticating ? 'Authenticating…' : 'Authenticate and enter Console') : 'Review local session'} <AuthIcon name="arrow"/></button>
      </form>
      <p className="auth-simulation">{localEnabled ? 'Credentials are sent only to the same-origin exceptional-access BFF boundary.' : <>Prototype hint: username <code>blocked</code> demonstrates a denied attempt.</>}</p>
    </>}

    {stage === 'local-review' && <SessionReview session={localSession} title={localReviewTitle} onEnter={() => onAuthenticated(localSession)} onBack={reset}/>}
  </>
}

// Forced first-sign-in enrolment (mandatory Local TOTP). The secret is shown once, kept in memory only, and the user
// signs in again with password and a later code after confirming.
function MfaEnrolmentStep({ onDone, onCancel, enrol = enrolMfa, confirm = confirmMfa }: {
  onDone: () => void
  onCancel: () => void
  enrol?: () => Promise<MfaEnrolment>
  confirm?: (code: string) => Promise<void>
}) {
  const [enrolment, setEnrolment] = useState<MfaEnrolment | null>(null)
  const [code, setCode] = useState('')
  const [error, setError] = useState('')
  const [pending, setPending] = useState(false)
  const start = async () => {
    setPending(true); setError('')
    try { setEnrolment(await enrol()) } catch (failure) { setError(failure instanceof ConsoleAuthError ? failure.message : 'Authenticator enrolment could not be started.') }
    finally { setPending(false) }
  }
  const submit = async (event: FormEvent) => {
    event.preventDefault()
    if (pending) return
    setPending(true); setError('')
    try { await confirm(code); setEnrolment(null); onDone() }
    catch (failure) { setError(failure instanceof ConsoleAuthError ? failure.message : 'The code was not accepted.') }
    finally { setCode(''); setPending(false) }
  }
  return <>
    <button className="auth-back" type="button" onClick={onCancel}>← Back to sign-in</button>
    <div className="auth-heading"><span className="auth-kicker">Two-factor authentication</span><h1>Set up an authenticator</h1><p>Your account needs an authenticator app before you can use the Console. The setup code is shown only once.</p></div>
    {!enrolment ? <>
      {error && <div className="auth-error" role="alert">{error}</div>}
      <button className="auth-primary" type="button" disabled={pending} onClick={() => void start()}>{pending ? 'Preparing…' : 'Show authenticator secret'}</button>
    </> : <form className="auth-local-form" onSubmit={submit}>
      {/* The QR code is drawn locally from the otpauth URI: no image service, no network request, nothing stored. */}
      <figure className="totp-qr-figure">
        <TotpQrCode uri={enrolment.otpauthUri} label={`QR code to add ${enrolment.account || 'your account'} to an authenticator app`}/>
        <figcaption>Scan with your authenticator app. Can&apos;t scan? Enter the setup key below instead.</figcaption>
      </figure>
      <label><span>Setup key</span><input readOnly value={enrolment.secret} aria-label="Setup key" spellCheck={false}/><small>Add it as a time-based key: SHA-1, 6 digits, 30 seconds.</small></label>
      <label><span>Authenticator URI</span><textarea readOnly value={enrolment.otpauthUri} aria-label="Authenticator URI" rows={3} spellCheck={false}/></label>
      <label><span>Authenticator code</span><input required inputMode="numeric" pattern="[0-9]{6}" maxLength={6} autoComplete="one-time-code" value={code} onChange={(e) => setCode(e.target.value.replace(/\D/g, ''))}/></label>
      {error && <div className="auth-error" role="alert">{error}</div>}
      <button className="auth-primary" disabled={pending || code.length !== 6} type="submit">{pending ? 'Confirming…' : 'Confirm authenticator'}</button>
    </form>}
  </>
}

function OrdinaryLocalLogin({ onAuthenticated, onAuthenticateLocal, serviceError, onRetry, federated, onBack }: {
  onAuthenticated: (session: PrototypeSession) => void
  onAuthenticateLocal?: (credentials: LocalAccessCredentials) => Promise<PrototypeSession>
  federated?: () => void
  onBack?: () => void
  serviceError?: string
  onRetry?: () => void
}) {
  const [username, setUsername] = useState('')
  const [password, setPassword] = useState('')
  const [code, setCode] = useState('')
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [pending, setPending] = useState(false)
  const [enrolling, setEnrolling] = useState(false)
  // An explicit enrolment action for accounts without an authenticator where the policy makes it optional (isolated
  // development). The server ignores it for enrolled accounts and already forces enrolment where one is required.
  const submit = async (event: FormEvent, setUpAuthenticator = false) => {
    event.preventDefault()
    if (pending) return
    setPending(true)
    setError(''); setNotice('')
    try {
      const credentials: LocalAccessCredentials & { enrolMfa?: true } = { username, password, reason: '',
        ...(code ? { code } : setUpAuthenticator ? { enrolMfa: true } : {}) }
      const session = await onAuthenticateLocal?.(credentials)
      if (!session) throw new Error()
      setPassword('')
      onAuthenticated(session)
    } catch (failure) {
      if (failure instanceof MfaEnrolmentRequiredError) setEnrolling(true)
      else setError('Local sign-in could not be completed.')
    }
    finally { setPassword(''); setCode(''); setPending(false) }
  }
  if (enrolling) return <MfaEnrolmentStep onCancel={() => setEnrolling(false)}
    onDone={() => { setEnrolling(false); setNotice('Authenticator enrolled. Sign in with your password and the next code from your authenticator.') }}/>
  return <>
    {onBack && <button className="auth-back" type="button" onClick={onBack}>← Back to sign-in</button>}
    <div className="auth-heading"><span className="auth-kicker">Local sign-in</span><h1>Sign in to <BrandShortName/></h1><p>{onBack ? 'Enter your Local username and password.' : federated ? 'Local sign-in requires your password and a possession factor: an authenticator code or an approved client certificate.' : 'Local account: your username and password, plus an authenticator code (TOTP) when your organization requires one.'}</p></div>
    {serviceError && <div className="auth-error" role="alert">{serviceError}{onRetry && <button type="button" className="auth-text-button" onClick={onRetry}>Retry session check</button>}</div>}
    {federated && <button className="auth-primary" type="button" onClick={federated}>Continue with identity provider</button>}
    <form className="auth-local-form" onSubmit={submit}>
      <label><span>Username</span><input required value={username} onChange={(e) => setUsername(e.target.value)} autoComplete="username" autoCapitalize="none" maxLength={32}/></label>
      <label><span>Password</span><input required type="password" value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="current-password" maxLength={256}/></label>
      <label><span>Authenticator code</span><input aria-label="Authenticator code" inputMode="numeric" pattern="[0-9]{6}" maxLength={6} autoComplete="one-time-code" value={code} onChange={(e) => setCode(e.target.value.replace(/\D/g, ''))}/><small>Optional unless your organization requires TOTP. Required and no authenticator yet? Leave it empty to set one up.</small></label>

      {notice && <div className="auth-note" role="status">{notice}</div>}
      {error && <div className="auth-error" role="alert">{error}</div>}
      <button className="auth-primary" disabled={pending} type="submit">{pending ? 'Signing in…' : 'Sign in'}</button>
      {!code && <button className="auth-text-button" type="button" disabled={pending || !username || !password}
        onClick={event => { const form = event.currentTarget.form; if (form?.reportValidity()) void submit(event, true) }}>
        No authenticator yet? Sign in and set one up</button>}
    </form><p className="auth-privacy">Signing in grants no Kubernetes privileges.{localUsersEnabled && <> Have a one-time code? <a href="#/set-password">Set your password</a>.</>}</p>
  </>
}

export default function AuthEntry(props: Parameters<typeof ExceptionalAuthEntry>[0]) {
  return <BrandedLoginShell authMode={props.authMode ?? 'prototype'}>
    {props.authMode === 'local' || props.authMode === 'local-oidc' ? <OrdinaryLocalLogin {...props} federated={props.authMode === 'local-oidc' ? props.onStartOidc : undefined}/> : <ExceptionalAuthEntry {...props}/>}
  </BrandedLoginShell>
}
