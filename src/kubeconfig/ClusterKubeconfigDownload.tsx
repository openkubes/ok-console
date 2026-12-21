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
      return { status: response.status, available: response.ok && (await response.json())?.available === true }
    }
    const local = endpoint.replace(/kubeconfig$/, 'local-kubeconfig')
    const refresh = async (monitor = false) => {
      try {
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
  const localActive = preferLocal && availableFor === localEndpoint
  if (availableFor !== endpoint && !localActive) return null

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
      ? `works until ${new Date(expires).toLocaleDateString([], { dateStyle: 'medium' })}` : 'has a limited lifetime'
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
      const response = await fetch(`${localEndpoint}-revoke`, { ...requestOptions, signal: request.current?.signal, method: 'POST', headers: { 'X-CSRF-Token': csrf } })
      if (response.status !== 204) throw new Error()
      setNotice('All your kubeconfigs for this cluster were revoked. Downloaded files no longer work.')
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
