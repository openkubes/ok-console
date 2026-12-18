import { useEffect, useState } from 'react'
import { changeEnrollment, enrollmentPath, type DeregisterTarget } from './connectionApi'

export function ClusterConnectionActions({ target, name, onDeregister }: {
  target: DeregisterTarget
  name: string
  onDeregister: (id: string) => void
}) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  const deregister = async () => {
    if (!window.confirm(`Deregister ${name} from Console observation? The Kubernetes cluster and its workloads will remain.`)) return
    setBusy(true)
    setError('')
    try {
      const response = await changeEnrollment('DELETE', target)
      if (response.status === 409) throw new Error('The management lifecycle or primary catalog protects this connection.')
      if (!response.ok) throw new Error('The connection could not be revoked. Refresh the cluster list.')
      onDeregister(target.clusterId)
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'The connection could not be revoked.')
    } finally { setBusy(false) }
  }

  return <details className="cluster-connection-actions">
    <summary className="secondary-button" aria-label={`Actions for ${name}`}>Actions</summary>
    <div><button className="text-button" type="button" disabled={busy} onClick={() => void deregister()}>Deregister Cluster</button>
      {error && <p role="alert">{error}</p>}
    </div>
  </details>
}

// Only the BFF can advertise actions for scoped, activated, unprotected enrollments.
// eslint-disable-next-line react-refresh/only-export-components
export function useDeregisterTargets(enabled: boolean) {
  const [targets, setTargets] = useState<DeregisterTarget[]>([])
  useEffect(() => {
    if (!enabled) return
    const controller = new AbortController()
    void fetch(`${enrollmentPath}/connections`, { signal: controller.signal }).then(async response => {
      if (!response.ok) return []
      return ((await response.json()) as { connections: DeregisterTarget[] }).connections
    }).then(entries => {
      if (!controller.signal.aborted) setTargets(entries)
    }, () => {
      if (!controller.signal.aborted) setTargets([])
    })
    return () => { controller.abort(); setTargets([]) }
  }, [enabled])

  return {
    targets: enabled ? targets : [],
    removeTarget: (id: string) => setTargets(previous => previous.filter(target => target.clusterId !== id)),
  }
}
