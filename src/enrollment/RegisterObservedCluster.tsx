import { useEffect, useState } from 'react'
import { changeEnrollment, enrollmentPath as path } from './connectionApi'

type Route = { id: string; clusterName: string }
type Connection = { clusterName: string; expiresAt: string; state: 'Current' | 'Stale' | 'Expired' | 'WaitingForObservation' | 'WaitingForInstallation' }
type Producer = { version?: string; image?: string }
type Options = { routes: Route[]; outbound?: { environmentId: string; receiverUrl?: string; namespace?: string; producer?: Producer; connections: Connection[] } }
type Enrollment = { intent: string; expiresAt: string; installerSha256: string }
const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`
const dnsLabel = '[a-z0-9](?:[a-z0-9\\-]{0,61}[a-z0-9])?'
type Tone = 'success' | 'warning' | 'danger' | 'info'
// What each verified connection state means and what the operator does next. States come from the Console, never the browser.
const states: Record<Connection['state'], { tone: Tone; title: string; action: string }> = {
  Current: { tone: 'success', title: 'Connected. The cluster identity and its first current observation were verified.',
    action: 'Open the cluster to see its observed state.' },
  Stale: { tone: 'warning', title: 'Connected, but the latest observation is stale.',
    action: 'Check that the Producer pods are running and that the cluster can still reach the receiver URL.' },
  Expired: { tone: 'danger', title: 'This install command expired before the installer connected.',
    action: 'Go back and start a new connection. Nothing was registered.' },
  WaitingForObservation: { tone: 'info', title: 'Cluster identity verified. Waiting for the first observation.',
    action: 'The Producer usually reports within a minute. If it does not, check its pods and outbound access to the receiver URL.' },
  WaitingForInstallation: { tone: 'info', title: 'Waiting for the installer to connect.',
    action: 'Run the install command. The installer asks your signed-in Console browser to authorize it.' },
}
const STEPS = ['Connect', 'Install', 'Verify'] as const

async function loadOptions(signal: AbortSignal): Promise<Options> {
  const response = await fetch(path, { signal })
  if (!response.ok) throw new Error('This session cannot register a cluster.')
  return response.json()
}

export function RegisterObservedCluster({ openRegisteredCluster }: { openRegisteredCluster: (name: string) => Promise<void> }) {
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
  const verifying = Boolean(connection && connection.state !== 'WaitingForInstallation' && connection.state !== 'Expired')
  const step = !enrollment ? 0 : connected ? 3 : verifying ? 2 : 1
  const state: Connection['state'] = connected ? 'Current' : expired ? 'Expired' : connection?.state ?? 'WaitingForInstallation'
  const facts = method === 'Outbound' ? outbound : undefined
  // Pull is always shown; it can be chosen only with a route the administrator authorized in the Helm values.
  const pullAvailable = Boolean(options?.routes.length)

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
      const response = await changeEnrollment(operation, input)
      if (response.status === 409 && operation === 'POST') throw new Error('That cluster name or route already has a connection. Check the cluster list or resume the original installation.')
      if (response.status === 409) throw new Error('The management lifecycle or primary catalogue protects this connection.')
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
      <div><span className="eyebrow">Fleet</span><h1 id="register-observed-cluster">Register Existing Cluster</h1>
        <p>Connect any conformant Kubernetes cluster for read-only observation. Its owner keeps lifecycle control.</p></div>
    </header>
    <ol className="stepper registration-stepper" aria-label="Registration progress">
      {STEPS.map((name, index) => <li key={name}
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
              <label className={!pullAvailable ? 'disabled' : method === 'Pull' ? 'selected' : ''}>
                <input type="radio" name="connection" checked={pullAvailable && method === 'Pull'} disabled={!pullAvailable}
                  aria-describedby={pullAvailable ? undefined : 'pull-setup'} onChange={() => { if (pullAvailable) setMethod('Pull') }}/>
                <span><strong>Private mTLS pull</strong><small>{pullAvailable ? 'Use an existing, authorized private route.'
                  : 'Not available: no authorized private route is configured.'}</small></span>
              </label>
            </div></fieldset>
            {!pullAvailable && <div className="connection-setup" id="pull-setup" role="note">
              <strong>Set up private mTLS pull</strong>
              <p>An administrator authorizes each private route in the Console Helm values under <code>registration.pull.routes</code>: the
                Producer endpoint, the cluster's pinned <code>kube-system</code> UID, a client-certificate Secret with the Console's SPIFFE
                identity, and a NetworkPolicy egress rule to that endpoint. After a Helm upgrade the route appears here.</p>
              <p>See &ldquo;Register Existing Cluster and native access&rdquo; in the Console Helm chart README.</p>
            </div>}
            <div className="form-grid">{method === 'Outbound' && outbound ? <>
              <label><span>Cluster name</span><input value={clusterName} required maxLength={63} pattern={dnsLabel}
                onChange={event => setClusterName(event.target.value)} /><small>Use a unique, lowercase Kubernetes-compatible name.</small></label>
              <label><span>Environment</span><input value={outbound.environmentId} readOnly /></label>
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
          <p>{method === 'Outbound' ? 'Switch kubectl to the target cluster, then run the command once. Keep the Console signed in in your default browser: the installer uses that session to authorize itself.' : 'Run the command in the terminal for this Kubernetes context. The installer will verify the context and ask you to sign in with the same account.'}</p>
          {facts && <dl className="registration-facts" aria-label="Installation details">
            <div><dt>Receiver URL</dt><dd>{facts.receiverUrl ?? 'Configured by the Console'}</dd></div>
            <div><dt>Namespace</dt><dd>{facts.namespace ?? 'Configured by the Console'}</dd></div>
            <div><dt>Producer</dt><dd>{facts.producer?.version ? `Version ${facts.producer.version}` : 'Pinned release'}
              {facts.producer?.image && <small title={facts.producer.image}> · image pinned by digest</small>}</dd></div>
          </dl>}
          <label className="form-grid"><span>Install command</span><textarea className="contract-preview" aria-label="Install command" readOnly value={command} rows={6}/></label>
          <p><small>Install by <time dateTime={enrollment.expiresAt}>{new Date(enrollment.expiresAt).toLocaleTimeString()}</time>. The command works once.</small></p>
          <div className="registration-status" data-tone={states[state].tone} role="status" aria-label="Connection status">
            <strong>{states[state].title}</strong><span>{states[state].action}</span>
            {facts?.namespace && (state === 'Stale' || state === 'WaitingForObservation') &&
              <code>kubectl get pods --namespace {facts.namespace}</code>}
          </div>
          <footer className="form-actions">
            <button type="button" className="secondary-button" onClick={() => { setEnrollment(undefined); setStatus('') }}>Back</button>
            {connected ? <button type="button" className="primary-button" onClick={() => void openRegisteredCluster(displayName).catch(error => setStatus(error.message))}>Open {displayName}</button>
              : <button type="button" className="primary-button" disabled={expired} onClick={() => {
                void navigator.clipboard.writeText(command).then(() => setStatus('Install command copied.'), () => setStatus('Select and copy the install command.'))
              }}>Copy install command</button>}
          </footer>
          {method === 'Outbound' && !connected && <p><button type="button" className="text-button" disabled={busy} onClick={() => {
            if (window.confirm(`Revoke the Console connection for ${displayName}?`)) void mutate('DELETE')
          }}>Revoke connection</button></p>}
        </>}
        {method === 'Pull' && routeId && <p><button type="button" className="text-button" disabled={busy} onClick={() => {
          if (window.confirm('Revoke the Console connection for the selected cluster?')) void mutate('DELETE')
        }}>Revoke connection</button>{enrollment && <> · <a href="#/clusters">View clusters</a></>}</p>}
        {status && <p role="status">{status}</p>}
      </section>
      <aside className="registration-aside">
        <section className="panel registration-prerequisites" aria-labelledby="registration-prerequisites">
          <span className="eyebrow">Before you start</span><h2 id="registration-prerequisites">Prerequisites</h2>
          <ul>
            <li>A Kubernetes cluster from any distribution or provider, including externally managed clusters.</li>
            <li><code>kubectl</code> and <code>helm</code> 3 on your workstation, with a context that can create a namespace, a Secret and the Producer's read-only RBAC.</li>
            <li><code>node</code> 20 or later, <code>curl</code> and <code>shasum</code> to fetch and verify the installer.</li>
            {method === 'Outbound' ? <li>Outbound HTTPS from the cluster to the receiver URL. No inbound route to the cluster is needed.</li>
              : <li>The private route selected below, already authorized by your administrator.</li>}
            <li>This browser signed in to the Console with permission to register clusters.</li>
          </ul>
        </section>
        <section className="panel guardrail-panel registration-guardrails">
          <span className="eyebrow">Connection scope</span><h2>Observe only</h2>
          <p>The Producer authenticates with its own mutual-TLS certificate. The Console verifies the cluster identity and its first observation before showing the cluster.</p>
          <p>The Console never receives a kubeconfig. You can revoke the connection at any time, and lifecycle authority stays with the cluster owner.</p>
        </section>
      </aside>
    </div>
  </section>
}
