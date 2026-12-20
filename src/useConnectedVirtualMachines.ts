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

/** Per cluster: its reported inventory (observed or unavailable), no inventory reported, or VM access denied. */
type Entry = VirtualMachineSource | 'not-reported' | 'denied'
type Loaded = { scope: string; entries: Record<string, Entry> }

/** What the VM page can say about every cluster visible to this session. */
export type VirtualMachineCoverage = {
  /** Clusters that reported an inventory; an unavailable observation or failed read is an unavailable source. */
  sources: VirtualMachineSource[]
  /** Clusters whose Producer reports no VM inventory: not configured, or KubeVirt is not installed. */
  notReported: string[]
  /** Clusters whose VM inventory this session may not read. */
  denied: string[]
  /** Reads still in progress. */
  pending: boolean
}

const EMPTY: VirtualMachineCoverage = { sources: [], notReported: [], denied: [], pending: false }

/**
 * The VM inventories of all clusters visible to this session, read through the per-cluster BFF selector while the
 * Virtual Machines page is open. That selector enforces clusters.read, cluster visibility and freshness for the primary,
 * Pull and Outbound paths.
 *
 * The cache is scoped to the session object and the authorized cluster set: sign-out, a new sign-in or a changed
 * cluster set start from an empty cache, and a request from an earlier scope never writes into a later one. Each
 * cluster is read with its own abort controller, so one slow or failing cluster neither cancels nor delays its siblings.
 * A failed read never keeps earlier rows: denial is reported as such, any other failure as an unavailable observation.
 */
export function useConnectedVirtualMachines(data: PlatformSnapshot | undefined, live: boolean, session?: object, onSessionEnded?: () => void): VirtualMachineCoverage {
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
    if (!scope || !read || !live) return
    const parent = new AbortController()
    for (const cluster of clusters) {
      // An independent controller per cluster: a timeout aborts only that cluster's read.
      const child = new AbortController()
      parent.signal.addEventListener('abort', () => child.abort(parent.signal.reason), { once: true })
      void read(cluster.id, child).then(
        (inventory): Entry => inventory ? { clusterId: cluster.id, clusterName: cluster.name, inventory } : 'not-reported',
        (error: unknown): Entry | undefined => {
          if (error instanceof ConsoleDataError && error.code === 'UNAUTHENTICATED') return undefined
          if (error instanceof ConsoleDataError && error.code === 'FORBIDDEN') return 'denied'
          return { clusterId: cluster.id, clusterName: cluster.name, inventory: { schema: VM_INVENTORY_SCHEMA, clusterId: cluster.id, status: 'unavailable' } }
        },
      ).then((entry) => {
        if (parent.signal.aborted) return
        if (!entry) { onSessionEnded?.(); return }
        setLoaded(previous => ({ scope, entries: { ...(previous?.scope === scope ? previous.entries : {}), [cluster.id]: entry } }))
      })
    }
    return () => parent.abort()
    // The scope captures the session and cluster set; the generation refreshes while the page is open.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scope, generation, live])
  if (!scope) return EMPTY
  const entries = loaded?.scope === scope ? loaded.entries : {}
  const of = (kind: Entry) => clusters.filter(cluster => entries[cluster.id] === kind).map(cluster => cluster.name)
  return {
    sources: clusters.map(cluster => entries[cluster.id]).filter((entry): entry is VirtualMachineSource => typeof entry === 'object'),
    notReported: of('not-reported'),
    denied: of('denied'),
    pending: live && clusters.some(cluster => entries[cluster.id] === undefined),
  }
}
