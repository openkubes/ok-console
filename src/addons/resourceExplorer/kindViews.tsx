import type { ReactNode } from 'react'
import type { ResourceItems } from '../../../bff/resourceInventory.mjs'
import type { Column } from '../../ui/DataTable'
import { formatObservedAt } from '../../formatObservedAt'
import { age, ratio, shown, statusOf, type AnyItem, type ResourceKindKey } from './model'
import { StatusBadge } from './StatusBadge'


type Item<K extends ResourceKindKey> = ResourceItems[K]
type View<K extends ResourceKindKey> = {
  /** Columns after Name (and Namespace for namespaced kinds). */
  columns: Column<Item<K>>[]
  /** Released fields for the detail drawer, in display order. */
  fields: (item: Item<K>) => [string, ReactNode][]
}
const time = (value: string | null) => value ? formatObservedAt(value) : 'Unknown'
const number = (value: number | null) => value ?? -1

const VIEWS: { [K in ResourceKindKey]: View<K> } = {
  nodes: {
    columns: [
      { id: 'roles', header: 'Roles', sortValue: item => item.roles.join(','), cell: item => item.roles.join(', ') || 'None' },
      { id: 'version', header: 'Kubelet', sortValue: item => item.kubeletVersion ?? '', cell: item => shown(item.kubeletVersion) },
      { id: 'cpu', header: 'CPU (allocatable)', cell: item => shown(item.allocatable.cpu) },
      { id: 'memory', header: 'Memory (allocatable)', cell: item => shown(item.allocatable.memory) },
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
      { id: 'ready', header: 'Ready', cell: item => item.containers.some(container => container.ready === null) ? 'Unknown'
        : `${item.containers.filter(container => container.ready).length}/${item.containers.length}` },
      { id: 'restarts', header: 'Restarts', sortValue: item => number(item.restarts), cell: item => shown(item.restarts), cellClassName: 'numeric' },
      { id: 'node', header: 'Node', sortValue: item => item.nodeName ?? '', cell: item => shown(item.nodeName) },
    ],
    fields: item => [['Phase', item.phase], ['Ready', item.ready], ['Node', shown(item.nodeName)], ['QoS class', shown(item.qosClass)],
      ['Restarts', shown(item.restarts)]],
  },
  deployments: {
    columns: [
      { id: 'ready', header: 'Ready', sortValue: item => number(item.replicas.ready ?? item.replicas.available), cell: item => ratio(item.replicas.ready ?? item.replicas.available, item.replicas.desired) },
      { id: 'updated', header: 'Up to date', cell: item => shown(item.replicas.updated), cellClassName: 'numeric' },
      { id: 'available', header: 'Available', cell: item => shown(item.replicas.available), cellClassName: 'numeric' },
    ],
    fields: item => [['Desired replicas', shown(item.replicas.desired)], ['Ready replicas', shown(item.replicas.ready)],
      ['Available replicas', shown(item.replicas.available)], ['Up-to-date replicas', shown(item.replicas.updated)], ['Strategy', shown(item.strategy)]],
  },
  replicasets: {
    columns: [
      { id: 'desired', header: 'Desired', cell: item => shown(item.replicas.desired), cellClassName: 'numeric' },
      { id: 'ready', header: 'Ready', cell: item => shown(item.replicas.ready), cellClassName: 'numeric' },
      { id: 'available', header: 'Available', cell: item => shown(item.replicas.available), cellClassName: 'numeric' },
    ],
    fields: item => [['Desired replicas', shown(item.replicas.desired)], ['Ready replicas', shown(item.replicas.ready)], ['Available replicas', shown(item.replicas.available)]],
  },
  statefulsets: {
    columns: [
      { id: 'ready', header: 'Ready', cell: item => ratio(item.replicas.ready, item.replicas.desired) },
      { id: 'service', header: 'Service', cell: item => shown(item.serviceName) },
    ],
    fields: item => [['Desired replicas', shown(item.replicas.desired)], ['Ready replicas', shown(item.replicas.ready)],
      ['Current replicas', shown(item.replicas.current)], ['Updated replicas', shown(item.replicas.updated)], ['Governing Service', shown(item.serviceName)]],
  },
  daemonsets: {
    columns: [
      { id: 'desired', header: 'Desired', cell: item => shown(item.scheduled.desired), cellClassName: 'numeric' },
      { id: 'ready', header: 'Ready', cell: item => shown(item.scheduled.ready), cellClassName: 'numeric' },
      { id: 'available', header: 'Available', cell: item => shown(item.scheduled.available), cellClassName: 'numeric' },
    ],
    fields: item => [['Desired', shown(item.scheduled.desired)], ['Current', shown(item.scheduled.current)], ['Ready', shown(item.scheduled.ready)],
      ['Available', shown(item.scheduled.available)], ['Misscheduled', shown(item.scheduled.misscheduled)]],
  },
  services: {
    columns: [
      { id: 'clusterIP', header: 'Cluster IP', cell: item => shown(item.clusterIP) },
      { id: 'ports', header: 'Ports', cell: item => item.ports.map(port => `${port.port}/${port.protocol}`).join(', ') || 'None' },
      { id: 'external', header: 'External', cell: item => item.external.join(', ') || 'None' },
    ],
    fields: item => [['Type', item.type], ['Cluster IP', shown(item.clusterIP)], ['External addresses', item.external.join(', ') || 'None'],
      ['Selector', Object.entries(item.selector).map(([key, value]) => `${key}=${value}`).join(', ') || 'None']],
  },
  jobs: {
    columns: [
      { id: 'completions', header: 'Completions', cell: item => ratio(item.succeeded, item.completions) },
      { id: 'active', header: 'Active', cell: item => shown(item.active), cellClassName: 'numeric' },
      { id: 'failed', header: 'Failed', cell: item => shown(item.failed), cellClassName: 'numeric' },
    ],
    fields: item => [['Completions', shown(item.completions)], ['Active', shown(item.active)], ['Succeeded', shown(item.succeeded)],
      ['Failed', shown(item.failed)], ['Started', time(item.startTime)], ['Completed', time(item.completionTime)]],
  },
  cronjobs: {
    columns: [
      { id: 'schedule', header: 'Schedule', cell: item => <code>{item.schedule}</code> },
      { id: 'last', header: 'Last schedule', sortValue: item => item.lastScheduleTime ?? '', cell: item => time(item.lastScheduleTime) },
      { id: 'active', header: 'Active', cell: item => shown(item.active), cellClassName: 'numeric' },
    ],
    fields: item => [['Schedule', <code key="schedule">{item.schedule}</code>], ['Suspended', shown(item.suspend)],
      ['Last schedule', time(item.lastScheduleTime)], ['Active Jobs', shown(item.active)]],
  },
  persistentvolumeclaims: {
    columns: [
      { id: 'capacity', header: 'Capacity', cell: item => shown(item.capacity) },
      { id: 'class', header: 'Storage class', sortValue: item => item.storageClass ?? '', cell: item => shown(item.storageClass) },
      { id: 'modes', header: 'Access modes', cell: item => item.accessModes.join(', ') || 'None' },
    ],
    fields: item => [['Phase', shown(item.phase)], ['Capacity', shown(item.capacity)], ['Storage class', shown(item.storageClass)],
      ['Access modes', item.accessModes.join(', ') || 'None']],
  },
  events: {
    columns: [
      { id: 'reason', header: 'Reason', sortValue: item => item.reason ?? '', cell: item => shown(item.reason) },
      { id: 'object', header: 'Object', sortValue: item => `${item.object.kind}/${item.object.name}`, cell: item => `${item.object.kind}/${item.object.name}` },
      { id: 'count', header: 'Count', sortValue: item => number(item.count), cell: item => shown(item.count), cellClassName: 'numeric' },
      { id: 'lastSeen', header: 'Last seen', sortValue: item => item.lastSeen ?? '', cell: item => time(item.lastSeen) },
    ],
    fields: item => [['Type', item.type], ['Reason', shown(item.reason)], ['Object', `${item.object.kind} ${item.object.name}`],
      ['Count', shown(item.count)], ['Last seen', time(item.lastSeen)]],
  },
}

/** Columns for one kind: Name (opens the drawer), Namespace when namespaced, Status, the kind's columns, Age. */
export function columnsFor(key: ResourceKindKey, namespaced: boolean, observedAt: string, open: (item: AnyItem) => ReactNode): Column<AnyItem>[] {
  const view = VIEWS[key] as unknown as View<ResourceKindKey>
  return [
    { id: 'name', header: 'Name', rowHeader: true, sortValue: item => item.name, cell: open },
    ...(namespaced ? [{ id: 'namespace', header: 'Namespace', sortValue: (item: AnyItem) => ('namespace' in item ? item.namespace : ''), cell: (item: AnyItem) => ('namespace' in item ? item.namespace : '') }] : []),
    { id: 'status', header: 'Status', sortValue: item => statusOf(key, item).label, cell: item => <StatusBadge status={statusOf(key, item)}/> },
    ...(view.columns as Column<AnyItem>[]),
    { id: 'age', header: 'Age', sortValue: item => item.createdAt ? -Date.parse(item.createdAt) : 0, cell: item => age(item.createdAt, observedAt) },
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
