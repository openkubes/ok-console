import type { EventItem, KindStatus, NodeItem, PodItem } from '../../../bff/resourceInventory.mjs'
import { addOnHref } from '../routes'
import { entry, itemNamespace, kindMeta, relationships, statusOf, type AnyItem, type Link, type ObservedResourceInventory, type ResourceKindKey, type Status } from '../resourceExplorer/model'

// Every figure here is derived from the resource inventory the Console server released to this session. The server has
// already applied tenant scope, clusters.read and Kubernetes RBAC; a namespace selection only narrows that further.
// A kind that is not observed has no figure (null), never zero: zero would claim that nothing exists.

/** A count over one kind: null when the kind was not released; `atLeast` when the inventory reached its bound. */
export type Tally = { status: KindStatus, total: number | null, atLeast: boolean }

const scoped = <K extends ResourceKindKey>(inventory: ObservedResourceInventory, key: K, namespace: string) => {
  const value = entry(inventory, key)
  const items = (value.items as AnyItem[]).filter(item => !namespace || !kindMeta(key).namespaced || itemNamespace(item) === namespace)
  return { status: value.status, truncated: value.truncated, items, observed: value.status === 'observed' }
}
const tally = (value: { status: KindStatus, truncated: boolean, items: unknown[], observed: boolean }): Tally =>
  ({ status: value.status, total: value.observed ? value.items.length : null, atLeast: value.truncated })

export const POD_PHASES = ['Running', 'Pending', 'Failed', 'Succeeded', 'Unknown'] as const
export type PodPhase = typeof POD_PHASES[number]
const PRESSURE = new Set(['MemoryPressure', 'DiskPressure', 'PIDPressure'])
const WORKLOAD_KINDS = ['deployments', 'statefulsets', 'daemonsets'] as const

/** Something in the released inventory whose own status is not healthy, with a link into the Resource Explorer. */
export type Attention = { link: Link, kubernetesKind: string, status: Status, detail?: string }

export type Overview = {
  nodes: Tally & { ready: number, cordoned: number, pressure: number }
  pods: Tally & { phases: Record<PodPhase, number>, failing: number }
  workloads: { total: number | null, healthy: number, withheld: boolean, atLeast: boolean }
  warnings: Tally & { occurrences: number | null }
  attention: Attention[]
  restarts: Array<{ link: Link, restarts: number }>
}

const linkOf = (kind: ResourceKindKey, item: AnyItem): Link => ({ kind, uid: item.uid, name: item.name, namespace: itemNamespace(item) })
// Quantities such as "3800m" are decimal: drop binary floating-point noise (3.8000000000000003) after arithmetic.
const precise = (value: number) => Number(value.toPrecision(12))
const sum = (values: Array<number | null>) => values.some(value => value === null) ? null : precise((values as number[]).reduce((a, b) => a + b, 0))

export function overview(inventory: ObservedResourceInventory, namespace: string): Overview {
  const attention: Attention[] = []
  const nodeEntry = scoped(inventory, 'nodes', namespace)
  const nodes = nodeEntry.items as NodeItem[]
  for (const node of nodes) {
    const status = statusOf('nodes', node)
    const pressure = node.conditions?.filter(condition => PRESSURE.has(condition.type) && condition.status === 'True').map(condition => condition.type) ?? []
    if (status.tone !== 'ready' || pressure.length) attention.push({ link: linkOf('nodes', node), kubernetesKind: 'Node',
      status: pressure.length && status.tone === 'ready' ? { label: 'Under pressure', tone: 'pending' } : status, detail: pressure.join(', ') || undefined })
  }
  const podEntry = scoped(inventory, 'pods', namespace)
  const pods = podEntry.items as PodItem[]
  const phases = Object.fromEntries(POD_PHASES.map(phase => [phase, pods.filter(pod => pod.phase === phase).length])) as Record<PodPhase, number>
  let failing = 0
  for (const pod of pods) {
    const status = statusOf('pods', pod)
    if (status.tone === 'failed') failing++
    if (status.tone === 'failed' || status.tone === 'pending') attention.push({ link: linkOf('pods', pod), kubernetesKind: 'Pod', status,
      detail: pod.restarts ? `${pod.restarts} restarts` : undefined })
  }
  const workloadEntries = WORKLOAD_KINDS.map(key => ({ key, ...scoped(inventory, key, namespace) }))
  const observedWorkloads = workloadEntries.filter(value => value.observed)
  let healthy = 0
  for (const value of observedWorkloads) {
    for (const item of value.items) {
      const status = statusOf(value.key, item)
      if (status.tone === 'ready' || status.label === 'Scaled to zero') healthy++
      else attention.push({ link: linkOf(value.key, item), kubernetesKind: kindMeta(value.key).kubernetesKind, status })
    }
  }
  const eventEntry = scoped(inventory, 'events', namespace)
  const warnings = (eventEntry.items as EventItem[]).filter(event => event.type === 'Warning')
  const rank = { failed: 0, pending: 1, unknown: 2, ready: 3 }
  return {
    nodes: { ...tally(nodeEntry), ready: nodes.filter(node => statusOf('nodes', node).tone === 'ready').length,
      cordoned: nodes.filter(node => node.unschedulable).length,
      pressure: nodes.filter(node => node.conditions?.some(condition => PRESSURE.has(condition.type) && condition.status === 'True')).length },
    pods: { ...tally(podEntry), phases, failing },
    workloads: { total: observedWorkloads.length ? observedWorkloads.reduce((total, value) => total + value.items.length, 0) : null, healthy,
      withheld: observedWorkloads.length < workloadEntries.length, atLeast: observedWorkloads.some(value => value.truncated) },
    warnings: { ...tally({ ...eventEntry, items: warnings }), occurrences: eventEntry.observed ? sum(warnings.map(event => event.count)) : null },
    attention: attention.sort((a, b) => rank[a.status.tone] - rank[b.status.tone]),
    restarts: pods.filter(pod => (pod.restarts ?? 0) > 0).sort((a, b) => (b.restarts ?? 0) - (a.restarts ?? 0)).slice(0, 5)
      .map(pod => ({ link: linkOf('pods', pod), restarts: pod.restarts ?? 0 })),
  }
}

// Kubernetes resource quantities (cpu "3800m", memory "15Gi", pods "110"). Anything else is unknown, never guessed.
const SUFFIX: Record<string, number> = {
  n: 1e-9, u: 1e-6, m: 1e-3, '': 1, k: 1e3, M: 1e6, G: 1e9, T: 1e12, P: 1e15, E: 1e18,
  Ki: 2 ** 10, Mi: 2 ** 20, Gi: 2 ** 30, Ti: 2 ** 40, Pi: 2 ** 50, Ei: 2 ** 60,
}
export function parseQuantity(value: string | null): number | null {
  const parts = value === null ? null : /^(\d+(?:\.\d+)?|\.\d+)(?:[eE]([+-]?\d+)|(n|u|m|k|M|G|T|P|E|Ki|Mi|Gi|Ti|Pi|Ei)?)$/.exec(value)
  if (!parts) return null
  return precise(Number(parts[1]) * (parts[2] !== undefined ? 10 ** Number(parts[2]) : SUFFIX[parts[3] ?? '']))
}
const trim = (value: number) => Number(value.toFixed(value < 10 ? 2 : 1)).toString()
export const formatCores = (value: number | null) => value === null ? 'Unknown' : `${trim(value)} ${value === 1 ? 'core' : 'cores'}`
export const formatBytes = (value: number | null) => value === null ? 'Unknown'
  : value >= 2 ** 40 ? `${trim(value / 2 ** 40)} TiB` : value >= 2 ** 30 ? `${trim(value / 2 ** 30)} GiB` : `${trim(value / 2 ** 20)} MiB`
/** Kubernetes-style CPU for measured usage: millicores below one core ("250m"), cores above. */
export const formatCpu = (cores: number) => cores === 0 ? '0' : cores < 1 ? `${Math.round(cores * 1000)}m` : formatCores(cores)
export const formatCount = (value: number | null) => value === null ? 'Unknown' : String(Math.round(value))

export type Resource = 'cpu' | 'memory' | 'pods'
export type NodeResources = { name: string, link: Link, capacity: Record<Resource, number | null>, allocatable: Record<Resource, number | null> }
const RESOURCES: readonly Resource[] = ['cpu', 'memory', 'pods']
const quantities = (value: NodeItem['capacity']) =>
  Object.fromEntries(RESOURCES.map(resource => [resource, parseQuantity(value[resource])])) as Record<Resource, number | null>

/**
 * Declared node resources: capacity (the node's total) and allocatable (what the scheduler may place after system
 * reservations). Neither is utilization. Totals are unknown as soon as one released node does not report a value.
 */
export function nodeResources(inventory: ObservedResourceInventory) {
  const value = entry(inventory, 'nodes')
  const rows: NodeResources[] = value.items.map(node => ({ name: node.name, link: linkOf('nodes', node), capacity: quantities(node.capacity), allocatable: quantities(node.allocatable) }))
  const total = (side: 'capacity' | 'allocatable') =>
    Object.fromEntries(RESOURCES.map(resource => [resource, rows.length ? sum(rows.map(row => row[side][resource])) : null])) as Record<Resource, number | null>
  return { status: value.status, truncated: value.truncated, rows, capacity: total('capacity'), allocatable: total('allocatable') }
}

export type ReasonSummary = { reason: string, events: number, occurrences: number | null, warning: boolean }
/** Event reasons by occurrence, Warnings first. Occurrences are unknown when a matching event reports no count. */
export function reasons(events: readonly EventItem[]): ReasonSummary[] {
  const groups = new Map<string, EventItem[]>()
  for (const event of events) groups.set(event.reason ?? 'Unknown', [...groups.get(event.reason ?? 'Unknown') ?? [], event])
  return [...groups].map(([reason, items]) => ({ reason, events: items.length, occurrences: sum(items.map(item => item.count)), warning: items.some(item => item.type === 'Warning') }))
    .sort((a, b) => Number(b.warning) - Number(a.warning) || (b.occurrences ?? b.events) - (a.occurrences ?? a.events) || a.reason.localeCompare(b.reason))
}

/** The event's involved object, linked when that object is itself released in this inventory. */
export const eventObject = (inventory: ObservedResourceInventory, event: EventItem) =>
  relationships(inventory, 'events', event).find(reference => reference.label === 'About')

/** A Resource Explorer address that opens one released item (the Explorer validates it again). */
export function explorerHref(clusterId: string, link: Link) {
  const query = new URLSearchParams({ cluster: clusterId })
  if (link.kind !== 'pods') query.set('kind', link.kind)
  query.set(link.kind === 'pods' ? 'pod' : 'item', link.uid)
  return `${addOnHref('resource-explorer')}?${query}`
}
