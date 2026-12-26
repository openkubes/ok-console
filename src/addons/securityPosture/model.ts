import type { IngressItem, KindStatus, NodeItem, PodItem, ServiceItem } from '../../../bff/resourceInventory.mjs'
import { entry, itemNamespace, kindMeta, type AnyItem, type Link, type ObservedResourceInventory, type ResourceKindKey } from '../resourceExplorer/model'

// Observed security indicators, derived only from the resource inventory the Console server released to this session.
// None of them is a vulnerability, a policy violation or a compliance finding: no scanner or policy engine reports to the
// Console. An indicator prompts a review; its absence proves nothing. Kinds that are not released have no figure.

type Scoped<T> = { status: KindStatus, truncated: boolean, items: T[] }
const scoped = <T extends AnyItem>(inventory: ObservedResourceInventory, key: ResourceKindKey, namespace: string): Scoped<T> => {
  const value = entry(inventory, key)
  return { status: value.status, truncated: value.truncated,
    items: (value.items as AnyItem[]).filter(item => !namespace || !kindMeta(key).namespaced || itemNamespace(item) === namespace) as T[] }
}
const linkOf = (kind: ResourceKindKey, item: AnyItem): Link => ({ kind, uid: item.uid, name: item.name, namespace: itemNamespace(item) })
// The contract keeps at most 16 labels per item; a missing label on an item at that bound may have been cut.
const LABEL_BOUND = 16

export const PSA_LEVELS = ['privileged', 'baseline', 'restricted'] as const
export type PsaLevel = typeof PSA_LEVELS[number]
const PSA = 'pod-security.kubernetes.io/'
const level = (labels: Record<string, string>, mode: 'enforce' | 'audit' | 'warn') =>
  (PSA_LEVELS as readonly string[]).includes(labels[PSA + mode]) ? labels[PSA + mode] as PsaLevel : null

export type PodSecurityRow = { link: Link, enforce: PsaLevel | null, audit: PsaLevel | null, warn: PsaLevel | null, labelsBounded: boolean }
/** Pod Security Admission labels per released Namespace. Without a label a cluster-wide default may still apply. */
export function podSecurity(inventory: ObservedResourceInventory, namespace: string) {
  const value = entry(inventory, 'namespaces')
  const rows: PodSecurityRow[] = value.items.filter(item => !namespace || item.name === namespace).map(item => ({
    link: linkOf('namespaces', item), enforce: level(item.labels, 'enforce'), audit: level(item.labels, 'audit'), warn: level(item.labels, 'warn'),
    labelsBounded: Object.keys(item.labels).length >= LABEL_BOUND,
  }))
  const observed = value.status === 'observed'
  return { status: value.status, truncated: value.truncated, rows,
    total: observed ? rows.length : null,
    enforcing: observed ? rows.filter(row => row.enforce === 'baseline' || row.enforce === 'restricted').length : null }
}

export type Exposure = { link: Link, type: 'LoadBalancer' | 'NodePort', ports: string, external: string[] }
/** Services of type LoadBalancer or NodePort: reachable from outside the cluster network, by design or not. */
export function exposure(inventory: ObservedResourceInventory, namespace: string) {
  const value = scoped<ServiceItem>(inventory, 'services', namespace)
  const rows: Exposure[] = value.items.filter(item => item.type === 'LoadBalancer' || item.type === 'NodePort').map(item => ({
    link: linkOf('services', item), type: item.type as Exposure['type'],
    ports: item.ports.map(port => `${port.port}/${port.protocol}`).join(', ') || 'None listed', external: item.external,
  }))
  return { status: value.status, truncated: value.truncated, rows, total: value.status === 'observed' ? rows.length : null }
}

/** A backend Service hidden from this session is null: it is never named. */
export type IngressRow = { link: Link, hosts: string[], tls: boolean, services: Array<string | null>, external: string[] }
/** Ingresses, without TLS first. "No TLS" means the Ingress declares no tls section; a controller default may still apply. */
export function ingresses(inventory: ObservedResourceInventory, namespace: string) {
  const value = scoped<IngressItem>(inventory, 'ingresses', namespace)
  const rows: IngressRow[] = value.items.map(item => ({ link: linkOf('ingresses', item), hosts: item.hosts, tls: item.tls, services: item.services, external: item.external }))
    .sort((a, b) => Number(a.tls) - Number(b.tls))
  return { status: value.status, truncated: value.truncated, rows, withoutTls: value.status === 'observed' ? rows.filter(row => !row.tls).length : null }
}

/** `policies` is null (Unknown) where this session cannot establish which NetworkPolicies exist in the namespace. */
export type PolicyRow = { link: Link, policies: number | null, atLeast: boolean, types: Array<'Ingress' | 'Egress'> }
/**
 * Observed NetworkPolicies per released Namespace: an indicator about declared policies, not about enforced traffic
 * (enforcement depends on the network plugin, which the Console cannot see). Needs both kinds: without the Namespaces or
 * the NetworkPolicies of a session there is no figure. A namespace counts as having none only where the policy list is
 * established for it: the kind is released there (`releasedNamespaces` of a namespace-limited session) and the list is
 * complete. Otherwise it is Unknown, never "none"; a count in a truncated list is a lower bound.
 */
export function policyCoverage(inventory: ObservedResourceInventory, namespace: string) {
  const namespaces = entry(inventory, 'namespaces')
  const policies = entry(inventory, 'networkpolicies')
  const status: KindStatus = namespaces.status !== 'observed' ? namespaces.status : policies.status
  const visibleIn = (name: string) => !policies.releasedNamespaces || policies.releasedNamespaces.includes(name)
  const rows: PolicyRow[] = status !== 'observed' ? [] : namespaces.items.filter(item => !namespace || item.name === namespace).map(item => {
    const own = visibleIn(item.name) ? policies.items.filter(policy => policy.namespace === item.name) : []
    const known = visibleIn(item.name) && (own.length > 0 || !policies.truncated)
    return { link: linkOf('namespaces', item), policies: known ? own.length : null, atLeast: known && policies.truncated,
      types: (['Ingress', 'Egress'] as const).filter(type => own.some(policy => policy.policyTypes.includes(type))) }
  }).sort((a, b) => (a.policies ?? -1) - (b.policies ?? -1) || a.link.name.localeCompare(b.link.name))
  const observed = status === 'observed'
  return { status, missing: namespaces.status !== 'observed' ? 'Namespaces' : 'NetworkPolicies', truncated: policies.truncated,
    namespacesTruncated: namespaces.truncated, rows,
    uncovered: observed ? rows.filter(row => row.policies === 0).length : null,
    unknown: observed ? rows.filter(row => row.policies === null).length : null }
}

export type Pinning = 'Digest' | 'Tag' | 'latest' | 'No tag'
/** How an image reference selects its content: only a digest is immutable; "latest" and no tag move. */
export function pinning(image: string): Pinning {
  if (image.includes('@')) return 'Digest'
  const name = image.slice(image.lastIndexOf('/') + 1)
  if (!name.includes(':')) return 'No tag'
  return name.slice(name.indexOf(':') + 1) === 'latest' ? 'latest' : 'Tag'
}
export type ImageRow = { image: string, pinning: Pinning, pods: Link[], namespaces: string[] }
const PIN_ORDER: Record<Pinning, number> = { latest: 0, 'No tag': 1, Tag: 2, Digest: 3 }

/** Container image references of released Pods, moving references first. Pods without a reported image are counted. */
export function images(inventory: ObservedResourceInventory, namespace: string) {
  const value = scoped<PodItem>(inventory, 'pods', namespace)
  const byImage = new Map<string, { pods: Map<string, Link>, namespaces: Set<string> }>()
  let unreported = 0
  for (const pod of value.items) {
    for (const container of pod.containers) {
      if (!container.image) { unreported++; continue }
      const row = byImage.get(container.image) ?? { pods: new Map(), namespaces: new Set() }
      row.pods.set(pod.uid, linkOf('pods', pod))
      row.namespaces.add(pod.namespace)
      byImage.set(container.image, row)
    }
  }
  const rows: ImageRow[] = [...byImage].map(([image, row]) => ({ image, pinning: pinning(image), pods: [...row.pods.values()], namespaces: [...row.namespaces].sort() }))
    .sort((a, b) => PIN_ORDER[a.pinning] - PIN_ORDER[b.pinning] || a.image.localeCompare(b.image))
  const observed = value.status === 'observed'
  return { status: value.status, truncated: value.truncated, rows, unreported,
    unpinned: observed ? rows.filter(row => row.pinning !== 'Digest').length : null,
    moving: observed ? rows.filter(row => row.pinning === 'latest' || row.pinning === 'No tag').length : null }
}

/** Pods in the BestEffort QoS class: no container sets CPU or memory requests or limits. */
export function bestEffort(inventory: ObservedResourceInventory, namespace: string) {
  const value = scoped<PodItem>(inventory, 'pods', namespace)
  const observed = value.status === 'observed'
  return { status: value.status, truncated: value.truncated,
    rows: value.items.filter(pod => pod.qosClass === 'BestEffort').map(pod => linkOf('pods', pod)),
    unknown: value.items.filter(pod => pod.qosClass === null).length,
    total: observed ? value.items.filter(pod => pod.qosClass === 'BestEffort').length : null }
}

/** Kubelet versions in use on released Nodes, newest first. */
export function kubeletVersions(inventory: ObservedResourceInventory) {
  const value = entry(inventory, 'nodes')
  const counts = new Map<string, NodeItem[]>()
  for (const node of value.items) counts.set(node.kubeletVersion ?? 'Unknown', [...counts.get(node.kubeletVersion ?? 'Unknown') ?? [], node])
  const rows = [...counts].map(([version, nodes]) => ({ version, nodes: nodes.map(node => linkOf('nodes', node)) }))
    .sort((a, b) => b.version.localeCompare(a.version, undefined, { numeric: true }))
  return { status: value.status, truncated: value.truncated, rows }
}
