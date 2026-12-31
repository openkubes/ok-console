import { createHash, X509Certificate } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { CREDENTIAL_MAX_SECONDS } from '../accessAssignments/accessSetup.mjs'

const requiredKeys = ['routeId', 'clusterUid', 'apiServer', 'apiCa']
const oidcKeys = ['oidcIssuer', 'oidcClientId']
const optionalKeys = ['oidcIssuerCa', 'oidcIssuerSystemTrust', 'nativeIssuer']
const invalid = () => new Error('Invalid kubeconfig access profiles configuration.')

function parseProfiles(text) {
  const document = JSON.parse(text)
  // JSON.parse keeps the last value of a duplicate member. Check the original keys,
  // including escaped spellings, after the parser has established valid JSON syntax.
  const stack = []
  for (const [token, key] of text.matchAll(/("(?:[^"\\]|\\[\s\S])*")\s*:|"(?:[^"\\]|\\[\s\S])*"|[{}]/g)) {
    if (token === '{') stack.push(new Set())
    if (token === '}') stack.pop()
    if (key !== undefined) {
      const name = JSON.parse(key)
      if (stack.at(-1).has(name)) throw invalid()
      stack.at(-1).add(name)
    }
  }
  return document
}

const hasControls = value => [...value].some(char => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127)

const https = (value) => {
  if (typeof value !== 'string' || !/^https:\/\/[^/?#@\\\s]+(?:\/[^?#\\\s]*)?$/.test(value) ||
      hasControls(value) || !URL.canParse(value)) throw invalid()
  // Preserve the provisioned issuer spelling for OIDC discovery and issuer matching.
  return value
}

const ca = (value) => {
  if (typeof value !== 'string' || value.length > 64 * 1024) throw invalid()
  const certs = value.trim().split(/(?<=-----END CERTIFICATE-----)\s+(?=-----BEGIN CERTIFICATE-----)/)
  for (const cert of certs) {
    const encoded = /^-----BEGIN CERTIFICATE-----\r?\n((?:[A-Za-z0-9+/=]+\r?\n)+)-----END CERTIFICATE-----$/.exec(cert)?.[1]
    if (!encoded) throw invalid()
    const base64 = encoded.replace(/\r?\n/g, '')
    const der = Buffer.from(base64, 'base64')
    const parsed = new X509Certificate(der)
    if (der.toString('base64') !== base64 || !parsed.raw.equals(der) || !parsed.ca) throw invalid()
  }
  return Buffer.from(value).toString('base64')
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const DNS_LABEL = /^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?$/
export const API_AUDIENCE = 'https://kubernetes.default.svc.cluster.local'
// OK-275 (ADR-052 §16.9): one audience per cluster, the API server's own (k3s, managed services and custom issuers use
// others). Printable, no whitespace or commas, at most 255 characters; the default stays the in-cluster API audience.
export const validAudience = value => typeof value === 'string' && /^[\x21-\x2b\x2d-\x7e]{1,255}$/.test(value)
const exactKeys = (value, required, optional = []) => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw invalid()
  const keys = Object.keys(value)
  if (required.some(key => !keys.includes(key)) || keys.some(key => !required.includes(key) && !optional.includes(key))) throw invalid()
  return value
}
const uuid = value => { if (typeof value !== 'string' || !UUID.test(value)) throw invalid(); return value }
const label = value => { if (typeof value !== 'string' || !DNS_LABEL.test(value)) throw invalid(); return value }
const serviceAccount = value => {
  exactKeys(value, ['name', 'uid'])
  return Object.freeze({ name: label(value.name), uid: uuid(value.uid) })
}
// File-mapped (GitOps) Developer ServiceAccounts are named ok-dev-<name>, so the cluster's issuer guard lets the Console
// mint for them and the developer-workloads guard applies to them, exactly as to Console-assigned identities. The
// Console-assigned shape (ok-dev-<12 hex>) is reserved for the Console writer.
const FILE_MAPPED_SA = /^ok-dev-[a-z0-9]([-a-z0-9]*[a-z0-9])?$/
const CONSOLE_ASSIGNED_SA = /^ok-dev-[a-f0-9]{12}$/
const fileMappedServiceAccount = value => {
  const parsed = serviceAccount(value)
  if (!FILE_MAPPED_SA.test(parsed.name) || CONSOLE_ASSIGNED_SA.test(parsed.name)) throw invalid()
  return parsed
}

const absolute = value => { if (typeof value !== 'string' || !value.startsWith('/') || hasControls(value)) throw invalid(); return value }

// ADR-046 amendment (GitOps optional, I2a): the optional bounded writer of this native cluster. A separate ServiceAccount
// in openkubes-system with its own protected seed (renewed like the issuer's), never the issuer's or a Developer's.
// ADR-046 amendment (final access model): the writer may bind the presets in any namespace that is not protected (the
// central list; the access-setup admission guard enforces it on the cluster). The former `namespaces` allow list is
// still accepted for compatibility and no longer narrows anything.
function writer(value, issuer, issuerSeed, accounts) {
  exactKeys(value, ['serviceAccount', 'seedFile'], ['namespaces'])
  const identity = serviceAccount(value.serviceAccount)
  const seedFile = absolute(value.seedFile)
  if (identity.name === issuer.name || identity.uid === issuer.uid || seedFile === issuerSeed ||
    accounts.some(account => account.serviceAccount.uid === identity.uid)) throw invalid()
  if (value.namespaces !== undefined) {
    if (!Array.isArray(value.namespaces) || value.namespaces.length > 50) throw invalid()
    const namespaces = value.namespaces.map(label)
    if (new Set(namespaces).size !== namespaces.length) throw invalid()
  }
  return Object.freeze({ serviceAccount: identity, seedFile })
}

// ADR-046 amendment (final access model), decision 2: the cluster owner enabled full administration for the tenant's
// Super Admins in access setup (cluster-admin bound to openkubes-access/ok-super-admin, with the owner's credential).
// Its presence here is the explicit record of that switch; without it no Super Admin mapping exists.
export const SUPER_ADMIN_SERVICE_ACCOUNT = 'ok-super-admin'
function superAdmin(value, taken) {
  exactKeys(value, ['serviceAccount'])
  const identity = serviceAccount(value.serviceAccount)
  if (identity.name !== SUPER_ADMIN_SERVICE_ACCOUNT || taken.includes(identity.uid)) throw invalid()
  return Object.freeze({ serviceAccount: identity })
}

// ADR-046 amendment (two-role access): an optional, owner-controlled native issuer for this cluster. The profile is the
// explicit enablement and the account mapping record; a ServiceAccount name or a successful TokenRequest is never one.
// A Local profile (the Local Cluster, bound to the primary source's UID pin instead of an enrollment) has no
// enrollmentId and names its catalogue cluster explicitly.
function nativeIssuer(value, route) {
  const local = route?.local === true
  exactKeys(value, ['enabled', 'serviceAccount', 'seedFile', 'accounts', ...(local ? ['clusterName'] : ['enrollmentId'])],
    ['audience', 'lifetimeSeconds', 'writer', 'superAdmin', ...(local ? [] : ['clusterName'])])
  if (typeof value.enabled !== 'boolean') throw invalid()
  if (typeof value.seedFile !== 'string' || !value.seedFile.startsWith('/') || hasControls(value.seedFile)) throw invalid()
  const audience = value.audience ?? API_AUDIENCE
  if (!validAudience(audience)) throw invalid()
  // One Native Access kubeconfig lifetime policy (Super Admin and Developer alike): 10 min–1 h, default 1 h.
  const lifetimeSeconds = value.lifetimeSeconds ?? CREDENTIAL_MAX_SECONDS
  if (!Number.isInteger(lifetimeSeconds) || lifetimeSeconds < 600 || lifetimeSeconds > CREDENTIAL_MAX_SECONDS) throw invalid()
  // The native issuer serves the pinned route's catalogue cluster only: the Pull route's, or the Outbound cluster name.
  const clusterName = route?.clusterName
  if (typeof clusterName !== 'string' || !DNS_LABEL.test(clusterName) ||
    (value.clusterName !== undefined && value.clusterName !== clusterName)) throw invalid()
  if (!Array.isArray(value.accounts) || value.accounts.length > 1000) throw invalid()
  const subjects = new Set()
  const accounts = value.accounts.map(entry => {
    exactKeys(entry, ['providerId', 'subjectId', 'serviceAccount'], ['namespace'])
    if (typeof entry.providerId !== 'string' || !entry.providerId || hasControls(entry.providerId)) throw invalid()
    if (typeof entry.subjectId !== 'string' || !entry.subjectId || entry.subjectId.length > 255 || hasControls(entry.subjectId)) throw invalid()
    const key = JSON.stringify([entry.providerId, entry.subjectId])
    if (subjects.has(key)) throw invalid()
    subjects.add(key)
    return Object.freeze({ providerId: entry.providerId, subjectId: entry.subjectId, serviceAccount: fileMappedServiceAccount(entry.serviceAccount),
      ...(entry.namespace === undefined ? {} : { namespace: label(entry.namespace) }) })
  })
  if (new Set(accounts.map(item => item.serviceAccount.uid)).size !== accounts.length) throw invalid()
  const issuer = serviceAccount(value.serviceAccount)
  const parsedWriter = value.writer === undefined ? undefined : writer(value.writer, issuer, value.seedFile, accounts)
  if (accounts.some(account => account.serviceAccount.name === SUPER_ADMIN_SERVICE_ACCOUNT)) throw invalid()
  return { enabled: value.enabled, ...(local ? {} : { enrollmentId: uuid(value.enrollmentId) }), serviceAccount: issuer,
    seedFile: value.seedFile, audience, lifetimeSeconds, clusterName, clusterId: `cluster-${clusterName}`, accounts: Object.freeze(accounts),
    ...(parsedWriter ? { writer: parsedWriter } : {}),
    ...(value.superAdmin === undefined ? {} : { superAdmin: superAdmin(value.superAdmin,
      [issuer.uid, ...accounts.map(account => account.serviceAccount.uid), ...(parsedWriter ? [parsedWriter.serviceAccount.uid] : [])]) }) }
}

// `outbound` ({ environmentId, tenantId }, only where Outbound registration is configured) lets a native-only profile
// name an Outbound cluster instead of a Pull route. Its routeId is then the Outbound cluster name
// (COALESCE(outbound_cluster_name, route_id)); the runtime binds it to exactly one active enrollment with this cluster UID
// in that environment and tenant and verifies the UID and peer pin against the row before every issuance.
//
// `local` ({ clusterUid, environmentId, tenantId }, only where the primary source is the UID-pinned bundled observer) lets
// one native-only profile `{"local": true, clusterUid, apiServer, apiCa, nativeIssuer}` serve the Local Cluster: the
// cluster the Console runs on, which has no enrollment. Its clusterUid must equal the primary pin; its environment and
// tenant are the Console's own. The UID is unique across all profiles, so the Local Cluster is never also served as a
// registered cluster.
export async function loadKubeconfigProfiles(file, routes, fileReader = readFile, { outbound, local } = {}) {
  if (file === undefined) return new Map()
  return parseProfileDocument(await readProfileDocument(file, fileReader), routes, { outbound, local })
}

/** The profile file's document (duplicate keys refused), or [] without a file. */
export async function readProfileDocument(file, fileReader = readFile) {
  if (file === undefined) return []
  try {
    if (typeof file !== 'string' || !file.startsWith('/')) throw invalid()
    const bytes = await fileReader(file)
    if (bytes.length > 2 * 1024 * 1024) throw invalid()
    const document = parseProfiles(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
    if (!Array.isArray(document)) throw invalid()
    return document
  } catch {
    throw invalid()
  }
}

// UAM-3a (ADR-052 §16.3): Console-managed profiles are built in the file format and validated by exactly the same
// rules. Their seed paths name no mounted file (custody holds their tokens) and are derived from the cluster, so the
// generation, and with it the custody binding, is the same on every rebuild.
export const MANAGED_SEED_ROOT = '/openkubes-console-managed'
export const managedSeedFile = (clusterId, role) => `${MANAGED_SEED_ROOT}/${clusterId}/${role}`

/**
 * Validates a profile document (an array of entries) and returns the profiles by route ID (or `local:<name>`). File
 * profiles and Console-managed profiles share it, so one credential source per cluster (UID and cluster ID unique
 * across both) is enforced in one place. `managed` names the route IDs of Console-managed entries.
 */
export function parseProfileDocument(document, routes, { outbound, local, managed = new Set() } = {}) {
  const profiles = new Map()
  try {
    if (!Array.isArray(document)) throw invalid()
    const pullNames = new Set([...routes.values()].map(item => item.clusterName))
    for (const entry of document) {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) throw invalid()
      if (Object.hasOwn(entry, 'local')) {
        exactKeys(entry, ['local', 'clusterUid', 'apiServer', 'apiCa', 'nativeIssuer'])
        if (entry.local !== true || !local || !UUID.test(local.clusterUid ?? '') || uuid(entry.clusterUid) !== local.clusterUid) throw invalid()
        const clusterName = label(entry.nativeIssuer?.clusterName)
        const key = `local:${clusterName}`
        if (pullNames.has(clusterName) || [...profiles.keys()].some(name => name.startsWith('local:'))) throw invalid()
        const route = { clusterName, expectedClusterUid: entry.clusterUid, environmentId: local.environmentId, tenantId: local.tenantId, local: true }
        const base = { clusterUid: entry.clusterUid, apiServer: https(entry.apiServer), apiCa: ca(entry.apiCa) }
        const parsed = nativeIssuer(entry.nativeIssuer, route)
        const generation = createHash('sha256').update(JSON.stringify([key, base, parsed])).digest('hex')
        profiles.set(key, Object.freeze({ ...base, nativeIssuer: Object.freeze({ ...parsed, routeId: null, generation,
          environmentId: local.environmentId, tenantId: local.tenantId, local: true, ...(managed.has(key) ? { source: 'Console' } : {}) }) }))
        continue
      }
      if (requiredKeys.some(key => !Object.hasOwn(entry, key)) ||
        Object.keys(entry).some(key => !requiredKeys.includes(key) && !oidcKeys.includes(key) && !optionalKeys.includes(key))) throw invalid()
      const { routeId, clusterUid, oidcClientId } = entry
      const native = Object.hasOwn(entry, 'nativeIssuer')
      const oidc = oidcKeys.some(key => Object.hasOwn(entry, key))
      // A profile serves the OIDC kubeconfig, a native issuer, or both. OIDC profiles keep every existing check.
      if (!oidc && !native) throw invalid()
      if (oidc && oidcKeys.some(key => !Object.hasOwn(entry, key))) throw invalid()
      if (typeof routeId !== 'string' || !routeId || hasControls(routeId)) throw invalid()
      // Only the parsed, UID-pinned Pull declarations can confer OIDC access. Native access also accepts an Outbound
      // cluster name (not a Pull route or a Pull route's cluster name), whose UID pin is verified against its enrollment.
      let route = routes.get(routeId)
      if (!route && native && !oidc && outbound && DNS_LABEL.test(routeId) && !pullNames.has(routeId)) {
        route = { clusterName: routeId, expectedClusterUid: uuid(clusterUid), environmentId: outbound.environmentId,
          tenantId: outbound.tenantId, outbound: true }
      }
      if (!route?.expectedClusterUid || route.expectedClusterUid !== clusterUid) throw invalid()
      if (profiles.has(routeId)) throw invalid()
      const base = { clusterUid, apiServer: https(entry.apiServer), apiCa: ca(entry.apiCa) }
      let oidcProfile = {}
      if (oidc) {
        if (typeof oidcClientId !== 'string' || !oidcClientId.trim() || hasControls(oidcClientId)) throw invalid()
        const issuerCa = Object.hasOwn(entry, 'oidcIssuerCa')
        const systemTrust = Object.hasOwn(entry, 'oidcIssuerSystemTrust')
        if (issuerCa === systemTrust || (systemTrust && entry.oidcIssuerSystemTrust !== true)) throw invalid()
        oidcProfile = { oidcClientId, oidcIssuer: https(entry.oidcIssuer), ...(issuerCa ? { oidcIssuerCa: ca(entry.oidcIssuerCa) } : {}) }
      } else if (Object.hasOwn(entry, 'oidcIssuerCa') || Object.hasOwn(entry, 'oidcIssuerSystemTrust')) throw invalid()
      let nativeProfile = {}
      if (native) {
        const parsed = nativeIssuer(entry.nativeIssuer, route)
        // The generation pins this exact owner-approved native configuration: target, issuer identity and mappings.
        const generation = createHash('sha256').update(JSON.stringify([routeId, base, parsed])).digest('hex')
        nativeProfile = { nativeIssuer: Object.freeze({ ...parsed, routeId, generation, environmentId: route?.environmentId, tenantId: route?.tenantId,
          ...(route.outbound ? { outbound: true } : {}), ...(managed.has(routeId) ? { source: 'Console' } : {}) }) }
      }
      profiles.set(routeId, Object.freeze({ ...base, ...oidcProfile, ...nativeProfile }))
    }
    if (new Set([...profiles.values()].map(profile => profile.clusterUid)).size !== profiles.size) throw invalid()
    const nativeIds = [...profiles.values()].filter(profile => profile.nativeIssuer).map(profile => profile.nativeIssuer.clusterId)
    if (new Set(nativeIds).size !== nativeIds.length) throw invalid()
    return profiles
  } catch {
    throw invalid()
  }
}
