// R1 Kubernetes decision source: LocalSubjectAccessReview (namespaced, verb list, exact group/resource) for the exact
// Kubernetes principal of an assignment, asked with the per-cluster credential the Console already holds for it (the
// native issuer). Errors, timeouts, an unavailable issuer and every case without a native ServiceAccount principal deny
// (fail closed).
//
// Freshness (OK-269 B). Three different events, three mechanisms; the cache TTL covers only the first:
//  1. Ordinary freshness: an RBAC change made outside the Console (the cluster owner edits bindings directly) shows
//     within DECISION_TTL_MS, the documented maximum authorization freshness window.
//  2. Explicit access withdrawal in the Console (assignment removed, namespace no longer bound) denies on the next
//     request: every response first selects the identity's assignments from the store (no cache), and a tuple without
//     an assignment is never reviewed or released. The cached decisions of a withdrawn ServiceAccount are also dropped
//     (`forget`), so no later assignment can reuse an earlier allow.
//  3. Identity invalidation: a disabled or deleted account, or an ended session, has no session, so nothing is
//     released; a replaced ServiceAccount gets a new UID and therefore new cache keys. An unready decision source
//     (issuer or Gateway) denies even with a warm cache (`ready`), and its cached decisions are dropped.
import { RESOURCES } from './assignments.mjs'

export const DECISION_TTL_MS = 10_000
// Bounded per response: every R1 resource kind for up to 64 assigned namespaces (11 kinds × 64 = 704 reviews, cached
// for DECISION_TTL_MS, at most NATIVE_CONCURRENCY in flight per response). Tuples beyond the bound stay denied.
// ADR-046 amendment (final access model): a Developer may hold a namespace list or "all namespaces except protected".
export const MAX_ASSIGNED_NAMESPACES_PER_REQUEST = 64
// LocalSubjectAccessReviews in flight per response, so a large assignment never floods the cluster API.
export const NATIVE_CONCURRENCY = 8
// Below the Gateway worker's in-flight limit (8), leaving room for kubectl traffic and its health probe.
export const GATEWAY_CONCURRENCY = 4
export const MAX_DECISIONS_PER_REQUEST = Object.keys(RESOURCES).length * MAX_ASSIGNED_NAMESPACES_PER_REQUEST
const ACCESS_NAMESPACE = 'openkubes-access'
// decideOnce accepts only these verbs, a resource kind from RESOURCES and Kubernetes object names.
export const ONCE_VERBS = Object.freeze(['get', 'list'])
const DNS_LABEL = /^[a-z0-9](?:[-a-z0-9]{0,61}[a-z0-9])?$/
const DNS_SUBDOMAIN = /^(?=.{1,253}$)[a-z0-9](?:[-a-z0-9]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[-a-z0-9]{0,61}[a-z0-9])?)*$/

/** The exact ServiceAccount principal Kubernetes authenticates for a native credential. */
export const serviceAccountPrincipal = ({ name, uid }) => ({
  user: `system:serviceaccount:${ACCESS_NAMESPACE}:${name}`, uid,
  groups: ['system:serviceaccounts', `system:serviceaccounts:${ACCESS_NAMESPACE}`, 'system:authenticated'],
})

export const reviewRequest = (namespace, principal, { group, resource }) => ({
  method: 'POST', path: `/apis/authorization.k8s.io/v1/namespaces/${encodeURIComponent(namespace)}/localsubjectaccessreviews`,
  body: { apiVersion: 'authorization.k8s.io/v1', kind: 'LocalSubjectAccessReview',
    spec: { ...principal, resourceAttributes: { namespace, verb: 'list', group, resource } } },
})

// An evaluationError means an authorizer could not evaluate the request (for example a webhook or a malformed RBAC
// object). Kubernetes may still report allowed: true from another authorizer; the Console treats that answer as
// incomplete and denies (fail closed), for the Resource Explorer and every other caller alike.
const allowedBy = (response) => response?.status === 201 && response.json?.status?.allowed === true && response.json.status.denied !== true
  && !response.json.status.evaluationError

// Drops cached decisions of one cluster, optionally only those of one principal user (keys start [clusterId, user, …]).
const dropFrom = (cache, clusterId, user) => {
  for (const id of cache.keys()) {
    const [cluster, principal] = JSON.parse(id)
    if (cluster === clusterId && (user === undefined || principal === user)) cache.delete(id)
  }
}

/**
 * `call(clusterId, request)` performs a Kubernetes request with that cluster's native issuer (throws when unavailable).
 * `ready(clusterId)` says whether that issuer can answer now; when it cannot, the cluster's tuples deny without the cache.
 * The returned function resolves the decisions for one response and returns a synchronous lookup; its `forget(clusterId,
 * serviceAccountName?)` drops cached decisions after an explicit withdrawal.
 */
export function createKubernetesDecisions({ call, ready = () => true, ttlMs = DECISION_TTL_MS, now = () => Date.now(), limit = MAX_DECISIONS_PER_REQUEST, concurrency = NATIVE_CONCURRENCY }) {
  const cache = new Map()
  const decide = async (clusterId, namespace, principal, key) => {
    let live = false
    try { live = ready(clusterId) === true } catch { live = false }
    if (!live) { dropFrom(cache, clusterId); return false }
    const id = JSON.stringify([clusterId, principal.user, principal.uid, namespace, key])
    const cached = cache.get(id)
    if (cached && now() - cached.at < ttlMs) return cached.allowed
    let allowed = false
    try { allowed = allowedBy(await call(clusterId, reviewRequest(namespace, principal, RESOURCES[key]))) } catch { allowed = false }
    cache.set(id, { at: now(), allowed })
    return allowed
  }
  async function permittedFor(entries) {
    // Only native ServiceAccount principals with a namespace can be reviewed; everything else stays denied.
    const work = new Map()
    for (const item of entries) {
      if (item.principal?.kind !== 'ServiceAccount' || !item.namespace || typeof item.principal.uid !== 'string') continue
      for (const key of Object.keys(RESOURCES)) {
        const principal = serviceAccountPrincipal(item.principal)
        // Several assignments of one identity may name the same namespace: one review per distinct tuple.
        work.set(JSON.stringify([item.clusterId, principal.user, principal.uid, item.namespace, key]), { clusterId: item.clusterId, namespace: item.namespace, key, principal })
      }
    }
    const allowed = new Set()
    // Bounded: beyond the limit, the remaining tuples stay denied; at most NATIVE_CONCURRENCY reviews in flight.
    const queue = [...work.values()].slice(0, limit)
    const next = async () => {
      for (let task = queue.shift(); task; task = queue.shift()) {
        if (await decide(task.clusterId, task.namespace, task.principal, task.key)) allowed.add(`${task.clusterId}\0${task.namespace}\0${task.key}`)
      }
    }
    await Promise.all(Array.from({ length: concurrency }, next))
    return (clusterId, namespace, key) => allowed.has(`${clusterId}\0${namespace}\0${key}`)
  }
  // One uncached decision for one explicit request (OK-270 Skills: list for the inventory, then get on the named
  // Deployment, before the read and again before disclosure). Same principal binding (ServiceAccount name and UID),
  // readiness gate, call path and fail-closed rule as the cached path. Only allowlisted attributes are reviewed, and at
  // most `concurrency` single decisions are in flight process-wide; beyond that the request denies instead of queuing.
  let onceInFlight = 0
  permittedFor.decideOnce = async (clusterId, namespace, account, attributes) => {
    const { verb, group, resource, name } = attributes ?? {}
    if (!ONCE_VERBS.includes(verb) || !Object.values(RESOURCES).some(kind => kind.group === group && kind.resource === resource)
      || typeof namespace !== 'string' || !DNS_LABEL.test(namespace) || typeof account?.name !== 'string' || !account.name
      || typeof account.uid !== 'string' || !account.uid || (name !== undefined && (typeof name !== 'string' || !DNS_SUBDOMAIN.test(name)))
      || Object.keys(attributes).some(key => !['verb', 'group', 'resource', 'name'].includes(key))) return false
    let live = false
    try { live = ready(clusterId) === true } catch { live = false }
    if (!live) { dropFrom(cache, clusterId); return false }
    if (onceInFlight >= concurrency) return false
    onceInFlight++
    try {
      const review = reviewRequest(namespace, serviceAccountPrincipal(account), { group, resource })
      Object.assign(review.body.spec.resourceAttributes, { verb }, name === undefined ? {} : { name })
      return allowedBy(await call(clusterId, review))
    } catch { return false } finally { onceInFlight-- }
  }
  permittedFor.forget = (clusterId, serviceAccountName) =>
    dropFrom(cache, clusterId, serviceAccountName === undefined ? undefined : serviceAccountPrincipal({ name: serviceAccountName }).user)
  return permittedFor
}

/**
 * R1 decisions for Local Gateway assignments (Kubernetes principal kind User): `review(entry, resourceKey)` asks the
 * isolated Gateway worker for a SelfSubjectAccessReview as that subject and resolves to a boolean. Same cache, bound,
 * readiness gate and fail-closed rules as the native source.
 */
export function createGatewayDecisions({ review, ready = () => true, ttlMs = DECISION_TTL_MS, now = () => Date.now(), limit = MAX_DECISIONS_PER_REQUEST }) {
  const cache = new Map()
  return async function permittedFor(entries) {
    const work = []
    for (const item of entries) {
      if (item.principal?.kind !== 'User' || !item.namespace || typeof item.principal.name !== 'string') continue
      for (const key of Object.keys(RESOURCES)) work.push({ item, key })
    }
    const allowed = new Set()
    // The isolated worker accepts only a few requests in flight (and refuses the rest, which would read as denials):
    // ask at most GATEWAY_CONCURRENCY reviews at a time.
    const queue = work.slice(0, limit)
    const next = async () => { for (let task = queue.shift(); task; task = queue.shift()) await decideOne(task) }
    const decideOne = async ({ item, key }) => {
      let live = false
      try { live = ready(item.clusterId) === true } catch { live = false }
      if (!live) { dropFrom(cache, item.clusterId); return }
      const id = JSON.stringify([item.clusterId, item.principal.name, item.namespace, key])
      const cached = cache.get(id)
      let decision = cached && now() - cached.at < ttlMs ? cached.allowed : null
      if (decision === null) {
        try { decision = await review(item, key) === true } catch { decision = false }
        cache.set(id, { at: now(), allowed: decision })
      }
      if (decision) allowed.add(`${item.clusterId}\0${item.namespace}\0${key}`)
    }
    await Promise.all(Array.from({ length: GATEWAY_CONCURRENCY }, next))
    return (clusterId, namespace, key) => allowed.has(`${clusterId}\0${namespace}\0${key}`)
  }
}

/** Allows a tuple when any source allows it; a failing source contributes nothing. */
export const combineDecisions = (...sources) => async (entries) => {
  const lookups = await Promise.all(sources.map(async source => {
    try { return await source(entries) } catch { return () => false }
  }))
  return (clusterId, namespace, key) => lookups.some(lookup => lookup(clusterId, namespace, key) === true)
}
