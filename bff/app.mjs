import { createLifecycle, withLifecycle, boundedCorrelation, boundedMs, startErrorCode } from './diagnostics.mjs'
import { classifySourceFailure, contractFailure, sourceFailureLogLine } from './adapters/sourceFailure.mjs'
import { randomUUID } from 'node:crypto'
import {
  CONTRACT_VERSION,
  ConsoleBffError,
  errorResponse,
  findForbiddenFieldPaths,
  responseMeta,
  successResponse,
} from './contract.mjs'
import {
  clusterDetailProjection,
  clusterListProjection,
  evidenceProjection,
  METRIC_COVERAGE_HEADER,
  overviewProjection,
  sessionProjection,
} from './presentation.mjs'
import { handleSessionHttp } from './security/httpSession.mjs'
import { sessionEnded } from './security/authorization.mjs'
import { ObservedStateContractError, observedStateDiagnostics, REDACTED_TEXT } from './adapters/openKubesObservedState.mjs'

import { authorizedSnapshot } from './authorizedSnapshot.mjs'
import { handleInvestigationHttp, isInvestigationPath } from './investigations/http.mjs'
import { VM_INVENTORY_HEADER } from './virtualMachineInventory.mjs'
import { WORKLOAD_INVENTORY_HEADER } from './workloadInventory.mjs'
import { RESOURCE_INVENTORY_HEADER } from './resourceInventory.mjs'
import { classifyKubeconfigTarget, KubeconfigAuthorizationDenied, KubeconfigDenied, sendKubeconfig } from './kubeconfig/http.mjs'
import { PILOT_CLUSTER_ID, projectOk162Pilot } from './ok162Pilot.mjs'
import { ownEntries, restrictSnapshot, UNRESTRICTED_INVENTORY } from './security/assignments.mjs'

// UAM-1 (ADR-Platform-052): true when this request's permission comes only from Console access grants. Those grants are
// released through restrictSnapshot alone; any other route that checks only the permission must refuse them.
const grantedOnlyByConsoleAccess = (authorization, permission) =>
  Array.isArray(authorization?.consoleAccessOnly) && authorization.consoleAccessOnly.includes(permission)
import { visibilityBlock } from './clusterVisibility.mjs'

const ROUTE_PREFIX = '/api/console/v0'
const ROUTE_PATTERN_PREFIX = ROUTE_PREFIX.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
const DEFAULT_IDENTITY = {
  id: 'user-arash',
  displayName: 'Arash Kaffamanesh',
  identitySource: 'OIDC',
  assurance: 'Federated',
  permissions: ['platform.read', 'clusters.read', 'evidence.read', 'inventory.all'],
}

const permissionFor = (pathname) => {
  if (pathname === `${ROUTE_PREFIX}/operations/create-cluster/dry-run`) return 'clusters.read'
  if (pathname.includes('/evidence/')) return 'evidence.read'
  if (pathname.includes('/clusters')) return 'clusters.read'
  return 'platform.read'
}

const readJsonBody = async (request, maxBytes = 256 * 1024) => {
  let size = 0
  const chunks = []
  for await (const chunk of request) {
    size += chunk.length
    if (size > maxBytes) throw new ConsoleBffError(413, 'VALIDATION_FAILED', 'The dry-run request is too large.')
    chunks.push(chunk)
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch {
    throw new ConsoleBffError(400, 'VALIDATION_FAILED', 'The dry-run request must be valid JSON.')
  }
}

export const prototypeAuthorizer = async ({ permission }) => ({
  allowed: DEFAULT_IDENTITY.permissions.includes(permission),
  identity: DEFAULT_IDENTITY,
  scope: { environmentId: 'community-preview', tenantIds: ['platform'] },
})

const sendJson = (response, status, payload, correlationId) => {
  const forbidden = findForbiddenFieldPaths(payload)
  if (forbidden.length) {
    const safePayload = errorResponse(
      'INTERNAL_ERROR',
      'The Console BFF blocked an unsafe presentation response.',
      false,
      correlationId,
    )
    response.writeHead(500, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'X-Correlation-ID': correlationId,
    })
    response.end(JSON.stringify(safePayload))
    return
  }

  response.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'X-Correlation-ID': correlationId,
  })
  response.end(JSON.stringify(payload))
}

const failureResponse = (failure) => {
  switch (failure) {
    case 'forbidden':
      throw new ConsoleBffError(403, 'FORBIDDEN', 'This identity cannot read the requested Console projection.')
    case 'unavailable':
      throw new ConsoleBffError(503, 'SOURCE_UNAVAILABLE', 'Cluster observations are temporarily unavailable.', true, { retryAfterSeconds: 15 })
    case 'incompatible':
      throw new ConsoleBffError(502, 'CONTRACT_INCOMPATIBLE', 'The observed platform response is not compatible with this Console contract.')
    case 'stale':
    case 'degraded':
    case null:
      return
    default:
      throw new ConsoleBffError(400, 'VALIDATION_FAILED', 'Unknown failure-injection mode.', false, {
        details: [{ field: 'failure', reason: 'Use forbidden, unavailable, stale, degraded, or incompatible.' }],
      })
  }
}

// The snapshot here is already tenant-authorized. Missing Evidence is an unknown
// observation, while an unrelated cluster must not affect a detail response.
const coveredFreshness = (snapshot, clusterId, includePlacements) => {
  const clusters = snapshot.clusters.filter((cluster) => clusterId === null || cluster.id === clusterId)
  const clusterIds = new Set(clusters.map((cluster) => cluster.id))
  const lifecycleReferences = new Set(clusters.map(cluster => cluster.lifecycleEvidenceId).filter(Boolean))
  const evidence = snapshot.evidence.filter((item) => clusterIds.has(item.clusterId) && !lifecycleReferences.has(item.id))
  const byId = new Map(snapshot.evidence.map((item) => [item.id, item]))
  const references = [
    ...clusters.flatMap((cluster) => [cluster.evidenceId, ...cluster.capabilities.map((item) => item.evidenceId)]),
    ...(includePlacements ? snapshot.placements.filter((item) => clusterIds.has(item.targetClusterId)).map((item) => item.evidenceId) : []),
  ]
  const verdicts = [...evidence.map((item) => item.freshness), ...references.map((id) => byId.get(id)?.freshness)]
  if (snapshot.sourceHealth?.freshness === 'Stale' || verdicts.includes('Stale')) return 'Stale'
  if (snapshot.sourceHealth?.freshness !== 'Current' || verdicts.some((verdict) => verdict !== 'Current')) return 'Unknown'
  return 'Current'
}

// Degradation is judged on the caller's authorized projection only. Evidence summaries are always withheld by
// presentation policy (evidence.redacted), which is not degradation; a value withheld because it failed a grammar or
// credential check is. Hidden tenants' values never influence another caller's warnings.
const withheldInProjection = (snapshot) => JSON.stringify({
  environment: snapshot.environment, sourceRevision: snapshot.sourceRevision, clusters: snapshot.clusters,
  placements: snapshot.placements, evidence: snapshot.evidence,
}).includes(REDACTED_TEXT)

const routeResponse = ({ pathname, snapshot, identity, now, correlationId, failure, metricCoverage = false, visibility }) => {
  const warnings = (snapshot.sourceHealth?.warnings ?? []).filter((warning) => warning.code !== 'REDACTED')
  if (withheldInProjection(snapshot)) {
    warnings.push({ code: 'REDACTED', message: 'Observed-state values were withheld by grammar checks or the Console redaction boundary.' })
  }
  let freshness = snapshot.sourceHealth?.freshness ?? 'Current'

  if (failure === 'stale') {
    snapshot = structuredClone(snapshot)
    for (const cluster of snapshot.clusters) {
      cluster.readiness = 'Unknown'
      for (const capability of cluster.capabilities) capability.readiness = 'Unknown'
      for (const stage of cluster.lifecycle) stage.state = 'Unknown'
    }
    for (const placement of snapshot.placements) placement.readiness = 'Unknown'
    for (const category of ['capabilities', 'workloadClaims']) {
      for (const field of ['ready', 'pending', 'failed', 'unknown']) snapshot.metrics[category][field] = null
    }
    snapshot.metrics.openFindings.total = null
    snapshot.metrics.openFindings.critical = null
    freshness = 'Stale'
    warnings.push({ code: 'SOURCE_STALE', message: 'The local failure injector marked this observation stale.' })
  }
  if (failure === 'degraded') {
    warnings.unshift({ code: 'PARTIAL_DATA', message: 'The local failure injector omitted non-essential source data.' })
  }

  const clusterMatch = pathname.match(new RegExp(`^${ROUTE_PATTERN_PREFIX}/clusters/([^/]+)$`))
  const coversObservations = pathname === `${ROUTE_PREFIX}/overview` || pathname === `${ROUTE_PREFIX}/clusters` || clusterMatch
  if (coversObservations) {
    freshness = failure === 'stale' ? 'Stale' : coveredFreshness(
      snapshot, clusterMatch ? decodeURIComponent(clusterMatch[1]) : null, pathname === `${ROUTE_PREFIX}/overview`,
    )
    if (freshness === 'Stale') {
      // Envelope and injector warnings may already describe the stale observation.
      const firstStale = warnings.findIndex((warning) => warning.code === 'SOURCE_STALE')
      const deduplicated = warnings.filter((warning, index) => warning.code !== 'SOURCE_STALE' || index === firstStale)
      warnings.splice(0, warnings.length, ...deduplicated)
      if (firstStale === -1) warnings.push({ code: 'SOURCE_STALE', message: 'An authorized observation is outside its configured freshness window.' })
    }
  }

  const meta = responseMeta({
    correlationId,
    observedAt: snapshot.observedAt,
    freshness,
    sourceRevision: snapshot.sourceRevision,
    warnings,
  })

  if (pathname === `${ROUTE_PREFIX}/session`) {
    const expiresAt = new Date(now().getTime() + 60 * 60 * 1000).toISOString()
    return successResponse('SessionContext', sessionProjection(snapshot, identity, expiresAt), meta)
  }
  if (pathname === `${ROUTE_PREFIX}/overview`) {
    const data = overviewProjection(snapshot, { metricCoverage })
    if (failure === 'degraded') data.recentPlacements = data.recentPlacements.slice(0, 1)
    return successResponse('PlatformOverview', data, meta)
  }
  if (pathname === `${ROUTE_PREFIX}/clusters`) {
    return successResponse('ClusterList', clusterListProjection(snapshot, visibility), meta)
  }

  if (clusterMatch) {
    const id = decodeURIComponent(clusterMatch[1])
    const cluster = snapshot.clusters.find((item) => item.id === id)
    if (!cluster) throw new ConsoleBffError(404, 'NOT_FOUND', 'The requested cluster projection was not found.')
    return successResponse('ClusterDetail', clusterDetailProjection(cluster), meta)
  }

  const evidenceMatch = pathname.match(new RegExp(`^${ROUTE_PATTERN_PREFIX}/evidence/([^/]+)$`))
  if (evidenceMatch) {
    const id = decodeURIComponent(evidenceMatch[1])
    const evidence = snapshot.evidence.find((item) => item.id === id)
    if (!evidence) throw new ConsoleBffError(404, 'NOT_FOUND', 'The requested evidence reference was not found.')
    const evidenceStale = freshness === 'Stale' || evidence.freshness === 'Stale'
    const evidenceMeta = responseMeta({
      ...meta,
      observedAt: evidence.observedAt,
      freshness: evidenceStale ? 'Stale' : snapshot.sourceHealth?.freshness === 'Current' && evidence.freshness === 'Current' ? 'Current' : 'Unknown',
      warnings: [
        ...warnings,
        ...(evidence.freshness === 'Stale' && freshness === 'Current' ? [{ code: 'SOURCE_STALE', message: 'This Evidence is outside the configured freshness window.' }] : []),
        { code: 'REDACTED', message: 'Private evidence payload is not included in the presentation response.' },
      ],
    })
    return successResponse('EvidenceReference', evidenceProjection(evidence), evidenceMeta)
  }

  throw new ConsoleBffError(404, 'NOT_FOUND', 'No read-only Console resource exists at this path.')
}

export const createConsoleBffHandler = ({
  source,
  ok162Source,
  enrollment,
  authorizer,
  enableFailureInjection = false,
  now = () => new Date(),
  correlationId = () => `corr-${randomUUID()}`,
  requestObserver = () => {},
  sourceFailureObserver = () => {},
  sessionStore = null,
  expectedOrigin,
  oidcHandler = null,
  localAccessHandler = null,
  nativeAccessHandler = null,
  localIdentityHandler = null,
  securitySettingsHandler = null,
  // Console v1.2.4 WP02 (bff/platformSettings.mjs). Without a store, Virtual Machines read as off.
  platformSettingsHandler = null,
  platformSettings = null,
  // App Catalog M1 (bff/appCatalog/http.mjs): read-only Git sources and catalog; it has no cluster access.
  appCatalogHandler = null,
  // OK-293 Object Storage (bff/objectStorage/http.mjs, Preview): read-only RustFS overview; no write route.
  objectStorageHandler = null,
  authenticationAudit = null,
  dryRunExecutor = null,
  investigationService = null,
  investigationTimeoutMs,
  investigationAuthorizer = null,
  kubeconfig = null,
  kubeconfigAudit = null,
  // R1: owner-controlled assignment entries (bff/security/assignments.mjs); none means restricted sessions see nothing.
  assignments = async () => [],
  // R1: Kubernetes decisions for the identity's own assignments → (clusterId, namespace, resource) lookup. Default denies.
  decisions = async () => () => false,
  // v1.2.7 visibility.all: the primary source is pinned to the hosting cluster's kube-system UID, so its hosting record
  // is the verified Local Cluster. Without the pin only activated registrations are eligible.
  localPrimaryPinned = false,
}) => {
  if (typeof authorizer !== 'function') {
    throw new TypeError('createConsoleBffHandler requires an explicit callable authorizer.')
  }

  return async (request, response) => {
    const started = performance.now()
    const requestCorrelationId = correlationId()
    const lifecycle = createLifecycle(requestCorrelationId)
    response.once('finish', () => lifecycle.mark('RESPONSE_SENT'))
    const kubeconfigTarget = classifyKubeconfigTarget(request.url)
    let kubeconfigIdentity
    const auditKubeconfig = (outcome, reason) => {
      kubeconfigAudit(kubeconfig.audit({ ...kubeconfigTarget, identity: kubeconfigIdentity,
        correlationId: requestCorrelationId, outcome, reason, now }))
    }
    return withLifecycle(lifecycle, async () => {
    try {
      let url = kubeconfigTarget ? null : new URL(request.url ?? '/', 'http://console.local')
      const pathname = kubeconfigTarget ? `/api/console/v0/clusters/[redacted]/${kubeconfigTarget.operation}` : url.pathname
      requestObserver({ stage: 'REQUEST_RECEIVED', method: request.method ?? 'UNKNOWN', pathname, correlationId: requestCorrelationId })
      if (kubeconfigTarget) {
        if (!kubeconfig) throw new KubeconfigDenied('DISABLED')
        if (kubeconfigTarget.hasQuery) throw new ConsoleBffError(400, 'VALIDATION_FAILED', 'Kubeconfig requests do not accept query parameters.')
        if (!kubeconfigTarget.clusterId) throw new KubeconfigDenied('INVALID_TARGET')
      }
      url ??= new URL(request.url, 'http://console.local')
      if (securitySettingsHandler && await securitySettingsHandler({ request, response, readJson: readJsonBody, correlationId: requestCorrelationId })) return
      if (platformSettingsHandler && await platformSettingsHandler({ request, response, readJson: readJsonBody, correlationId: requestCorrelationId })) return
      if (localIdentityHandler && await localIdentityHandler({ request, response, pathname: url.pathname, correlationId: requestCorrelationId })) return
      if (oidcHandler && await oidcHandler({ request, response, pathname: url.pathname, correlationId: requestCorrelationId, readJson: readJsonBody })) return
      if (localAccessHandler && await localAccessHandler({ request, response, pathname: url.pathname, correlationId: requestCorrelationId })) return
      if (nativeAccessHandler && await nativeAccessHandler({ request, response })) return
      if (appCatalogHandler && await appCatalogHandler({ request, response, readJson: readJsonBody, correlationId: requestCorrelationId })) return
      if (objectStorageHandler && await objectStorageHandler({ request, response, correlationId: requestCorrelationId })) return
      if (await handleSessionHttp({
        request,
        response,
        pathname: url.pathname,
        correlationId: requestCorrelationId,
        sessionStore,
        expectedOrigin,
        audit: authenticationAudit ? (event) => authenticationAudit.record(event) : undefined,
      })) return

      if (enrollment?.http && /^\/api\/console\/v0\/enrollment(?:\/|$)/.test(url.pathname)) {
        if (url.search) throw new ConsoleBffError(400, 'VALIDATION_FAILED', 'Enrollment does not accept query parameters.')
        if (await enrollment.http({ request, response, pathname: url.pathname, readJson: readJsonBody,
          send: (status, payload) => sendJson(response, status, payload, requestCorrelationId) })) return
      }
      // Registration not configured (registration.enabled=false): a session allowed to register learns that, and only that,
      // so the Console can show it the setup steps. Everyone else gets the same denial as before; no enrollment state exists.
      if (!enrollment && url.pathname === '/api/console/v0/enrollment' && request.method === 'GET') {
        if (url.search) throw new ConsoleBffError(400, 'VALIDATION_FAILED', 'Enrollment does not accept query parameters.')
        const authorization = await authorizer({ request, pathname: url.pathname, permission: 'clusters.register' })
        if (sessionEnded(authorization?.reason)) throw new ConsoleBffError(401, 'UNAUTHENTICATED', 'A valid Console session is required.')
        // Same identities as the enrollment service itself: OIDC or ordinary Local, never Break Glass or Bootstrap.
        if (!authorization?.allowed || !['OIDC', 'Local'].includes(authorization.identity?.identitySource)) {
          throw new ConsoleBffError(403, 'FORBIDDEN', 'This identity cannot register clusters.')
        }
        sendJson(response, 200, { configured: false }, requestCorrelationId)
        return
      }

      if (url.pathname === '/api/console/v0/settings/okai' && investigationService?.settings) {
        if (request.url !== url.pathname) throw new ConsoleBffError(400, 'VALIDATION_FAILED', 'Invalid settings path.')
        const data = await investigationService.settings({ request, response, readJson: readJsonBody, expectedOrigin })
        sendJson(response, 200, data, requestCorrelationId)
        return
      }

      if (isInvestigationPath(url.pathname)) {
        if (investigationService?.observed && request.url !== url.pathname) throw new ConsoleBffError(400, 'VALIDATION_FAILED', 'Invalid path.')
        if (!investigationService || !investigationAuthorizer) {
          if (request.method === 'GET') throw new ConsoleBffError(404, 'NOT_FOUND', 'No read-only Console resource exists at this path.')
          throw new ConsoleBffError(405, 'FORBIDDEN', 'The Console BFF exposes read-only GET resources only.')
        }
        if (url.search) throw new ConsoleBffError(400, 'VALIDATION_FAILED', 'Investigation requests do not accept query parameters.')
        await handleInvestigationHttp({
          request,
          pathname: url.pathname,
          correlationId: requestCorrelationId,
          service: investigationService,
          timeoutMs: investigationTimeoutMs,
          authorizeContext: investigationAuthorizer,
          response,
          expectedOrigin,
          markAuthorized: () => lifecycle.mark('AUTHZ_CHECKED'),
          send: (status, payload) => sendJson(response, status, payload, requestCorrelationId),
        })
        return
      }

      const dryRunPath = `${ROUTE_PREFIX}/operations/create-cluster/dry-run`
      if (request.method === 'POST' && url.pathname === dryRunPath) {
        const authorization = await authorizer({ request, pathname: url.pathname, permission: 'clusters.read' })
        lifecycle.mark('AUTHZ_CHECKED')
      if (!authorization.allowed || grantedOnlyByConsoleAccess(authorization, 'clusters.read')) {
        throw new ConsoleBffError(403, 'FORBIDDEN', 'This identity cannot request a cluster dry-run.')
      }
        if (!dryRunExecutor) throw new ConsoleBffError(503, 'SOURCE_UNAVAILABLE', 'The Console dry-run runner is not configured.', true)
        const input = await readJsonBody(request)
        if (!input || typeof input !== 'object' || Array.isArray(input) || typeof input.contract !== 'object' || input.contract === null) {
          throw new ConsoleBffError(400, 'VALIDATION_FAILED', 'The dry-run request requires a JSON object in contract.')
        }
        const result = await dryRunExecutor({ contract: input.contract, identity: authorization.identity, correlationId: requestCorrelationId })
        sendJson(response, 200, successResponse('CreateClusterDryRun', result, responseMeta({
          correlationId: requestCorrelationId,
          observedAt: now().toISOString(),
          freshness: 'Current',
        })), requestCorrelationId)
        return
      }
      if (request.method !== 'GET') throw new ConsoleBffError(405, 'FORBIDDEN', 'The Console BFF exposes read-only GET resources only.')

      const accept = request.headers.accept
      if (accept?.includes('profile=') && !accept.includes(CONTRACT_VERSION)) {
        throw new ConsoleBffError(406, 'CONTRACT_INCOMPATIBLE', 'The requested Presentation Contract profile is not supported.')
      }

      if (!url.pathname.startsWith(`${ROUTE_PREFIX}/`)) {
        throw new ConsoleBffError(404, 'NOT_FOUND', 'No read-only Console resource exists at this path.')
      }

      const clusterList = url.pathname === `${ROUTE_PREFIX}/clusters`
      const authorizationInput = {
        request,
        pathname: url.pathname,
        permission: permissionFor(url.pathname),
        // v1.2.7: only the exact ClusterList route asks the authorizer for the private visibility.all gate.
        ...(clusterList && !kubeconfigTarget ? { visibility: true } : {}),
      }
      const authorization = await authorizer(kubeconfigTarget ? { ...authorizationInput, touch: true } : authorizationInput)
      lifecycle.mark('AUTHZ_CHECKED')
      if (!authorization.allowed) {
        if (kubeconfigTarget) throw new KubeconfigAuthorizationDenied(authorization.reason)
        if (sessionEnded(authorization.reason)) throw new ConsoleBffError(401, 'UNAUTHENTICATED', 'A valid Console session is required.')
        throw new ConsoleBffError(403, 'FORBIDDEN', 'This identity cannot read the requested Console projection.')
      }

      if (kubeconfigTarget) {
        kubeconfigIdentity = authorization.identity
        // UAM-1 (ADR-Platform-052): Console access never issues a kubeconfig. A session whose cluster permission comes only
        // from Console access gets neither the OIDC kubeconfig nor its availability (native access is its own service).
        if (grantedOnlyByConsoleAccess(authorization, authorizationInput.permission)) {
          throw new KubeconfigDenied('CONSOLE_ACCESS_ONLY')
        }
        const result = await kubeconfig.prepare({
          ...kubeconfigTarget, authorization, source, now,
          reauthorize: () => authorizer({ ...authorizationInput, touch: false }),
        })
        try { auditKubeconfig('allow', 'AUTHORIZED') }
        catch { throw new KubeconfigDenied('AUDIT_UNAVAILABLE') }
        if (result.body === null) sendJson(response, 200, { available: true }, requestCorrelationId)
        else sendKubeconfig(response, result, requestCorrelationId)
        return
      }

      const failure = enableFailureInjection ? url.searchParams.get('failure') : null
      failureResponse(failure)

      let sourceSnapshot
      const overview = url.pathname === `${ROUTE_PREFIX}/overview`
      const wantsWorkloadInventory = overview && request.headers[WORKLOAD_INVENTORY_HEADER] === 'v1'
      const selectedClusters = url.searchParams.getAll('workloadClusterId')
      const selectInventory = overview && selectedClusters.length > 0
      const inventoryClusterId = selectInventory ? selectedClusters[0] : undefined
      const pilotInventory = selectInventory && inventoryClusterId === PILOT_CLUSTER_ID && Boolean(ok162Source)
      if (selectInventory) {
        if (!wantsWorkloadInventory || selectedClusters.length !== 1 || !/^cluster-[a-z0-9][a-z0-9-]{0,62}$/.test(inventoryClusterId) ||
          (!enrollment && inventoryClusterId !== PILOT_CLUSTER_ID)) {
          throw new ConsoleBffError(400, 'VALIDATION_FAILED', 'The workload inventory selector is invalid.')
        }
        if (!authorization.identity.permissions.includes('clusters.read')) {
          throw new ConsoleBffError(403, 'FORBIDDEN', 'This identity cannot read the requested inventory.')
        }
      }
      // Pod and Deployment summaries are cluster detail: like the VM inventory and the selector, they require clusters.read.
      const includeWorkloadInventory = wantsWorkloadInventory && authorization.identity.permissions.includes('clusters.read') &&
        (!selectInventory || inventoryClusterId !== PILOT_CLUSTER_ID)
      // The default resource inventory (openkubes.resource-inventory/v1) is negotiated on top of the workload inventory:
      // same permission, same selector, same release filter. Only the Resource Explorer asks for it.
      const wantsResourceInventory = wantsWorkloadInventory && request.headers[RESOURCE_INVENTORY_HEADER] === 'v1' &&
        authorization.identity.permissions.includes('clusters.read')
      const includeResourceInventory = includeWorkloadInventory && wantsResourceInventory
      // WP02 (F06): while Show Virtual Machines is off or unknown, the VM header and vmClusterId are ignored before any
      // local or remote read, so no VM inventory leaves the BFF. The setting is read only when a request asks for VMs.
      const asksForVMs = overview && (request.headers[VM_INVENTORY_HEADER] !== undefined || url.searchParams.has('vmClusterId'))
      const showVirtualMachines = asksForVMs && platformSettings ? await platformSettings.showVirtualMachines().catch(() => false) : false
      const wantsVMInventory = showVirtualMachines && request.headers[VM_INVENTORY_HEADER] === 'v1'
      const selectedVMClusters = showVirtualMachines ? url.searchParams.getAll('vmClusterId') : []
      const selectVMInventory = overview && selectedVMClusters.length > 0
      const vmClusterId = selectVMInventory ? selectedVMClusters[0] : undefined
      if (selectVMInventory) {
        // Mirrors the workload selector: one explicit, well-formed cluster per request with the negotiated header.
        if (!wantsVMInventory || selectInventory || selectedVMClusters.length !== 1 || !/^cluster-[a-z0-9][a-z0-9-]{0,62}$/.test(vmClusterId)) {
          throw new ConsoleBffError(400, 'VALIDATION_FAILED', 'The virtual machine inventory selector is invalid.')
        }
        if (!authorization.identity.permissions.includes('clusters.read')) {
          throw new ConsoleBffError(403, 'FORBIDDEN', 'This identity cannot read the requested inventory.')
        }
      }
      const includeVMInventory = wantsVMInventory && authorization.identity.permissions.includes('clusters.read')
      try {
        const options = {
          ...(includeWorkloadInventory ? { includeWorkloadInventory } : {}),
          ...(includeResourceInventory ? { includeResourceInventory } : {}),
          ...(includeVMInventory ? { includeVMInventory } : {}),
        }
        sourceSnapshot = includeWorkloadInventory || includeVMInventory ? await source.readSnapshot(options) : await source.readSnapshot()
      } catch (error) {
        const diagnostic = error instanceof ObservedStateContractError ? contractFailure() : classifySourceFailure(error)
        try { Promise.resolve(sourceFailureObserver(sourceFailureLogLine(url.pathname, diagnostic, requestCorrelationId, error))).catch(() => {}) } catch { /* Telemetry cannot change the response. */ }
        if (error instanceof ObservedStateContractError) throw error
        throw new ConsoleBffError(503, 'SOURCE_UNAVAILABLE', 'The observed platform source is unavailable.', true, {
          retryAfterSeconds: 15, reason: diagnostic.reason,
        })
      }
      const diagnostic = observedStateDiagnostics(sourceSnapshot)
      if (diagnostic?.withheldClusterCount > 0) {
        try { Promise.resolve(sourceFailureObserver(JSON.stringify({ event: 'observed_state_clusters_withheld', time: now().toISOString(), correlationId: boundedCorrelation(requestCorrelationId), withheldClusterCount: diagnostic.withheldClusterCount }))).catch(() => {}) } catch { /* Telemetry cannot change the response. */ }
      }
      const primary = authorizedSnapshot(sourceSnapshot, authorization.scope, { includeWorkloadInventory, includeResourceInventory, includeVMInventory })
      const resource = url.pathname.slice(ROUTE_PREFIX.length)
      let snapshot = primary
      let enrollmentUnavailable = false
      if (enrollment) {
        try {
          snapshot = await enrollment.project({ primary, scope: authorization.scope, resource, inventoryClusterId,
            ...(vmClusterId ? { vmClusterId } : {}), ...(wantsResourceInventory ? { includeResourceInventory: true } : {}) })
        } catch (error) {
          if (error instanceof ConsoleBffError) throw error
          // A separate catalogue failure must not make the primary source unavailable.
          if (selectInventory || selectVMInventory) throw new ConsoleBffError(503, 'SOURCE_UNAVAILABLE', 'The cluster inventory source is unavailable.', true)
          enrollmentUnavailable = true
        }
      }
      if (ok162Source && !snapshot.enrolledClusterIds?.includes(PILOT_CLUSTER_ID) &&
        !(enrollmentUnavailable && enrollment.migratesPilot)) {
        snapshot = await projectOk162Pilot({ primary: snapshot, source: ok162Source, resource, selectInventory: pilotInventory,
          ...(wantsResourceInventory ? { includeResourceInventory: true } : {}) })
      }
      if (selectInventory && snapshot.workloadInventory?.clusterId !== inventoryClusterId) {
        snapshot = { ...snapshot, workloadInventory: undefined }
      }
      if (snapshot.resourceInventory && (!wantsResourceInventory || (selectInventory && snapshot.resourceInventory.clusterId !== inventoryClusterId))) {
        snapshot = { ...snapshot, resourceInventory: undefined }
      }
      // An unknown or invisible cluster yields no inventory rather than another cluster's observations.
      // A selected enrolled cluster is visible through the authorized projection (enrolledClusterIds); its cluster
      // record is only added for list responses.
      if (selectVMInventory && (snapshot.virtualMachineInventory?.clusterId !== vmClusterId ||
        !(snapshot.clusters.some(cluster => cluster.id === vmClusterId) || snapshot.enrolledClusterIds?.includes(vmClusterId)))) {
        snapshot = { ...snapshot, virtualMachineInventory: undefined }
      }
      // The tenant-authorized view before the R1 release filter: the only input of the visibility.all display rows.
      const tenantView = snapshot
      // R1 release filter: sessions without inventory.all see only their assigned clusters and namespaces.
      if (!authorization.identity.permissions.includes(UNRESTRICTED_INVENTORY)) {
        let entries = []
        try { entries = ownEntries(await assignments(), authorization.identity, authorization.scope) } catch { entries = [] }
        let permitted = () => false
        try { permitted = await decisions(entries) } catch { permitted = () => false }
        snapshot = restrictSnapshot(snapshot, authorization.identity, authorization.scope, entries, permitted, authorization.consoleAccess)
      }
      // v1.2.7 visibility.all: display-only rows on the ClusterList response, never in items or any other route.
      const visibility = clusterList && authorization.visibility
        ? visibilityBlock(authorization.visibility, { tenant: tenantView, primary, items: snapshot.clusters, localPrimaryPinned })
        : undefined
      const payload = routeResponse({
        pathname: url.pathname,
        snapshot,
        identity: authorization.identity,
        now,
        correlationId: requestCorrelationId,
        failure,
        metricCoverage: request.headers[METRIC_COVERAGE_HEADER] === 'v1',
        ...(visibility ? { visibility } : {}),
      })
      sendJson(response, 200, payload, requestCorrelationId)
    } catch (error) {
      if (kubeconfigTarget) {
        const status = error instanceof ConsoleBffError && [400, 401, 403, 405, 406].includes(error.status) ? error.status : 404
        const [code, message, reason] = {
          400: ['VALIDATION_FAILED', 'Kubeconfig requests do not accept query parameters.', 'INVALID_QUERY'],
          401: ['UNAUTHENTICATED', 'A valid Console session is required.', 'AUTHORIZATION_DENIED'],
          403: ['FORBIDDEN', 'This identity cannot read the requested Console projection.', 'AUTHORIZATION_DENIED'],
          405: ['FORBIDDEN', 'The Console BFF exposes read-only GET resources only.', 'INVALID_METHOD'],
          406: ['CONTRACT_INCOMPATIBLE', 'The requested Presentation Contract profile is not supported.', 'INVALID_ACCEPT'],
          404: ['NOT_FOUND', 'The requested cluster projection was not found.', 'UNAVAILABLE'],
        }[status]
        const authorizationDenied = error instanceof KubeconfigAuthorizationDenied
        if (authorizationDenied) kubeconfigIdentity = undefined
        try {
          if (kubeconfig) auditKubeconfig('deny', authorizationDenied || error instanceof KubeconfigDenied ? error.reason : reason)
        } catch { /* The response stays denied when the audit sink is unavailable. */ }
        if (!response.destroyed && !response.headersSent) {
          sendJson(response, status, errorResponse(code, message, false, requestCorrelationId), requestCorrelationId)
        }
        return
      }
      if (response.destroyed) return
      if (error instanceof ConsoleBffError) {
        sendJson(
          response,
          error.status,
          errorResponse(error.code, error.message, error.retryable, requestCorrelationId, error.extra),
          requestCorrelationId,
        )
        return
      }

      if (error instanceof ObservedStateContractError) {
        sendJson(response, 502, errorResponse('CONTRACT_INCOMPATIBLE', 'The observed platform response is not compatible with this Console contract.', false, requestCorrelationId), requestCorrelationId)
        return
      }

      if (!lifecycle.hasFailure(error)) {
        console.error(JSON.stringify({ stage: lifecycle.stages.at(-1)?.stage ?? 'REQUEST_RECEIVED', correlationId: boundedCorrelation(requestCorrelationId), event: 'REQUEST_FAILED', cause: 'OTHER', errorCode: startErrorCode(error) ?? 'OTHER', elapsedMs: boundedMs(performance.now() - started) }))
      }
      sendJson(
        response,
        503,
        errorResponse('SOURCE_UNAVAILABLE', 'The observed platform source is unavailable.', true, requestCorrelationId, { retryAfterSeconds: 15 }),
        requestCorrelationId,
      )
    }
    })
  }
}
