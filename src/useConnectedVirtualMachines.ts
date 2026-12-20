import { useEffect, useState } from 'react'
import type { Cluster, PlatformSnapshot } from './domain/contracts'
import { consoleData } from './data/consoleData'
import type { VirtualMachineSource } from './virtualMachineInventory'

/**
 * The VM inventories of all clusters visible to this session, read through the per-cluster BFF selector. That selector
 * enforces clusters.read, cluster visibility and freshness for the primary, Pull and Outbound paths; a cluster without VM
 * inventory (not configured or no KubeVirt) contributes nothing. While the page is open the inventories follow each
 * snapshot; otherwise they are read once per cluster set, enough to decide whether the navigation entry exists.
 */
export function useConnectedVirtualMachines(data: PlatformSnapshot | undefined, live: boolean) {
  const [loaded, setLoaded] = useState<{ key: string; sources: VirtualMachineSource[] }>()
  const read = data?.source === 'bff' ? consoleData.getVirtualMachineInventory?.bind(consoleData) : undefined
  const clusters: Cluster[] = read && data ? data.clusters : []
  const clusterKey = clusters.map(cluster => cluster.id).sort().join(',')
  const key = clusterKey ? `${clusterKey}|${live ? data?.generatedAt ?? '' : ''}` : undefined
  useEffect(() => {
    if (!key || !read) return
    const controller = new AbortController()
    void Promise.all(clusters.map(async (cluster) => {
      try {
        const inventory = await read(cluster.id, controller)
        return inventory ? { clusterId: cluster.id, clusterName: cluster.name, inventory } : undefined
      } catch { return undefined }
    })).then((results) => {
      if (!controller.signal.aborted) setLoaded({ key, sources: results.filter((item): item is VirtualMachineSource => Boolean(item)) })
    })
    return () => controller.abort()
    // The key captures the cluster set and, while the page is open, the snapshot generation.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key])
  // Between reads keep the last result, restricted to clusters still visible to this session.
  return (loaded?.sources ?? []).filter(source => clusters.some(cluster => cluster.id === source.clusterId))
}
