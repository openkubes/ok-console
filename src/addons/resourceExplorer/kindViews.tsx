import type { ReactNode } from 'react'
import type { ReferenceField, ResourceItems } from '../../../bff/resourceInventory.mjs'
import type { Column } from '../../ui/DataTable'
import { formatObservedAt } from '../../formatObservedAt'
import { age, HIDDEN, isHidden, ratio, shown, statusOf, type AnyItem, type ResourceKindKey } from './model'
import { StatusBadge } from './StatusBadge'

/** A reference field the release filter removed reads "Hidden"; otherwise its own value (including "none"). */
const hiddenOr = (item: AnyItem, field: ReferenceField, value: string) => isHidden(item, field) ? HIDDEN : value
const names = (values: Array<string | null>) => values.map(name => name ?? HIDDEN).join(', ') || 'None'


type Item<K extends ResourceKindKey> = ResourceItems[K]
type View<K extends ResourceKindKey> = {
  /** Columns after Name (and Namespace for namespaced kinds). */
  columns: Column<Item<K>>[]
  /** Released fields for the detail drawer, in display order. */
  fields: (item: Item<K>) => [string, ReactNode][]
}
const time = (value: string | null) => value ? formatObservedAt(value) : 'Unknown'
const selector = (labels: Record<string, string>, expressions: number | null, empty = 'None') =>
  [Object.entries(labels).map(([key, value]) => `${key}=${value}`).join(', ') || empty, expressions ? `+ ${expressions} expression${expressions === 1 ? '' : 's'}` : ''].filter(Boolean).join(' ')
const number = (value: number | null) => value ?? -1

const VIEWS: { [K in ResourceKindKey]: View<K> } = {
  nodes: {
    columns: [
      { id: 'roles', header: 'Roles', sortValue: item => item.roles.join(','), cell: item => item.roles.join(', ') || 'None' },
      { id: 'version', header: 'Kubelet', sortValue: item => item.kubeletVersion ?? '', cell: item => shown(item.kubeletVersion) },
      { id: 'cpu', header: 'CPU (allocatable)', secondary: true, numeric: true, cell: item => shown(item.allocatable.cpu) },
      { id: 'memory', header: 'Memory (allocatable)', secondary: true, numeric: true, cell: item => shown(item.allocatable.memory) },
    ],
    fields: item => [['Ready', item.ready], ['Schedulable', item.unschedulable ? 'No (cordoned)' : 'Yes'], ['Roles', item.roles.join(', ') || 'None'],
      ['Kubelet version', shown(item.kubeletVersion)], ['OS image', shown(item.osImage)], ['Architecture', shown(item.architecture)],
      ['Capacity', `CPU ${shown(item.capacity.cpu)} · memory ${shown(item.capacity.memory)} · Pods ${shown(item.capacity.pods)}`],
      ['Allocatable', `CPU ${shown(item.allocatable.cpu)} · memory ${shown(item.allocatable.memory)} · Pods ${shown(item.allocatable.pods)}`],
      ['Taints', shown(item.taintCount)]],
  },
  namespaces: {
    columns: [],
    fields: item => [['Phase', shown(item.phase)]],
  },
  pods: {
    columns: [
      { id: 'ready', header: 'Ready', numeric: true, cell: item => item.containers.some(container => container.ready === null) ? 'Unknown'
        : `${item.containers.filter(container => container.ready).length}/${item.containers.length}` },
      { id: 'restarts', header: 'Restarts', sortValue: item => number(item.restarts), cell: item => shown(item.restarts), numeric: true },
      { id: 'node', header: 'Node', secondary: true, sortValue: item => item.nodeName ?? '', cell: item => hiddenOr(item, 'nodeName', shown(item.nodeName)) },
    ],
    fields: item => [['Phase', item.phase], ['Ready', item.ready], ['Node', hiddenOr(item, 'nodeName', shown(item.nodeName))], ['QoS class', shown(item.qosClass)],
      ['Restarts', shown(item.restarts)]],
  },
  deployments: {
    columns: [
      { id: 'ready', header: 'Ready', numeric: true, sortValue: item => number(item.replicas.ready ?? item.replicas.available), cell: item => ratio(item.replicas.ready ?? item.replicas.available, item.replicas.desired) },
      { id: 'updated', header: 'Up to date', secondary: true, cell: item => shown(item.replicas.updated), numeric: true },
      { id: 'available', header: 'Available', cell: item => shown(item.replicas.available), numeric: true },
    ],
    fields: item => [['Desired replicas', shown(item.replicas.desired)], ['Ready replicas', shown(item.replicas.ready)],
      ['Available replicas', shown(item.replicas.available)], ['Up-to-date replicas', shown(item.replicas.updated)], ['Strategy', shown(item.strategy)]],
  },
  replicasets: {
    columns: [
      { id: 'desired', header: 'Desired', cell: item => shown(item.replicas.desired), numeric: true },
      { id: 'ready', header: 'Ready', cell: item => shown(item.replicas.ready), numeric: true },
      { id: 'available', header: 'Available', cell: item => shown(item.replicas.available), numeric: true },
    ],
    fields: item => [['Desired replicas', shown(item.replicas.desired)], ['Ready replicas', shown(item.replicas.ready)], ['Available replicas', shown(item.replicas.available)]],
  },
  statefulsets: {
    columns: [
      { id: 'ready', header: 'Ready', numeric: true, cell: item => ratio(item.replicas.ready, item.replicas.desired) },
      { id: 'service', header: 'Service', secondary: true, cell: item => hiddenOr(item, 'serviceName', shown(item.serviceName)) },
    ],
    fields: item => [['Desired replicas', shown(item.replicas.desired)], ['Ready replicas', shown(item.replicas.ready)],
      ['Current replicas', shown(item.replicas.current)], ['Updated replicas', shown(item.replicas.updated)], ['Governing Service', hiddenOr(item, 'serviceName', shown(item.serviceName))]],
  },
  daemonsets: {
    columns: [
      { id: 'desired', header: 'Desired', cell: item => shown(item.scheduled.desired), numeric: true },
      { id: 'ready', header: 'Ready', cell: item => shown(item.scheduled.ready), numeric: true },
      { id: 'available', header: 'Available', cell: item => shown(item.scheduled.available), numeric: true },
    ],
    fields: item => [['Desired', shown(item.scheduled.desired)], ['Current', shown(item.scheduled.current)], ['Ready', shown(item.scheduled.ready)],
      ['Available', shown(item.scheduled.available)], ['Misscheduled', shown(item.scheduled.misscheduled)]],
  },
  services: {
    columns: [
      { id: 'clusterIP', header: 'Cluster IP', secondary: true, cell: item => shown(item.clusterIP) },
      { id: 'ports', header: 'Ports', cell: item => item.ports.map(port => `${port.port}/${port.protocol}`).join(', ') || 'None' },
      { id: 'external', header: 'External', secondary: true, cell: item => item.external.join(', ') || 'None' },
    ],
    fields: item => [['Type', item.type], ['Cluster IP', shown(item.clusterIP)], ['External addresses', item.external.join(', ') || 'None'],
      ['Selector', Object.entries(item.selector).map(([key, value]) => `${key}=${value}`).join(', ') || 'None']],
  },
  jobs: {
    columns: [
      { id: 'completions', header: 'Completions', numeric: true, cell: item => ratio(item.succeeded, item.completions) },
      { id: 'active', header: 'Active', cell: item => shown(item.active), numeric: true },
      { id: 'failed', header: 'Failed', cell: item => shown(item.failed), numeric: true },
    ],
    fields: item => [['Completions', shown(item.completions)], ['Active', shown(item.active)], ['Succeeded', shown(item.succeeded)],
      ['Failed', shown(item.failed)], ['Started', time(item.startTime)], ['Completed', time(item.completionTime)]],
  },
  cronjobs: {
    columns: [
      { id: 'schedule', header: 'Schedule', cell: item => <code>{item.schedule}</code> },
      { id: 'last', header: 'Last schedule', secondary: true, sortValue: item => item.lastScheduleTime ?? '', cell: item => time(item.lastScheduleTime) },
      { id: 'active', header: 'Active', cell: item => shown(item.active), numeric: true },
    ],
    fields: item => [['Schedule', <code key="schedule">{item.schedule}</code>], ['Suspended', shown(item.suspend)],
      ['Last schedule', time(item.lastScheduleTime)], ['Active Jobs', shown(item.active)]],
  },
  persistentvolumeclaims: {
    columns: [
      { id: 'capacity', header: 'Capacity', numeric: true, cell: item => shown(item.capacity) },
      { id: 'class', header: 'Storage class', secondary: true, sortValue: item => item.storageClass ?? '', cell: item => hiddenOr(item, 'storageClass', shown(item.storageClass)) },
      { id: 'modes', header: 'Access modes', secondary: true, cell: item => item.accessModes.join(', ') || 'None' },
    ],
    fields: item => [['Phase', shown(item.phase)], ['Capacity', shown(item.capacity)], ['Storage class', hiddenOr(item, 'storageClass', shown(item.storageClass))],
      ['Access modes', item.accessModes.join(', ') || 'None']],
  },
  ingresses: {
    columns: [
      { id: 'hosts', header: 'Hosts', sortValue: item => item.hosts.join(','), cell: item => item.hosts.join(', ') || 'Any host' },
      { id: 'services', header: 'Backends', secondary: true, cell: item => names(item.services) },
      { id: 'tls', header: 'TLS', cell: item => item.tls ? 'Yes' : 'No' },
      { id: 'external', header: 'Address', secondary: true, cell: item => item.external.join(', ') || 'None' },
    ],
    fields: item => [['Class', shown(item.className)], ['Hosts', item.hosts.join(', ') || 'Any host'], ['Backend Services', names(item.services)],
      ['TLS', item.tls ? 'Configured (certificate Secret not shown)' : 'Not configured'], ['Addresses', item.external.join(', ') || 'None']],
  },
  networkpolicies: {
    columns: [
      { id: 'selector', header: 'Pod selector', cell: item => selector(item.podSelector, item.selectorExpressions, 'All Pods') },
      { id: 'types', header: 'Policy types', secondary: true, cell: item => item.policyTypes.join(', ') || 'Ingress' },
      { id: 'rules', header: 'Rules (in/out)', numeric: true, cell: item => `${shown(item.ingressRules)}/${shown(item.egressRules)}` },
    ],
    fields: item => [['Pod selector', selector(item.podSelector, item.selectorExpressions, 'All Pods in the namespace')], ['Policy types', item.policyTypes.join(', ') || 'Ingress'],
      ['Ingress rules', shown(item.ingressRules)], ['Egress rules', shown(item.egressRules)]],
  },
  horizontalpodautoscalers: {
    columns: [
      { id: 'target', header: 'Target', sortValue: item => `${item.target.kind}/${item.target.name ?? ''}`, cell: item => `${item.target.kind}/${item.target.name ?? HIDDEN}` },
      { id: 'replicas', header: 'Replicas', numeric: true, cell: item => `${shown(item.currentReplicas)} (${shown(item.minReplicas)}–${shown(item.maxReplicas)})` },
    ],
    fields: item => [['Scale target', `${item.target.kind} ${item.target.name ?? HIDDEN}`], ['Minimum replicas', shown(item.minReplicas)], ['Maximum replicas', shown(item.maxReplicas)],
      ['Current replicas', shown(item.currentReplicas)], ['Desired replicas', shown(item.desiredReplicas)],
      ['Conditions', item.conditions.map(condition => `${condition.type}=${condition.status}`).join(', ') || 'None']],
  },
  poddisruptionbudgets: {
    columns: [
      { id: 'budget', header: 'Budget', cell: item => item.minAvailable !== null ? `min available ${item.minAvailable}` : item.maxUnavailable !== null ? `max unavailable ${item.maxUnavailable}` : 'Unknown' },
      { id: 'healthy', header: 'Healthy', numeric: true, cell: item => ratio(item.currentHealthy, item.desiredHealthy) },
      { id: 'allowed', header: 'Disruptions allowed', numeric: true, cell: item => shown(item.disruptionsAllowed) },
    ],
    fields: item => [['Selector', selector(item.selector, item.selectorExpressions)], ['Minimum available', shown(item.minAvailable)],
      ['Maximum unavailable', shown(item.maxUnavailable)], ['Healthy Pods', ratio(item.currentHealthy, item.desiredHealthy)],
      ['Expected Pods', shown(item.expectedPods)], ['Disruptions allowed', shown(item.disruptionsAllowed)]],
  },
  serviceaccounts: {
    columns: [
      { id: 'automount', header: 'Token automount', cell: item => item.automountToken === false ? 'Disabled' : item.automountToken ? 'Enabled' : 'Default (enabled)' },
    ],
    fields: item => [['Token automount', item.automountToken === false ? 'Disabled' : item.automountToken ? 'Enabled' : 'Not set (Kubernetes default: enabled)'],
      ['Tokens and secrets', 'Not shown: the inventory never carries token values or Secret references']],
  },
  persistentvolumes: {
    columns: [
      { id: 'capacity', header: 'Capacity', numeric: true, cell: item => shown(item.capacity) },
      { id: 'claim', header: 'Claim', sortValue: item => item.claim ? `${item.claim.namespace}/${item.claim.name}` : '', cell: item => item.claim ? `${item.claim.namespace}/${item.claim.name}` : 'None' },
      { id: 'class', header: 'Storage class', secondary: true, cell: item => shown(item.storageClass) },
      { id: 'reclaim', header: 'Reclaim', secondary: true, cell: item => shown(item.reclaimPolicy) },
    ],
    fields: item => [['Phase', shown(item.phase)], ['Capacity', shown(item.capacity)], ['Claim', item.claim ? `${item.claim.namespace}/${item.claim.name}` : 'None'],
      ['Storage class', shown(item.storageClass)], ['Access modes', item.accessModes.join(', ') || 'None'], ['Reclaim policy', shown(item.reclaimPolicy)],
      ['Volume mode', shown(item.volumeMode)]],
  },
  storageclasses: {
    columns: [
      { id: 'provisioner', header: 'Provisioner', sortValue: item => item.provisioner, cell: item => <code>{item.provisioner}</code> },
      { id: 'binding', header: 'Binding', secondary: true, cell: item => shown(item.volumeBindingMode) },
      { id: 'expansion', header: 'Expansion', secondary: true, cell: item => item.allowVolumeExpansion ? 'Allowed' : item.allowVolumeExpansion === false ? 'No' : 'Unknown' },
    ],
    fields: item => [['Provisioner', <code key="provisioner">{item.provisioner}</code>], ['Default class', item.isDefault ? 'Yes' : 'No'], ['Reclaim policy', shown(item.reclaimPolicy)],
      ['Volume binding', shown(item.volumeBindingMode)], ['Volume expansion', shown(item.allowVolumeExpansion)], ['Parameters', 'Not shown (may name provisioner credentials)']],
  },
  events: {
    columns: [
      { id: 'reason', header: 'Reason', sortValue: item => item.reason ?? '', cell: item => shown(item.reason) },
      { id: 'object', header: 'Object', sortValue: item => `${item.object.kind}/${item.object.name ?? ''}`, cell: item => `${item.object.kind}/${item.object.name ?? HIDDEN}` },
      { id: 'count', header: 'Count', sortValue: item => number(item.count), cell: item => shown(item.count), numeric: true },
      { id: 'lastSeen', header: 'Last seen', secondary: true, sortValue: item => item.lastSeen ?? '', cell: item => time(item.lastSeen) },
    ],
    fields: item => [['Type', item.type], ['Reason', shown(item.reason)], ['Object', `${item.object.kind} ${item.object.name ?? HIDDEN}`],
      ['Count', shown(item.count)], ['Last seen', time(item.lastSeen)]],
  },
}

/** Columns for one kind: Name (opens the drawer), Namespace when namespaced, Status, the kind's columns, Age. */
export function columnsFor(key: ResourceKindKey, namespaced: boolean, observedAt: string, open: (item: AnyItem) => ReactNode): Column<AnyItem>[] {
  const view = VIEWS[key] as unknown as View<ResourceKindKey>
  return [
    { id: 'name', header: 'Name', rowHeader: true, sortValue: item => item.name, cell: open },
    ...(namespaced ? [{ id: 'namespace', header: 'Namespace', secondary: true, sortValue: (item: AnyItem) => ('namespace' in item ? item.namespace : ''), cell: (item: AnyItem) => ('namespace' in item ? item.namespace : '') }] : []),
    { id: 'status', header: 'Status', sortValue: item => statusOf(key, item).label, cell: item => <StatusBadge status={statusOf(key, item)}/> },
    ...(view.columns as Column<AnyItem>[]),
    { id: 'age', header: 'Age', numeric: true, sortValue: item => item.createdAt ? -Date.parse(item.createdAt) : 0, cell: item => age(item.createdAt, observedAt) },
  ]
}

export const fieldsFor = (key: ResourceKindKey, item: AnyItem, observedAt: string): [string, ReactNode][] => [
  ...('namespace' in item ? [['Namespace', item.namespace] as [string, ReactNode]] : []),
  ['Status', <StatusBadge key="status" status={statusOf(key, item)}/>],
  ...(VIEWS[key] as unknown as View<ResourceKindKey>).fields(item),
  ['Created', item.createdAt ? `${time(item.createdAt)} · age ${age(item.createdAt, observedAt)}` : 'Unknown'],
  ['UID', <code key="uid">{item.uid}</code>],
  ['Observed', time(observedAt)],
]
