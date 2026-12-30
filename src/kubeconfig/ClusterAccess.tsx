import { useEffect, useRef, useState } from 'react'
import { csrfToken } from '../auth/authClient'

const requestOptions = { cache: 'no-store', credentials: 'same-origin', redirect: 'error' } as const
const localAvailabilityIntervalMs = 3000
// Native availability is re-checked while the panel is visible, after a failure and after a revoke (founder QA finding).
const nativeAvailabilityIntervalMs = 30_000
const objectUrlLifetimeMs = 60_000

// Copy is offered only where the browser can write the clipboard, so no credential is issued that cannot be delivered.
const clipboardWritable = () => window.isSecureContext === true &&
  ((typeof ClipboardItem === 'function' && typeof navigator.clipboard?.write === 'function') || typeof navigator.clipboard?.writeText === 'function')

type Method = 'native' | 'local' | 'federated'
// Exactly what the existing availability routes release: their denials stay deliberately generic.
type Availability =
  | { state: 'checking' }
  | { state: 'available', lifetimeSeconds?: number, clusterAdmin?: boolean }
  | { state: 'not-provisioned' }
  | { state: 'temporarily-unavailable', reason?: 'cluster-not-current' | 'issuer-starting' }
  | { state: 'unavailable' }
  | { state: 'local-accounts-only' }

const METHODS: Record<Method, { title: string, summary: string, revocable: boolean }> = {
  native: {
    title: 'Native Kubernetes access',
    summary: 'A Kubernetes ServiceAccount token for the access assigned to you on this cluster. Works with plain kubectl, expires on its own and can be revoked here.',
    revocable: true,
  },
  local: {
    title: 'Local Gateway access',
    summary: 'A Console-issued token for the Local Access Gateway of this cluster. It keeps working after you sign out until it expires or you revoke it.',
    revocable: true,
  },
  federated: {
    title: 'Federated OIDC access',
    summary: 'Contains no credentials: kubectl signs you in through your identity provider with kubelogin. Kubernetes RBAC decides what you may do.',
    revocable: false,
  },
}
const METHOD_ORDER: Method[] = ['native', 'local', 'federated']

const hours = (seconds?: number) => seconds && Number.isFinite(seconds) ? `${Math.round(seconds / 360) / 10} h` : undefined
const statusText = (method: Method, availability: Availability) => {
  switch (availability.state) {
    case 'checking': return 'Checking…'
    case 'available': return method === 'native' && hours(availability.lifetimeSeconds)
      ? `Available. Each kubeconfig is valid for ${hours(availability.lifetimeSeconds)}.${availability.clusterAdmin ? ' It grants full cluster administration, enabled by the cluster owner.' : ''}` : 'Available.'
    case 'not-provisioned': return 'Not provisioned on this cluster. A Super Admin assigns access to you.'
    case 'temporarily-unavailable': return availability.reason === 'cluster-not-current'
      ? 'Temporarily unavailable: the cluster is not reporting current data. Checking again automatically.'
      : availability.reason === 'issuer-starting' ? 'Temporarily unavailable: native access for this cluster is starting. Checking again automatically.'
        : 'Temporarily unavailable. Try again shortly.'
    case 'local-accounts-only': return 'For Local accounts only.'
    case 'unavailable': return 'Not offered for this cluster or your session.'
  }
}

// One panel for the three Get Kubeconfig models (Native, Local Gateway, Federated OIDC). Each model keeps its existing
// route, issuance and revocation contract; the BFF decides availability and authorizes every request.
// UAM-3a D1: `nativeOnly` shows only Native Kubernetes access (a session with Native Access and no Console access), with
// the cluster's name as the heading; several panels may then share one page.
export function ClusterAccess({ clusterId, preferLocal = false, nativeOnly = false, heading }: { clusterId: string; preferLocal?: boolean; nativeOnly?: boolean; heading?: string }) {
  const endpoint = `/api/console/v0/clusters/${encodeURIComponent(clusterId)}/kubeconfig`
  const endpoints: Record<Method, string> = {
    native: endpoint.replace(/kubeconfig$/, 'native-kubeconfig'),
    local: endpoint.replace(/kubeconfig$/, 'local-kubeconfig'),
    federated: endpoint,
  }
  const [availability, setAvailability] = useState<Record<Method, Availability>>({
    native: { state: 'checking' }, local: preferLocal ? { state: 'checking' } : { state: 'local-accounts-only' }, federated: { state: 'checking' },
  })
  const [busy, setBusy] = useState<Method>()
  const [notice, setNotice] = useState<{ method: Method, text: string }>()
  const request = useRef<AbortController>(null)
  const recheck = useRef<(method: Method) => void>(() => {})
  const pendingUrls = useRef(new Map<string, number>())

  useEffect(() => {
    const controller = new AbortController()
    request.current = controller
    let timer: number | undefined
    const check = async (target: string): Promise<Availability> => {
      try {
        const response = await fetch(`${target}-availability`, { ...requestOptions, signal: controller.signal })
        const body = await response.json().catch(() => undefined)
        if (response.ok && body?.available === true) return { state: 'available', lifetimeSeconds: typeof body.lifetimeSeconds === 'number' ? body.lifetimeSeconds : undefined,
          ...(body.access === 'cluster-admin' ? { clusterAdmin: true } : {}) }
        if (body?.error?.code === 'NOT_PROVISIONED') return { state: 'not-provisioned' }
        const reason = body?.error?.reason
        return response.status === 503 ? { state: 'temporarily-unavailable', ...(reason === 'cluster-not-current' || reason === 'issuer-starting' ? { reason } : {}) }
          : { state: 'unavailable' }
      } catch {
        return { state: 'unavailable' }
      }
    }
    const set = (method: Method, value: Availability) => { if (!controller.signal.aborted) setAvailability(current => ({ ...current, [method]: value })) }
    // The Local Gateway follows its live connection, so it is watched while it is available or starting up.
    const watchLocal = async () => {
      const local = await check(`${endpoint.replace(/kubeconfig$/, 'local-kubeconfig')}`)
      set('local', local)
      if (!controller.signal.aborted && (local.state === 'available' || local.state === 'temporarily-unavailable')) {
        timer = window.setTimeout(() => { void watchLocal() }, localAvailabilityIntervalMs)
      }
    }
    const checkNative = async () => set('native', await check(endpoint.replace(/kubeconfig$/, 'native-kubeconfig')))
    recheck.current = (method: Method) => {
      if (controller.signal.aborted) return
      if (method === 'native') void checkNative()
      if (method === 'local' && preferLocal) { window.clearTimeout(timer); void watchLocal() }
      if (method === 'federated') void check(endpoint).then(value => set('federated', value))
    }
    // While the panel is visible, the native state follows the server: access assigned or removed, cluster back to current.
    const interval = window.setInterval(() => { if (document.visibilityState !== 'hidden') void checkNative() }, nativeAvailabilityIntervalMs)
    const visible = () => { if (document.visibilityState === 'visible') void checkNative() }
    document.addEventListener('visibilitychange', visible)
    void (async () => {
      await checkNative()
      if (controller.signal.aborted) return
      if (nativeOnly) return
      if (preferLocal) await watchLocal()
      if (controller.signal.aborted) return
      set('federated', await check(endpoint))
    })()
    return () => {
      controller.abort()
      window.clearTimeout(timer)
      window.clearInterval(interval)
      document.removeEventListener('visibilitychange', visible)
    }
  }, [endpoint, preferLocal, nativeOnly])

  useEffect(() => {
    const urls = pendingUrls.current
    return () => {
      for (const [url, timer] of urls) {
        window.clearTimeout(timer)
        URL.revokeObjectURL(url)
      }
      urls.clear()
    }
  }, [])

  // One request issues one kubeconfig; Native and Local Gateway issuance create a new, independently revocable credential.
  const fetchKubeconfig = async (method: Method) => {
    const issues = METHODS[method].revocable
    const csrf = issues ? csrfToken(document.cookie) : null
    if (issues && !csrf) throw new Error()
    const response = await fetch(endpoints[method], { ...requestOptions, signal: request.current?.signal,
      ...(issues ? { method: 'POST', headers: { 'X-CSRF-Token': csrf! } } : {}),
    })
    if (issues && response.status === 409) {
      const limit = Number((await response.json().catch(() => undefined))?.error?.limit)
      throw new LimitReached(Number.isInteger(limit) ? String(limit) : 'the maximum number of')
    }
    const filename = /^attachment; filename="([a-z0-9-]{1,63}\.kubeconfig)"$/.exec(response.headers.get('Content-Disposition') ?? '')?.[1]
    if (!response.ok || response.headers.get('Content-Type') !== 'application/yaml' || !filename) throw new Error()
    // OK-261: the installation policy decides the lifetime; the BFF reports the resulting expiry.
    const expires = response.headers.get('X-Credential-Expires-At')
    const until = expires === 'never' ? 'does not expire' : expires && Number.isFinite(Date.parse(expires))
      ? `works until ${new Date(expires).toLocaleString([], method === 'native' ? { dateStyle: 'medium', timeStyle: 'short' } : { dateStyle: 'medium' })}` : 'has a limited lifetime'
    return { blob: await response.blob(), filename, lifetime: issues ? ` It ${until}, also after you sign out, unless you revoke it.` : '' }
  }

  const run = async (method: Method, action: 'download' | 'copy') => {
    const signal = request.current?.signal
    const issues = METHODS[method].revocable
    setNotice(undefined)
    setBusy(method)
    let issued = false
    try {
      if (action === 'copy') {
        let lifetime = ''
        const text = fetchKubeconfig(method).then(result => { issued = true; lifetime = result.lifetime; return result.blob.text() })
        // A promised ClipboardItem keeps the click's user activation across the request (Safari).
        if (typeof ClipboardItem === 'function' && navigator.clipboard?.write) {
          await navigator.clipboard.write([new ClipboardItem({ 'text/plain': text.then(value => new Blob([value], { type: 'text/plain' })) })])
          await text
        } else {
          await navigator.clipboard.writeText(await text)
        }
        if (!signal?.aborted) setNotice({ method, text: `Kubeconfig copied to the clipboard.${lifetime}${issues ? ' Clipboard history or sync may keep a copy.' : ''}` })
        return
      }
      const { blob, filename, lifetime } = await fetchKubeconfig(method)
      if (signal?.aborted) return
      const url = URL.createObjectURL(blob)
      const timer = window.setTimeout(() => {
        pendingUrls.current.delete(url)
        URL.revokeObjectURL(url)
      }, objectUrlLifetimeMs)
      pendingUrls.current.set(url, timer)
      const link = document.createElement('a')
      link.href = url
      link.download = filename
      document.body.append(link)
      try { link.click() }
      finally { link.remove() }
      setNotice({ method, text: `Kubeconfig downloaded.${lifetime}${issues ? ` Store it with mode 0600 (chmod 600 ${filename}).` : ''}` })
    } catch (error) {
      if (signal?.aborted) return
      setNotice({ method, text: error instanceof LimitReached
        ? `You already have ${error.message} active kubeconfigs for this cluster. Revoke one before getting another.`
        : issued && issues ? 'Copying to the clipboard failed after a kubeconfig was issued. Use Revoke kubeconfigs to revoke it.'
          : action === 'copy' ? 'Kubeconfig copy unavailable.' : 'Kubeconfig download unavailable.' })
      // The state may have changed (cluster not current, access removed): ask the server again.
      if (method === 'native') recheck.current(method)
    } finally {
      if (!signal?.aborted) setBusy(undefined)
    }
  }

  // Issued credentials outlive the browser session, so they can be revoked explicitly.
  const revoke = async (method: Method) => {
    setNotice(undefined)
    setBusy(method)
    try {
      const csrf = csrfToken(document.cookie)
      if (!csrf) throw new Error()
      const response = await fetch(`${endpoints[method]}-revoke`, { ...requestOptions, signal: request.current?.signal, method: 'POST', headers: { 'X-CSRF-Token': csrf } })
      // Native revocation is queued (202) and confirmed later; Local gateway revocation is immediate (204).
      if (response.status !== (method === 'native' ? 202 : 204)) throw new Error()
      setNotice({ method, text: method === 'native'
        ? 'Revocation of all your kubeconfigs for this cluster was requested. Downloaded files usually stop working within about 15 seconds; already open watches may continue for a while. Your access is unchanged: you can download a new kubeconfig.'
        : 'All your kubeconfigs for this cluster were revoked. Downloaded files no longer work.' })
    } catch {
      if (!request.current?.signal.aborted) setNotice({ method, text: 'Kubeconfig revocation failed. Try again.' })
    } finally {
      if (!request.current?.signal.aborted) setBusy(undefined)
      // Revoking kubeconfigs never removes access: the page shows the server's current answer.
      if (method === 'native') recheck.current(method)
    }
  }

  const titleId = `cluster-access-title-${clusterId}`
  return <section className="panel cluster-access" aria-labelledby={titleId}>
    <div className="panel-title"><div><span className="eyebrow">Get kubeconfig</span><h2 id={titleId}>{heading ?? 'Cluster access'}</h2></div></div>
    <p className="cluster-access-intro">Kubernetes RBAC on this cluster stays the authority for every method: a kubeconfig grants exactly what your mapped Kubernetes identity may do.</p>
    <div className="cluster-access-methods">
      {METHOD_ORDER.filter(method => !nativeOnly || method === 'native').map(method => {
        const state = availability[method]
        const available = state.state === 'available'
        return <section key={method} className={`cluster-access-method${available ? ' is-available' : ''}`} aria-label={METHODS[method].title}>
          <header><h3>{METHODS[method].title}</h3>
            <span className={`status ${available ? 'status-ready' : state.state === 'temporarily-unavailable' ? 'status-pending' : 'status-unknown'}`}>{available ? 'Available' : state.state === 'checking' ? 'Checking' : 'Not available'}</span></header>
          <p>{METHODS[method].summary}</p>
          <p className="cluster-access-status">{statusText(method, state)}</p>
          {available && <div className="cluster-access-actions">
            <button type="button" className="secondary-button" disabled={busy !== undefined} onClick={() => { void run(method, 'download') }}>Download kubeconfig</button>
            {clipboardWritable() && <button type="button" className="secondary-button" disabled={busy !== undefined} onClick={() => { void run(method, 'copy') }}>Copy kubeconfig</button>}
            {METHODS[method].revocable && <button type="button" className="secondary-button" disabled={busy !== undefined} onClick={() => { void revoke(method) }}>Revoke kubeconfigs</button>}
          </div>}
          {notice?.method === method && <p className="cluster-access-notice" role="status">{notice.text}</p>}
        </section>
      })}
    </div>
  </section>
}

class LimitReached extends Error {}
