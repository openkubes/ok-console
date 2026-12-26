export const RESOURCE_INVENTORY_SCHEMA: 'openkubes.resource-inventory/v1'
export const RESOURCE_INVENTORY_HEADER: 'x-openkubes-resource-inventory'
export const RESOURCE_INVENTORY_BOUNDS: Readonly<{
  items: number; nodes: number; events: number; labels: number; labelText: number; ownerRefs: number; containers: number
  ports: number; conditions: number; external: number; roles: number; accessModes: number; hosts: number; backends: number; releasedNamespaces: number
}>
export type ClusterKind = 'nodes' | 'namespaces' | 'persistentvolumes' | 'storageclasses'
export type NamespacedKind = 'pods' | 'deployments' | 'replicasets' | 'statefulsets' | 'daemonsets' | 'services' | 'jobs' | 'cronjobs' |
  'persistentvolumeclaims' | 'events' | 'ingresses' | 'networkpolicies' | 'horizontalpodautoscalers' | 'poddisruptionbudgets' | 'serviceaccounts'
export type ResourceKindKey = ClusterKind | NamespacedKind
export const CLUSTER_KINDS: readonly ClusterKind[]
export const NAMESPACED_KINDS: readonly NamespacedKind[]
export const RESOURCE_KINDS: readonly ResourceKindKey[]
export function kindLimit(kind: ResourceKindKey): number

type ConditionStatus = 'True' | 'False' | 'Unknown'
/** name and uid are null when the Console's release filter hid the owner (hidden-target rule). */
export interface OwnerRef { kind: string; name: string | null; uid: string | null }
export type ReferenceField = 'ownerRefs' | 'nodeName' | 'serviceName' | 'storageClass' | 'services' | 'target' | 'object'
interface Common {
  name: string; uid: string; createdAt: string | null; labels: Record<string, string>; ownerRefs: OwnerRef[]
  /** Console responses only: fields whose referenced names the release filter removed. */
  hiddenReferences?: ReferenceField[]
}
interface Namespaced extends Common { namespace: string }
type Quantities = { cpu: string | null; memory: string | null; pods: string | null }
type Counts<K extends string> = Record<K, number | null>

export interface NodeItem extends Common {
  ready: ConditionStatus; unschedulable: boolean; roles: string[]; kubeletVersion: string | null; osImage: string | null
  architecture: string | null; capacity: Quantities; allocatable: Quantities
  conditions: Array<{ type: 'Ready' | 'MemoryPressure' | 'DiskPressure' | 'PIDPressure'; status: ConditionStatus }>; taintCount: number | null
}
export interface NamespaceItem extends Common { phase: 'Active' | 'Terminating' | null }
export interface ContainerItem {
  name: string; image: string | null; ready: boolean | null; restarts: number | null
  state: 'running' | 'waiting' | 'terminated' | 'unknown'; reason: string | null
}
export interface PodItem extends Namespaced {
  phase: 'Pending' | 'Running' | 'Succeeded' | 'Failed' | 'Unknown'; ready: ConditionStatus; nodeName: string | null
  qosClass: 'Guaranteed' | 'Burstable' | 'BestEffort' | null; restarts: number | null; containers: ContainerItem[]
}
export interface DeploymentItem extends Namespaced {
  replicas: Counts<'desired' | 'ready' | 'available' | 'updated'>; strategy: 'RollingUpdate' | 'Recreate' | null
  conditions: Array<{ type: string; status: ConditionStatus; reason: string | null }>
}
export interface ReplicaSetItem extends Namespaced { replicas: Counts<'desired' | 'ready' | 'available'> }
export interface StatefulSetItem extends Namespaced { replicas: Counts<'desired' | 'ready' | 'current' | 'updated'>; serviceName: string | null }
export interface DaemonSetItem extends Namespaced { scheduled: Counts<'desired' | 'current' | 'ready' | 'available' | 'misscheduled'> }
export interface ServiceItem extends Namespaced {
  type: 'ClusterIP' | 'NodePort' | 'LoadBalancer' | 'ExternalName'; clusterIP: string | null
  ports: Array<{ name: string | null; port: number; protocol: 'TCP' | 'UDP' | 'SCTP'; targetPort: number | string | null }>
  selector: Record<string, string>; external: string[]
}
export interface JobItem extends Namespaced {
  completions: number | null; active: number | null; succeeded: number | null; failed: number | null
  startTime: string | null; completionTime: string | null
}
export interface CronJobItem extends Namespaced { schedule: string; suspend: boolean; lastScheduleTime: string | null; active: number | null }
export interface PersistentVolumeClaimItem extends Namespaced {
  phase: 'Pending' | 'Bound' | 'Lost' | null; storageClass: string | null; capacity: string | null
  accessModes: Array<'ReadWriteOnce' | 'ReadOnlyMany' | 'ReadWriteMany' | 'ReadWriteOncePod'>
}
export interface EventItem extends Namespaced {
  type: 'Normal' | 'Warning'; reason: string | null; count: number | null; lastSeen: string | null
  object: { kind: string; name: string | null; namespace: string | null }
}
type AccessMode = 'ReadWriteOnce' | 'ReadOnlyMany' | 'ReadWriteMany' | 'ReadWriteOncePod'
type ReclaimPolicy = 'Delete' | 'Retain' | 'Recycle'
export interface IngressItem extends Namespaced { className: string | null; hosts: string[]; services: Array<string | null>; tls: boolean; external: string[] }
export interface NetworkPolicyItem extends Namespaced {
  podSelector: Record<string, string>; selectorExpressions: number | null; policyTypes: Array<'Ingress' | 'Egress'>
  ingressRules: number | null; egressRules: number | null
}
export interface HorizontalPodAutoscalerItem extends Namespaced {
  target: { kind: string; name: string | null }; minReplicas: number | null; maxReplicas: number | null; currentReplicas: number | null
  desiredReplicas: number | null; conditions: Array<{ type: 'AbleToScale' | 'ScalingActive' | 'ScalingLimited'; status: ConditionStatus }>
}
export interface PodDisruptionBudgetItem extends Namespaced {
  selector: Record<string, string>; selectorExpressions: number | null; minAvailable: string | null; maxUnavailable: string | null
  currentHealthy: number | null; desiredHealthy: number | null; disruptionsAllowed: number | null; expectedPods: number | null
}
export interface ServiceAccountItem extends Namespaced { automountToken: boolean | null }
export interface PersistentVolumeItem extends Common {
  phase: 'Pending' | 'Available' | 'Bound' | 'Released' | 'Failed' | null; capacity: string | null; accessModes: AccessMode[]
  reclaimPolicy: ReclaimPolicy | null; storageClass: string | null; volumeMode: 'Filesystem' | 'Block' | null
  claim: { namespace: string; name: string } | null
}
export interface StorageClassItem extends Common {
  provisioner: string; reclaimPolicy: ReclaimPolicy | null; volumeBindingMode: 'Immediate' | 'WaitForFirstConsumer' | null
  allowVolumeExpansion: boolean | null; isDefault: boolean
}
export interface ResourceItems {
  nodes: NodeItem; namespaces: NamespaceItem; pods: PodItem; deployments: DeploymentItem; replicasets: ReplicaSetItem
  statefulsets: StatefulSetItem; daemonsets: DaemonSetItem; services: ServiceItem; jobs: JobItem; cronjobs: CronJobItem
  persistentvolumeclaims: PersistentVolumeClaimItem; events: EventItem; ingresses: IngressItem; networkpolicies: NetworkPolicyItem
  horizontalpodautoscalers: HorizontalPodAutoscalerItem; poddisruptionbudgets: PodDisruptionBudgetItem; serviceaccounts: ServiceAccountItem
  persistentvolumes: PersistentVolumeItem; storageclasses: StorageClassItem
}
export type KindStatus = 'observed' | 'forbidden' | 'unavailable' | 'withheld'
export interface KindEntry<T> {
  status: KindStatus; truncated: boolean; items: T[]
  /** Console responses for a namespace-limited session: the namespaces where this kind was released. */
  releasedNamespaces?: string[]
}
export type ResourceInventoryKinds = { [K in ResourceKindKey]: KindEntry<ResourceItems[K]> }
export type ResourceInventory = { schema: typeof RESOURCE_INVENTORY_SCHEMA; clusterId: string } & (
  | { status: 'unavailable' }
  | { status: 'observed'; observedAt: string; kinds: ResourceInventoryKinds }
)
export type ObservedResourceInventory = Extract<ResourceInventory, { status: 'observed' }>
export function normalizeResourceInventory(input: unknown, options?: { released?: boolean }): ResourceInventory
export const REFERENCE_FIELDS: readonly ReferenceField[]
export const KIND_KEYS: Readonly<Record<string, ResourceKindKey>>
export function withoutHiddenReferences<K extends ResourceKindKey>(kind: K, item: ResourceItems[K], visible: (key: ResourceKindKey | undefined, namespace: string | null) => boolean): ResourceItems[K]
