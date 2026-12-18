import { useEffect, useRef, useState } from 'react'
import { csrfToken } from '../auth/authClient'

const requestOptions = { cache: 'no-store', credentials: 'same-origin', redirect: 'error' } as const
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
    const check = async (target: string) => {
      const response = await fetch(`${target}-availability`, { ...requestOptions, signal: controller.signal })
      return response.ok && (await response.json())?.available === true
    }
    const choose = async () => {
      const local = endpoint.replace(/kubeconfig$/, 'local-kubeconfig')
      if (preferLocal) {
        try {
          if (await check(local)) return local
        } catch { /* Leave the existing federated option available if Local is unavailable. */ }
      }
      if (!controller.signal.aborted && await check(endpoint)) return endpoint
    }
    void choose().then(available => {
      if (!controller.signal.aborted) setAvailableFor(available)
    }).catch(() => {})
    return () => controller.abort()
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
      setNotice('Kubeconfig downloaded.')
    } catch {
      if (!signal?.aborted) setNotice('Kubeconfig download unavailable.')
    } finally {
      if (!signal?.aborted) setDownloading(false)
    }
  }

  return <>
    <button type="button" className="secondary-button" disabled={downloading} onClick={download}>Get kubeconfig</button>
    {notice && <span role="status">{notice}</span>}
  </>
}
