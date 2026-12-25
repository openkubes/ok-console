// R1: the resources the Console may ask about with a SelfSubjectAccessReview (verb list, the profile namespace only).
// Kept identical to bff/security/assignments.mjs RESOURCES; only the Console runtime builds review operations.
export const REVIEW_RESOURCES = Object.freeze({
  pods: { group: '', resource: 'pods' },
  deployments: { group: 'apps', resource: 'deployments' },
  replicasets: { group: 'apps', resource: 'replicasets' },
  statefulsets: { group: 'apps', resource: 'statefulsets' },
  daemonsets: { group: 'apps', resource: 'daemonsets' },
  services: { group: '', resource: 'services' },
  jobs: { group: 'batch', resource: 'jobs' },
  cronjobs: { group: 'batch', resource: 'cronjobs' },
  persistentvolumeclaims: { group: '', resource: 'persistentvolumeclaims' },
  events: { group: '', resource: 'events' },
  ingresses: { group: 'networking.k8s.io', resource: 'ingresses' },
  networkpolicies: { group: 'networking.k8s.io', resource: 'networkpolicies' },
  horizontalpodautoscalers: { group: 'autoscaling', resource: 'horizontalpodautoscalers' },
  poddisruptionbudgets: { group: 'policy', resource: 'poddisruptionbudgets' },
  serviceaccounts: { group: '', resource: 'serviceaccounts' },
  virtualmachines: { group: 'kubevirt.io', resource: 'virtualmachines' },
})
const REVIEW_PATH = '/apis/authorization.k8s.io/v1/selfsubjectaccessreviews'

/** The SelfSubjectAccessReview body for a review operation, or null. Never reachable from a kubectl request. */
export function reviewBody(operation, namespace) {
  if (operation?.kind !== 'review' || !Object.hasOwn(REVIEW_RESOURCES, operation.resource ?? '')) return null
  const { group, resource } = REVIEW_RESOURCES[operation.resource]
  return { apiVersion: 'authorization.k8s.io/v1', kind: 'SelfSubjectAccessReview',
    spec: { resourceAttributes: { namespace, verb: 'list', group, resource } } }
}

const podName = /^[a-z0-9](?:[a-z0-9.-]{0,251}[a-z0-9])?$/
const discovery = new Map([
  ['/version', '/version'],
  ['/api', '/api'],
  ['/apis', '/apis'],
  ['/api/v1', '/api/v1'],
])

// Parse the raw target before URL normalization. Every upstream path is reconstructed independently.
export function readOperation(raw, namespace) {
  const match = /^(\/[a-zA-Z0-9/.-]*)(?:\?([a-zA-Z0-9=&._~-]+))?$/.exec(raw)
  if (!match) return null
  const [, path, query] = match
  const params = new URLSearchParams(query)
  const timeouts = params.getAll('timeout')
  if (timeouts.length > 1 || (timeouts.length && !/^[1-9][0-9]?s$/.test(timeouts[0]))) return null
  params.delete('timeout')
  if (discovery.has(path) && !params.size) return { kind: 'discovery', resource: discovery.get(path) }
  const pods = '/api/v1/namespaces/' + namespace + '/pods'
  if (path === pods) {
    if ([...params.keys()].some(key => key !== 'limit' && key !== 'continue') ||
      params.getAll('limit').length > 1 || params.getAll('continue').length > 1) return null
    const limit = params.get('limit') ?? '100'
    const cursor = params.get('continue')
    if (!/^[1-9][0-9]{0,2}$/.test(limit) || Number(limit) > 500 ||
      (cursor !== null && !/^[a-zA-Z0-9_-]{1,4096}$/.test(cursor))) return null
    return { kind: 'listPods', limit: Number(limit), cursor }
  }
  const name = path.slice(pods.length + 1)
  if (path.startsWith(pods + '/') && podName.test(name) && !params.size) return { kind: 'getPod', name }
  return null
}

export function upstreamPath(operation, namespace) {
  const base = '/api/v1/namespaces/' + namespace + '/pods'
  switch (operation?.kind) {
    case 'discovery': return discovery.get(operation.resource) ?? null
    case 'review': return reviewBody(operation, namespace) ? REVIEW_PATH : null
    case 'getPod': return podName.test(operation.name ?? '') ? base + '/' + operation.name : null
    case 'listPods': {
      const { limit, cursor } = operation
      if (!Number.isInteger(limit) || limit < 1 || limit > 500 ||
        (cursor !== null && (typeof cursor !== 'string' || !/^[a-zA-Z0-9_-]{1,4096}$/.test(cursor)))) return null
      const query = new URLSearchParams({ limit: String(limit) })
      if (cursor) query.set('continue', cursor)
      return base + '?' + query
    }
    default: return null
  }
}
