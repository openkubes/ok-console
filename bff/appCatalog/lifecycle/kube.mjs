// App Catalog M2: Kubernetes reads and server-side apply dry runs with the user's personal per-operation token, over the
// cluster profile's pinned TLS. Never the issuer, the writer or a shared account. Responses are bounded; error bodies are
// mapped to codes and never returned.
import { kubernetesRequest } from '../../../access-gateway/renewal.mjs'
import { canonicalJson } from './manifest.mjs'

// D9: Helm v4.3.3 (client-go 0.37) supports Kubernetes 1.34–1.37.
export const SUPPORTED_MINORS = Object.freeze({ min: 34, max: 37 })
export const HELM_OWNER_LABEL = 'app.kubernetes.io/managed-by'
export const HELM_RELEASE_NAME = 'meta.helm.sh/release-name'
export const HELM_RELEASE_NAMESPACE = 'meta.helm.sh/release-namespace'
const DISCOVERY_BYTES = 2 * 1024 * 1024
const OBJECT_BYTES = 1024 * 1024
const SEGMENT = /^[a-z0-9]([-a-z0-9.]{0,251}[a-z0-9])?$/

export class KubeError extends Error {
  constructor(code, status = null) {
    super(`Kubernetes request failed (${code}).`)
    this.name = 'KubeError'
    this.code = code
    this.status = status
  }
}

const codeOf = (status) => status === 401 ? 'UNAUTHORIZED' : status === 403 ? 'FORBIDDEN' : status === 404 ? 'NOT_FOUND'
  : status === 409 ? 'CONFLICT' : status === 422 ? 'INVALID' : status === 429 ? 'THROTTLED' : 'KUBERNETES_ERROR'

export function parseServerVersion(gitVersion) {
  const match = /^v(\d+)\.(\d+)\.(\d+)/.exec(String(gitVersion ?? ''))
  if (!match) return null
  return { major: Number(match[1]), minor: Number(match[2]), patch: Number(match[3]), gitVersion: `v${match[1]}.${match[2]}.${match[3]}` }
}
export const supportedVersion = (version) => Boolean(version) && version.major === 1 &&
  version.minor >= SUPPORTED_MINORS.min && version.minor <= SUPPORTED_MINORS.max

const basePath = (apiVersion) => apiVersion.includes('/') ? `/apis/${apiVersion}` : `/api/${apiVersion}`
export const objectPath = (apiVersion, resource, namespace, name) => {
  for (const part of [resource, namespace, name]) if (!SEGMENT.test(part)) throw new KubeError('INVALID_PATH')
  return `${basePath(apiVersion)}/namespaces/${namespace}/${resource}/${name}`
}

// Server-managed metadata and status: never compared.
const SERVER_METADATA = ['resourceVersion', 'managedFields', 'generation', 'uid', 'creationTimestamp', 'selfLink']
export function comparable(object) {
  const rest = { ...(object ?? {}) }
  delete rest.status
  const metadata = { ...(rest.metadata ?? {}) }
  for (const field of SERVER_METADATA) delete metadata[field]
  return canonicalJson({ ...rest, metadata })
}

// The object as Helm applies it: the rendered object in the target namespace with Helm's ownership metadata.
export function withHelmOwnership(object, { release, namespace }) {
  const metadata = object.metadata ?? {}
  return { ...object, metadata: { ...metadata, namespace,
    labels: { ...(metadata.labels ?? {}), [HELM_OWNER_LABEL]: 'Helm' },
    annotations: { ...(metadata.annotations ?? {}), [HELM_RELEASE_NAME]: release, [HELM_RELEASE_NAMESPACE]: namespace } } }
}
export const ownedByRelease = (live, { release, namespace }) => live?.metadata?.labels?.[HELM_OWNER_LABEL] === 'Helm' &&
  live.metadata.annotations?.[HELM_RELEASE_NAME] === release && live.metadata.annotations?.[HELM_RELEASE_NAMESPACE] === namespace

// The field manager of the release's server-side apply on a live object: the one Apply entry whose manager is Helm's.
export function helmFieldManager(live) {
  const managers = (live?.metadata?.managedFields ?? []).filter(entry => entry?.operation === 'Apply' && /^helm/.test(String(entry.manager ?? '')))
  const names = [...new Set(managers.map(entry => entry.manager))]
  return names.length === 1 ? names[0] : null
}

export function createKubeClient({ target, token, request = kubernetesRequest, deadline = () => Infinity, now = () => Date.now() }) {
  const timeout = (ms) => {
    const left = deadline() - now()
    if (left <= 0) throw new KubeError('DEADLINE')
    return Math.max(1, Math.min(ms, left))
  }
  async function call(method, path, { body, maxBytes = OBJECT_BYTES, contentType, timeoutMs = 10_000 } = {}) {
    let response
    try {
      response = await request(target, { method, path, body, bearer: token, maxBytes, timeoutMs: timeout(timeoutMs), ...(contentType ? { contentType } : {}) })
    } catch (error) {
      if (error instanceof KubeError) throw error
      throw new KubeError('UNREACHABLE')
    }
    return response
  }
  const resources = new Map()

  return {
    async version() {
      const response = await call('GET', '/version', { maxBytes: 16 * 1024 })
      if (response.status !== 200) throw new KubeError(codeOf(response.status), response.status)
      const version = parseServerVersion(response.json?.gitVersion)
      if (!version) throw new KubeError('VERSION_UNKNOWN')
      return version
    },
    // Group/versions served by the cluster (core and named groups), for `helm template --api-versions`.
    async apiVersions() {
      const core = await call('GET', '/api', { maxBytes: DISCOVERY_BYTES })
      const groups = await call('GET', '/apis', { maxBytes: DISCOVERY_BYTES })
      if (core.status !== 200 || groups.status !== 200) throw new KubeError(codeOf(core.status !== 200 ? core.status : groups.status))
      const list = [...(core.json?.versions ?? []).filter(item => typeof item === 'string'),
        ...(groups.json?.groups ?? []).flatMap(group => (group?.versions ?? []).map(item => item?.groupVersion).filter(item => typeof item === 'string'))]
      return [...new Set(list)].sort()
    },
    // { resource, namespaced } for a kind through discovery, or null when the cluster does not serve it.
    async resolve(apiVersion, kind) {
      if (!resources.has(apiVersion)) {
        const response = await call('GET', basePath(apiVersion), { maxBytes: DISCOVERY_BYTES })
        if (response.status === 404) resources.set(apiVersion, null)
        else if (response.status !== 200) throw new KubeError(codeOf(response.status), response.status)
        else resources.set(apiVersion, (response.json?.resources ?? []).filter(item => typeof item?.name === 'string' && !item.name.includes('/')))
      }
      const found = resources.get(apiVersion)?.find(item => item.kind === kind)
      return found ? { resource: found.name, namespaced: found.namespaced === true } : null
    },
    // The live object, or null when absent. Any other refusal throws (forbidden is not absence).
    async get(apiVersion, resource, namespace, name) {
      const response = await call('GET', objectPath(apiVersion, resource, namespace, name))
      if (response.status === 404) return null
      if (response.status !== 200 || !response.json) throw new KubeError(codeOf(response.status), response.status)
      return response.json
    },
    // Server-side apply with dryRun=All and no force, as `fieldManager`. Returns { result } or { conflict: true }.
    async dryRunApply(object, resource, fieldManager) {
      const path = `${objectPath(object.apiVersion, resource, object.metadata.namespace, object.metadata.name)}?dryRun=All&fieldManager=${encodeURIComponent(fieldManager)}&force=false`
      const response = await call('PATCH', path, { body: object, contentType: 'application/apply-patch+yaml' })
      if (response.status === 409) return { conflict: true }
      if (response.status !== 200 && response.status !== 201) throw new KubeError(codeOf(response.status), response.status)
      return { result: response.json }
    },
  }
}

// §9 drift check of one recorded object: the release's own content, applied as Helm's recorded field manager with Helm's
// ownership metadata, must neither conflict nor change anything apart from server-managed metadata and status.
// Returns null when unchanged, otherwise a reason: `conflict` or `changed`.
export async function driftOf(kube, { object, resource, fieldManager, release, namespace, live }) {
  const applied = withHelmOwnership(object, { release, namespace })
  const outcome = await kube.dryRunApply(applied, resource, fieldManager)
  if (outcome.conflict) return 'conflict'
  return comparable(outcome.result) === comparable(live) ? null : 'changed'
}
