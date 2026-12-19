import { useEffect, useRef, useState } from 'react'
import { csrfToken } from '../auth/authClient'

const requestOptions = { cache: 'no-store', credentials: 'same-origin', redirect: 'error' } as const
const localAvailabilityIntervalMs = 3000
const objectUrlLifetimeMs = 60_000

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
  if (availableFor !== endpoint && (!preferLocal || availableFor !== localEndpoint)) return null

  const download = async () => {
    const signal = request.current?.signal
    setNotice('')
    setDownloading(true)
    try {
      const local = availableFor === localEndpoint
      const csrf = local ? csrfToken(document.cookie) : null
      if (local && !csrf) throw new Error()
      const response = await fetch(availableFor, { ...requestOptions, signal,
        ...(local ? { method: 'POST', headers: { 'X-CSRF-Token': csrf! } } : {}),
      })
      const filename = /^attachment; filename="([a-z0-9-]{1,63}\.kubeconfig)"$/.exec(response.headers.get('Content-Disposition') ?? '')?.[1]
      if (!response.ok || response.headers.get('Content-Type') !== 'application/yaml' || !filename) throw new Error()
      const blob = await response.blob()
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
      // OK-261: the installation policy decides the lifetime; the BFF reports the resulting expiry.
      const expires = response.headers.get('X-Credential-Expires-At')
      const until = expires === 'never' ? 'does not expire' : expires && Number.isFinite(Date.parse(expires))
        ? `works until ${new Date(expires).toLocaleDateString([], { dateStyle: 'medium' })}` : 'has a limited lifetime'
      setNotice(local
        ? `Kubeconfig downloaded. It ${until}, also after you sign out, unless you revoke it or download a new one.`
        : 'Kubeconfig downloaded.')
    } catch {
      if (!signal?.aborted) setNotice('Kubeconfig download unavailable.')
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
      setNotice('Your kubeconfig for this cluster was revoked. Downloaded files no longer work.')
    } catch {
      if (!request.current?.signal.aborted) setNotice('Kubeconfig revocation failed. Try again.')
    } finally {
      if (!request.current?.signal.aborted) setDownloading(false)
    }
  }

  return <>
    <button type="button" className="secondary-button" disabled={downloading} onClick={download}>Get kubeconfig</button>
    {availableFor === localEndpoint && <button type="button" className="secondary-button" disabled={downloading} onClick={revoke}>Revoke kubeconfig</button>}
    {notice && <span role="status">{notice}</span>}
  </>
}
