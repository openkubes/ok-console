import { randomUUID, X509Certificate } from 'node:crypto'
import { authorizeSecurityContext } from '../security/authorization.mjs'
import { validateCsrf } from '../security/session.mjs'
import { liveCertificate, outboundSource } from '../enrollment/outbound.mjs'
import { readHostingObservation } from '../ok162Pilot.mjs'
import { retiredCatalogueIds, resolveCatalogueConnection } from '../enrollment/project.mjs'
import { DEFAULT_STALE_AFTER_MS, observedStateDiagnostics } from '../adapters/openKubesObservedState.mjs'
import { CREDENTIAL_LABEL, GRANT_ID } from './credentials.mjs'

export function createGatewayConsoleAdapter({ profile, store, enrollment, sessions, expectedOrigin, readCatalogue, routes, outbound, primaryEndpoint, primaryClusterUid, allowPeer = () => true }) {
  const request = { permission: 'clusters.read', environmentId: profile.environmentId, tenantId: profile.tenantId }
  const eligibleUser = context => profile.operator.issuer === 'installation-local' &&
    context?.subject?.method === 'Local' && context.subject.providerId === profile.operator.issuer &&
    context.subject.subjectId === profile.operator.subject && authorizeSecurityContext(context, request).allowed

  async function activeConnection() {
    const scope = { environmentId: profile.environmentId, tenantIds: [profile.tenantId] }
    // Check conflicts before tenant filtering can hide a conflicting catalogue owner.
    const primary = await readCatalogue()
    if (primary.environment.id !== scope.environmentId || primary.sourceHealth?.freshness !== 'Current' ||
        observedStateDiagnostics(primary)?.withheldClusterCount) return false
    const rows = (await enrollment.eligible(scope)).filter(row =>
      (row.outbound_cluster_name ?? routes.get(row.route_id)?.clusterName ?? row.route_id) === profile.clusterName)
    if (rows.length !== 1) return false
    const [row] = rows
    if (!row.activated_at || row.revoked_at !== null || row.connection_method !== 'Outbound' ||
      row.environment_id !== profile.environmentId || row.tenant_id !== profile.tenantId ||
      row.intent_id !== profile.enrollmentId || row.route_id !== profile.routeId ||
      row.cluster_uid !== profile.clusterUid || !row.peer_fingerprint || !row.server_certificate) return false
    const retired = await enrollment.revokedPullRoutes(scope)
    const hidden = retiredCatalogueIds(primary, scope, retired, routes, primaryEndpoint, primaryClusterUid)
    const resolved = resolveCatalogueConnection({ primary, hidden, routes, outbound, row, primaryEndpoint, primaryClusterUid })
    if (!resolved || resolved.clusterId !== profile.clusterId) return false
    if (primary.clusters.some(item => item.name === profile.clusterName && item.id !== profile.clusterId)) return false
    if (resolved.previous) {
      // Only a migrated placeholder with both pre-existing identity pins can be replaced.
      const pull = routes.get(row.route_id)
      if (resolved.previous.name !== profile.clusterName || pull?.expectedClusterUid !== profile.clusterUid ||
          !pull.stableEvidenceId || pull.stableEvidenceId !== resolved.reference) return false
    }
    const peer = new X509Certificate(row.server_certificate)
    if (!liveCertificate(peer) || peer.fingerprint256 !== row.peer_fingerprint) return false
    const { evidenceId, reference } = resolved
    const now = Date.now()
    const observed = await readHostingObservation(outboundSource(row, now), primary, { evidenceId: reference }, false, {
      clusterId: profile.clusterId, clusterName: profile.clusterName, environment: profile.environmentId,
      tenant: profile.tenantId, evidenceId, profile: 'Kubernetes observation',
    })
    return observed?.freshness === 'Current' && observed.evidence.type === 'Observation' &&
      observed.evidence.classification === 'Current' &&
      [row.outbound_observed_at, observed.observedAt, observed.evidence.observedAt].every(value => {
        const age = now - Date.parse(value)
        return age >= 0 && age <= DEFAULT_STALE_AFTER_MS
      })
  }

  return {
    // OK-261: a credential is independent of browser sessions. Every use rechecks the pinned operator, the enabled
    // account, the profile revision (in find) and the active, freshly observed enrollment; native RBAC decides the rest.
    async authorize(token) {
      const row = await store.find(token)
      if (!row || profile.operator.issuer !== 'installation-local' || row.account_id !== profile.operator.subject) return null
      if (!await store.accountEnabled(row.account_id) || !await activeConnection()) return null
      // OK-262: last use for the credential inventory; a failure to record it never denies the request.
      await store.touch?.(row.grant_id).catch(() => {})
      return { revision: profile.revision, username: profile.username, grantId: row.grant_id }
    },
    // Explicit self-service revocation and the own credential inventory. Both work while the gateway or its worker is
    // unavailable. Without a grant the revocation covers every active credential of the account (OK-261); with
    // ?grant=<id> only that credential, and only if it belongs to the caller (OK-214 S1).
    async revokeHandler({ request, response }) {
      const requestId = randomUUID()
      const send = (status, body) => {
        response.writeHead(status, { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff',
          'Referrer-Policy': 'no-referrer', 'X-Request-ID': requestId, ...(body ? { 'Content-Type': 'application/json' } : {}) })
        response.end(body)
      }
      try {
        const base = '/api/console/v0/clusters/' + profile.clusterId + '/local-kubeconfig'
        const url = new URL(request.url ?? '/', 'https://console.invalid')
        const listing = url.pathname === base + '-credentials'
        const grant = url.searchParams.get('grant')
        if (listing ? request.method !== 'GET' || url.search : url.pathname !== base + '-revoke' || request.method !== 'POST' ||
          [...url.searchParams.keys()].some(key => key !== 'grant') || url.searchParams.getAll('grant').length > 1) return send(404)
        if (grant !== null && !GRANT_ID.test(grant)) return send(400)
        if (!allowPeer(request.socket)) return send(403)
        const context = await sessions.resolve(request.headers.cookie, { touch: false })
        if (!eligibleUser(context)) return send(403)
        if (listing) return send(200, JSON.stringify({ credentials: await store.list(context.subject.subjectId) }))
        if (!validateCsrf({ method: request.method, origin: request.headers.origin, expectedOrigin,
          token: request.headers['x-csrf-token'], context })) return send(403)
        if (grant === null) await store.revoke(context.subject.subjectId, requestId)
        else if (!await store.revokeGrant(context.subject.subjectId, grant, requestId)) return send(404)
        send(204)
      } catch {
        if (!response.headersSent) send(503)
        else response.destroy()
      }
    },
    audit: store.audit,
    async browserHandler({ request, response, publicOrigin, serverCa, verify, isActive, onStorageFailure = () => {} }) {
      const requestId = randomUUID()
      const raw = request.url
      const download = '/api/console/v0/clusters/' + profile.clusterId + '/local-kubeconfig'
      const availability = raw === download + '-availability'
      const operation = availability ? 'availability' : 'issue'
      const send = (status, body, headers = {}) => {
        response.writeHead(status, { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff',
          'Referrer-Policy': 'no-referrer', 'X-Request-ID': requestId, ...headers })
        response.end(body)
      }
      const deny = async status => {
        await store.audit({ requestId, operation, outcome: 'denied', status }).catch(error => { onStorageFailure(); throw error })
        send(status)
      }
      try {
        if ((!availability && raw !== download) || request.method !== (availability ? 'GET' : 'POST')) return await deny(404)
        if (!allowPeer(request.socket)) return await deny(403)
        const context = await sessions.resolve(request.headers.cookie, { touch: false })
        if (!eligibleUser(context)) return await deny(403)
        if (!availability && (!validateCsrf({ method: request.method, origin: request.headers.origin, expectedOrigin,
          token: request.headers['x-csrf-token'], context }) || request.headers['transfer-encoding'] !== undefined ||
          (request.headers['content-length'] !== undefined && request.headers['content-length'] !== '0'))) return await deny(403)
        if (!await activeConnection()) return await deny(404)
        if (!await verify() || !isActive()) return await deny(503)
        if (availability) return send(200, '{"available":true}', { 'Content-Type': 'application/json' })
        // OK-262: an optional label, e.g. the workstation. Sent as a header because the download has no body.
        const label = request.headers['x-credential-label']
        if (label !== undefined && (typeof label !== 'string' || !CREDENTIAL_LABEL.test(label))) return await deny(400)
        const issued = await store.issue(context, requestId, label === undefined ? {} : { label }).catch(error => { onStorageFailure(); throw error })
        if (issued?.capped) {
          await store.audit({ requestId, operation, outcome: 'denied', status: 409 }).catch(error => { onStorageFailure(); throw error })
          return send(409, JSON.stringify({ error: { code: 'CREDENTIAL_LIMIT', limit: issued.limit } }), { 'Content-Type': 'application/json' })
        }
        if (!issued) return await deny(403)
        const { token, expiresAt } = issued
        if (!isActive()) return send(503)
        const config = JSON.stringify({
          apiVersion: 'v1', kind: 'Config',
          clusters: [{ name: profile.clusterName, cluster: { server: publicOrigin, 'certificate-authority-data': serverCa } }],
          users: [{ name: 'openkubes-local', user: { token } }],
          contexts: [{ name: profile.clusterName, context: { cluster: profile.clusterName, user: 'openkubes-local', namespace: profile.namespace } }],
          'current-context': profile.clusterName,
        }) + '\n'
        send(200, config, { 'Content-Type': 'application/yaml', 'Content-Disposition': `attachment; filename="${profile.clusterName}.kubeconfig"`,
          'X-Credential-Expires-At': expiresAt ? new Date(expiresAt).toISOString() : 'never' })
      } catch {
        if (!response.headersSent) send(503)
        else response.destroy()
      }
    },
  }
}
