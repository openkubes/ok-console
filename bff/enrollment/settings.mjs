import { readFile } from 'node:fs/promises'
import { isIP } from 'node:net'
import { createEnrolledClientTls } from './clientTls.mjs'

export const CLUSTER_UID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/
export const LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/
export const REGISTRATION_PERMISSION = 'clusters.register'
export const ENROLLMENT_PATH = '/api/console/v0/enrollment'
export const OUTBOUND_OBSERVATION_PATH = '/api/cluster-connection/v0alpha1/observations'
export const PROOF_ORIGIN = 'openkubes.cluster-connection/v0alpha1'

const https = (value) => {
  const url = typeof value === 'string' && URL.parse(value)
  if (!url || url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) {
    throw new Error('Enrollment URLs must be exact trusted HTTPS URLs.')
  }
  return url
}

const approvedPath = (value) => {
  if (typeof value !== 'string' || !value.startsWith('/')) throw new Error('Enrollment expects mounted absolute file paths.')
  return value
}

const boundedFile = async (path) => {
  const bytes = await readFile(approvedPath(path))
  if (!bytes.length || bytes.length > 64 * 1024) throw new Error('Invalid enrollment configuration file size.')
  return bytes.toString('utf8')
}

// Explicit VM inventory configuration for one observed cluster: 1–16 unique namespaces, rendered by the Producer chart
// as list-only Roles. Absent configuration means the Producer reports no VM inventory and the Console hides the view.
export function vmInventorySettings(value) {
  if (value === undefined) return undefined
  const namespaces = value?.namespaces
  if (typeof value !== 'object' || value === null || Array.isArray(value) || Object.keys(value).length !== 1 ||
    !Array.isArray(namespaces) || !namespaces.length || namespaces.length > 16 || new Set(namespaces).size !== namespaces.length ||
    namespaces.some(name => typeof name !== 'string' || !LABEL.test(name))) {
    throw new Error('VM inventory requires 1 to 16 unique namespace names.')
  }
  return { namespaces: [...namespaces] }
}

export async function enrollmentSettings(file, { issuer, environmentId, tenantId, readOnly = false, tlsReloadNow }) {
  const document = JSON.parse(await boundedFile(file))
  const { terminal, chart, routes = [], outbound } = document
  let terminalSettings
  if (!readOnly && (issuer || terminal !== undefined)) {
    const jwks = https(terminal?.jwks)
    if (jwks.origin !== https(issuer).origin || !/^[A-Za-z0-9._-]{1,80}$/.test(terminal.clientId ?? '')) {
      throw new Error('Invalid enrollment issuer or terminal client.')
    }
    terminalSettings = { clientId: terminal.clientId, jwks }
  }
  if (!chart || !/^[0-9a-f]{64}$/.test(chart.sha256) ||
    !/^[A-Za-z0-9./:_-]+@sha256:[a-f0-9]{64}$/.test(chart.image) ||
    !Array.isArray(routes) || (!routes.length && outbound === undefined) || routes.length > 16) {
    throw new Error('Invalid enrollment issuer, chart or routes.')
  }
  https(chart.archive)
  let outboundSettings
  if (outbound !== undefined) {
    const url = https(outbound?.url)
    const { receiverAddress } = outbound
    if (receiverAddress !== undefined && (isIP(receiverAddress) !== 4 || isIP(url.hostname) ||
      !/^([a-z0-9][a-z0-9-]*[a-z0-9]|[a-z0-9])(?:\.([a-z0-9][a-z0-9-]*[a-z0-9]|[a-z0-9]))*\.[a-z][a-z0-9-]*[a-z0-9]$/.test(url.hostname))) {
      throw new Error('A private receiver address requires IPv4 and a DNS name in the receiver URL.')
    }
    if (url.pathname !== OUTBOUND_OBSERVATION_PATH || !LABEL.test(outbound.namespace ?? '') ||
      !Number.isInteger(outbound.listenPort) || outbound.listenPort < 1024 || outbound.listenPort > 65535) {
      throw new Error('Invalid outbound observation receiver or install namespace.')
    }
    const vmClusters = outbound.vmInventory ?? {}
    if (typeof vmClusters !== 'object' || Array.isArray(vmClusters) || Object.keys(vmClusters).length > 16 ||
      Object.keys(vmClusters).some(name => !LABEL.test(name) || name === 'unobserved-management')) {
      throw new Error('Outbound VM inventory is keyed by up to 16 cluster names.')
    }
    const vmInventory = new Map(Object.entries(vmClusters).map(([name, value]) => [name, vmInventorySettings(value)]))
    outboundSettings = { url, receiverAddress, listenPort: outbound.listenPort, namespace: outbound.namespace, environmentId, tenantId, vmInventory,
      ...(readOnly ? {} : { serverCa: await boundedFile(outbound.caFile) }) }
  }
  const bound = new Map()
  const names = new Set()
  const endpoints = new Set()
  for (const route of routes) {
    const endpoint = https(route.endpoint)
    const { namespace, expectedClusterUid, hosting, stableEvidenceId } = route
    const scopes = route.workloadInventory ?? {}
    if (!LABEL.test(route.id ?? '') || !LABEL.test(route.clusterName ?? '') || route.clusterName === 'unobserved-management' ||
      !LABEL.test(namespace ?? '') || bound.has(route.id) || names.has(route.clusterName) || endpoints.has(endpoint.href) ||
      (expectedClusterUid !== undefined && !CLUSTER_UID.test(expectedClusterUid)) ||
      (hosting !== undefined && (!expectedClusterUid || !hosting || typeof hosting !== 'object' || Array.isArray(hosting))) ||
      (stableEvidenceId !== undefined && (!expectedClusterUid || !LABEL.test(stableEvidenceId))) ||
      endpoint.pathname !== '/api/console-observed-state/v0alpha2' || isIP(endpoint.hostname) === 6 ||
      !/^spiffe:\/\/[A-Za-z0-9._/-]{1,240}$/.test(route.clientIdentity ?? '') ||
      Array.isArray(scopes) || typeof scopes !== 'object' || Object.keys(scopes).length > 3 ||
      Object.entries(scopes).some(([key, values]) => !LABEL.test(key) || !Array.isArray(values) || !values.length || values.length > 8 ||
        new Set(values).size !== values.length || values.some((name) => typeof name !== 'string' || !LABEL.test(name))) ||
      !Array.isArray(route.ingressPeers) || route.ingressPeers.length > 8) {
      throw new Error('Invalid private enrollment route or workload scope.')
    }
    const vmInventory = vmInventorySettings(route.vmInventory)
    const clientCa = await boundedFile(route.clientCaFile)
    // Keep the existing path and size gates, but let an initially invalid PEM
    // pair recover on demand instead of turning it into a startup failure.
    await boundedFile(route.clientCertificateFile)
    await boundedFile(route.clientKeyFile)
    const readClientTls = createEnrolledClientTls({ certificateFile: route.clientCertificateFile, privateKeyFile: route.clientKeyFile,
      clientIdentity: route.clientIdentity, routeId: route.id, now: tlsReloadNow })
    names.add(route.clusterName)
    endpoints.add(endpoint.href)
    bound.set(route.id, { id: route.id, clusterName: route.clusterName, namespace, expectedClusterUid, hosting, stableEvidenceId, environmentId, tenantId,
      endpoint, clientIdentity: route.clientIdentity, scopes, ingressPeers: route.ingressPeers, clientCa, readClientTls,
      ...(vmInventory ? { vmInventory } : {}) })
  }
  const declarations = document.lifecycleBindings ?? []
  if (!Array.isArray(declarations) || declarations.length > 16) throw new Error('Invalid Cluster API lifecycle bindings.')
  const lifecycleBindings = new Map()
  const resources = new Set()
  for (const binding of declarations) {
    const { sourceRouteId, targetRouteId, namespace, name, uid } = binding ?? {}
    const source = bound.get(sourceRouteId)
    const target = bound.get(targetRouteId)
    const resource = `${sourceRouteId}/${namespace}/${name}`
    if (!source?.expectedClusterUid || !target?.expectedClusterUid || source.expectedClusterUid === target.expectedClusterUid ||
        !target.stableEvidenceId || typeof namespace !== 'string' || typeof name !== 'string' || typeof uid !== 'string' ||
        !LABEL.test(namespace) || !LABEL.test(name) || !CLUSTER_UID.test(uid) ||
        resources.has(resource) || lifecycleBindings.has(targetRouteId)) {
      throw new Error('Lifecycle bindings require distinct UID-pinned routes and a unique named Cluster API resource.')
    }
    resources.add(resource)
    lifecycleBindings.set(targetRouteId, { source, target, namespace, name, uid })
  }
  return { issuer, terminal: terminalSettings, chart, routes: bound, outbound: outboundSettings, lifecycleBindings }
}

export const hasManagedLifecycle = cluster => cluster?.role === 'Management plane' || cluster?.compatibility === 'Supported'

export const outboundRoute = (settings, row) => ({
  id: row.route_id, clusterName: row.outbound_cluster_name ?? row.route_id, environmentId: row.environment_id, tenantId: row.tenant_id,
  namespace: settings.namespace, outbound: settings.url, endpoint: settings.url, expectedClusterUid: row.cluster_uid ?? undefined,
  // No per-namespace or per-Deployment scope: a current Producer reports the default resource inventory and R1 decides
  // what each session sees. A released Producer (0.5.0) with an empty scope reports no workload rows.
  scopes: {}, ingressPeers: [],
  ...(settings.vmInventory?.get(row.outbound_cluster_name ?? row.route_id)
    ? { vmInventory: settings.vmInventory.get(row.outbound_cluster_name ?? row.route_id) } : {}),
})
