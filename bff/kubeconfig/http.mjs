import { createHmac, X509Certificate } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { createEnrolledRouteFetch } from '../enrollment/clientTls.mjs'
import { DEFAULT_STALE_AFTER_MS, OpenKubesObservedStateAdapter } from '../adapters/openKubesObservedState.mjs'
import { authorizedSnapshot } from '../authorizedSnapshot.mjs'
import { ConsoleBffError } from '../contract.mjs'
import { sessionEnded } from '../security/authorization.mjs'
import { boundedCorrelation } from '../diagnostics.mjs'
import { hasManagedLifecycle, LABEL } from '../enrollment/settings.mjs'
import { liveCertificate, outboundSource } from '../enrollment/outbound.mjs'
import { retiredCatalogueIds, resolveCatalogueConnection } from '../enrollment/project.mjs'
import { readHostingObservation } from '../ok162Pilot.mjs'
import { generateKubeconfig } from './generate.mjs'

const prefix = '/api/console/v0/clusters/'
const operationSegment = /(?:^|[/\\])(kubeconfig(?:-availability)?)(?:[/\\;]|$)/i
const targetPattern = /^\/api\/console\/v0\/clusters\/(cluster-([a-z0-9-]{1,63}))\/(kubeconfig(?:-availability)?)$/

// Match the raw target before WHATWG URL parsing removes dot segments or converts backslashes.
export function classifyKubeconfigTarget(target = '') {
  const [rawPath] = target.split(/[?#]/, 1)
  const decoded = rawPath.replace(/%(?:25)*([a-f0-9]{2})/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16)))
  const operation = operationSegment.exec(rawPath)?.[1] ?? operationSegment.exec(decoded)?.[1]
  if (!operation || !/(?:^|[/\\])clusters(?:[/\\]|$)/i.test(decoded)) return null
  const match = targetPattern.exec(rawPath)
  return {
    operation: operation.toLowerCase(),
    clusterId: target.startsWith(prefix) && match && LABEL.test(match[2]) && !target.includes('#') ? match[1] : null,
    hasQuery: target.includes('?'),
  }
}

export class KubeconfigDenied extends ConsoleBffError {
  constructor(reason) {
    super(404, 'NOT_FOUND', 'The requested cluster projection was not found.')
    this.reason = reason
  }
}

const authorizationDenialReasons = new Set([
  'CROSS_ENVIRONMENT', 'CROSS_TENANT', 'PERMISSION_DENIED', 'ASSURANCE_INSUFFICIENT', 'INVALID_CONTEXT',
])

export class KubeconfigAuthorizationDenied extends ConsoleBffError {
  constructor(reason) {
    if (sessionEnded(reason)) super(401, 'UNAUTHENTICATED', 'A valid Console session is required.')
    else super(403, 'FORBIDDEN', 'This identity cannot read the requested Console projection.')
    this.reason = authorizationDenialReasons.has(reason) ? reason : 'AUTHORIZATION_DENIED'
  }
}

const requireAccess = (condition, reason) => {
  if (!condition) throw new KubeconfigDenied(reason)
}

const sourceFor = (route, row, now) => new OpenKubesObservedStateAdapter({
  url: route.endpoint, expectedClusterUid: row.cluster_uid, timeoutMs: 1800, now,
  fetchImpl: createEnrolledRouteFetch(route, row),
})

const owns = (item, route) => item.ownership?.environmentId === route.environmentId &&
  item.ownership?.tenantId === route.tenantId

const sameRoute = (row, route) => row.route_id === route.id && row.environment_id === route.environmentId &&
  row.tenant_id === route.tenantId

const active = (row) => Boolean(row.activated_at) && row.revoked_at === null &&
  typeof row.intent_id === 'string' && row.intent_id.length > 0

const validIdentity = (identity) => typeof identity?.id === 'string' && identity.id.length > 0 &&
  ['OIDC', 'Local', 'Bootstrap', 'BreakGlass'].includes(identity.identitySource)

// The Outbound analogue of the Pull server certificate pin: the connector's live client certificate, whose SHA-256
// fingerprint the Outbound receiver authenticates every observation against.
const outboundPinned = (row) => {
  if (typeof row.peer_fingerprint !== 'string' || !row.peer_fingerprint || typeof row.server_certificate !== 'string') return false
  try {
    const peer = new X509Certificate(row.server_certificate)
    return liveCertificate(peer) && peer.fingerprint256 === row.peer_fingerprint
  } catch { return false }
}
const nameOf = (row, routes) => row.connection_method === 'Outbound' ? row.outbound_cluster_name ?? row.route_id : routes.get(row.route_id)?.clusterName

export function createKubeconfigService({ profiles, routes, store, pepper, createSource = sourceFor, primaryEndpoint, primaryClusterUid,
  outbound, createOutboundSource = outboundSource }) {
  if (!Buffer.isBuffer(pepper) || pepper.length !== 32) throw new Error('Kubeconfig auditing requires a configured pepper.')
  const clusterRoutes = new Map([...routes.values()].map(route => [`cluster-${route.clusterName}`, route]))
  // UAM-3a: the profile set may change at runtime (Console-managed onboarding); every use reads the current one.
  const currentProfiles = typeof profiles === 'function' ? profiles : () => profiles
  const nativeProfilesOf = () => new Map([...currentProfiles().values()].filter(profile => profile.nativeIssuer)
    .map(profile => [profile.nativeIssuer.clusterId, profile]))

  // ADR-046 two-role access: the native issuer's target, freshness and reauthorization fence. The operator-declared
  // profile binds to exactly one active enrollment of its cluster UID in its environment and tenant, Pull or Outbound,
  // pinned to the profile's enrollment ID and to the row's pin (Pull: the enrolled server certificate; Outbound: the
  // connector's peer fingerprint). Two live enrollments for one UID, a renamed cluster, another tenant or environment, a
  // revoked, replaced or re-pinned row, or an unverified observation refuse issuance.
  async function prepareNative({ clusterId, authorization, source, now, reauthorize }) {
    const profile = nativeProfilesOf().get(clusterId)
    const native = profile?.nativeIssuer
    requireAccess(native?.enabled, 'NO_PROFILE')
    const { identity, scope } = authorization
    requireAccess(validIdentity(identity), 'INVALID_IDENTITY')
    const environmentId = native.environmentId
    const tenantId = native.tenantId
    requireAccess(typeof environmentId === 'string' && typeof tenantId === 'string' && scope?.environmentId === environmentId &&
      Array.isArray(scope.tenantIds) && scope.tenantIds.includes(tenantId), 'OUTSIDE_SCOPE')
    if (native.local) return prepareLocal({ profile, native, clusterId, authorization, source, now, reauthorize })

    const readRow = async (reason) => {
      const rows = (await store.eligible(scope)).filter(row => row.cluster_uid === profile.clusterUid &&
        row.environment_id === environmentId && row.tenant_id === tenantId)
      requireAccess(rows.length === 1, reason)
      return rows[0]
    }
    const row = await readRow('INACTIVE_ENROLLMENT')
    requireAccess(active(row) && row.intent_id === native.enrollmentId, 'INACTIVE_ENROLLMENT')
    requireAccess(nameOf(row, routes) === native.clusterName, 'ENROLLMENT_NAME_MISMATCH')
    const pushes = row.connection_method === 'Outbound'
    let route
    let reference
    let evidenceId
    let raw
    if (pushes) {
      // Outbound: the cluster name is COALESCE(outbound_cluster_name, route_id); the connector's peer certificate is the pin.
      requireAccess(outbound && outboundPinned(row), 'ENROLLMENT_PIN_MISMATCH')
      requireAccess(primaryClusterUid !== row.cluster_uid, 'PRIMARY_OBSERVATION')
      raw = await source.readSnapshot()
      authorizedSnapshot(raw, scope)
      const retired = await store.revokedPullRoutes?.(scope) ?? []
      const hidden = retiredCatalogueIds(raw, scope, retired, routes, primaryEndpoint, primaryClusterUid)
      const resolved = resolveCatalogueConnection({ primary: raw, hidden, routes, outbound, row, primaryEndpoint, primaryClusterUid })
      requireAccess(resolved?.clusterId === clusterId && !raw.clusters.some(item => item.name === native.clusterName && item.id !== clusterId),
        'CATALOGUE_OWNER_MISMATCH')
      ;({ route, reference, evidenceId } = resolved)
    } else {
      // Pull: the profile's own UID-pinned settings route, exactly as the OIDC kubeconfig.
      route = routes.get(row.route_id)
      requireAccess(row.connection_method === 'Pull' && route && !native.outbound && row.route_id === native.routeId && sameRoute(row, route) &&
        `cluster-${route.clusterName}` === clusterId && route.expectedClusterUid === profile.clusterUid, 'ENROLLMENT_UID_MISMATCH')
      requireAccess(!(primaryClusterUid === row.cluster_uid && primaryEndpoint === route.endpoint.href), 'PRIMARY_OBSERVATION')
      raw = await source.readSnapshot()
      const primary = authorizedSnapshot(raw, scope)
      const previous = primary.clusters.find(item => item.id === clusterId)
      evidenceId = `ev-${route.clusterName}-hosting-state`
      const stable = route.stableEvidenceId
      requireAccess(!previous || (owns(previous, route) && previous.name === route.clusterName &&
        (!stable || previous.evidenceId === stable)), 'CATALOGUE_OWNER_MISMATCH')
      const pinned = stable && primary.evidence.some(item => item.id === stable && item.clusterId === clusterId &&
        item.type === 'Observation' && item.classification !== 'Immutable')
      reference = hasManagedLifecycle(previous) && !pinned ? evidenceId : previous?.evidenceId ?? stable ?? evidenceId
      requireAccess(!primary.evidence.some(item => item.id === reference && (item.clusterId !== clusterId ||
        !owns(item, route) || item.type !== 'Observation' || item.classification === 'Immutable')), 'CATALOGUE_EVIDENCE_MISMATCH')
      raw = primary
    }
    requireAccess(row.cluster_uid === profile.clusterUid, 'ENROLLMENT_UID_MISMATCH')

    const observed = await readHostingObservation(pushes ? createOutboundSource(row, now().getTime()) : createSource(route, row, now), raw,
      { evidenceId: reference }, false, { clusterId, clusterName: route.clusterName, environment: environmentId, tenant: tenantId, evidenceId,
        profile: 'Kubernetes observation' })
    const fresh = () => observed?.freshness === 'Current' && observed.evidence.type === 'Observation' &&
      observed.evidence.classification === 'Current' && [observed.observedAt, observed.evidence.observedAt,
        ...(pushes ? [row.outbound_observed_at] : [])].every(at => now().getTime() - Date.parse(at) <= DEFAULT_STALE_AFTER_MS)
    requireAccess(fresh(), 'OBSERVATION_UNVERIFIED')

    const current = await readRow('ENROLLMENT_CHANGED')
    requireAccess(active(current) && current.intent_id === row.intent_id && current.route_id === row.route_id &&
      current.connection_method === row.connection_method && current.cluster_uid === profile.clusterUid &&
      current.server_certificate === row.server_certificate && (current.peer_fingerprint ?? null) === (row.peer_fingerprint ?? null) &&
      (!pushes || outboundPinned(current)), 'ENROLLMENT_CHANGED')
    let confirmed
    try { confirmed = await reauthorize() }
    catch { throw new KubeconfigAuthorizationDenied() }
    if (confirmed?.allowed !== true) throw new KubeconfigAuthorizationDenied(confirmed?.reason)
    if (typeof authorization.sessionId !== 'string' || !authorization.sessionId ||
      confirmed.sessionId !== authorization.sessionId || !isDeepStrictEqual(confirmed.identity, identity) ||
      !isDeepStrictEqual(confirmed.scope, scope)) throw new KubeconfigAuthorizationDenied()
    requireAccess(fresh(), 'OBSERVATION_UNVERIFIED')
    // The native issuer re-locks this exact enrollment with its pin inside its issuance transaction (023).
    return { body: null, filename: `${native.clusterName}.kubeconfig`, enrollment: current }
  }

  // The Local Cluster: the cluster the Console runs on, observed by the bundled observer and never enrolled. Its binding is
  // the primary source's kube-system UID pin, which the adapter verifies on every read over the chart's mutual TLS
  // (an observer of another cluster fails the read). The profile was accepted only with clusterUid equal to that pin,
  // and the pin is installation configuration: it changes only with a restart, so there is no row to lock. Issuance
  // still needs exactly one catalogue entry of this cluster in the Console's scope, a current observation before and
  // after session reauthorization, and the unchanged session, account and MFA checks of every native issuance.
  async function prepareLocal({ profile, native, clusterId, authorization, source, now, reauthorize }) {
    const { identity, scope } = authorization
    requireAccess(typeof primaryClusterUid === 'string' && primaryClusterUid === profile.clusterUid, 'LOCAL_UID_MISMATCH')
    const raw = await source.readSnapshot()
    const primary = authorizedSnapshot(raw, scope)
    const owner = { environmentId: native.environmentId, tenantId: native.tenantId }
    const hosts = primary.clusters.filter(item => item.id === clusterId || item.name === native.clusterName)
    requireAccess(hosts.length === 1 && hosts[0].id === clusterId && hosts[0].name === native.clusterName && owns(hosts[0], owner),
      'CATALOGUE_OWNER_MISMATCH')
    const fresh = () => raw.sourceHealth?.freshness === 'Current' && typeof raw.observedAt === 'string' &&
      now().getTime() - Date.parse(raw.observedAt) <= DEFAULT_STALE_AFTER_MS
    requireAccess(fresh(), 'OBSERVATION_UNVERIFIED')
    let confirmed
    try { confirmed = await reauthorize() }
    catch { throw new KubeconfigAuthorizationDenied() }
    if (confirmed?.allowed !== true) throw new KubeconfigAuthorizationDenied(confirmed?.reason)
    if (typeof authorization.sessionId !== 'string' || !authorization.sessionId ||
      confirmed.sessionId !== authorization.sessionId || !isDeepStrictEqual(confirmed.identity, identity) ||
      !isDeepStrictEqual(confirmed.scope, scope)) throw new KubeconfigAuthorizationDenied()
    requireAccess(fresh(), 'OBSERVATION_UNVERIFIED')
    return { body: null, filename: `${native.clusterName}.kubeconfig`, binding: Object.freeze({ kind: 'Local', clusterUid: profile.clusterUid }) }
  }

  return {
    async prepare({ operation, clusterId, authorization, source, now, reauthorize }) {
      if (operation === 'native') return prepareNative({ clusterId, authorization, source, now, reauthorize })
      const route = clusterRoutes.get(clusterId)
      requireAccess(route, 'UNKNOWN_CLUSTER')
      const { identity, scope } = authorization
      requireAccess(validIdentity(identity), 'INVALID_IDENTITY')
      requireAccess(scope?.environmentId === route.environmentId && Array.isArray(scope.tenantIds) &&
        scope.tenantIds.includes(route.tenantId), 'OUTSIDE_SCOPE')

      // The OIDC kubeconfig stays Pull-only: its profile is a UID-pinned Pull route declaration.
      const readRow = async (reason) => {
        const rows = (await store.eligible(scope)).filter(row => sameRoute(row, route) && row.connection_method === 'Pull')
        requireAccess(rows.length === 1, reason)
        return rows[0]
      }
      const row = await readRow('INACTIVE_ENROLLMENT')
      requireAccess(active(row), 'INACTIVE_ENROLLMENT')
      const profile = currentProfiles().get(route.id)
      requireAccess(profile?.oidcIssuer, 'NO_PROFILE')
      requireAccess(row.cluster_uid === profile.clusterUid && profile.clusterUid === route.expectedClusterUid, 'ENROLLMENT_UID_MISMATCH')
      requireAccess(!(primaryClusterUid === row.cluster_uid && primaryEndpoint === route.endpoint.href), 'PRIMARY_OBSERVATION')

      const primary = authorizedSnapshot(await source.readSnapshot(), scope)
      const previous = primary.clusters.find(item => item.id === clusterId)
      const evidenceId = `ev-${route.clusterName}-hosting-state`
      const stable = route.stableEvidenceId
      requireAccess(!previous || (owns(previous, route) && previous.name === route.clusterName &&
        (!stable || previous.evidenceId === stable)), 'CATALOGUE_OWNER_MISMATCH')
      const pinned = stable && primary.evidence.some(item => item.id === stable && item.clusterId === clusterId &&
        item.type === 'Observation' && item.classification !== 'Immutable')
      const reference = hasManagedLifecycle(previous) && !pinned ? evidenceId : previous?.evidenceId ?? stable ?? evidenceId
      requireAccess(!primary.evidence.some(item => item.id === reference && (item.clusterId !== clusterId ||
        !owns(item, route) || item.type !== 'Observation' || item.classification === 'Immutable')), 'CATALOGUE_EVIDENCE_MISMATCH')

      const observed = await readHostingObservation(createSource(route, row, now), primary, { evidenceId: reference }, false, {
        clusterId, clusterName: route.clusterName, environment: route.environmentId, tenant: route.tenantId, evidenceId,
        profile: 'Kubernetes observation',
      })
      const fresh = () => observed?.freshness === 'Current' && observed.evidence.type === 'Observation' &&
        observed.evidence.classification === 'Current' && [observed.observedAt, observed.evidence.observedAt]
          .every(at => now().getTime() - Date.parse(at) <= DEFAULT_STALE_AFTER_MS)
      requireAccess(fresh(), 'OBSERVATION_UNVERIFIED')

      const body = operation === 'kubeconfig' ? generateKubeconfig(route.clusterName, profile) : null
      const current = await readRow('ENROLLMENT_CHANGED')
      requireAccess(active(current) && current.intent_id === row.intent_id &&
        current.cluster_uid === profile.clusterUid && current.server_certificate === row.server_certificate, 'ENROLLMENT_CHANGED')
      let confirmed
      try { confirmed = await reauthorize() }
      catch { throw new KubeconfigAuthorizationDenied() }
      if (confirmed?.allowed !== true) throw new KubeconfigAuthorizationDenied(confirmed?.reason)
      if (typeof authorization.sessionId !== 'string' || !authorization.sessionId ||
        confirmed.sessionId !== authorization.sessionId || !isDeepStrictEqual(confirmed.identity, identity) ||
        !isDeepStrictEqual(confirmed.scope, scope)) throw new KubeconfigAuthorizationDenied()
      requireAccess(fresh(), 'OBSERVATION_UNVERIFIED')
      return { body, filename: `${route.clusterName}.kubeconfig` }
    },
    audit({ operation, clusterId, identity, correlationId, outcome, reason, now }) {
      return {
        event: 'kubeconfig_access',
        timestamp: now().toISOString(),
        operation,
        ...(validIdentity(identity) ? {
          principal: createHmac('sha256', pepper)
            .update('ok-console:kubeconfig-audit:principal:v1\0')
            .update(JSON.stringify([identity.identitySource, identity.id])).digest('hex'),
        } : {}),
        clusterId: clusterRoutes.has(clusterId) || nativeProfilesOf().has(clusterId) ? clusterId : 'invalid',
        correlationId: boundedCorrelation(correlationId),
        outcome,
        reason,
      }
    },
  }
}

export function sendKubeconfig(response, { filename, body }, correlationId) {
  response.writeHead(200, {
    'Content-Type': 'application/yaml',
    'Content-Disposition': `attachment; filename="${filename}"`,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'X-Correlation-ID': correlationId,
  })
  response.end(body)
}
