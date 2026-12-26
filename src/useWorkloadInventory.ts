import { useEffect, useState } from 'react'
import type { WorkloadInventory } from '../bff/workloadInventory.mjs'
import { consoleData } from './data/consoleData'
import { ConsoleDataError } from './data/bffAdapter'
import { useDeploymentPolicy } from './deploymentPolicy'
import type { Cluster, PlatformSnapshot } from './domain/contracts'

type RemoteInventory = { key: string; scope: string; inventory?: WorkloadInventory; denied?: boolean }

/**
 * The authorized workload inventory of one cluster, or of the primary cluster for 'all'. The BFF decides what is released.
 * The primary cluster's inventory arrives with the overview; other clusters are read per cluster when their summary is Current.
 * `generation` identifies the accepted, session-bound snapshot (useObservationSnapshot); it changes on every accepted
 * refresh and on session replacement, so each one requires a new authorized read of a selected cluster.
 */
export function useWorkloadInventory(data: PlatformSnapshot, generation: number, scope: Cluster | 'all' | undefined, onSessionEnded: () => void) {
  const { enrollmentAvailable } = useDeploymentPolicy()
  const primaryInventory = data.overview?.workloadInventory
  const selected = scope === 'all' ? undefined : scope
  const remoteId = data.source === 'bff' && (enrollmentAvailable ||
    (selected?.id === 'cluster-ok-ai' && selected.id !== primaryInventory?.clusterId)) ? selected?.id : undefined
  // Rows need an explicit Current verdict. Unknown and Stale withhold them, including a snapshot that aged past the
  // browser ceiling or whose refresh failed, for example with 403.
  const current = (remoteId || data.freshness === 'Current') && (!selected || selected.freshness === 'Current')
  // Producer timestamps repeat across snapshots, so they do not identify a read.
  const remoteScope = remoteId && current ? remoteId : undefined
  const requestKey = remoteScope ? `${generation}:${remoteScope}` : undefined
  const [remote, setRemote] = useState<RemoteInventory>()
  const [remoteFor, setRemoteFor] = useState(requestKey)
  // The cluster whose last settled read released an inventory. Navigation only: it never makes rows eligible.
  const [reported, setReported] = useState<string>()
  // A new selection, a stale cluster or a replaced session (signed-in views unmount on sign-out) withholds the previous
  // answer during this render, also when an earlier cluster is selected again. A background refresh of the same cluster
  // keeps the last answer until the new read answers, so the view and its filters stay mounted.
  if (remoteFor !== requestKey) { setRemoteFor(requestKey); if (remote?.scope !== remoteScope) setRemote(undefined) }
  useEffect(() => {
    if (!remoteId || !requestKey || !consoleData.getWorkloadInventory) return
    let active = true // The adapter aborts its controller itself on 401, so the signal cannot tell an obsolete request.
    const controller = new AbortController()
    void consoleData.getWorkloadInventory(remoteId, controller).then((inventory) => {
      if (!active) return
      setRemote({ key: requestKey, scope: remoteScope!, inventory }); setReported(inventory ? remoteId : undefined)
    }).catch((error: unknown) => {
      if (!active) return
      setReported(undefined)
      if (error instanceof ConsoleDataError && error.code === 'UNAUTHENTICATED') onSessionEnded()
      else setRemote({ key: requestKey, scope: remoteScope!, denied: error instanceof ConsoleDataError && error.code === 'FORBIDDEN' })
    })
    return () => { active = false; controller.abort() }
  }, [remoteId, requestKey, remoteScope, onSessionEnded])
  const settled = remote && requestKey && (remote.key === requestKey || remote.scope === remoteScope) ? remote : undefined
  const inventory = remoteId ? settled?.inventory
    : (scope === 'all' || selected?.id === primaryInventory?.clusterId ? primaryInventory : undefined)
  const loading = Boolean(requestKey && !settled && consoleData.getWorkloadInventory)
  const liveInventory = current && inventory?.status === 'observed' ? inventory : undefined
  // A view stays available while the cluster that last released an inventory is revalidated; rows stay withheld.
  const available = inventory !== undefined || (loading && reported === remoteId)
  return { inventory, liveInventory, available, remote: Boolean(remoteId), loading, denied: Boolean(remoteId && settled?.denied) }
}
