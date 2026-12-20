import { useEffect, useState } from 'react'
import type { Cluster, PlatformSnapshot } from './domain/contracts'
import { consoleData } from './data/consoleData'
import { ConsoleDataError } from './data/bffAdapter'
import { VM_INVENTORY_SCHEMA } from '../bff/virtualMachineInventory.mjs'
import type { VirtualMachineSource } from './virtualMachineInventory'

// Each signed-in session object gets its own cache scope; a new sign-in or sign-out never sees another session's rows.
const sessionScopes = new WeakMap<object, number>()
let nextSessionScope = 1
const scopeOf = (session: object | undefined) => {
  if (!session) return undefined
  if (!sessionScopes.has(session)) sessionScopes.set(session, nextSessionScope++)
  return sessionScopes.get(session)
}

type Loaded = { scope: string; sources: Record<string, VirtualMachineSource | null> }

/**
 * The VM inventories of all clusters visible to this session, read through the per-cluster BFF selector. That selector
 * enforces clusters.read, cluster visibility and freshness for the primary, Pull and Outbound paths; a cluster without VM
 * inventory (not configured or no KubeVirt) contributes nothing.
 *
 * The cache is scoped to the session object and the authorized cluster set: sign-out, a new sign-in or a session that
 * ends after an authorization change start from an empty cache, and a request from an earlier scope never writes into a
 * later one. Each cluster is read with its own abort controller, so one slow or failing cluster neither cancels nor
 * delays its siblings. While the page is open the inventories follow each snapshot; otherwise they are read once per
 * scope, enough to decide whether the navigation entry exists.
 */
export function useConnectedVirtualMachines(data: PlatformSnapshot | undefined, live: boolean, session?: object, onSessionEnded?: () => void) {
  const [loaded, setLoaded] = useState<Loaded>()
  const read = data?.source === 'bff' ? consoleData.getVirtualMachineInventory?.bind(consoleData) : undefined
  const sessionScope = scopeOf(session)
  const clusters: Cluster[] = read && data && sessionScope ? data.clusters : []
  const clusterKey = clusters.map(cluster => cluster.id).sort().join(',')
  const scope = clusterKey ? `${sessionScope}|${clusterKey}` : undefined
  const generation = live ? data?.generatedAt ?? '' : ''
  // Leaving a scope (sign-out, another session, a changed cluster set) discards its cache, so returning to it starts empty.
  useEffect(() => () => setLoaded(undefined), [scope])
  useEffect(() => {
    if (!scope || !read) return
    const parent = new AbortController()
    for (const cluster of clusters) {
      // An independent controller per cluster: a timeout aborts only that cluster's read.
      const child = new AbortController()
      parent.signal.addEventListener('abort', () => child.abort(parent.signal.reason), { once: true })
      void read(cluster.id, child).then(
        inventory => ({ ok: true as const, source: inventory ? { clusterId: cluster.id, clusterName: cluster.name, inventory } : null }),
        (error: unknown) => ({ ok: false as const, error }),
      ).then((result) => {
        if (parent.signal.aborted) return
        if (!result.ok && result.error instanceof ConsoleDataError && result.error.code === 'UNAUTHENTICATED') { onSessionEnded?.(); return }
        setLoaded((previous) => {
          const sources = previous?.scope === scope ? previous.sources : {}
          // A failed read never keeps earlier rows (access may have been revoked). A cluster that had an inventory is
          // reported unavailable; one that never had one contributes nothing.
          const source = result.ok ? result.source : sources[cluster.id]
            ? { clusterId: cluster.id, clusterName: cluster.name, inventory: { schema: VM_INVENTORY_SCHEMA, clusterId: cluster.id, status: 'unavailable' as const } }
            : null
          return { scope, sources: { ...sources, [cluster.id]: source } }
        })
      })
    }
    return () => parent.abort()
    // The scope captures the session and cluster set; the generation refreshes while the page is open.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scope, generation])
  if (!scope || loaded?.scope !== scope) return []
  return clusters.map(cluster => loaded.sources[cluster.id]).filter((source): source is VirtualMachineSource => Boolean(source))
}
