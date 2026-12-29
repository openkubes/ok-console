// Cluster Overview derivations (increments 1–2). Presentation only: every figure is counted from data the Console server
// already releases (overview cluster counts and the bounded `openkubes.workload-inventory/v1` projection). Nothing here
// estimates allocation or utilization, and an absent, withheld or stale input yields an explicit state, never a 0.
import type { WorkloadDeployment, WorkloadEvent, WorkloadInventory, WorkloadPod } from '../bff/workloadInventory.mjs'
import type { Readiness, StatusCount } from './domain/presentationContract'

export const READINESS: readonly Readiness[] = ['Ready', 'Pending', 'Failed', 'Unknown']
export const POD_PHASES: readonly WorkloadPod['phase'][] = ['Running', 'Pending', 'Succeeded', 'Failed', 'Unknown']
// Bounds of the released projection (bff/workloadInventory.mjs). Reaching one means more objects may exist.
export const MAX_DEPLOYMENTS = 24
export const MAX_PODS_PER_DEPLOYMENT = 40
export const HOTSPOT_LIMIT = 5
export const EVENT_LIMIT = 25

/** Why a figure is not shown. `withheld`: the session's assignment did not release it (R1 restricted sessions). */
export type Gap = 'loading' | 'not-reported' | 'unavailable' | 'stale' | 'not-observed' | 'withheld'
export type Measured<T> = { state: 'observed'; value: T } | { state: Gap }

export type ReadinessCounts = Record<Readiness, number> & { total: number }

export interface DeploymentHealth {
  total: number
  /** Deployments whose available replicas reach their desired replicas (both reported). */
  fullyAvailable: number
  /** Sums over Deployments that report both replica counts. */
  replicas: Measured<{ desired: number; available: number }>
  /** Deployments without one of the two replica counts. */
  withoutReplicaCounts: number
}

export interface PodHealth {
  total: number
  readiness: ReadinessCounts
  phases: Record<WorkloadPod['phase'], number>
  /** Deployments that want replicas but released no Pod, so their Pods are not counted. */
  deploymentsWithoutPods: number
  bounded: boolean
}

export interface RestartHotspot {
  key: string
  namespace: string
  deployment: string
  pod: string
  container: string
  restarts: number
  state: WorkloadPod['containers'][number]['state']
  reason: string | null
}

export interface RecentEvent {
  key: string
  type: WorkloadEvent['type']
  reason: string | null
  count: number | null
  observedAt: string | null
  objectKind: 'Deployment' | 'Pod'
  namespace: string
  objectName: string
}

export interface WorkloadHealth {
  status: 'observed'
  observedAt: string
  namespaces: string[]
  deploymentsBounded: boolean
  deployments: Measured<DeploymentHealth>
  pods: Measured<PodHealth>
  restarts: Measured<{ hotspots: RestartHotspot[]; restarting: number; containers: number; withoutCount: number }>
  events: Measured<{ rows: RecentEvent[]; total: number; warnings: number; objectsWithoutEvents: number }>
}

export type WorkloadHealthView = WorkloadHealth | { status: Exclude<Gap, 'not-observed' | 'withheld'> }

export const emptyReadiness = (): ReadinessCounts => ({ Ready: 0, Pending: 0, Failed: 0, Unknown: 0, total: 0 })

export function countReadiness(values: readonly Readiness[]): ReadinessCounts {
  const counts = emptyReadiness()
  for (const value of values) { counts[value] += 1; counts.total += 1 }
  return counts
}

/** Fleet readiness from the overview counts, else from the visible clusters' observed readiness. */
export function fleetReadiness(overview: StatusCount | undefined, clusters: readonly Readiness[], current: boolean): Measured<ReadinessCounts> {
  if (!current) return { state: 'unavailable' }
  if (overview) return { state: 'observed', value: {
    Ready: overview.ready, Pending: overview.pending, Failed: overview.failed, Unknown: overview.unknown, total: overview.total,
  } }
  return { state: 'observed', value: countReadiness(clusters) }
}

const wantsReplicas = (deployment: WorkloadDeployment) => deployment.desiredReplicas === null || deployment.desiredReplicas > 0

function deploymentHealth(deployments: readonly WorkloadDeployment[]): DeploymentHealth {
  const counted = deployments.filter(item => item.desiredReplicas !== null && item.availableReplicas !== null)
  return {
    total: deployments.length,
    fullyAvailable: counted.filter(item => item.availableReplicas! >= item.desiredReplicas!).length,
    replicas: counted.length
      ? { state: 'observed', value: { desired: sum(counted.map(item => item.desiredReplicas!)), available: sum(counted.map(item => item.availableReplicas!)) } }
      : { state: 'not-observed' },
    withoutReplicaCounts: deployments.length - counted.length,
  }
}

const sum = (values: number[]) => values.reduce((total, value) => total + value, 0)

function podHealth(deployments: readonly WorkloadDeployment[], restricted: boolean): Measured<PodHealth> {
  const pods = deployments.flatMap(item => item.pods)
  const deploymentsWithoutPods = deployments.filter(item => !item.pods.length && wantsReplicas(item)).length
  // No Pod released while Deployments want replicas: the count is missing, not zero. A restricted session receives an
  // empty list where Kubernetes did not allow listing Pods, so its gap is reported as withheld.
  if (!pods.length && deploymentsWithoutPods) return { state: restricted ? 'withheld' : 'not-observed' }
  const phases = Object.fromEntries(POD_PHASES.map(phase => [phase, 0])) as PodHealth['phases']
  for (const pod of pods) phases[pod.phase] += 1
  return { state: 'observed', value: {
    total: pods.length, readiness: countReadiness(pods.map(pod => pod.readiness)), phases, deploymentsWithoutPods,
    bounded: deployments.some(item => item.pods.length >= MAX_PODS_PER_DEPLOYMENT),
  } }
}

function restartHealth(deployments: readonly WorkloadDeployment[], pods: Measured<PodHealth>): WorkloadHealth['restarts'] {
  if (pods.state !== 'observed') return { state: pods.state }
  const containers = deployments.flatMap(deployment => deployment.pods.flatMap(pod => pod.containers.map(container => ({ deployment, pod, container }))))
  const counted = containers.filter(item => item.container.restartCount !== null)
  if (!counted.length) return { state: 'not-observed' }
  const restarting = counted.filter(item => item.container.restartCount! > 0)
  const hotspots = [...restarting]
    .sort((a, b) => b.container.restartCount! - a.container.restartCount! ||
      `${a.deployment.namespace}/${a.pod.name}/${a.container.name}`.localeCompare(`${b.deployment.namespace}/${b.pod.name}/${b.container.name}`))
    .slice(0, HOTSPOT_LIMIT)
    .map(({ deployment, pod, container }) => ({
      key: `${pod.uid}/${container.name}`, namespace: deployment.namespace, deployment: deployment.name, pod: pod.name,
      container: container.name, restarts: container.restartCount!, state: container.state, reason: container.reason,
    }))
  return { state: 'observed', value: { hotspots, restarting: restarting.length, containers: counted.length, withoutCount: containers.length - counted.length } }
}

const time = (value: string | null) => value === null ? -Infinity : Date.parse(value)

/** Warnings first, then the most recently observed; ties keep a stable object order. */
export function orderEvents(rows: RecentEvent[]): RecentEvent[] {
  return [...rows].sort((a, b) => Number(b.type === 'Warning') - Number(a.type === 'Warning') ||
    time(b.observedAt) - time(a.observedAt) || a.key.localeCompare(b.key))
}

function eventHealth(deployments: readonly WorkloadDeployment[], restricted: boolean): WorkloadHealth['events'] {
  const sources = deployments.flatMap(deployment => [
    { kind: 'Deployment' as const, namespace: deployment.namespace, name: deployment.name, events: deployment.events },
    ...deployment.pods.map(pod => ({ kind: 'Pod' as const, namespace: deployment.namespace, name: pod.name, events: pod.events })),
  ])
  const reported = sources.filter(source => source.events !== null)
  // `events: null` is "not observed" from the Producer and "not allowed" for a restricted session.
  if (!reported.length) return { state: sources.length ? (restricted ? 'withheld' : 'not-observed') : 'not-observed' }
  const rows = orderEvents(reported.flatMap(source => source.events!.map(event => ({
    key: `${source.kind}/${source.namespace}/${source.name}/${event.uid}`, type: event.type, reason: event.reason,
    count: event.count, observedAt: event.observedAt, objectKind: source.kind, namespace: source.namespace, objectName: source.name,
  }))))
  return { state: 'observed', value: {
    rows: rows.slice(0, EVENT_LIMIT), total: rows.length, warnings: rows.filter(row => row.type === 'Warning').length,
    objectsWithoutEvents: sources.length - reported.length,
  } }
}

/**
 * The health view of one cluster's workload inventory, from the same inputs the Workloads tab uses:
 * `inventory` as reported, `live` only when the observation is Current (stale rows are withheld).
 */
export function workloadHealth({ inventory, live, loading, restricted }: {
  inventory: WorkloadInventory | undefined
  live: Extract<WorkloadInventory, { status: 'observed' }> | undefined
  loading: boolean
  restricted: boolean
}): WorkloadHealthView {
  if (!live) {
    if (loading) return { status: 'loading' }
    if (!inventory) return { status: 'not-reported' }
    return { status: inventory.status === 'observed' ? 'stale' : 'unavailable' }
  }
  const deployments = live.deployments
  const pods = podHealth(deployments, restricted)
  return {
    status: 'observed',
    observedAt: live.observedAt,
    namespaces: [...new Set(deployments.map(item => item.namespace))].sort(),
    deploymentsBounded: deployments.length >= MAX_DEPLOYMENTS,
    // An empty Deployment list from a restricted session means nothing was released for its assignment.
    deployments: !deployments.length && restricted ? { state: 'withheld' } : { state: 'observed', value: deploymentHealth(deployments) },
    pods,
    restarts: restartHealth(deployments, pods),
    events: eventHealth(deployments, restricted),
  }
}

/** A cluster projection reduced for an R1 restricted session (bff/security/assignments.mjs minimalCluster). */
export const restrictedProjection = (cluster: { revision: string; contractVersion: string }) =>
  cluster.revision === 'Withheld' && cluster.contractVersion === 'Withheld'

export const GAP_LABEL: Record<Gap, string> = {
  loading: 'Refreshing',
  'not-reported': 'Not reported',
  unavailable: 'Unavailable',
  stale: 'Stale',
  'not-observed': 'Not observed',
  withheld: 'Hidden',
}

export const GAP_NOTE: Record<Gap, string> = {
  loading: 'Shown again when the latest observation arrives.',
  'not-reported': 'This cluster reports no workload inventory.',
  unavailable: 'Live workload observations are unavailable, so nothing is shown.',
  stale: 'The observation is stale, so its counts are not shown.',
  'not-observed': 'Not reported by this cluster.',
  withheld: 'Hidden — you don\'t have access.',
}

/**
 * One resource count of a cluster: how many exist, how many are in a good state, and whether the list was cut off.
 * `scoped` (OK-280): the kind was released to a namespace-limited session. Its count covers the permitted namespaces of
 * the cluster-wide list, whose completeness is not released (bff/security/assignments.mjs), so it is not a total.
 */
export type ResourceCount = { total: number; good: number | null; truncated: boolean; scoped?: boolean }
export type ResourceSummary = Record<'nodes' | 'namespaces' | 'pods' | 'deployments', Measured<ResourceCount>>
type KindLike<T> = { status: 'observed' | 'forbidden' | 'unavailable' | 'withheld'; truncated: boolean; items: T[]; releasedNamespaces?: readonly string[] }

// A kind the session may not list is hidden; one the cluster's Producer may not list or does not report is not reported.
const kindCount = <T>(entry: KindLike<T>, good?: (item: T) => boolean): Measured<ResourceCount> =>
  entry.status === 'observed' ? { state: 'observed', value: {
    total: entry.items.length, good: good ? entry.items.filter(good).length : null, truncated: entry.truncated, ...(entry.releasedNamespaces ? { scoped: true } : {}) } }
    : { state: entry.status === 'withheld' ? 'withheld' : 'not-reported' }

/**
 * Cluster Overview resource figures, counted from the cluster's resource inventory exactly as released: Nodes ready,
 * Namespaces, Pods running and ready, Deployments with all desired replicas available. Nothing is estimated.
 */
export function resourceSummary(kinds: {
  nodes: KindLike<{ ready: string; unschedulable: boolean }>
  namespaces: KindLike<unknown>
  pods: KindLike<{ phase: string; ready: string }>
  deployments: KindLike<{ replicas: { desired: number | null; available: number | null } }>
}): ResourceSummary {
  return {
    nodes: kindCount(kinds.nodes, node => node.ready === 'True'),
    namespaces: kindCount(kinds.namespaces),
    pods: kindCount(kinds.pods, pod => pod.phase === 'Running' && pod.ready === 'True'),
    deployments: kindCount(kinds.deployments, item => item.replicas.desired !== null && item.replicas.available !== null
      && item.replicas.available >= item.replicas.desired),
  }
}
