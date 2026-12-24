import { useEffect, useState } from 'react'
import type { WorkloadInventory } from '../bff/workloadInventory.mjs'
import { consoleData } from './data/consoleData'
import { ConsoleDataError } from './data/bffAdapter'
import { useDeploymentPolicy } from './deploymentPolicy'
import type { Cluster, PlatformSnapshot } from './domain/contracts'

type RemoteInventory = { key: string; inventory?: WorkloadInventory; denied?: boolean }

/** The authorized workload inventory of one cluster, or of the primary cluster for 'all'. The BFF decides what is released. */
export function useWorkloadInventory(data: PlatformSnapshot, scope: Cluster | 'all' | undefined, onSessionEnded: () => void) {
  const { enrollmentAvailable } = useDeploymentPolicy()
  const [remote, setRemote] = useState<RemoteInventory>()
  const primaryInventory = data.overview?.workloadInventory
  const selected = scope === 'all' ? undefined : scope
  const remoteId = data.source === 'bff' && (enrollmentAvailable ||
    (selected?.id === 'cluster-ok-ai' && selected.id !== primaryInventory?.clusterId)) ? selected?.id : undefined
  const snapshotKey = remoteId && selected?.freshness === 'Current' ? `${remoteId}:${data.generatedAt}` : undefined
  useEffect(() => {
    if (!remoteId || !snapshotKey || !consoleData.getWorkloadInventory) return
    // The adapter aborts the controller itself on a 401, so obsolescence is tracked separately:
    // only a request for the current cluster, snapshot and mount may end the session or set state.
    let current = true
    const controller = new AbortController()
    void consoleData.getWorkloadInventory(remoteId, controller).then((inventory) => {
      if (current) setRemote({ key: snapshotKey, inventory })
    }).catch((error: unknown) => {
      if (!current) return
      if (error instanceof ConsoleDataError && error.code === 'UNAUTHENTICATED') onSessionEnded()
      else setRemote({ key: snapshotKey, denied: error instanceof ConsoleDataError && error.code === 'FORBIDDEN' })
    })
    return () => { current = false; controller.abort() }
  }, [remoteId, snapshotKey, onSessionEnded])
  const settled = remote?.key === snapshotKey ? remote : undefined
  const inventory = remoteId
    ? settled?.inventory
    : (scope === 'all' || selected?.id === primaryInventory?.clusterId ? primaryInventory : undefined)
  const loading = Boolean(snapshotKey && remote?.key !== snapshotKey && consoleData.getWorkloadInventory)
  const liveInventory = inventory?.status === 'observed' && (remoteId || data.freshness !== 'Stale') ? inventory : undefined
  return { inventory, liveInventory, remote: Boolean(remoteId), loading, denied: Boolean(remoteId && settled?.denied) }
}
