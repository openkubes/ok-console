import { useEffect, useState } from 'react'
import { csrfToken } from '../auth/authClient'

type Route = { id: string; clusterName: string }
type Enrollment = { intent: string; expiresAt: string; installerSha256: string }
const path = '/api/console/v0/enrollment'
const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`

export function RegisterObservedCluster({ lifecycleAvailable }: { lifecycleAvailable: boolean }) {
  const [routes, setRoutes] = useState<Route[]>([])
  const [routeId, setRouteId] = useState('')
  const [enrollment, setEnrollment] = useState<Enrollment>()
  const [status, setStatus] = useState('Loading authorized cluster routes…')
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    const controller = new AbortController()
    void fetch(path, { signal: controller.signal }).then(async (response) => {
      if (!response.ok) throw new Error()
      const available = (await response.json()).routes as Route[]
      setRoutes(available)
      setRouteId(available[0]?.id ?? '')
      setStatus(available.length ? '' : 'No private cluster route is available to this session.')
    }).catch(() => {
      if (!controller.signal.aborted) setStatus('This session cannot register a cluster.')
    })
    return () => controller.abort()
  }, [])

  const mutate = async (method: 'POST' | 'DELETE') => {
    setBusy(true)
    setStatus('')
    setEnrollment(undefined)
    try {
      const csrf = csrfToken(document.cookie)
      if (!csrf) throw new Error('Sign in again before changing a cluster connection.')
      const response = await fetch(path, { method, headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrf }, body: JSON.stringify({ routeId }) })
      if (response.status === 409 && method === 'POST') throw new Error('This route already has an enrollment.')
      if (response.status === 409) throw new Error('Move the primary catalogue to a different source before revoking this connection.')
      if (!response.ok) throw new Error('The Console refused this change.')
      if (method === 'POST') setEnrollment(await response.json() as Enrollment)
      else setStatus('The cluster connection was revoked.')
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

  return <section className="panel" aria-labelledby="register-observed-cluster">
    <h1 id="register-observed-cluster">Register Existing Cluster</h1>
    <p>Install the read-only producer in your selected Kubernetes context.</p>
    {lifecycleAvailable && <p><a href="#/register-lifecycle">Draft a lifecycle registration</a></p>}
    {routes.length > 0 && <form onSubmit={event => { event.preventDefault(); void mutate('POST') }}>
      <label>Private cluster route <select value={routeId} onChange={event => { setRouteId(event.target.value); setEnrollment(undefined) }}>
        {routes.map(route => <option key={route.id} value={route.id}>{route.clusterName}</option>)}
      </select></label>
      <button type="submit" className="primary-button" disabled={busy || !routeId}>Get install command</button>
      <button type="button" className="secondary-button" disabled={busy || !routeId} onClick={() => {
        if (window.confirm('Revoke the Console connection for the selected cluster?')) void mutate('DELETE')
      }}>Revoke connection</button>
    </form>}
    {status && <p role="status">{status}</p>}
    {command && enrollment && <>
      <p>Run this command on a workstation with Helm, kubectl, Node.js, OpenSSL and access to the target context. Enrollment expires at <time dateTime={enrollment.expiresAt}>{new Date(enrollment.expiresAt).toLocaleTimeString()}</time>.</p>
      <textarea aria-label="Helm install command" readOnly value={command} rows={5}/>
      <button type="button" className="secondary-button" onClick={() => {
        void navigator.clipboard.writeText(command).then(() => setStatus('Install command copied.'), () => setStatus('Select and copy the install command.'))
      }}>Copy install command</button>
      <p>After installation, sign-in and the first verified observation, the cluster appears under <a href="#/clusters">Clusters</a>.</p>
    </>}
  </section>
}
