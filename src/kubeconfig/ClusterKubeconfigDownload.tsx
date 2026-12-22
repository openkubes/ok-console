import { useEffect, useRef, useState } from 'react'
import { csrfToken } from '../auth/authClient'

const requestOptions = { cache: 'no-store', credentials: 'same-origin', redirect: 'error' } as const
const localAvailabilityIntervalMs = 3000
const objectUrlLifetimeMs = 60_000

// Copy is offered only where the browser can write the clipboard, so no credential is issued that cannot be delivered.
const clipboardWritable = () => window.isSecureContext === true &&
  ((typeof ClipboardItem === 'function' && typeof navigator.clipboard?.write === 'function') || typeof navigator.clipboard?.writeText === 'function')

export function ClusterKubeconfigDownload({ clusterId, preferLocal = false }: { clusterId: string; preferLocal?: boolean }) {
  const [availableFor, setAvailableFor] = useState<string>()
  const [notProvisioned, setNotProvisioned] = useState(false)
  const [downloading, setDownloading] = useState(false)
  const [notice, setNotice] = useState('')
  const request = useRef<AbortController>(null)
  const pendingUrls = useRef(new Map<string, number>())
  const endpoint = `/api/console/v0/clusters/${encodeURIComponent(clusterId)}/kubeconfig`

  useEffect(() => {
    const controller = new AbortController()
    request.current = controller
    let timer: number | undefined
    let previousLocal: boolean | undefined
    const check = async (target: string) => {
      const response = await fetch(`${target}-availability`, { ...requestOptions, signal: controller.signal })
      const body = await response.json().catch(() => undefined)
      return { status: response.status, available: response.ok && body?.available === true, code: body?.error?.code as string | undefined }
    }
    const local = endpoint.replace(/kubeconfig$/, 'local-kubeconfig')
    const native = endpoint.replace(/kubeconfig$/, 'native-kubeconfig')
    const refresh = async (monitor = false) => {
      try {
        // ADR-046 two-role access: a native credential for this cluster takes precedence when it is provisioned.
        const nativeResult = await check(native).catch(() => undefined)
        if (controller.signal.aborted) return
        if (nativeResult?.available) { setAvailableFor(native); return }
        setNotProvisioned(nativeResult?.code === 'NOT_PROVISIONED')
        const result = preferLocal ? await check(local).catch(() => undefined) : undefined
        if (controller.signal.aborted) return
        const localAvailable = result?.available === true
        monitor ||= preferLocal && (localAvailable || result?.status === 503)
        if (localAvailable) setAvailableFor(local)
        else if (previousLocal !== false) {
          setAvailableFor(undefined)
          const federated = await check(endpoint).catch(() => undefined)
          if (!controller.signal.aborted && federated?.available) setAvailableFor(endpoint)
        }
        previousLocal = localAvailable
      } finally {
        if (monitor && !controller.signal.aborted) timer = window.setTimeout(() => { void refresh(true) }, localAvailabilityIntervalMs)
      }
    }
    void refresh()
    return () => {
      controller.abort()
      window.clearTimeout(timer)
    }
  }, [endpoint, preferLocal])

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

  const localEndpoint = endpoint.replace(/kubeconfig$/, 'local-kubeconfig')
  const nativeEndpoint = endpoint.replace(/kubeconfig$/, 'native-kubeconfig')
  const nativeActive = availableFor === nativeEndpoint
  // Local gateway and native credentials are both issued per request (POST + CSRF) and revocable.
  const localActive = (preferLocal && availableFor === localEndpoint) || nativeActive
  if (availableFor !== endpoint && !localActive) return notProvisioned ? <span role="status">Not provisioned on this cluster.</span> : null

  // One request issues one kubeconfig; Local issuance creates a new, independently revocable credential (OK-262).
  const fetchKubeconfig = async () => {
    const csrf = localActive ? csrfToken(document.cookie) : null
    if (localActive && !csrf) throw new Error()
    const response = await fetch(availableFor, { ...requestOptions, signal: request.current?.signal,
      ...(localActive ? { method: 'POST', headers: { 'X-CSRF-Token': csrf! } } : {}),
    })
    if (localActive && response.status === 409) {
      const limit = Number((await response.json().catch(() => undefined))?.error?.limit)
      throw new LimitReached(Number.isInteger(limit) ? String(limit) : 'the maximum number of')
    }
    const filename = /^attachment; filename="([a-z0-9-]{1,63}\.kubeconfig)"$/.exec(response.headers.get('Content-Disposition') ?? '')?.[1]
    if (!response.ok || response.headers.get('Content-Type') !== 'application/yaml' || !filename) throw new Error()
    // OK-261: the installation policy decides the lifetime; the BFF reports the resulting expiry.
    const expires = response.headers.get('X-Credential-Expires-At')
    const until = expires === 'never' ? 'does not expire' : expires && Number.isFinite(Date.parse(expires))
      ? `works until ${new Date(expires).toLocaleString([], nativeActive ? { dateStyle: 'medium', timeStyle: 'short' } : { dateStyle: 'medium' })}` : 'has a limited lifetime'
    return { blob: await response.blob(), filename, lifetime: localActive ? ` It ${until}, also after you sign out, unless you revoke it.` : '' }
  }

  const run = async (action: 'download' | 'copy') => {
    const signal = request.current?.signal
    setNotice('')
    setDownloading(true)
    let issued = false
    try {
      if (action === 'copy') {
        let lifetime = ''
        const text = fetchKubeconfig().then(result => { issued = true; lifetime = result.lifetime; return result.blob.text() })
        // A promised ClipboardItem keeps the click's user activation across the request (Safari).
        if (typeof ClipboardItem === 'function' && navigator.clipboard?.write) {
          await navigator.clipboard.write([new ClipboardItem({ 'text/plain': text.then(value => new Blob([value], { type: 'text/plain' })) })])
          await text
        } else {
          await navigator.clipboard.writeText(await text)
        }
        if (!signal?.aborted) setNotice(`Kubeconfig copied to the clipboard.${lifetime}${localActive ? ' Clipboard history or sync may keep a copy.' : ''}`)
        return
      }
      const { blob, filename, lifetime } = await fetchKubeconfig()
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
      setNotice(`Kubeconfig downloaded.${lifetime}${localActive ? ` Store it with mode 0600 (chmod 600 ${filename}).` : ''}`)
    } catch (error) {
      if (signal?.aborted) return
      setNotice(error instanceof LimitReached
        ? `You already have ${error.message} active kubeconfigs for this cluster. Revoke one before getting another.`
        : issued && localActive ? 'Copying to the clipboard failed after a kubeconfig was issued. Use Revoke kubeconfigs to revoke it.'
          : action === 'copy' ? 'Kubeconfig copy unavailable.' : 'Kubeconfig download unavailable.')
    } finally {
      if (!signal?.aborted) setDownloading(false)
    }
  }

  // OK-261: Local credentials outlive the browser session, so they can be revoked explicitly.
  const revoke = async () => {
    setNotice('')
    setDownloading(true)
    try {
      const csrf = csrfToken(document.cookie)
      if (!csrf) throw new Error()
      const response = await fetch(`${nativeActive ? nativeEndpoint : localEndpoint}-revoke`, { ...requestOptions, signal: request.current?.signal, method: 'POST', headers: { 'X-CSRF-Token': csrf } })
      // Native revocation is queued (202) and confirmed later; Local gateway revocation is immediate (204).
      if (response.status !== (nativeActive ? 202 : 204)) throw new Error()
      setNotice(nativeActive
        ? 'Revocation of all your kubeconfigs for this cluster was requested. Downloaded files usually stop working within about 10 seconds; already open watches may continue for a while. The credential list shows Revoked once Kubernetes confirms it.'
        : 'All your kubeconfigs for this cluster were revoked. Downloaded files no longer work.')
    } catch {
      if (!request.current?.signal.aborted) setNotice('Kubeconfig revocation failed. Try again.')
    } finally {
      if (!request.current?.signal.aborted) setDownloading(false)
    }
  }

  return <>
    <button type="button" className="secondary-button" disabled={downloading} onClick={() => { void run('download') }}>Download kubeconfig</button>
    {clipboardWritable() && <button type="button" className="secondary-button" disabled={downloading} onClick={() => { void run('copy') }}>Copy kubeconfig</button>}
    {localActive && <button type="button" className="secondary-button" disabled={downloading} onClick={revoke}>Revoke kubeconfigs</button>}
    {notice && <span role="status">{notice}</span>}
  </>
}

class LimitReached extends Error {}
