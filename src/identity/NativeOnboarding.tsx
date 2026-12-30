import { useState, type FormEvent } from 'react'
import { LocalUsersError, type AssignableCluster, type createLocalUsersClient, type OnboardingStart, type OnboardingView, type Reauthentication } from './localUsersClient'

// UAM-3a (ADR-052 §16.3, decision D3): attended, owner-authorized onboarding from the Cluster access readiness list.
// Start (or renew): fresh authentication, then the owner script is shown once with its single-use code. Review: the
// verified, non-secret submission (fingerprints, checks, changes) to approve with fresh authentication or reject.
// Disable: removal of every access and kubeconfig on the cluster, confirmed before the cluster shows Disabled.
type Client = ReturnType<typeof createLocalUsersClient>
type Mode = 'start' | 'review' | 'disable' | undefined
const DEFAULT_AUDIENCE = 'https://kubernetes.default.svc.cluster.local'
const CHECK_TEXT: Record<string, string> = {
  claims: 'Token claims match the issuer and writer ServiceAccounts, one audience, at most one hour',
  authenticated: 'Both tokens authenticate at the API server over the submitted CA',
  'cluster-uid': 'The cluster is the registered one (kube-system UID)',
  'least-privilege': 'Neither identity holds more than the access setup grants',
  'setup-matches': 'The access setup objects match what the Console expects',
}
const CHANGE_TEXT: Record<string, string> = {
  apiServer: 'API server', caSha256: 'CA certificate', audience: 'Token audience', issuerUid: 'Issuer ServiceAccount (re-created)',
  writerUid: 'Writer ServiceAccount (re-created)', superAdminUid: 'Full administration ServiceAccount',
}

function ReauthenticationFields({ value, onChange }: { value: Reauthentication, onChange: (value: Reauthentication) => void }) {
  return <>
    <label><span>Your password</span><input type="password" autoComplete="current-password" required value={value.password}
      onChange={event => onChange({ ...value, password: event.target.value })}/></label>
    <label><span>Authenticator code (if you use one)</span><input inputMode="numeric" autoComplete="one-time-code" pattern="[0-9]{6}" value={value.code ?? ''}
      onChange={event => onChange({ ...value, code: event.target.value || undefined })}/></label>
  </>
}

export function NativeOnboardingActions({ cluster, onboarding, client, onChanged }: { cluster: AssignableCluster, onboarding?: OnboardingView, client: Client,
  onChanged: () => void }) {
  const [mode, setMode] = useState<Mode>()
  const [reauth, setReauth] = useState<Reauthentication>({ password: '' })
  const [audience, setAudience] = useState(cluster.audience ?? DEFAULT_AUDIENCE)
  const [superAdmin, setSuperAdmin] = useState(false)
  const [started, setStarted] = useState<OnboardingStart>()
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState<{ text: string, error: boolean }>()
  const request = onboarding?.requests.find(item => item.clusterId === cluster.clusterId)
  const managed = onboarding?.profiles.find(item => item.clusterId === cluster.clusterId)
  // A profile-file cluster is managed in its file (one credential source per cluster).
  if (cluster.source === 'ProfileFile' || !onboarding) return null
  const run = async (action: () => Promise<string | void>) => {
    setBusy(true)
    setMessage(undefined)
    try {
      const text = await action()
      if (text) setMessage({ text, error: false })
      setReauth({ password: '' })
      onChanged()
    } catch (failure) {
      setMessage({ text: failure instanceof LocalUsersError ? failure.message : 'The request could not be completed.', error: true })
    } finally { setBusy(false) }
  }
  // Renew sets full administration again (M2): the form starts from the cluster's current state, never silently off.
  const toggle = () => {
    if (mode !== 'start') setSuperAdmin(Boolean(managed?.fullAdministration))
    setMode(mode === 'start' ? undefined : 'start')
  }
  const start = (event: FormEvent) => {
    event.preventDefault()
    void run(async () => {
      const result = await client.startOnboarding({ clusterId: cluster.clusterId, ...(audience !== DEFAULT_AUDIENCE || cluster.audience ? { audience } : {}),
        ...(superAdmin ? { superAdminClusterAdmin: true } : {}), reauthentication: reauth })
      setStarted(result)
      setMode(undefined)
    })
  }
  const download = () => {
    if (!started) return
    const url = URL.createObjectURL(new Blob([started.script], { type: 'text/x-shellscript' }))
    const link = document.createElement('a')
    link.href = url
    link.download = `openkubes-native-access-${cluster.clusterName}.sh`
    link.click()
    window.setTimeout(() => URL.revokeObjectURL(url), 1000)
  }
  const label = cluster.clusterName

  return <div className="native-onboarding">
    <div className="native-onboarding-actions">
      {!request && !managed && cluster.state === 'NotSetUp' && <button type="button" className="secondary-button" disabled={busy}
        onClick={() => setMode(mode === 'start' ? undefined : 'start')} aria-expanded={mode === 'start'}>Set up Native Access on {label}</button>}
      {!request && managed?.state === 'Active' && <button type="button" className="secondary-button" disabled={busy}
        onClick={toggle} aria-expanded={mode === 'start'}>Renew credentials of {label}</button>}
      {request?.state === 'Submitted' && <button type="button" className="primary-button" disabled={busy}
        onClick={() => setMode(mode === 'review' ? undefined : 'review')} aria-expanded={mode === 'review'}>Review submission for {label}</button>}
      {request && <button type="button" className="secondary-button" disabled={busy}
        onClick={() => void run(async () => { await client.rejectOnboarding(request.id); return `The onboarding request for ${label} was rejected.` })}>
        {request.state === 'Open' ? `Cancel onboarding of ${label}` : `Reject submission for ${label}`}</button>}
      {managed?.state === 'Active' && <button type="button" className="secondary-button danger" disabled={busy}
        onClick={() => setMode(mode === 'disable' ? undefined : 'disable')} aria-expanded={mode === 'disable'}>Disable Native Access on {label}</button>}
    </div>
    {request?.state === 'Open' && <small>Waiting for the cluster owner to run the script (code valid until {new Date(request.expiresAt).toLocaleString()}).</small>}

    {mode === 'start' && <form className="local-users-form" aria-label={`${managed ? 'Renew' : 'Set up'} Native Access on ${label}`} onSubmit={start}>
      <p>The Console creates a single-use code (valid 30 minutes) and a script. The cluster owner reviews and runs it with their own kubectl
        credential: it applies the access setup and submits one-hour credentials for the Console’s issuer and writer. You then review and approve them.</p>
      <label><span>Token audience of this API server</span><input value={audience} onChange={event => setAudience(event.target.value.trim())} required maxLength={255}/></label>
      <label className="checkbox"><input type="checkbox" checked={superAdmin} onChange={event => setSuperAdmin(event.target.checked)}/>
        <span>{managed ? 'Keep full administration for Super Admins (cluster-admin) on this cluster' : 'Ask the owner to enable full administration for Super Admins (cluster-admin) on this cluster'}</span></label>
      {managed?.fullAdministration && !superAdmin && <small role="note">The owner’s script removes full administration from this cluster and ends every full-administration kubeconfig.</small>}
      <ReauthenticationFields value={reauth} onChange={setReauth}/>
      <button type="submit" className="primary-button" disabled={busy || !reauth.password}>Create code and script</button>
    </form>}

    {started && <section className="native-onboarding-script" aria-label={`Owner script for ${label}`}>
      <p><strong>Shown once.</strong> Give this script to the owner of {label}. It contains the single-use code, valid until {new Date(started.request.expiresAt).toLocaleString()}.</p>
      <textarea readOnly rows={8} value={started.script} aria-label="Owner script"/>
      <div className="native-onboarding-actions">
        <button type="button" className="secondary-button" onClick={download}>Download script</button>
        <button type="button" className="secondary-button" onClick={() => { void navigator.clipboard?.writeText(started.script) }}>Copy script</button>
        <button type="button" className="secondary-button" onClick={() => setStarted(undefined)}>Done</button>
      </div>
    </section>}

    {mode === 'review' && request?.submission && <form className="local-users-form" aria-label={`Review submission for ${label}`}
      onSubmit={event => { event.preventDefault(); void run(async () => { const result = await client.approveOnboarding(request.id, reauth); setMode(undefined)
        return `Native Access on ${label} is active (generation ${result.generation}). The Console renewed both credentials; the owner’s tokens are no longer used.` }) }}>
      {request.submissionLost && <p className="local-users-hint" role="note">The Console restarted after this submission; its tokens are gone. Reject it and start again.</p>}
      <dl className="native-onboarding-summary">
        <dt>API server</dt><dd>{request.submission.apiServer}</dd>
        <dt>CA certificate (SHA-256)</dt><dd><code>{request.submission.caSha256}</code></dd>
        <dt>Token audience</dt><dd>{request.submission.audience}</dd>
        <dt>Issuer ServiceAccount UID</dt><dd><code>{request.submission.issuerUid}</code></dd>
        <dt>Writer ServiceAccount UID</dt><dd><code>{request.submission.writerUid}</code></dd>
        {request.submission.superAdminUid && <><dt>Full administration</dt><dd>Enabled by the owner (ServiceAccount <code>{request.submission.superAdminUid}</code>)</dd></>}
        <dt>Approve before</dt><dd>{new Date(request.expiresAt).toLocaleString()}</dd>
      </dl>
      <ul aria-label="Verified">{request.submission.checks.map(check => <li key={check}>{CHECK_TEXT[check] ?? check}</li>)}</ul>
      {request.submission.changes && (request.submission.changes.length
        ? <p role="note">Changes from the current credentials: {request.submission.changes.map(change => CHANGE_TEXT[change] ?? change).join(', ')}.</p>
        : <p role="note">No change from the current credentials.</p>)}
      <ReauthenticationFields value={reauth} onChange={setReauth}/>
      <button type="submit" className="primary-button" disabled={busy || !reauth.password || request.submissionLost}>Approve</button>
    </form>}

    {mode === 'disable' && <form className="local-users-form" aria-label={`Disable Native Access on ${label}`}
      onSubmit={event => { event.preventDefault(); void run(async () => { const result = await client.disableNativeAccess(cluster.clusterId, reauth); setMode(undefined)
        return `Disabling Native Access on ${label}: ${result.removalsRequested} access removals requested, ${result.kubeconfigsQueued} kubeconfigs queued for revocation. `
          + 'The cluster shows Disabled only once Kubernetes confirmed every removal.' }) }}>
      <p>Every Viewer and Editor access and every kubeconfig on {label} is removed. Nothing new is issued from now on. Kubeconfigs issued earlier stay
        valid until they expire (at most one hour) unless the cluster owner deletes namespace openkubes-access.</p>
      <ReauthenticationFields value={reauth} onChange={setReauth}/>
      <button type="submit" className="primary-button danger" disabled={busy || !reauth.password}>Disable Native Access</button>
    </form>}
    {message && <p className={message.error ? 'local-users-error' : 'local-users-hint'} role={message.error ? 'alert' : 'status'}>{message.text}</p>}
  </div>
}
