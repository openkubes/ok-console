import type { Cluster, PlatformSnapshot } from '../../domain/contracts'
import { StateMessage } from '../../ui/StateMessage'
import { namespacesOf } from '../resourceExplorer/model'
import { useResourceInventory } from '../resourceExplorer/useResourceInventory'

// The cluster and namespace scope of inventory-based add-ons. Both values are only selections: a cluster must be in the
// released snapshot and a namespace in the released inventory, otherwise nothing (or every namespace) is selected.
export function useInventoryScope(data: PlatformSnapshot, generation: number, onSessionEnded: () => void, requested: { cluster?: string, namespace: string }) {
  const effectiveId = requested.cluster ?? data.overview?.workloadInventory?.clusterId ?? data.clusters[0]?.id
  const cluster: Cluster | undefined = data.clusters.find(item => item.id === effectiveId)
  const inventory = useResourceInventory(data, generation, cluster, onSessionEnded)
  const live = inventory.live
  const name = cluster?.name ?? ''
  const namespaces = live ? namespacesOf(live) : []
  const namespace = namespaces.includes(requested.namespace) ? requested.namespace : ''
  // Why no data is shown, in the same words as the Resource Explorer.
  const state = !cluster ? <StateMessage kind="unavailable">The selected cluster is no longer available to this session. Select another cluster.</StateMessage>
    : inventory.stale ? <StateMessage kind="stale">The observation of {name} is not current. Its data is withheld until a current observation is available.</StateMessage>
      : inventory.loading ? <StateMessage kind="loading">Loading the resource inventory of {name}…</StateMessage>
        : inventory.denied ? <StateMessage kind="denied">This session is not permitted to read the resource inventory of {name}.</StateMessage>
          : inventory.failed ? <StateMessage kind="unavailable">The resource inventory of {name} could not be read. It is read again with the next refresh.</StateMessage>
            : live ? null
              : inventory.unavailable ? <StateMessage kind="unavailable">{name} reports its resource inventory as unavailable.</StateMessage>
                : <StateMessage kind="empty">No resource inventory is released for {name} to this session.</StateMessage>
  return { effectiveId, cluster, inventory, live, name, namespaces, namespace, state }
}
export type InventoryScope = ReturnType<typeof useInventoryScope>
