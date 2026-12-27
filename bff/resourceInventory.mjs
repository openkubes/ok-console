// openkubes.resource-inventory/v1: the default resource inventory of one cluster (founder decision 2026-12-25; seven
// low-sensitivity kinds added additively on 2026-12-25: Ingresses, NetworkPolicies, HorizontalPodAutoscalers,
// PodDisruptionBudgets, ServiceAccounts, PersistentVolumes and StorageClasses).
// The same closed projection arrives on both transports (Outbound push and private mTLS Pull). The Console never
// trusts the Producer's filtering: every item is rebuilt from the closed field list below, everything else (spec,
// annotations, env, command, volumes, probes, managedFields, messages, Pod and host IPs, Secrets, ConfigMaps, Ingress TLS
// Secret names, ServiceAccount secret references, StorageClass parameters, PersistentVolume sources) is
// dropped, every bound is enforced (larger input is rejected, not truncated) and the result must pass the existing
// credential-shape check. Kinds the Producer cannot list stay `forbidden` or `unavailable`, never an empty list.
import { hasCredentialValue } from './credentialShapes.mjs'

export const RESOURCE_INVENTORY_SCHEMA = 'openkubes.resource-inventory/v1'
export const RESOURCE_INVENTORY_HEADER = 'x-openkubes-resource-inventory'

// Bounds of the contract. The Producer truncates to them; the Console rejects anything larger.
export const RESOURCE_INVENTORY_BOUNDS = Object.freeze({
  items: 500, nodes: 200, events: 200, labels: 16, labelText: 63, ownerRefs: 4, containers: 8, ports: 16, conditions: 8,
  external: 4, roles: 8, accessModes: 4, hosts: 8, backends: 16, releasedNamespaces: 64,
})
export const CLUSTER_KINDS = Object.freeze(['nodes', 'namespaces', 'persistentvolumes', 'storageclasses'])
export const NAMESPACED_KINDS = Object.freeze(['pods', 'deployments', 'replicasets', 'statefulsets', 'daemonsets', 'services',
  'jobs', 'cronjobs', 'persistentvolumeclaims', 'events', 'ingresses', 'networkpolicies', 'horizontalpodautoscalers',
  'poddisruptionbudgets', 'serviceaccounts'])
export const RESOURCE_KINDS = Object.freeze([...CLUSTER_KINDS, ...NAMESPACED_KINDS])
const KIND_STATUSES = ['observed', 'forbidden', 'unavailable']
// Only the Console's release filter produces `withheld` (R1: not released to this session).
const RELEASED_KIND_STATUSES = [...KIND_STATUSES, 'withheld']

const LABEL = /^[a-z0-9](?:[-a-z0-9]{0,61}[a-z0-9])?$/
const IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/
const LABEL_KEY = /^(?:[a-z0-9](?:[-a-z0-9.]{0,251}[a-z0-9])?\/)?[A-Za-z0-9](?:[-A-Za-z0-9_.]{0,61}[A-Za-z0-9])?$/
const LABEL_VALUE = /^(?:[A-Za-z0-9](?:[-A-Za-z0-9_.]{0,61}[A-Za-z0-9])?)?$/
const KIND = /^[A-Z][A-Za-z0-9]{0,62}$/
// Producer v0.9.0 resource_inventory.py uses this bounded token for event, container and condition reasons.
const REASON = /^[A-Za-z][A-Za-z0-9_.:-]{0,63}$/
const CONDITION_TYPE = /^[A-Z][A-Za-z0-9]{0,63}$/
const QUANTITY = /^[0-9]{1,14}(?:\.[0-9]{1,8})?(?:[eE][+-]?[0-9]{1,3}|[EPTGMK]i|[eEPTGMkmun])?$/
const VERSION = /^v?[0-9A-Za-z][0-9A-Za-z.+_-]{0,63}$/
const ARCHITECTURE = /^[a-z0-9][a-z0-9_-]{0,31}$/
const OS_IMAGE = /^[A-Za-z0-9][A-Za-z0-9 ._()/+:-]{0,127}$/
const IMAGE = /^[A-Za-z0-9][A-Za-z0-9._/:@-]{0,254}$/
const SCHEDULE = /^[A-Za-z0-9*/,?#@ -]{1,64}$/
const PROVISIONER = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,127}$/
const INT_OR_PERCENT = /^[0-9]{1,9}%?$/
const TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?Z$/

const invalid = () => { throw new Error('Invalid bounded resource inventory.') }
const check = (predicate, value) => predicate(value) ? value : invalid()
const matched = (pattern, value) => check(item => typeof item === 'string' && pattern.exec(item)?.[0] === item, value)
const nullable = (project) => value => value === null || value === undefined ? null : project(value)
const record = value => check(item => Boolean(item) && typeof item === 'object' && !Array.isArray(item), value)
const choice = (allowed, value) => check(item => allowed.includes(item), value)
const flag = value => check(item => typeof item === 'boolean', value)
const resourceName = value => check(item => typeof item === 'string' && item.length <= 253 &&
  item.split('.').every(part => LABEL.exec(part)?.[0] === part), value)
const count = nullable(value => check(item => Number.isInteger(item) && item >= 0 && item <= 2147483647, value))
const timestamp = value => check(item => typeof item === 'string' && TIMESTAMP.test(item) && Number.isFinite(Date.parse(item)), value)
const optionalTimestamp = nullable(timestamp)
const quantity = nullable(value => matched(QUANTITY, value))
const conditionStatus = value => choice(['True', 'False', 'Unknown'], value)
const reason = nullable(value => matched(REASON, value))

function list(value, limit, project, key) {
  if (value === undefined) return []
  const items = check(item => Array.isArray(item) && item.length <= limit, value).map(project)
  if (key && new Set(items.map(key)).size !== items.length) invalid()
  return items
}

// key/value maps (labels, Service selectors): ≤16 entries, key and value ≤63 characters.
function labelMap(value) {
  if (value === undefined || value === null) return {}
  const entries = Object.entries(record(value))
  if (entries.length > RESOURCE_INVENTORY_BOUNDS.labels) invalid()
  return Object.fromEntries(entries.map(([key, text]) => {
    if (key.length > RESOURCE_INVENTORY_BOUNDS.labelText || typeof text !== 'string' || text.length > RESOURCE_INVENTORY_BOUNDS.labelText) invalid()
    return [matched(LABEL_KEY, key), matched(LABEL_VALUE, text)]
  }))
}

// A name the Console's release filter removed (hidden-target rule) is null; only a Console response may carry one.
const refName = released => released ? nullable(resourceName) : resourceName
const ownerRefs = (value, released) => list(value, RESOURCE_INVENTORY_BOUNDS.ownerRefs, item => {
  const owner = record(item)
  return { kind: matched(KIND, owner.kind), name: refName(released)(owner.name),
    uid: released ? nullable(uid => matched(IDENTIFIER, uid))(owner.uid) : matched(IDENTIFIER, owner.uid) }
}, owner => owner.uid ?? Symbol('hidden'))

/** Fields whose referenced object names the release filter can remove (see withoutHiddenReferences). */
export const REFERENCE_FIELDS = Object.freeze(['ownerRefs', 'nodeName', 'serviceName', 'storageClass', 'services', 'target', 'object'])
const hiddenReferences = (item, released) => released && item.hiddenReferences !== undefined
  ? { hiddenReferences: list(item.hiddenReferences, REFERENCE_FIELDS.length, field => choice(REFERENCE_FIELDS, field), field => field) } : {}

const common = (item, namespaced, released) => ({
  name: resourceName(item.name),
  ...(namespaced ? { namespace: matched(LABEL, item.namespace) } : {}),
  uid: matched(IDENTIFIER, item.uid),
  createdAt: optionalTimestamp(item.createdAt),
  labels: labelMap(item.labels),
  ownerRefs: ownerRefs(item.ownerRefs, released),
  ...hiddenReferences(item, released),
})

const resources = value => {
  const item = record(value ?? {})
  return { cpu: quantity(item.cpu), memory: quantity(item.memory), pods: quantity(item.pods) }
}
const counts = (value, fields) => {
  const item = record(value ?? {})
  return Object.fromEntries(fields.map(field => [field, count(item[field])]))
}
const conditions = (value, project) => list(value, RESOURCE_INVENTORY_BOUNDS.conditions, item => project(record(item)), item => item.type)

function address(value) {
  if (typeof value !== 'string') invalid()
  if (/^(?:[0-9]{1,3}\.){3}[0-9]{1,3}$/.test(value) && value.split('.').every(part => Number(part) <= 255 && String(Number(part)) === part)) return value
  if (/^[a-f0-9:.]{2,45}$/i.test(value) && value.includes(':')) {
    try { return new URL(`http://[${value}]/`).hostname.slice(1, -1) } catch { return invalid() }
  }
  return invalid()
}
const host = value => {
  try { return address(value) } catch { return resourceName(value) }
}
// An Ingress rule host: a DNS name, optionally with one leading wildcard label.
const ingressHost = value => typeof value === 'string' && value.startsWith('*.') ? `*.${resourceName(value.slice(2))}` : resourceName(value)
const accessModes = value => list(value, RESOURCE_INVENTORY_BOUNDS.accessModes,
  mode => choice(['ReadWriteOnce', 'ReadOnlyMany', 'ReadWriteMany', 'ReadWriteOncePod'], mode), mode => mode)
const reclaimPolicy = nullable(value => choice(['Delete', 'Retain', 'Recycle'], value))
const intOrPercent = nullable(value => matched(INT_OR_PERCENT, value))

const PROJECTIONS = {
  nodes: (item, released) => ({
    ...common(item, false, released),
    ready: conditionStatus(item.ready ?? 'Unknown'),
    unschedulable: flag(item.unschedulable ?? false),
    roles: list(item.roles, RESOURCE_INVENTORY_BOUNDS.roles, role => matched(LABEL, role), role => role),
    kubeletVersion: nullable(value => matched(VERSION, value))(item.kubeletVersion),
    osImage: nullable(value => matched(OS_IMAGE, value))(item.osImage),
    architecture: nullable(value => matched(ARCHITECTURE, value))(item.architecture),
    capacity: resources(item.capacity),
    allocatable: resources(item.allocatable),
    conditions: conditions(item.conditions, condition => ({
      type: choice(['Ready', 'MemoryPressure', 'DiskPressure', 'PIDPressure'], condition.type), status: conditionStatus(condition.status),
    })),
    taintCount: count(item.taintCount),
  }),
  namespaces: (item, released) => ({ ...common(item, false, released), phase: nullable(value => choice(['Active', 'Terminating'], value))(item.phase) }),
  pods: (item, released) => ({
    ...common(item, true, released),
    phase: choice(['Pending', 'Running', 'Succeeded', 'Failed', 'Unknown'], item.phase ?? 'Unknown'),
    // The Pod Ready condition, as for Nodes.
    ready: conditionStatus(item.ready ?? 'Unknown'),
    nodeName: nullable(resourceName)(item.nodeName),
    qosClass: nullable(value => choice(['Guaranteed', 'Burstable', 'BestEffort'], value))(item.qosClass),
    restarts: count(item.restarts),
    containers: list(item.containers, RESOURCE_INVENTORY_BOUNDS.containers, value => {
      const container = record(value)
      return {
        name: matched(LABEL, container.name), image: nullable(text => matched(IMAGE, text))(container.image),
        ready: nullable(flag)(container.ready), restarts: count(container.restarts),
        state: choice(['running', 'waiting', 'terminated', 'unknown'], container.state ?? 'unknown'), reason: reason(container.reason),
      }
    }, container => container.name),
  }),
  deployments: (item, released) => ({
    ...common(item, true, released),
    replicas: counts(item.replicas, ['desired', 'ready', 'available', 'updated']),
    strategy: nullable(value => choice(['RollingUpdate', 'Recreate'], value))(item.strategy),
    conditions: conditions(item.conditions, condition => ({
      type: matched(CONDITION_TYPE, condition.type), status: conditionStatus(condition.status), reason: reason(condition.reason),
    })),
  }),
  replicasets: (item, released) => ({ ...common(item, true, released), replicas: counts(item.replicas, ['desired', 'ready', 'available']) }),
  statefulsets: (item, released) => ({
    ...common(item, true, released), replicas: counts(item.replicas, ['desired', 'ready', 'current', 'updated']),
    serviceName: nullable(value => matched(LABEL, value))(item.serviceName),
  }),
  daemonsets: (item, released) => ({ ...common(item, true, released), scheduled: counts(item.scheduled, ['desired', 'current', 'ready', 'available', 'misscheduled']) }),
  services: (item, released) => ({
    ...common(item, true, released),
    type: choice(['ClusterIP', 'NodePort', 'LoadBalancer', 'ExternalName'], item.type ?? 'ClusterIP'),
    clusterIP: nullable(value => value === 'None' ? value : address(value))(item.clusterIP),
    ports: list(item.ports, RESOURCE_INVENTORY_BOUNDS.ports, value => {
      const port = record(value)
      const target = port.targetPort
      return {
        name: nullable(text => matched(LABEL, text))(port.name),
        port: check(number => Number.isInteger(number) && number >= 1 && number <= 65535, port.port),
        protocol: choice(['TCP', 'UDP', 'SCTP'], port.protocol ?? 'TCP'),
        targetPort: target === null || target === undefined ? null
          : typeof target === 'number' ? check(number => Number.isInteger(number) && number >= 1 && number <= 65535, target)
            : matched(/^[a-z0-9](?:[-a-z0-9]{0,13}[a-z0-9])?$/, target),
      }
    }),
    selector: labelMap(item.selector),
    external: list(item.external, RESOURCE_INVENTORY_BOUNDS.external, host, value => value),
  }),
  jobs: (item, released) => ({
    ...common(item, true, released), completions: count(item.completions), active: count(item.active), succeeded: count(item.succeeded),
    failed: count(item.failed), startTime: optionalTimestamp(item.startTime), completionTime: optionalTimestamp(item.completionTime),
  }),
  cronjobs: (item, released) => ({
    ...common(item, true, released), schedule: matched(SCHEDULE, item.schedule), suspend: flag(item.suspend ?? false),
    lastScheduleTime: optionalTimestamp(item.lastScheduleTime), active: count(item.active),
  }),
  persistentvolumeclaims: (item, released) => ({
    ...common(item, true, released), phase: nullable(value => choice(['Pending', 'Bound', 'Lost'], value))(item.phase),
    storageClass: nullable(resourceName)(item.storageClass), capacity: quantity(item.capacity), accessModes: accessModes(item.accessModes),
  }),
  ingresses: (item, released) => ({
    ...common(item, true, released), className: nullable(resourceName)(item.className),
    hosts: list(item.hosts, RESOURCE_INVENTORY_BOUNDS.hosts, ingressHost, value => value),
    services: list(item.services, RESOURCE_INVENTORY_BOUNDS.backends, refName(released), value => value ?? Symbol('hidden')),
    tls: flag(item.tls ?? false),
    external: list(item.external, RESOURCE_INVENTORY_BOUNDS.external, host, value => value),
  }),
  networkpolicies: (item, released) => ({
    ...common(item, true, released), podSelector: labelMap(item.podSelector), selectorExpressions: count(item.selectorExpressions ?? 0),
    policyTypes: list(item.policyTypes, 2, value => choice(['Ingress', 'Egress'], value), value => value),
    ingressRules: count(item.ingressRules), egressRules: count(item.egressRules),
  }),
  horizontalpodautoscalers: (item, released) => {
    const target = record(item.target)
    return {
      ...common(item, true, released), target: { kind: matched(KIND, target.kind), name: refName(released)(target.name) },
      minReplicas: count(item.minReplicas), maxReplicas: count(item.maxReplicas),
      currentReplicas: count(item.currentReplicas), desiredReplicas: count(item.desiredReplicas),
      conditions: conditions(item.conditions, condition => ({
        type: choice(['AbleToScale', 'ScalingActive', 'ScalingLimited'], condition.type), status: conditionStatus(condition.status),
      })),
    }
  },
  poddisruptionbudgets: (item, released) => ({
    ...common(item, true, released), selector: labelMap(item.selector), selectorExpressions: count(item.selectorExpressions ?? 0),
    minAvailable: intOrPercent(item.minAvailable), maxUnavailable: intOrPercent(item.maxUnavailable),
    currentHealthy: count(item.currentHealthy), desiredHealthy: count(item.desiredHealthy),
    disruptionsAllowed: count(item.disruptionsAllowed), expectedPods: count(item.expectedPods),
  }),
  serviceaccounts: (item, released) => ({ ...common(item, true, released), automountToken: nullable(flag)(item.automountToken) }),
  persistentvolumes: (item, released) => ({
    ...common(item, false, released),
    phase: nullable(value => choice(['Pending', 'Available', 'Bound', 'Released', 'Failed'], value))(item.phase),
    capacity: quantity(item.capacity), accessModes: accessModes(item.accessModes), reclaimPolicy: reclaimPolicy(item.reclaimPolicy),
    storageClass: nullable(resourceName)(item.storageClass),
    volumeMode: nullable(value => choice(['Filesystem', 'Block'], value))(item.volumeMode),
    claim: nullable(value => { const claim = record(value); return { namespace: matched(LABEL, claim.namespace), name: resourceName(claim.name) } })(item.claim),
  }),
  storageclasses: (item, released) => ({
    ...common(item, false, released), provisioner: matched(PROVISIONER, item.provisioner), reclaimPolicy: reclaimPolicy(item.reclaimPolicy),
    volumeBindingMode: nullable(value => choice(['Immediate', 'WaitForFirstConsumer'], value))(item.volumeBindingMode),
    allowVolumeExpansion: nullable(flag)(item.allowVolumeExpansion), isDefault: flag(item.isDefault ?? false),
  }),
  events: (item, released) => {
    const object = record(item.object)
    return {
      ...common(item, true, released), type: choice(['Normal', 'Warning'], item.type), reason: reason(item.reason), count: count(item.count),
      lastSeen: optionalTimestamp(item.lastSeen),
      object: { kind: matched(KIND, object.kind), name: refName(released)(object.name), namespace: nullable(value => matched(LABEL, value))(object.namespace) },
    }
  },
}

export const kindLimit = kind => kind === 'nodes' ? RESOURCE_INVENTORY_BOUNDS.nodes
  : kind === 'events' ? RESOURCE_INVENTORY_BOUNDS.events : RESOURCE_INVENTORY_BOUNDS.items

function kindEntry(kind, value, statuses, released) {
  // A kind the Producer did not report conveys nothing: unavailable, never an empty observed list.
  if (value === undefined) return { status: 'unavailable', truncated: false, items: [] }
  const entry = record(value)
  const status = choice(statuses, entry.status)
  const truncated = flag(entry.truncated ?? false)
  if (status !== 'observed') {
    // A kind that was not observed carries no rows.
    if (entry.items !== undefined && (!Array.isArray(entry.items) || entry.items.length)) invalid()
    return { status, truncated: false, items: [] }
  }
  const namespaced = NAMESPACED_KINDS.includes(kind)
  const items = list(entry.items, kindLimit(kind), item => PROJECTIONS[kind](record(item), released),
    namespaced && kind !== 'events' ? item => `${item.namespace}/${item.name}` : item => item.uid)
  if (new Set(items.map(item => item.uid)).size !== items.length) invalid()
  // A namespace-limited session: the namespaces where the release filter released this kind (R1).
  const releasedNamespaces = released && namespaced && entry.releasedNamespaces !== undefined
    ? { releasedNamespaces: list(entry.releasedNamespaces, RESOURCE_INVENTORY_BOUNDS.releasedNamespaces, namespace => matched(LABEL, namespace), namespace => namespace) } : {}
  return { status, truncated, items, ...releasedNamespaces }
}

/**
 * Rebuilds the inventory from the closed field lists. Throws on any malformed or oversize value.
 * `released: true` validates a Console response, where the R1 release filter may mark a kind `withheld`.
 */
export function normalizeResourceInventory(input, { released = false } = {}) {
  const value = record(input)
  if (value.schema !== RESOURCE_INVENTORY_SCHEMA) invalid()
  const clusterId = matched(IDENTIFIER, value.clusterId)
  const status = choice(['observed', 'unavailable'], value.status)
  const identity = { schema: RESOURCE_INVENTORY_SCHEMA, clusterId, status }
  if (status === 'unavailable') return identity
  const kinds = record(value.kinds)
  const statuses = released ? RELEASED_KIND_STATUSES : KIND_STATUSES
  const inventory = {
    ...identity, observedAt: timestamp(value.observedAt),
    // Unknown kinds (for example secrets or configmaps) are dropped, never passed on.
    kinds: Object.fromEntries(RESOURCE_KINDS.map(kind => [kind, kindEntry(kind, kinds[kind], statuses, released)])),
  }
  if (hasCredentialValue(JSON.stringify(inventory))) invalid()
  return inventory
}


/** Kubernetes kind → inventory kind, for the objects the resource inventory can release. */
export const KIND_KEYS = Object.freeze({
  Node: 'nodes', Namespace: 'namespaces', PersistentVolume: 'persistentvolumes', StorageClass: 'storageclasses', Pod: 'pods',
  Deployment: 'deployments', ReplicaSet: 'replicasets', StatefulSet: 'statefulsets', DaemonSet: 'daemonsets', Service: 'services',
  Job: 'jobs', CronJob: 'cronjobs', PersistentVolumeClaim: 'persistentvolumeclaims', Event: 'events', Ingress: 'ingresses',
  NetworkPolicy: 'networkpolicies', HorizontalPodAutoscaler: 'horizontalpodautoscalers', PodDisruptionBudget: 'poddisruptionbudgets',
  ServiceAccount: 'serviceaccounts',
})

/**
 * Hidden-target rule: a released item names another object only when that object's kind is released to the session in
 * the object's namespace. `visible(key, namespace)` decides; `key` is undefined for a kind outside the inventory and
 * `namespace` is null for a cluster-scoped kind. A removed name becomes null (the kind stays) and the field is listed in
 * `hiddenReferences`, so a removed name never reads as "none". PersistentVolume claims are not covered: PersistentVolumes
 * are cluster-scoped and never released to a namespace-limited session.
 */
export function withoutHiddenReferences(kind, item, visible) {
  const namespace = item.namespace ?? null
  const sees = (kubernetesKind, objectNamespace) => {
    const key = KIND_KEYS[kubernetesKind]
    return visible(key, key && CLUSTER_KINDS.includes(key) ? null : objectNamespace ?? null)
  }
  const hidden = new Set()
  const keep = (field, shown) => { if (!shown) hidden.add(field); return shown }
  const out = { ...item }
  if (item.ownerRefs) out.ownerRefs = item.ownerRefs.map(ref => ref.name === null || keep('ownerRefs', sees(ref.kind, namespace)) ? ref : { kind: ref.kind, name: null, uid: null })
  if (kind === 'pods' && item.nodeName && !keep('nodeName', sees('Node', null))) out.nodeName = null
  if (kind === 'statefulsets' && item.serviceName && !keep('serviceName', sees('Service', namespace))) out.serviceName = null
  if (kind === 'persistentvolumeclaims' && item.storageClass && !keep('storageClass', sees('StorageClass', null))) out.storageClass = null
  if (kind === 'ingresses' && item.services) out.services = item.services.map(name => name === null || keep('services', sees('Service', namespace)) ? name : null)
  if (kind === 'horizontalpodautoscalers' && item.target?.name && !keep('target', sees(item.target.kind, namespace))) out.target = { kind: item.target.kind, name: null }
  // A hidden Event target keeps its kind; its namespace stays only when it is the Event's own (released) namespace, so a
  // namespace outside the session's scope is never named either.
  if (kind === 'events' && item.object?.name && !keep('object', sees(item.object.kind, item.object.namespace))) {
    out.object = { kind: item.object.kind, name: null, namespace: item.object.namespace === namespace ? item.object.namespace : null }
  }
  if (!hidden.size) return item
  out.hiddenReferences = [...new Set([...(item.hiddenReferences ?? []), ...hidden])].sort()
  return out
}
