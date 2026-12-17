import { useEffect, useState } from 'react'
import { csrfToken } from '../auth/authClient'

type Route = { id: string; clusterName: string }
type Connection = { clusterName: string; expiresAt: string; state: 'Current' | 'Stale' | 'Expired' | 'WaitingForObservation' | 'WaitingForInstallation' }
type Options = { routes: Route[]; outbound?: { environmentId: string; connections: Connection[] } }
type Enrollment = { intent: string; expiresAt: string; installerSha256: string }
const path = '/api/console/v0/enrollment'
const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`
const dnsLabel = '[a-z0-9](?:[a-z0-9\\-]{0,61}[a-z0-9])?'
const states: Record<Connection['state'], string> = {
  Current: 'Connected. The first current observation was verified.',
  Stale: 'Observation is stale. Waiting for fresh data.',
  Expired: 'This install command has expired. Start a new connection.',
  WaitingForObservation: 'Cluster identity verified. Waiting for the first observation.',
  WaitingForInstallation: 'Waiting for installation and terminal sign-in.',
}

async function loadOptions(signal: AbortSignal): Promise<Options> {
  const response = await fetch(path, { signal })
  if (!response.ok) throw new Error('This session cannot register a cluster.')
  return response.json()
}

export function RegisterObservedCluster({ lifecycleAvailable, openRegisteredCluster }: {
  lifecycleAvailable: boolean; openRegisteredCluster: (name: string) => Promise<void>
}) {
  const [options, setOptions] = useState<Options>()
  const [method, setMethod] = useState<'Outbound' | 'Pull'>('Outbound')
  const [routeId, setRouteId] = useState('')
  const [clusterName, setClusterName] = useState('')
  const [enrollment, setEnrollment] = useState<Enrollment>()
  const [status, setStatus] = useState('Loading authorized connection methods…')
  const [busy, setBusy] = useState(false)
  const [expired, setExpired] = useState(false)
  const outbound = options?.outbound
  const displayName = method === 'Outbound' ? clusterName : options?.routes.find(route => route.id === routeId)?.clusterName ?? ''
  const connection = outbound?.connections.find(item => item.clusterName === displayName)
  const connected = method === 'Outbound' && connection?.state === 'Current'
  const step = enrollment ? 1 : 0

  useEffect(() => {
    const request = new AbortController()
    void loadOptions(request.signal).then(result => {
      setOptions(result)
      setMethod(result.outbound ? 'Outbound' : 'Pull')
      setRouteId(result.routes[0]?.id ?? '')
      setStatus(result.outbound || result.routes.length ? '' : 'No authorized connection method is available.')
    }).catch(error => { if (!request.signal.aborted) setStatus(error.message) })
    return () => request.abort()
  }, [])

  useEffect(() => {
    if (!enrollment || connected) return
    let active = true
    let request: AbortController | undefined
    let next: number | undefined
    const poll = async () => {
      request = new AbortController()
      try {
        const result = await loadOptions(request.signal)
        if (active) setOptions(result)
      } catch { if (active) setStatus('Connection status is temporarily unavailable. The Console will retry.') }
      if (!active) return
      if (Date.now() >= Date.parse(enrollment.expiresAt)) setExpired(true)
      else next = window.setTimeout(() => { void poll() }, 3000)
    }
    void poll()
    return () => { active = false; request?.abort(); window.clearTimeout(next) }
  }, [enrollment, connected])

  const mutate = async (operation: 'POST' | 'DELETE') => {
    setBusy(true)
    setStatus('')
    const input = method === 'Outbound' ? { method, clusterName, environmentId: outbound?.environmentId } : { routeId }
    try {
      const csrf = csrfToken(document.cookie)
      if (!csrf) throw new Error('Sign in again before changing a cluster connection.')
      const response = await fetch(path, { method: operation, headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrf }, body: JSON.stringify(input) })
      if (response.status === 409 && operation === 'POST') throw new Error('That cluster name or route already has a connection. Check the cluster list or resume the original installation.')
      if (response.status === 409) throw new Error('Move the primary catalogue to a different source before revoking this connection.')
      if (!response.ok) throw new Error('The Console refused this change.')
      if (operation === 'POST') { setExpired(false); setEnrollment(await response.json() as Enrollment) }
      else { setEnrollment(undefined); setStatus('The Console connection was revoked.') }
    } catch (error) {
      setStatus(error instanceof Error ? error.message : 'The enrollment request failed.')
    } finally { setBusy(false) }
  }

  const command = enrollment && [
    '(umask 077; installer=$(mktemp -d) || exit 1; trap \'rm -f "$installer/enroll.mjs"; rmdir "$installer"\' EXIT;',
    `curl --fail --silent --show-error ${quote(`${window.location.origin}${path}/installer`)} -o "$installer/enroll.mjs" &&`,
    `printf '%s  %s\\n' ${quote(enrollment.installerSha256)} "$installer/enroll.mjs" | shasum -a 256 -c - &&`,
    'node "$installer/enroll.mjs"',
    `--origin ${quote(window.location.origin)} --intent ${quote(enrollment.intent)} --context "$(kubectl config current-context)")`,
  ].join(' ')

  return <section className="registration-observation" aria-labelledby="register-observed-cluster">
    <header className="page-title">
      <div><span className="eyebrow">External fleet</span><h1 id="register-observed-cluster">Register Existing Cluster</h1>
        <p>Connect an existing Kubernetes cluster for read-only observation.</p></div>
      {lifecycleAvailable && <a className="secondary-button" href="#/register-lifecycle">Lifecycle registration draft</a>}
    </header>
    <ol className="stepper registration-stepper" aria-label="Registration progress">
      {['Connect', 'Install & Connect'].map((name, index) => <li key={name}
        className={index === step ? 'active' : index < step ? 'done' : ''} aria-current={index === step ? 'step' : undefined}>
        <span>{index < step ? '✓' : index + 1}</span><strong>{name}</strong></li>)}
    </ol>
    <div className="create-layout registration-layout">
      <section className="panel create-main registration-main">
        {!enrollment && <form onSubmit={event => { event.preventDefault(); void mutate('POST') }}>
          <div className="panel-title"><h2>Cluster connection</h2><span className="ownership-badge">External ownership</span></div>
          {options && <>
            <fieldset className="connection-fieldset"><legend>Connection method</legend><div className="connection-options">
              {outbound && <label className={method === 'Outbound' ? 'selected' : ''}>
                <input type="radio" name="connection" checked={method === 'Outbound'} onChange={() => setMethod('Outbound')}/>
                <span><strong>Outbound connector</strong><small>The producer connects to the Console over mTLS. No inbound cluster route is required.</small></span>
              </label>}
              {options.routes.length > 0 && <label className={method === 'Pull' ? 'selected' : ''}>
                <input type="radio" name="connection" checked={method === 'Pull'} onChange={() => setMethod('Pull')}/>
                <span><strong>Private mTLS pull</strong><small>Use an existing, authorized private route.</small></span>
              </label>}
            </div></fieldset>
            <div className="form-grid">{method === 'Outbound' && outbound ? <>
              <label><span>Cluster name</span><input value={clusterName} required maxLength={63} pattern={dnsLabel}
                onChange={event => setClusterName(event.target.value)} /><small>Use a unique, lowercase Kubernetes-compatible name.</small></label>
              <label><span>Environment</span><select value={outbound.environmentId}><option>{outbound.environmentId}</option></select></label>
            </> : options.routes.length > 0 && <label><span>Private cluster route</span><select value={routeId} onChange={event => setRouteId(event.target.value)}>
              {options.routes.map(route => <option key={route.id} value={route.id}>{route.clusterName}</option>)}
            </select></label>}</div>
            <footer className="form-actions">
              <button type="submit" className="primary-button" disabled={busy || (method === 'Outbound' ? !outbound || !clusterName : !routeId)}>Get install command</button>
            </footer>
          </>}
        </form>}
        {command && enrollment && <>
          <div className="panel-title"><h2>Install the OpenKubes Producer</h2><span className="ownership-badge">{displayName}</span></div>
          <p>Run the command in the terminal for this Kubernetes context. The installer will verify the context and ask you to sign in with the same account.</p>
          <label className="form-grid"><span>Install command</span><textarea className="contract-preview" aria-label="Helm install command" readOnly value={command} rows={6}/></label>
          <p><small>Install by <time dateTime={enrollment.expiresAt}>{new Date(enrollment.expiresAt).toLocaleTimeString()}</time>.</small></p>
          <p role="status">{connected ? states.Current : expired ? states.Expired : connection ? states[connection.state] : states.WaitingForInstallation}</p>
          <footer className="form-actions">
            <button type="button" className="secondary-button" onClick={() => { setEnrollment(undefined); setStatus('') }}>Back</button>
            {connected ? <button className="primary-button" onClick={() => void openRegisteredCluster(displayName).catch(error => setStatus(error.message))}>Open cluster details</button>
              : <button type="button" className="primary-button" disabled={expired} onClick={() => {
                void navigator.clipboard.writeText(command).then(() => setStatus('Install command copied.'), () => setStatus('Select and copy the install command.'))
              }}>Copy install command</button>}
          </footer>
          {method === 'Outbound' && <p><button type="button" className="text-button" disabled={busy} onClick={() => {
            if (window.confirm(`Revoke the Console connection for ${displayName}?`)) void mutate('DELETE')
          }}>Revoke connection</button></p>}
        </>}
        {method === 'Pull' && routeId && <p><button type="button" className="text-button" disabled={busy} onClick={() => {
          if (window.confirm('Revoke the Console connection for the selected cluster?')) void mutate('DELETE')
        }}>Revoke connection</button>{enrollment && <> · <a href="#/clusters">View clusters</a></>}</p>}
        {status && <p role="status">{status}</p>}
      </section>
      <aside className="panel guardrail-panel registration-guardrails">
        <span className="eyebrow">Connection scope</span><h2>Observe only</h2>
        <p>Cluster identity and the first observation are verified before the Console displays the cluster. Lifecycle authority stays with the cluster owner.</p>
      </aside>
    </div>
  </section>
}
