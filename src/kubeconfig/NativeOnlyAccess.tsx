import { useEffect, useState } from 'react'
import { ClusterAccess } from './ClusterAccess'

type MineCluster = { clusterId: string, clusterName: string }

/**
 * UAM-3a decision D1: a single sign-on user with Native Access and no Console access sees only their own kubeconfigs, one
 * panel per cluster where they hold Native Access. Nothing else of the Console is shown; Kubernetes RBAC on each cluster
 * decides what a kubeconfig allows. Renders nothing when the server offers no Native Access (or is older).
 */
export function NativeOnlyAccess() {
  const [clusters, setClusters] = useState<MineCluster[]>()
  useEffect(() => {
    const controller = new AbortController()
    void (async () => {
      try {
        const response = await fetch('/api/console/v0/native-access/mine', { credentials: 'same-origin', cache: 'no-store', signal: controller.signal })
        const body = response.ok ? await response.json() as { clusters?: unknown } : undefined
        const list = Array.isArray(body?.clusters) ? body.clusters.filter((item): item is MineCluster =>
          typeof item?.clusterId === 'string' && typeof item?.clusterName === 'string') : []
        if (!controller.signal.aborted) setClusters(list)
      } catch {
        if (!controller.signal.aborted) setClusters([])
      }
    })()
    return () => controller.abort()
  }, [])
  if (!clusters?.length) return null
  return <section className="native-only-access" aria-labelledby="native-only-access-title">
    <h2 id="native-only-access-title">Your Kubernetes access</h2>
    <p>You have Native Kubernetes access on {clusters.length === 1 ? 'one cluster' : `${clusters.length} clusters`}. Download a kubeconfig to use it with kubectl; it expires after at most one hour.</p>
    {clusters.map(cluster => <ClusterAccess key={cluster.clusterId} clusterId={cluster.clusterId} nativeOnly heading={cluster.clusterName}/>)}
  </section>
}
