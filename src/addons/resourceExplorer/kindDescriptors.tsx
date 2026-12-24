import type { ReactNode } from 'react'
import type { WorkloadDeployment } from '../../../bff/workloadInventory.mjs'
import { formatObservedAt } from '../../formatObservedAt'
import { Events } from '../../workloadInventory'
import type { Column } from '../../ui/DataTable'
import { PodList } from './kinds'
import type { ObservedInventory } from './pods'

// A resource kind of the Resource Explorer, described over the projection the Console server already releases
// (ADR-049: the descriptor exists because more than one kind does). A kind never reads anything beyond its rows.
export type ResourceKind<T> = {
  id: 'deployments' | 'replicasets'
  label: string
  singular: string
  rows: (inventory: ObservedInventory) => T[]
  key: (row: T) => string
  name: (row: T) => string
  namespace: (row: T) => string
  columns: Column<T>[]
  fields: (row: T, inventory: ObservedInventory) => [string, ReactNode][]
  tabs: { name: string, render: (row: T) => ReactNode }[]
}

const status = (value: string) => <span className={`status status-${value.toLowerCase()}`}>{value}</span>
export const deploymentsKind: ResourceKind<WorkloadDeployment> = {
  id: 'deployments', label: 'Deployments', singular: 'Deployment',
  rows: inventory => [...inventory.deployments].sort((a, b) => a.namespace.localeCompare(b.namespace) || a.name.localeCompare(b.name)),
  key: row => row.uid, name: row => row.name, namespace: row => row.namespace,
  columns: [
    { id: 'namespace', header: 'Namespace', sortValue: row => row.namespace, cell: row => row.namespace },
    { id: 'readiness', header: 'Readiness', sortValue: row => row.readiness, cell: row => status(row.readiness) },
    { id: 'available', header: 'Available', sortValue: row => row.availableReplicas ?? -1, cell: row => `${row.availableReplicas ?? 'Unknown'}/${row.desiredReplicas ?? 'Unknown'}` },
    { id: 'replicasets', header: 'ReplicaSets', sortValue: row => row.replicaSets.length, cell: row => row.replicaSets.length },
    { id: 'pods', header: 'Pods', sortValue: row => row.pods.length, cell: row => row.pods.length },
  ],
  fields: (row, inventory) => [['Namespace', row.namespace], ['Readiness', row.readiness], ['Desired replicas', String(row.desiredReplicas ?? 'Unknown')],
    ['Available replicas', String(row.availableReplicas ?? 'Unknown')], ['UID', row.uid], ['Resource version', row.resourceVersion], ['Observed', formatObservedAt(inventory.observedAt)]],
  tabs: [
    { name: 'Pods', render: row => <PodList pods={row.pods} label={`Pods of ${row.name}`}/> },
    { name: 'Events', render: row => <Events events={row.events}/> },
  ],
}

type ReplicaSetRow = { deployment: WorkloadDeployment, replicaSet: WorkloadDeployment['replicaSets'][number] }
export const replicaSetsKind: ResourceKind<ReplicaSetRow> = {
  id: 'replicasets', label: 'ReplicaSets', singular: 'ReplicaSet',
  rows: inventory => inventory.deployments.flatMap(deployment => deployment.replicaSets.map(replicaSet => ({ deployment, replicaSet })))
    .sort((a, b) => a.deployment.namespace.localeCompare(b.deployment.namespace) || a.replicaSet.name.localeCompare(b.replicaSet.name)),
  key: row => row.replicaSet.uid, name: row => row.replicaSet.name, namespace: row => row.deployment.namespace,
  columns: [
    { id: 'namespace', header: 'Namespace', sortValue: row => row.deployment.namespace, cell: row => row.deployment.namespace },
    { id: 'deployment', header: 'Deployment', sortValue: row => row.deployment.name, cell: row => row.deployment.name },
    { id: 'readiness', header: 'Readiness', sortValue: row => row.replicaSet.readiness, cell: row => status(row.replicaSet.readiness) },
    { id: 'pods', header: 'Pods', cell: row => row.deployment.pods.filter(pod => pod.replicaSetUid === row.replicaSet.uid).length },
  ],
  fields: (row, inventory) => [['Namespace', row.deployment.namespace], ['Deployment', row.deployment.name], ['Readiness', row.replicaSet.readiness],
    ['UID', row.replicaSet.uid], ['Resource version', row.replicaSet.resourceVersion], ['Observed', formatObservedAt(inventory.observedAt)]],
  tabs: [{ name: 'Pods', render: row => <PodList pods={row.deployment.pods.filter(pod => pod.replicaSetUid === row.replicaSet.uid)} label={`Pods of ${row.replicaSet.name}`}/> }],
}

