import type {
  KindEntry, ObservedResourceInventory, OwnerRef, PodItem, ResourceItems, ResourceKindKey, ServiceItem,
} from '../../../bff/resourceInventory.mjs'
import type { WorkloadInventory } from '../../../bff/workloadInventory.mjs'

export type { ObservedResourceInventory, ResourceKindKey }
export type AnyItem = ResourceItems[ResourceKindKey]
export type Tone = 'ready' | 'pending' | 'failed' | 'unknown'
export type Status = { label: string, tone: Tone }

export type KindMeta = { key: ResourceKindKey, label: string, singular: string, kubernetesKind: string, group: string, namespaced: boolean }
// The twelve kinds of openkubes.resource-inventory/v1, in navigation order, grouped as Workloads, Traffic, Storage and Cluster.
// Configuration and Security & RBAC groups appear only with kinds the inventory actually releases (none yet).
export const KINDS: readonly KindMeta[] = [
  { key: 'pods', label: 'Pods', singular: 'Pod', kubernetesKind: 'Pod', group: 'Workloads', namespaced: true },
  { key: 'deployments', label: 'Deployments', singular: 'Deployment', kubernetesKind: 'Deployment', group: 'Workloads', namespaced: true },
  { key: 'replicasets', label: 'ReplicaSets', singular: 'ReplicaSet', kubernetesKind: 'ReplicaSet', group: 'Workloads', namespaced: true },
  { key: 'statefulsets', label: 'StatefulSets', singular: 'StatefulSet', kubernetesKind: 'StatefulSet', group: 'Workloads', namespaced: true },
  { key: 'daemonsets', label: 'DaemonSets', singular: 'DaemonSet', kubernetesKind: 'DaemonSet', group: 'Workloads', namespaced: true },
  { key: 'jobs', label: 'Jobs', singular: 'Job', kubernetesKind: 'Job', group: 'Workloads', namespaced: true },
  { key: 'cronjobs', label: 'CronJobs', singular: 'CronJob', kubernetesKind: 'CronJob', group: 'Workloads', namespaced: true },
  { key: 'services', label: 'Services', singular: 'Service', kubernetesKind: 'Service', group: 'Traffic', namespaced: true },
  { key: 'persistentvolumeclaims', label: 'PersistentVolumeClaims', singular: 'PersistentVolumeClaim', kubernetesKind: 'PersistentVolumeClaim', group: 'Storage', namespaced: true },
  { key: 'nodes', label: 'Nodes', singular: 'Node', kubernetesKind: 'Node', group: 'Cluster', namespaced: false },
  { key: 'namespaces', label: 'Namespaces', singular: 'Namespace', kubernetesKind: 'Namespace', group: 'Cluster', namespaced: false },
  { key: 'events', label: 'Events', singular: 'Event', kubernetesKind: 'Event', group: 'Cluster', namespaced: true },
]
export const kindMeta = (key: ResourceKindKey) => KINDS.find(item => item.key === key)!
export const isKind = (value: string | null): value is ResourceKindKey => KINDS.some(item => item.key === value)
const byKubernetesKind = new Map(KINDS.map(item => [item.kubernetesKind, item.key]))

export const entry = <K extends ResourceKindKey>(inventory: ObservedResourceInventory, key: K) =>
  inventory.kinds[key] as KindEntry<ResourceItems[K]>
export const itemNamespace = (item: AnyItem) => 'namespace' in item ? item.namespace : undefined

/** Namespaces the released inventory mentions: the Namespace rows and the namespaces of every namespaced row. */
export const namespacesOf = (inventory: ObservedResourceInventory) => [...new Set([
  ...inventory.kinds.namespaces.items.map(item => item.name),
  ...KINDS.filter(kind => kind.namespaced).flatMap(kind => entry(inventory, kind.key).items.map(item => itemNamespace(item) ?? '')),
].filter(Boolean))].sort()

// Relative age from the observation time, not the browser clock: "12m", "5h", "3d".
export function age(createdAt: string | null, observedAt: string) {
  if (!createdAt) return 'Unknown'
  const minutes = Math.max(0, Math.floor((Date.parse(observedAt) - Date.parse(createdAt)) / 60_000))
  return minutes < 60 ? `${minutes}m` : minutes < 2880 ? `${Math.floor(minutes / 60)}h` : `${Math.floor(minutes / 1440)}d`
}
export const shown = (value: string | number | boolean | null | undefined) =>
  value === null || value === undefined ? 'Unknown' : typeof value === 'boolean' ? (value ? 'Yes' : 'No') : String(value)
export const ratio = (left: number | null, right: number | null) => `${shown(left)}/${shown(right)}`

const replicaStatus = (ready: number | null, desired: number | null): Status => {
  if (ready === null || desired === null) return { label: 'Unknown', tone: 'unknown' }
  if (desired === 0) return { label: 'Scaled to zero', tone: 'unknown' }
  if (ready >= desired) return { label: 'Ready', tone: 'ready' }
  return ready === 0 ? { label: 'Unavailable', tone: 'failed' } : { label: 'Progressing', tone: 'pending' }
}
const PROBLEM_REASONS = /BackOff|Err|Error|OOMKilled|Failed|Invalid/

/** One status badge per item, derived only from released fields. */
export function statusOf(key: ResourceKindKey, value: AnyItem): Status {
  switch (key) {
    case 'nodes': {
      const item = value as ResourceItems['nodes']
      if (item.ready === 'True') return item.unschedulable ? { label: 'Cordoned', tone: 'pending' } : { label: 'Ready', tone: 'ready' }
      return item.ready === 'False' ? { label: 'Not ready', tone: 'failed' } : { label: 'Unknown', tone: 'unknown' }
    }
    case 'namespaces': {
      const item = value as ResourceItems['namespaces']
      return item.phase === 'Active' ? { label: 'Active', tone: 'ready' } : item.phase === 'Terminating' ? { label: 'Terminating', tone: 'pending' } : { label: 'Unknown', tone: 'unknown' }
    }
    case 'pods': {
      const item = value as PodItem
      const problem = item.containers.find(container => container.reason && PROBLEM_REASONS.test(container.reason))?.reason
      if (problem) return { label: problem, tone: 'failed' }
      if (item.phase === 'Running') return item.ready === 'False' ? { label: 'Not ready', tone: 'pending' } : item.ready === 'True' ? { label: 'Running', tone: 'ready' } : { label: 'Running', tone: 'unknown' }
      if (item.phase === 'Succeeded') return { label: 'Completed', tone: 'ready' }
      if (item.phase === 'Failed') return { label: 'Failed', tone: 'failed' }
      return item.phase === 'Pending' ? { label: 'Pending', tone: 'pending' } : { label: 'Unknown', tone: 'unknown' }
    }
    case 'deployments': {
      const item = value as ResourceItems['deployments']
      return replicaStatus(item.replicas.available ?? item.replicas.ready, item.replicas.desired)
    }
    case 'replicasets': {
      const item = value as ResourceItems['replicasets']
      return replicaStatus(item.replicas.ready ?? item.replicas.available, item.replicas.desired)
    }
    case 'statefulsets': {
      const item = value as ResourceItems['statefulsets']
      return replicaStatus(item.replicas.ready, item.replicas.desired)
    }
    case 'daemonsets': {
      const item = value as ResourceItems['daemonsets']
      return replicaStatus(item.scheduled.ready, item.scheduled.desired)
    }
    case 'jobs': {
      const item = value as ResourceItems['jobs']
      if (item.completionTime || (item.completions !== null && item.succeeded !== null && item.succeeded >= item.completions)) return { label: 'Complete', tone: 'ready' }
      if (item.failed) return { label: 'Failed', tone: 'failed' }
      return item.active ? { label: 'Running', tone: 'pending' } : { label: 'Unknown', tone: 'unknown' }
    }
    case 'cronjobs': {
      const item = value as ResourceItems['cronjobs']
      return item.suspend ? { label: 'Suspended', tone: 'pending' } : { label: 'Scheduled', tone: 'ready' }
    }
    case 'persistentvolumeclaims': {
      const item = value as ResourceItems['persistentvolumeclaims']
      return item.phase === 'Bound' ? { label: 'Bound', tone: 'ready' } : item.phase === 'Pending' ? { label: 'Pending', tone: 'pending' }
        : item.phase === 'Lost' ? { label: 'Lost', tone: 'failed' } : { label: 'Unknown', tone: 'unknown' }
    }
    case 'services': {
      const item = value as ServiceItem
      return { label: item.type, tone: 'unknown' }
    }
    case 'events': {
      const item = value as ResourceItems['events']
      return item.type === 'Warning' ? { label: 'Warning', tone: 'failed' } : { label: 'Normal', tone: 'unknown' }
    }
  }
}

export type Link = { kind: ResourceKindKey, uid: string, name: string, namespace?: string }
export type Reference = { label: string, kubernetesKind: string, name: string, link?: Link }
const linkTo = (kind: ResourceKindKey, item: AnyItem): Link => ({ kind, uid: item.uid, name: item.name, namespace: itemNamespace(item) })
const find = (inventory: ObservedResourceInventory, kind: ResourceKindKey, predicate: (item: AnyItem) => boolean) =>
  (entry(inventory, kind).items as AnyItem[]).find(predicate)

/** An owner reference, linked when the owner itself is released in this inventory (same UID). */
export function owner(inventory: ObservedResourceInventory, ref: OwnerRef): Reference {
  const kind = byKubernetesKind.get(ref.kind)
  const found = kind && find(inventory, kind, item => item.uid === ref.uid)
  return { label: 'Owner', kubernetesKind: ref.kind, name: ref.name, ...(kind && found ? { link: linkTo(kind, found) } : {}) }
}

const selects = (selector: Record<string, string>, labels: Record<string, string>) =>
  Object.keys(selector).length > 0 && Object.entries(selector).every(([key, value]) => labels[key] === value)

/**
 * Relationships derivable from released fields only: owners and owned items (ownerRefs UIDs, e.g. Deployment →
 * ReplicaSet → Pod, CronJob → Job → Pod), Service selector ↔ Pods in the same namespace, Pod → Node, PVC ← nothing
 * inferred. Nothing is guessed from names.
 */
export function relationships(inventory: ObservedResourceInventory, key: ResourceKindKey, item: AnyItem): Reference[] {
  const references: Reference[] = item.ownerRefs.map(ref => owner(inventory, ref))
  for (const kind of KINDS) {
    if (kind.key === 'events') continue
    for (const child of entry(inventory, kind.key).items as AnyItem[]) {
      if (child.ownerRefs.some(ref => ref.uid === item.uid)) references.push({ label: 'Owns', kubernetesKind: kind.kubernetesKind, name: child.name, link: linkTo(kind.key, child) })
    }
  }
  if (key === 'services') {
    const service = item as ServiceItem
    for (const pod of inventory.kinds.pods.items) {
      if (pod.namespace === service.namespace && selects(service.selector, pod.labels)) references.push({ label: 'Selects', kubernetesKind: 'Pod', name: pod.name, link: linkTo('pods', pod) })
    }
  }
  if (key === 'pods') {
    const pod = item as PodItem
    for (const service of inventory.kinds.services.items) {
      if (service.namespace === pod.namespace && selects(service.selector, pod.labels)) references.push({ label: 'Selected by', kubernetesKind: 'Service', name: service.name, link: linkTo('services', service) })
    }
    if (pod.nodeName) {
      const node = inventory.kinds.nodes.items.find(candidate => candidate.name === pod.nodeName)
      references.push({ label: 'Runs on', kubernetesKind: 'Node', name: pod.nodeName, ...(node ? { link: linkTo('nodes', node) } : {}) })
    }
  }
  if (key === 'events') {
    const event = item as ResourceItems['events']
    const kind = byKubernetesKind.get(event.object.kind)
    const found = kind && find(inventory, kind, candidate => candidate.name === event.object.name && (itemNamespace(candidate) ?? null) === (KINDS.find(meta => meta.key === kind)!.namespaced ? event.object.namespace : null))
    references.push({ label: 'About', kubernetesKind: event.object.kind, name: event.object.name, ...(kind && found ? { link: linkTo(kind, found) } : {}) })
  }
  return references
}

/** Events whose involved object is this item (kind, name and namespace). */
export const eventsAbout = (inventory: ObservedResourceInventory, key: ResourceKindKey, item: AnyItem) => key === 'events' ? [] :
  inventory.kinds.events.items.filter(event => event.object.kind === kindMeta(key).kubernetesKind && event.object.name === item.name &&
    (event.object.namespace ?? undefined) === itemNamespace(item))

const unavailableKind = () => ({ status: 'unavailable' as const, truncated: false, items: [] })

/**
 * The released Producer (0.5.0) reports openkubes.workload-inventory/v1 only. It is shown in the same Explorer as
 * Deployments, ReplicaSets, Pods and their Events; every other kind is honestly unavailable.
 */
export function fromWorkloadInventory(inventory: Extract<WorkloadInventory, { status: 'observed' }>): ObservedResourceInventory {
  const base = { createdAt: null, labels: {} }
  const deployments = inventory.deployments
  const events = (namespace: string, kind: string, name: string, list: typeof deployments[number]['events']) => (list ?? []).map(event => ({
    ...base, name: `${name}.${event.uid}`.slice(0, 253), namespace, uid: event.uid, ownerRefs: [], type: event.type, reason: event.reason,
    count: event.count, lastSeen: event.observedAt, object: { kind, name, namespace },
  }))
  return {
    schema: 'openkubes.resource-inventory/v1', clusterId: inventory.clusterId, status: 'observed', observedAt: inventory.observedAt,
    kinds: {
      nodes: unavailableKind(), namespaces: unavailableKind(), statefulsets: unavailableKind(), daemonsets: unavailableKind(),
      services: unavailableKind(), jobs: unavailableKind(), cronjobs: unavailableKind(), persistentvolumeclaims: unavailableKind(),
      deployments: { status: 'observed', truncated: false, items: deployments.map(item => ({
        ...base, name: item.name, namespace: item.namespace, uid: item.uid, ownerRefs: [],
        replicas: { desired: item.desiredReplicas, ready: null, available: item.availableReplicas, updated: null }, strategy: null, conditions: [],
      })) },
      replicasets: { status: 'observed', truncated: false, items: deployments.flatMap(item => item.replicaSets.map(replicaSet => ({
        ...base, name: replicaSet.name, namespace: item.namespace, uid: replicaSet.uid, ownerRefs: [{ kind: 'Deployment', name: item.name, uid: item.uid }],
        replicas: { desired: null, ready: null, available: null },
      }))) },
      pods: { status: 'observed', truncated: false, items: deployments.flatMap(item => item.pods.map(pod => ({
        ...base, name: pod.name, namespace: item.namespace, uid: pod.uid, ownerRefs: [{ kind: 'ReplicaSet', name: pod.replicaSet, uid: pod.replicaSetUid }],
        phase: pod.phase, ready: pod.readiness === 'Ready' ? 'True' as const : pod.readiness === 'Unknown' ? 'Unknown' as const : 'False' as const, nodeName: null, qosClass: null,
        restarts: pod.containers.some(container => container.restartCount === null) ? null : pod.containers.reduce((sum, container) => sum + (container.restartCount ?? 0), 0),
        containers: pod.containers.map(container => ({ name: container.name, image: null, ready: container.ready, restarts: container.restartCount, state: container.state, reason: container.reason })),
      }))) },
      events: { status: 'observed', truncated: false, items: deployments.flatMap(item => [
        ...events(item.namespace, 'Deployment', item.name, item.events),
        ...item.pods.flatMap(pod => events(item.namespace, 'Pod', pod.name, pod.events)),
      ]) },
    },
  }
}
