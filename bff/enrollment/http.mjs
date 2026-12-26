import { createHash, randomBytes, X509Certificate } from 'node:crypto'
import { createRemoteJWKSet, jwtVerify } from 'jose'
import { isIP } from 'node:net'
import { ConsoleBffError } from '../contract.mjs'
import { validateCsrf } from '../security/session.mjs'
import { CLUSTER_UID, ENROLLMENT_PATH, LABEL, PROOF_ORIGIN, REGISTRATION_PERMISSION, hasManagedLifecycle, outboundRoute } from './settings.mjs'
import { liveCertificate, outboundClientCertificate } from './outbound.mjs'
import { DEFAULT_STALE_AFTER_MS } from '../adapters/openKubesObservedState.mjs'

const denied = () => new ConsoleBffError(403, 'FORBIDDEN', 'This identity cannot enroll the selected cluster.')
const missing = () => new ConsoleBffError(404, 'NOT_FOUND', 'Enrollment is unavailable.')
const protectedConnection = () => new ConsoleBffError(409, 'VALIDATION_FAILED', 'The management lifecycle or primary catalogue protects this connection.')
const grantMaterial = value => typeof value === 'string' && /^[A-Za-z0-9_-]{43}$/.test(value)
const sha256 = value => createHash('sha256').update(value).digest('base64url')
const conflict = () => new ConsoleBffError(409, 'VALIDATION_FAILED', 'The enrollment is already in use or expired.')
// 020: the route's previous cluster still has native credentials that Kubernetes has not confirmed revoked.
const nativePending = (error) => {
  if (error?.code === '55000') throw new ConsoleBffError(409, 'NATIVE_REVOCATION_PENDING', 'Native credentials of the previous cluster are still being revoked.', true)
  throw error
}

export const enrollmentNonce = (intent, uid, fingerprint) => createHash('sha256')
  .update(JSON.stringify([PROOF_ORIGIN, intent, uid, fingerprint])).digest('base64url')

export const createEnrollmentHttp = ({ settings, store, identityMapper, authorize, origin, installer, primaryEndpoint, primaryClusterUid, localAuth = false,
  verifyAssertion, readCatalogue }) => {
  const { issuer, terminal, chart, routes, outbound } = settings
  const jwks = !terminal || verifyAssertion ? null : createRemoteJWKSet(terminal.jwks, { timeoutDuration: 4_000 })
  const verify = verifyAssertion ?? ((assertion) => jwtVerify(assertion, jwks, {
    issuer, audience: terminal.clientId, maxTokenAge: '5m', algorithms: ['RS256', 'ES256'],
    requiredClaims: ['iss', 'aud', 'sub', 'iat', 'exp', 'nonce'],
  }).then(({ payload }) => payload))
  const hash = createHash('sha256').update(installer).digest('hex')
  // Public install facts for the onboarding page: where the Producer sends observations, where it is installed and which
  // pinned release it deploys. The version is read from a conventional archive name (<chart>-<semver>.tgz) for display only;
  // the installer still verifies the archive digest and the digest-pinned image.
  const producerVersion = /-(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)\.tgz$/.exec(chart?.archive ? new URL(chart.archive).pathname : '')?.[1]
  const installFacts = outbound && { receiverUrl: outbound.url.href, namespace: outbound.namespace,
    producer: { ...(producerVersion && { version: producerVersion }), ...(chart?.image && { image: chart.image }) } }

  const operator = async (request, mutation = false) => {
    const { decision, context } = await authorize(request)
    const method = context?.subject?.method
    if (!decision?.allowed || !((method === 'OIDC' && terminal) || (method === 'Local' && localAuth))) throw denied()
    if (mutation && !validateCsrf({ method: request.method, origin: request.headers.origin,
      expectedOrigin: origin, token: request.headers['x-csrf-token'], context })) throw denied()
    return context
  }
  const scopedRoute = (route, scope) => route && route.environmentId === scope.environmentId && scope.tenantIds.includes(route.tenantId)
  const boundRoute = (route, row) => route?.environmentId === row.environment_id && route.tenantId === row.tenant_id
  const report = (row) => ({ intent: row.intent_id, expiresAt: row.expires_at.toISOString(), installerSha256: hash })

  const catalogue = async () => {
    try { return await readCatalogue() }
    catch { throw new ConsoleBffError(503, 'SOURCE_UNAVAILABLE', 'The existing cluster catalogue is unavailable.', true) }
  }
  const isProtected = (route, snapshot) => route.endpoint.href === primaryEndpoint ||
    Boolean(primaryClusterUid && route.expectedClusterUid === primaryClusterUid) || snapshot.clusters.some(cluster =>
    (cluster.id === `cluster-${route.clusterName}` || cluster.name === route.clusterName) && hasManagedLifecycle(cluster))
  const revoke = async (route, context, input, outboundOnly = false) => {
    if (input.intent !== undefined && !CLUSTER_UID.test(input.intent)) throw denied()
    if (route.endpoint.href === primaryEndpoint || isProtected(route, await catalogue())) throw protectedConnection()
    const fields = { routeId: route.id, environmentId: route.environmentId, tenantId: route.tenantId,
      subjectId: context.subject.subjectId, intent: input.intent, ...(primaryClusterUid && { primaryClusterUid }) }
    if (!await store.revoke(fields, outboundOnly)) throw missing()
  }

  return async ({ request, response, pathname, readJson, send }) => {
    if (pathname === `${ENROLLMENT_PATH}/installer` && request.method === 'GET') {
      response.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' })
      response.end(installer)
      return true
    }
    if (pathname === `${ENROLLMENT_PATH}/connections` && request.method === 'GET') {
      const { scope } = await operator(request)
      const [snapshot, rows] = await Promise.all([catalogue(), store.eligible(scope)])
      const connections = rows.flatMap(row => {
        if (!row.activated_at) return []
        const pushes = row.connection_method === 'Outbound'
        const route = pushes ? outbound && outboundRoute(outbound, row) : routes.get(row.route_id)
        if (!scopedRoute(route, scope) || !boundRoute(route, row) || isProtected(route, snapshot)) return []
        return [{ clusterId: `cluster-${route.clusterName}`, intent: row.intent_id, ...(pushes
          ? { method: 'Outbound', clusterName: route.clusterName, environmentId: route.environmentId }
          : { routeId: route.id }) }]
      })
      send(200, { connections })
      return true
    }
    if (pathname === `${ENROLLMENT_PATH}/terminal-grant` && request.method === 'POST') {
      const context = await operator(request, true)
      const input = await readJson(request, 1024)
      if (!scopedRoute(outbound, context.scope) || !CLUSTER_UID.test(input?.intent ?? '') ||
        !CLUSTER_UID.test(input.clusterUid ?? '') || input.clusterUid === primaryClusterUid || !grantMaterial(input.challenge) ||
        !/^(?:[0-9A-F]{2}:){31}[0-9A-F]{2}$/.test(input.peer ?? '')) throw denied()
      const code = randomBytes(32).toString('base64url')
      if (!await store.issueTerminalGrant({
        intent: input.intent, subjectId: context.subject.subjectId, method: context.subject.method, revision: context.authorizationRevision,
        environmentId: outbound.environmentId, tenantId: outbound.tenantId, digest: sha256(code), challenge: input.challenge,
        clusterUid: input.clusterUid, peer: input.peer, sessionId: context.sessionId,
      })) throw denied()
      send(200, { code })
      return true
    }
    if (pathname === ENROLLMENT_PATH && request.method === 'GET') {
      const { scope } = await operator(request)
      const body = { routes: [...routes.values()].filter(route => scopedRoute(route, scope)).map(({ id, clusterName }) => ({ id, clusterName })) }
      if (outbound && scopedRoute(outbound, scope)) {
        body.outbound = { environmentId: outbound.environmentId, ...installFacts, connections: (await store.outboundStatus(scope)).map(row => ({
          clusterName: row.route_id, expiresAt: row.expires_at.toISOString(), state: row.activated_at
            ? Date.now() - row.outbound_observed_at.getTime() <= DEFAULT_STALE_AFTER_MS ? 'Current' : 'Stale'
            : row.expires_at.getTime() <= Date.now() ? 'Expired' : row.bound ? 'WaitingForObservation' : 'WaitingForInstallation',
        })) }
      }
      send(200, body)
      return true
    }
    if (pathname === ENROLLMENT_PATH && (request.method === 'POST' || request.method === 'DELETE')) {
      const context = await operator(request, true)
      const input = await readJson(request, 1024)
      if (input?.method === 'Outbound') {
        if (!scopedRoute(outbound, context.scope) || input.environmentId !== outbound.environmentId || !LABEL.test(input.clusterName ?? '') ||
          input.clusterName === 'unobserved-management') throw denied()
        const fields = { routeId: input.clusterName, environmentId: outbound.environmentId, tenantId: outbound.tenantId }
        if (request.method === 'DELETE') {
          await revoke({ ...outbound, endpoint: outbound.url, id: input.clusterName, clusterName: input.clusterName }, context, input, true)
          send(200, { revoked: true })
          return true
        }
        const pullRoute = [...routes.values()].find(route => route.clusterName === input.clusterName)
        const snapshot = await catalogue()
        if (pullRoute) {
          if (!scopedRoute(pullRoute, context.scope) || pullRoute.tenantId !== outbound.tenantId ||
            isProtected(pullRoute, snapshot)) throw denied()
          const existing = snapshot.clusters.find(cluster => cluster.id === `cluster-${input.clusterName}` || cluster.name === input.clusterName)
          if (existing && (existing.id !== `cluster-${input.clusterName}` || existing.name !== input.clusterName ||
            existing.ownership?.environmentId !== outbound.environmentId || existing.ownership?.tenantId !== outbound.tenantId)) throw denied()
        } else if (routes.has(input.clusterName) || snapshot.clusters.some(cluster => cluster.name === input.clusterName)) throw conflict()
        const row = await store.beginOutbound({ ...fields, subjectId: context.subject.subjectId,
          method: context.subject.method, revision: context.authorizationRevision, sessionId: context.sessionId, pullRoute, primaryClusterUid }).catch(nativePending)
        if (!row) throw conflict()
        send(201, report(row))
        return true
      }
      const route = routes.get(input?.routeId)
      if (!scopedRoute(route, context.scope)) throw denied()
      const fields = { routeId: route.id, environmentId: route.environmentId, tenantId: route.tenantId }
      if (request.method === 'DELETE') {
        await revoke(route, context, input)
        send(200, { revoked: true })
        return true
      }
      const row = await store.begin({ ...fields, subjectId: context.subject.subjectId,
        method: context.subject.method, revision: context.authorizationRevision }).catch(nativePending)
      if (!row) throw conflict()
      send(201, report(row))
      return true
    }
    if (pathname !== `${ENROLLMENT_PATH}/terminal`) return false
    if (request.method !== 'POST') return false
    const input = await readJson(request, 24 * 1024)
    if (!CLUSTER_UID.test(input?.intent ?? '')) throw missing()
    const row = await store.pending(input.intent)
    const pushes = row?.connection_method === 'Outbound'
    const route = row && (pushes ? outbound && outboundRoute(outbound, row) : routes.get(row.route_id))
    if (!row || !boundRoute(route, row)) throw missing()
    const local = row.authentication_method === 'Local'
    if (!(local ? localAuth : terminal)) throw denied()
    const hostname = route.endpoint.hostname
    if (Object.keys(input).length === 1) {
      send(200, { ...(local ? { authentication: 'Local' } : { issuer, clientId: terminal.clientId }),
        chart, hostname, clusterName: route.clusterName, expectedClusterUid: route.expectedClusterUid, hosting: route.hosting,
        namespace: route.namespace, environmentId: route.environmentId, tenantId: route.tenantId,
        clientIdentity: route.clientIdentity, clientCa: route.clientCa, workloadInventory: route.scopes,
        ...(route.vmInventory ? { vmInventory: route.vmInventory } : {}),
        ingressPeers: route.ingressPeers, ...(pushes ? { outboundUrl: outbound.url.href, receiverCa: outbound.serverCa, receiverAddress: outbound.receiverAddress } : {}) })
      return true
    }
    if (!CLUSTER_UID.test(input.clusterUid ?? '') || (pushes && input.clusterUid === primaryClusterUid) ||
      (route.expectedClusterUid && input.clusterUid !== route.expectedClusterUid) ||
      typeof input.certificate !== 'string' || input.certificate.length > 4096 ||
      (input.grant !== undefined
        ? !pushes || !grantMaterial(input.grant) || !grantMaterial(input.verifier) || input.assertion !== undefined
        : row.enrollment_session_id || (local ? input.assertion !== undefined : typeof input.assertion !== 'string' || input.assertion.length > 12_288))) throw denied()
    let certificate
    try {
      certificate = new X509Certificate(input.certificate)
      if (pushes ? !outboundClientCertificate(certificate) : certificate.ca ||
        !(isIP(hostname) ? certificate.checkIP(hostname) : certificate.checkHost(hostname, { subject: 'never', wildcards: false })) ||
        !certificate.verify(certificate.publicKey) || !liveCertificate(certificate) ||
        Date.parse(certificate.validTo) > Date.now() + 31 * 86400_000) throw denied()
    } catch { throw denied() }
    if (input.grant !== undefined) {
      if (!await store.bindTerminalGrant({ intent: input.intent, clusterUid: input.clusterUid, certificate: certificate.toString(),
        peer: certificate.fingerprint256, digest: sha256(input.grant), challenge: sha256(input.verifier) })) throw denied()
      send(200, { registered: true })
      return true
    }
    let mapped
    if (local) {
      mapped = await operator(request, true)
      if (mapped.subject.method !== 'Local' || mapped.subject.subjectId !== row.subject_id) throw denied()
    } else {
      let claims
      try { claims = await verify(input.assertion) } catch { throw denied() }
      if (claims.sub !== row.subject_id || claims.nonce !== enrollmentNonce(input.intent, input.clusterUid, certificate.fingerprint256) ||
        claims.iat < Math.floor(row.created_at.getTime() / 1000) ||
        (Array.isArray(claims.aud) && claims.aud.length !== 1) ||
        (claims.azp !== undefined && claims.azp !== terminal.clientId)) throw denied()
      mapped = await identityMapper(claims)
    }
    if (!mapped?.permissions.includes(REGISTRATION_PERMISSION) || !scopedRoute(route, mapped.scope) ||
      mapped.authorizationRevision !== row.authorization_revision) throw denied()
    const binding = [input.intent, input.clusterUid, certificate.toString(), ...(pushes ? [certificate.fingerprint256] : [])]
    if (!await store.bind(...binding)) throw conflict()
    send(200, { registered: true })
    return true
  }
}
