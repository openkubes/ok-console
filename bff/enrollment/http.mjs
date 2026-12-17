import { createHash, X509Certificate } from 'node:crypto'
import { createRemoteJWKSet, jwtVerify } from 'jose'
import { isIP } from 'node:net'
import { ConsoleBffError } from '../contract.mjs'
import { validateCsrf } from '../security/session.mjs'
import { CLUSTER_UID, ENROLLMENT_PATH, PROOF_ORIGIN, REGISTRATION_PERMISSION } from './settings.mjs'

const denied = () => new ConsoleBffError(403, 'FORBIDDEN', 'This identity cannot enroll the selected cluster.')
const missing = () => new ConsoleBffError(404, 'NOT_FOUND', 'Enrollment is unavailable.')
const conflict = () => new ConsoleBffError(409, 'VALIDATION_FAILED', 'The enrollment is already in use or expired.')

export const enrollmentNonce = (intent, uid, fingerprint) => createHash('sha256')
  .update(JSON.stringify([PROOF_ORIGIN, intent, uid, fingerprint])).digest('base64url')

export const createEnrollmentHttp = ({ settings, store, identityMapper, authorize, origin, installer, primaryEndpoint, localAuth = false, verifyAssertion }) => {
  const { issuer, terminal, chart, routes } = settings
  const jwks = !terminal || verifyAssertion ? null : createRemoteJWKSet(terminal.jwks, { timeoutDuration: 4_000 })
  const verify = verifyAssertion ?? ((assertion) => jwtVerify(assertion, jwks, {
    issuer, audience: terminal.clientId, maxTokenAge: '5m', algorithms: ['RS256', 'ES256'],
    requiredClaims: ['iss', 'aud', 'sub', 'iat', 'exp', 'nonce'],
  }).then(({ payload }) => payload))
  const hash = createHash('sha256').update(installer).digest('hex')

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

  return async ({ request, response, pathname, readJson, send }) => {
    if (pathname === `${ENROLLMENT_PATH}/installer` && request.method === 'GET') {
      response.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' })
      response.end(installer)
      return true
    }
    if (pathname === ENROLLMENT_PATH && request.method === 'GET') {
      const { scope } = await operator(request)
      send(200, { routes: [...routes.values()].filter(route => scopedRoute(route, scope)).map(({ id, clusterName }) => ({ id, clusterName })) })
      return true
    }
    if (pathname === ENROLLMENT_PATH && (request.method === 'POST' || request.method === 'DELETE')) {
      const context = await operator(request, true)
      const input = await readJson(request, 1024)
      const route = routes.get(input?.routeId)
      if (!scopedRoute(route, context.scope)) throw denied()
      const fields = { routeId: route.id, environmentId: route.environmentId, tenantId: route.tenantId }
      if (request.method === 'DELETE') {
        if (route.endpoint.href === primaryEndpoint) {
          throw new ConsoleBffError(409, 'VALIDATION_FAILED', 'Move the primary catalogue to a different source before revoking this connection.')
        }
        if (!await store.revoke(fields)) throw missing()
        send(200, { revoked: true })
        return true
      }
      const row = await store.begin({ ...fields, subjectId: context.subject.subjectId,
        method: context.subject.method, revision: context.authorizationRevision })
      if (!row) throw conflict()
      send(201, { intent: row.intent_id, expiresAt: row.expires_at.toISOString(), installerSha256: hash })
      return true
    }
    if (pathname !== `${ENROLLMENT_PATH}/terminal`) return false
    if (request.method !== 'POST') return false
    const input = await readJson(request, 24 * 1024)
    if (!CLUSTER_UID.test(input?.intent ?? '')) throw missing()
    const row = await store.pending(input.intent)
    const route = row && routes.get(row.route_id)
    if (!row || !boundRoute(route, row)) throw missing()
    const local = row.authentication_method === 'Local'
    if (!(local ? localAuth : terminal)) throw denied()
    const hostname = route.endpoint.hostname
    if (Object.keys(input).length === 1) {
      send(200, { ...(local ? { authentication: 'Local' } : { issuer, clientId: terminal.clientId }),
        chart, hostname, clusterName: route.clusterName, expectedClusterUid: route.expectedClusterUid, hosting: route.hosting,
        namespace: route.namespace, environmentId: route.environmentId, tenantId: route.tenantId,
        clientIdentity: route.clientIdentity, clientCa: route.clientCa, workloadInventory: route.scopes,
        ingressPeers: route.ingressPeers })
      return true
    }
    if (!CLUSTER_UID.test(input.clusterUid ?? '') || (route.expectedClusterUid && input.clusterUid !== route.expectedClusterUid) ||
      typeof input.certificate !== 'string' || input.certificate.length > 4096 ||
      (local ? input.assertion !== undefined : typeof input.assertion !== 'string' || input.assertion.length > 12_288)) throw denied()
    let certificate
    try {
      certificate = new X509Certificate(input.certificate)
      if (certificate.ca || !(isIP(hostname) ? certificate.checkIP(hostname) : certificate.checkHost(hostname, { subject: 'never', wildcards: false })) ||
        !certificate.verify(certificate.publicKey) || Date.parse(certificate.validFrom) > Date.now() ||
        Date.parse(certificate.validTo) <= Date.now() || Date.parse(certificate.validTo) > Date.now() + 31 * 86400_000) throw denied()
    } catch { throw denied() }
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
    if (!await store.bind(input.intent, input.clusterUid, certificate.toString())) throw conflict()
    send(200, { registered: true })
    return true
  }
}
