import { useEffect, useMemo, useState } from 'react'
import type { ResourceInventory } from '../../../bff/resourceInventory.mjs'
import type { WorkloadInventory } from '../../../bff/workloadInventory.mjs'
import { ConsoleDataError } from '../../data/bffAdapter'
import { consoleData } from '../../data/consoleData'
import { useDeploymentPolicy } from '../../deploymentPolicy'
import type { Cluster, PlatformSnapshot } from '../../domain/contracts'
import { fromWorkloadInventory, withoutHiddenTargets, type ObservedResourceInventory } from './model'

const PILOT_CLUSTER_ID = 'cluster-ok-ai'
type Read = { key: string, scope: string, resources?: ResourceInventory, workload?: WorkloadInventory, denied?: boolean, failed?: boolean }

export type ResourceInventoryView = {
  /** Rows may be shown: a current, observed inventory of the selected cluster. */
  live?: ObservedResourceInventory
  /** The cluster's Producer reports the workload inventory only (released Producer 0.5.0). */
  legacy: boolean
  /** Fixture mode: illustrative sample data, not an observation. */
  sample: boolean
  loading: boolean
  denied: boolean
  failed: boolean
  /** The cluster reports its inventory as unavailable, or the observation is not current. */
  unavailable: boolean
  stale: boolean
}

/**
 * The Resource Explorer's authorized read of one cluster. The BFF decides what is released (tenant scope, clusters.read,
 * R1); this hook only asks. Like the workload inventory, each accepted snapshot (`generation`) requires a new read.
 * A background refresh of the same scope (same mounted page, so the same session; same cluster and mode) keeps showing
 * the last answer until the new read answers, so the page and its filters stay mounted. A new scope, a stale or missing
 * cluster, or a replaced session (add-on pages remount per session) never sees the previous answer.
 * The default resource inventory is preferred; the workload inventory of a released Producer is the fallback.
 */
export function useResourceInventory(data: PlatformSnapshot, generation: number, cluster: Cluster | undefined, onSessionEnded: () => void): ResourceInventoryView {
  const { enrollmentAvailable } = useDeploymentPolicy()
  const sample = data.source !== 'bff'
  const primaryId = data.overview?.workloadInventory?.clusterId
  const selected = !sample && Boolean(cluster) && (enrollmentAvailable || (cluster?.id === PILOT_CLUSTER_ID && primaryId !== PILOT_CLUSTER_ID))
  // Rows need an explicit Current verdict (fixture mode shows labelled sample data instead).
  const stale = !sample && Boolean(cluster) && !((selected || data.freshness === 'Current') && cluster?.freshness === 'Current')
  const scope = cluster && !stale ? `${cluster.id}:${selected}` : undefined
  const key = scope ? `${generation}:${scope}` : undefined
  const [read, setRead] = useState<Read>()
  const [readFor, setReadFor] = useState(key)
  if (readFor !== key) { setReadFor(key); if (read?.scope !== scope) setRead(undefined) }
  const clusterId = cluster?.id
  useEffect(() => {
    if (!key || !clusterId || !consoleData.getResourceInventory) return
    let active = true
    const controller = new AbortController()
    // Promise.resolve: a data adapter that answers synchronously (or not at all) is treated as an empty answer.
    void Promise.resolve(consoleData.getResourceInventory(clusterId, selected, controller)).then(result => {
      if (active) setRead({ key, scope: scope!, ...result })
    }).catch((error: unknown) => {
      if (!active) return
      if (error instanceof ConsoleDataError && error.code === 'UNAUTHENTICATED') onSessionEnded()
      else setRead({ key, scope: scope!, denied: error instanceof ConsoleDataError && error.code === 'FORBIDDEN', failed: !(error instanceof ConsoleDataError && error.code === 'FORBIDDEN') })
    })
    return () => { active = false; controller.abort() }
  }, [key, scope, clusterId, selected, onSessionEnded])
  // The answer for this snapshot, or during a background refresh the last answer of the same scope.
  const settled = read && key && (read.key === key || read.scope === scope) ? read : undefined
  const loading = Boolean(key && !settled && consoleData.getResourceInventory)
  const resources = settled?.resources
  const workload = settled?.workload
  // The hidden-target rule once, where the inventory enters the client (the server already applied it).
  const released = useMemo(() => resources?.status === 'observed' ? withoutHiddenTargets(resources) : undefined, [resources])
  const live = released ?? (!resources && workload?.status === 'observed' ? fromWorkloadInventory(workload) : undefined)
  return {
    live: stale ? undefined : live, legacy: Boolean(live && !resources), sample, loading, stale,
    denied: Boolean(settled?.denied), failed: Boolean(settled?.failed),
    unavailable: resources?.status === 'unavailable' || (!resources && workload?.status === 'unavailable'),
  }
}
