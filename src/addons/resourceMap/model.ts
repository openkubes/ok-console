import type { PodItem, ResourceItems, ServiceItem } from '../../../bff/resourceInventory.mjs'
import {
  entry, itemNamespace, KINDS, kindMeta, statusOf, type AnyItem, type Link, type ObservedResourceInventory, type ResourceKindKey, type Status,
} from '../resourceExplorer/model'

// A topology of the declared Kubernetes relationships between items of the released resource inventory. The relation
// kinds, category filters, issues-only filter and left-to-right layered layout follow the reviewed Kite Resource Map plugin
// (kite-org/kite-plugins 49a3cf0b, Apache-2.0); the data comes only from the authorized inventory, nothing is fetched:
// - an edge exists only between two released items: a hidden owner, Pod or Node is never drawn, not even by name;
// - ownership by owner UID; Service → Pod by label selector in the same namespace; StatefulSet → its governing Service by
//   spec.serviceName; Pod → Node by the reported node name; Ingress → its backend Services; PersistentVolumeClaim → the
//   PersistentVolume whose claim names it, and claim → StorageClass by name;
// - Pod volumes are not in the inventory, so no Pod → claim edge is drawn; names never stand in for it.
// Every edge is configuration declared in Kubernetes objects, not observed network traffic.

export type Category = 'network' | 'workloads' | 'pods' | 'nodes' | 'storage'
export const CATEGORIES: ReadonlyArray<{ key: Category, label: string }> = [
  { key: 'network', label: 'Traffic' }, { key: 'workloads', label: 'Workloads' }, { key: 'pods', label: 'Pods' },
  { key: 'nodes', label: 'Nodes' }, { key: 'storage', label: 'Storage' },
]
// Map columns from left to right. Events and Namespaces are not drawn: namespaces are the scope, events are not objects in a topology.
const COLUMNS: ReadonlyArray<{ kinds: readonly ResourceKindKey[], category: Category, label: string }> = [
  { kinds: ['ingresses'], category: 'network', label: 'Ingresses' },
  { kinds: ['services'], category: 'network', label: 'Services' },
  { kinds: ['deployments', 'statefulsets', 'daemonsets', 'cronjobs'], category: 'workloads', label: 'Workloads' },
  { kinds: ['replicasets', 'jobs'], category: 'workloads', label: 'ReplicaSets and Jobs' },
  { kinds: ['pods'], category: 'pods', label: 'Pods' },
  { kinds: ['nodes'], category: 'nodes', label: 'Nodes' },
  { kinds: ['persistentvolumeclaims'], category: 'storage', label: 'PersistentVolumeClaims' },
  { kinds: ['persistentvolumes', 'storageclasses'], category: 'storage', label: 'Volumes and classes' },
]

export type Relation = 'owner' | 'selector' | 'governs' | 'placement' | 'route' | 'storage'
export const RELATIONS: ReadonlyArray<{ key: Relation, label: string, forward: string, backward: string }> = [
  { key: 'owner', label: 'Owner reference', forward: 'Owns', backward: 'Owned by' },
  { key: 'selector', label: 'Label selector', forward: 'Selects', backward: 'Selected by' },
  { key: 'governs', label: 'Governing Service', forward: 'Governs', backward: 'Governed by' },
  { key: 'placement', label: 'Scheduled on Node', forward: 'Scheduled on', backward: 'Runs' },
  { key: 'route', label: 'Ingress backend', forward: 'Routes to', backward: 'Routed by' },
  { key: 'storage', label: 'Volume or storage class', forward: 'Uses', backward: 'Used by' },
]
const relation = (key: Relation) => RELATIONS.find(item => item.key === key)!

export type MapNode = { id: string, kind: ResourceKindKey, kubernetesKind: string, name: string, namespace?: string, status: Status, category: Category, column: number, link: Link }
export type MapEdge = { id: string, source: string, target: string, relation: Relation }
export type Graph = { nodes: MapNode[], edges: MapEdge[] }
export type ResourceGraph = Graph & { /** Map kinds that could not be drawn, with their inventory status. */ missing: Array<{ kind: ResourceKindKey, status: string }>, truncated: boolean }

const selects = (selector: Record<string, string>, labels: Record<string, string>) =>
  Object.keys(selector).length > 0 && Object.entries(selector).every(([key, value]) => labels[key] === value)

/** Nodes and edges of the released inventory, narrowed to one namespace (Nodes stay: they are cluster-scoped). */
export function buildGraph(inventory: ObservedResourceInventory, namespace: string): ResourceGraph {
  const nodes: MapNode[] = []
  const missing: ResourceGraph['missing'] = []
  let truncated = false
  const released = (kind: ResourceKindKey) => entry(inventory, kind).status === 'observed' ? entry(inventory, kind).items as AnyItem[] : []
  COLUMNS.forEach((column, index) => {
    for (const kind of column.kinds) {
      const value = entry(inventory, kind)
      if (value.status !== 'observed') { missing.push({ kind, status: value.status }); continue }
      truncated ||= value.truncated
      for (const item of value.items as AnyItem[]) {
        const itemNs = itemNamespace(item)
        if (namespace && kindMeta(kind).namespaced && itemNs !== namespace) continue
        nodes.push({ id: item.uid, kind, kubernetesKind: kindMeta(kind).kubernetesKind, name: item.name, namespace: itemNs, status: statusOf(kind, item),
          category: column.category, column: index, link: { kind, uid: item.uid, name: item.name, namespace: itemNs } })
      }
    }
  })
  const drawn = new Set(nodes.map(node => node.id))
  const edges = new Map<string, MapEdge>()
  const connect = (source: string | undefined, target: string | undefined, kind: Relation) => {
    if (!source || !target || source === target || !drawn.has(source) || !drawn.has(target)) return
    edges.set(`${source}>${target}`, { id: `${source}>${target}`, source, target, relation: kind })
  }
  for (const kind of KINDS.map(meta => meta.key)) for (const item of released(kind)) for (const owner of item.ownerRefs) connect(owner.uid ?? undefined, item.uid, 'owner')
  const pods = released('pods') as PodItem[]
  const services = released('services') as ServiceItem[]
  for (const service of services) {
    for (const pod of pods) if (pod.namespace === service.namespace && selects(service.selector, pod.labels)) connect(service.uid, pod.uid, 'selector')
  }
  for (const set of released('statefulsets') as Array<ResourceItems['statefulsets']>) {
    connect(services.find(service => service.namespace === set.namespace && service.name === set.serviceName)?.uid, set.uid, 'governs')
  }
  const nodeByName = new Map(released('nodes').map(node => [node.name, node.uid]))
  for (const pod of pods) connect(pod.uid, pod.nodeName ? nodeByName.get(pod.nodeName) : undefined, 'placement')
  for (const ingress of released('ingresses') as Array<ResourceItems['ingresses']>) {
    for (const name of ingress.services) connect(ingress.uid, services.find(service => service.namespace === ingress.namespace && service.name === name)?.uid, 'route')
  }
  const claims = released('persistentvolumeclaims') as Array<ResourceItems['persistentvolumeclaims']>
  const classByName = new Map(released('storageclasses').map(item => [item.name, item.uid]))
  for (const volume of released('persistentvolumes') as Array<ResourceItems['persistentvolumes']>) {
    connect(claims.find(claim => claim.namespace === volume.claim?.namespace && claim.name === volume.claim?.name)?.uid, volume.uid, 'storage')
  }
  for (const claim of claims) connect(claim.uid, claim.storageClass ? classByName.get(claim.storageClass) : undefined, 'storage')
  return { nodes, edges: [...edges.values()], missing, truncated }
}

export const isIssue = (node: MapNode) => node.status.tone === 'failed' || node.status.tone === 'pending'

/** Narrows a graph to the selected categories, a name filter and optionally items with issues; edges follow their ends. */
export function filterGraph(graph: Graph, { categories, search, issuesOnly }: { categories: ReadonlySet<Category>, search: string, issuesOnly: boolean }): Graph {
  const term = search.trim().toLowerCase()
  const nodes = graph.nodes.filter(node => categories.has(node.category) && (!issuesOnly || isIssue(node)) && (!term || node.name.toLowerCase().includes(term)))
  const ids = new Set(nodes.map(node => node.id))
  return { nodes, edges: graph.edges.filter(edge => ids.has(edge.source) && ids.has(edge.target)) }
}

export const CARD = { width: 200, height: 52, gapX: 40, gapY: 12, pad: 20, heading: 28 }
export type Placed = MapNode & { x: number, y: number }

/**
 * A layered layout: one column per resource tier, left to right. Within a column, rows are grouped by namespace and ordered
 * by the mean row of items already placed that they connect to (one barycenter pass, top-level workloads first), which
 * keeps most connectors short and uncrossed without a layout library.
 */
export function layout({ nodes, edges }: Graph) {
  const columns = [...new Set(nodes.map(node => node.column))].sort((a, b) => a - b)
  const neighbours = new Map<string, string[]>()
  for (const edge of edges) {
    neighbours.set(edge.source, [...neighbours.get(edge.source) ?? [], edge.target])
    neighbours.set(edge.target, [...neighbours.get(edge.target) ?? [], edge.source])
  }
  const row = new Map<string, number>()
  // Workloads, ReplicaSets and Jobs, Pods, Nodes, then Services (beside the Pods they select), Ingresses (beside their
  // Services), then storage.
  for (const column of [2, 3, 4, 5, 1, 0, 6, 7].filter(value => columns.includes(value))) {
    const weight = (node: MapNode) => {
      const rows = (neighbours.get(node.id) ?? []).map(id => row.get(id)).filter((value): value is number => value !== undefined)
      return rows.length ? rows.reduce((sum, value) => sum + value, 0) / rows.length : Number.MAX_SAFE_INTEGER
    }
    nodes.filter(node => node.column === column)
      .map(node => ({ node, weight: weight(node) }))
      .sort((a, b) => (a.node.namespace ?? '').localeCompare(b.node.namespace ?? '') || a.weight - b.weight || a.node.name.localeCompare(b.node.name))
      .forEach(({ node }, index) => row.set(node.id, index))
  }
  const x = (index: number) => CARD.pad + index * (CARD.width + CARD.gapX)
  const placed: Placed[] = nodes.map(node => ({ ...node, x: x(columns.indexOf(node.column)), y: CARD.pad + CARD.heading + row.get(node.id)! * (CARD.height + CARD.gapY) }))
  const rows = Math.max(1, ...columns.map(column => nodes.filter(node => node.column === column).length))
  return {
    nodes: placed,
    width: CARD.pad * 2 + Math.max(1, columns.length) * (CARD.width + CARD.gapX) - CARD.gapX,
    height: CARD.pad * 2 + CARD.heading + rows * (CARD.height + CARD.gapY) - CARD.gapY,
    headings: columns.map((column, index) => ({ column, x: x(index), label: COLUMNS[column].label })),
  }
}

/** Items directly connected to one item, with the relation in words from that item's point of view. */
export function related({ nodes, edges }: Graph, id: string) {
  const byId = new Map(nodes.map(node => [node.id, node]))
  return edges.flatMap(edge => edge.source === id ? [{ label: relation(edge.relation).forward, node: byId.get(edge.target) }]
    : edge.target === id ? [{ label: relation(edge.relation).backward, node: byId.get(edge.source) }] : [])
    .filter((item): item is { label: string, node: MapNode } => Boolean(item.node))
}

/**
 * The declared path through one item: everything it leads to (following edges forward: owned items, selected Pods, Nodes)
 * and everything that leads to it (following edges backward: owners, selecting Services), with the edges walked.
 */
export function lineage({ edges }: Graph, id: string) {
  const nodes = new Set([id])
  const walked = new Set<string>()
  const walk = (from: string, forward: boolean) => {
    for (const edge of edges) {
      const [here, next] = forward ? [edge.source, edge.target] : [edge.target, edge.source]
      if (here !== from || walked.has(edge.id)) continue
      walked.add(edge.id)
      nodes.add(next)
      walk(next, forward)
    }
  }
  walk(id, true)
  walk(id, false)
  return { nodes, edges: walked }
}
