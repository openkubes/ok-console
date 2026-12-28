import { useEffect, useState } from 'react'
import type { VirtualMachineInventory } from '../bff/virtualMachineInventory.mjs'
import { VM_INVENTORY_SCHEMA } from '../bff/virtualMachineInventory.mjs'
import { ConsoleDataError } from './data/bffAdapter'
import { consoleData } from './data/consoleData'
import type { Cluster, PlatformSnapshot } from './domain/contracts'
import { useVirtualMachinesVisible } from './platformSettings'

/**
 * What the cluster detail can say about one cluster's VM inventory:
 * - hidden: Show Virtual Machines is off, no live source, or the cluster reports no VM inventory (not configured or no
 *   KubeVirt). No tab.
 * - loading: the authorized read for this cluster in this snapshot generation has not answered.
 * - denied: this session may not read the cluster's VM inventory.
 * - reported: the BFF answered with an inventory, observed (possibly empty) or unavailable. A failed read is reported
 *   as an unavailable observation, never as earlier rows.
 */
export type ClusterVirtualMachines =
  | { state: 'hidden' | 'denied' }
  /** `listed`: the last settled read of this cluster offered a tab. Navigation only; it never makes rows eligible. */
  | { state: 'loading'; listed: boolean }
  | { state: 'reported'; inventory: VirtualMachineInventory }

type Settled = { key: string; scope: string; result: ClusterVirtualMachines }

/**
 * The VM inventory of one cluster (#291). Same lifecycle as useWorkloadInventory: `generation` identifies the accepted,
 * session-bound snapshot (useObservationSnapshot), so each accepted refresh and each session replacement requires a new
 * authorized read; repeated Producer timestamps do not identify a read. A 401 ends the session.
 *
 * Rows belong to exactly one generation. A replaced session can keep this view mounted (restoreSession sets the new
 * session directly), and a permission change is not visible in the browser, so no earlier answer is shown while a
 * fresh read is pending, also for the same cluster (Codex WP01 review).
 */
export function useClusterVirtualMachines(cluster: Cluster, data: PlatformSnapshot, generation: number, onSessionEnded: () => void): ClusterVirtualMachines {
  // WP02: no VM request while Show Virtual Machines is off; turning it off drops what was read.
  const visible = useVirtualMachinesVisible()
  const read = consoleData.getVirtualMachineInventory
  const scope = visible && data.source === 'bff' && read ? cluster.id : undefined
  const key = scope ? `${generation}:${scope}` : undefined
  const [settled, setSettled] = useState<Settled>()
  const [settledFor, setSettledFor] = useState(key)
  const [listed, setListed] = useState<{ scope: string; value: boolean }>()
  // A new generation, another cluster (A → B → A included), the setting turned off or a replaced session withholds the
  // previous answer during this render.
  if (settledFor !== key) { setSettledFor(key); setSettled(undefined) }
  useEffect(() => {
    if (!key || !scope || !read) return
    let active = true // The adapter aborts its controller itself on 401, so the signal cannot tell an obsolete request.
    const controller = new AbortController()
    void read.call(consoleData, scope, controller).then((inventory) => {
      if (!active) return
      setSettled({ key, scope, result: inventory ? { state: 'reported', inventory } : { state: 'hidden' } }); setListed({ scope, value: Boolean(inventory) })
    }).catch((error: unknown) => {
      if (!active) return
      if (error instanceof ConsoleDataError && error.code === 'UNAUTHENTICATED') { setSettled(undefined); setListed(undefined); onSessionEnded(); return }
      setListed({ scope, value: true })
      setSettled({ key, scope, result: error instanceof ConsoleDataError && error.code === 'FORBIDDEN' ? { state: 'denied' }
        : { state: 'reported', inventory: { schema: VM_INVENTORY_SCHEMA, clusterId: scope, status: 'unavailable' } } })
    })
    return () => { active = false; controller.abort() }
  }, [key, scope, read, onSessionEnded])
  if (!key) return { state: 'hidden' }
  return settled?.key === key ? settled.result : { state: 'loading', listed: listed?.scope === scope && listed?.value === true }
}
