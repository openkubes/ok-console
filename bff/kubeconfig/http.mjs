import { createHmac } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { createObservedStateMtlsFetch } from '../adapters/mtlsFetch.mjs'
import { DEFAULT_STALE_AFTER_MS, OpenKubesObservedStateAdapter } from '../adapters/openKubesObservedState.mjs'
import { authorizedSnapshot } from '../authorizedSnapshot.mjs'
import { ConsoleBffError } from '../contract.mjs'
import { sessionEnded } from '../security/authorization.mjs'
import { boundedCorrelation } from '../diagnostics.mjs'
import { hasManagedLifecycle, LABEL } from '../enrollment/settings.mjs'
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
  fetchImpl: createObservedStateMtlsFetch({
    ca: row.server_certificate, certificate: route.clientCertificate, privateKey: route.clientKey,
  }),
})

const owns = (item, route) => item.ownership?.environmentId === route.environmentId &&
  item.ownership?.tenantId === route.tenantId

const sameRoute = (row, route) => row.route_id === route.id && row.environment_id === route.environmentId &&
  row.tenant_id === route.tenantId

const active = (row) => Boolean(row.activated_at) && row.revoked_at === null &&
  typeof row.intent_id === 'string' && row.intent_id.length > 0

const validIdentity = (identity) => typeof identity?.id === 'string' && identity.id.length > 0 &&
  ['OIDC', 'Local', 'Bootstrap', 'BreakGlass'].includes(identity.identitySource)

export function createKubeconfigService({ profiles, routes, store, pepper, createSource = sourceFor, primaryEndpoint, primaryClusterUid }) {
  if (!Buffer.isBuffer(pepper) || pepper.length !== 32) throw new Error('Kubeconfig auditing requires a configured pepper.')
  const clusterRoutes = new Map([...routes.values()].map(route => [`cluster-${route.clusterName}`, route]))
  return {
    async prepare({ operation, clusterId, authorization, source, now, reauthorize }) {
      const route = clusterRoutes.get(clusterId)
      requireAccess(route, 'UNKNOWN_CLUSTER')
      const { identity, scope } = authorization
      requireAccess(validIdentity(identity), 'INVALID_IDENTITY')
      requireAccess(scope?.environmentId === route.environmentId && Array.isArray(scope.tenantIds) &&
        scope.tenantIds.includes(route.tenantId), 'OUTSIDE_SCOPE')

      const readRow = async (reason) => {
        const rows = (await store.eligible(scope)).filter(row => sameRoute(row, route) && row.connection_method === 'Pull')
        requireAccess(rows.length === 1, reason)
        return rows[0]
      }
      const row = await readRow('INACTIVE_ENROLLMENT')
      requireAccess(active(row), 'INACTIVE_ENROLLMENT')
      const profile = profiles.get(route.id)
      // ADR-046 two-role access: the native issuer reuses this exact target, freshness and reauthorization fence, pinned
      // to its own enrollment. A native-only profile offers no OIDC kubeconfig.
      if (operation === 'native') {
        requireAccess(profile?.nativeIssuer?.enabled && profile.nativeIssuer.clusterId === clusterId &&
          profile.nativeIssuer.enrollmentId === row.intent_id, 'NO_PROFILE')
      } else requireAccess(profile?.oidcIssuer, 'NO_PROFILE')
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
      // The native issuer re-reads this exact enrollment under lock inside its issuance transaction.
      return { body, filename: `${route.clusterName}.kubeconfig`, ...(operation === 'native' ? { enrollment: current } : {}) }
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
        clusterId: clusterRoutes.has(clusterId) ? clusterId : 'invalid',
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
