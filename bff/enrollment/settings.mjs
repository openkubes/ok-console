import { readFile } from 'node:fs/promises'
import { isIP } from 'node:net'

export const CLUSTER_UID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/
export const LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/
export const REGISTRATION_PERMISSION = 'clusters.register'
export const ENROLLMENT_PATH = '/api/console/v0/enrollment'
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

export async function enrollmentSettings(file, { issuer, environmentId, tenantId }) {
  const document = JSON.parse(await boundedFile(file))
  const { terminal, chart, routes } = document
  let terminalSettings
  if (issuer || terminal !== undefined) {
    const jwks = https(terminal?.jwks)
    if (jwks.origin !== https(issuer).origin || !/^[A-Za-z0-9._-]{1,80}$/.test(terminal.clientId ?? '')) {
      throw new Error('Invalid enrollment issuer or terminal client.')
    }
    terminalSettings = { clientId: terminal.clientId, jwks }
  }
  if (!chart || !/^[0-9a-f]{64}$/.test(chart.sha256) ||
    !/^[A-Za-z0-9./:_-]+@sha256:[a-f0-9]{64}$/.test(chart.image) ||
    !Array.isArray(routes) || !routes.length || routes.length > 16) {
    throw new Error('Invalid enrollment issuer, chart or routes.')
  }
  https(chart.archive)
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
    const clientCa = await boundedFile(route.clientCaFile)
    const clientCertificate = await boundedFile(route.clientCertificateFile)
    const clientKey = await boundedFile(route.clientKeyFile)
    names.add(route.clusterName)
    endpoints.add(endpoint.href)
    bound.set(route.id, { id: route.id, clusterName: route.clusterName, namespace, expectedClusterUid, hosting, stableEvidenceId, environmentId, tenantId,
      endpoint, clientIdentity: route.clientIdentity, scopes, ingressPeers: route.ingressPeers, clientCa, clientCertificate, clientKey })
  }
  return { issuer, terminal: terminalSettings, chart, routes: bound }
}
