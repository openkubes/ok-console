import { useEffect, useRef, useState } from 'react'

const requestOptions = { cache: 'no-store', credentials: 'same-origin', redirect: 'error' } as const

export function ClusterKubeconfigDownload({ clusterId }: { clusterId: string }) {
  const [availableFor, setAvailableFor] = useState<string>()
  const [downloading, setDownloading] = useState(false)
  const [notice, setNotice] = useState('')
  const request = useRef<AbortController>(null)
  const endpoint = `/api/console/v0/clusters/${encodeURIComponent(clusterId)}/kubeconfig`

  useEffect(() => {
    const controller = new AbortController()
    request.current = controller
    void fetch(`${endpoint}-availability`, { ...requestOptions, signal: controller.signal })
      .then(async response => response.ok && (await response.json())?.available === true)
      .then(available => {
        if (available && !controller.signal.aborted) setAvailableFor(endpoint)
      })
      .catch(() => {})
    return () => controller.abort()
  }, [endpoint])

  if (availableFor !== endpoint) return null

  const download = async () => {
    const signal = request.current?.signal
    setNotice('')
    setDownloading(true)
    try {
      const response = await fetch(endpoint, { ...requestOptions, signal })
      const filename = /^attachment; filename="([a-z0-9-]{1,63}\.kubeconfig)"$/.exec(response.headers.get('Content-Disposition') ?? '')?.[1]
      if (!response.ok || response.headers.get('Content-Type') !== 'application/yaml' || !filename) throw new Error()
      const blob = await response.blob()
      if (signal?.aborted) return
      const url = URL.createObjectURL(blob)
      const link = document.createElement('a')
      link.href = url
      link.download = filename
      document.body.append(link)
      try { link.click() }
      finally {
        link.remove()
        window.setTimeout(() => URL.revokeObjectURL(url), 0)
      }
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
