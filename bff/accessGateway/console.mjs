import { randomUUID, X509Certificate } from 'node:crypto'
import { authorizeSecurityContext } from '../security/authorization.mjs'
import { validateCsrf } from '../security/session.mjs'
import { liveCertificate, outboundSource } from '../enrollment/outbound.mjs'
import { readHostingObservation } from '../ok162Pilot.mjs'
import { DEFAULT_STALE_AFTER_MS } from '../adapters/openKubesObservedState.mjs'

export function createGatewayConsoleAdapter({ profile, store, enrollment, sessions, expectedOrigin, primaryUid }) {
  const request = { permission: 'clusters.read', environmentId: profile.environmentId, tenantId: profile.tenantId }
  const eligibleUser = context => profile.operator.issuer === 'installation-local' &&
    context?.subject?.method === 'Local' && context.subject.providerId === profile.operator.issuer &&
    context.subject.subjectId === profile.operator.subject && authorizeSecurityContext(context, request).allowed

  async function activeConnection() {
    if (profile.clusterUid === primaryUid) return false
    const scope = { environmentId: profile.environmentId, tenantIds: [profile.tenantId] }
    const rows = (await enrollment.eligible(scope)).filter(row => row.activated_at && row.revoked_at === null &&
      (row.outbound_cluster_name ?? row.route_id) === profile.clusterName)
    if (rows.length !== 1) return false
    const [row] = rows
    if (row.connection_method !== 'Outbound' || row.intent_id !== profile.enrollmentId || row.route_id !== profile.routeId ||
      row.cluster_uid !== profile.clusterUid || !row.peer_fingerprint || !row.server_certificate) return false
    const peer = new X509Certificate(row.server_certificate)
    if (!liveCertificate(peer) || peer.fingerprint256 !== row.peer_fingerprint) return false
    const evidenceId = 'ev-' + profile.clusterName + '-hosting-state'
    const now = Date.now()
    const observed = await readHostingObservation(outboundSource(row, now), { evidence: [] }, { evidenceId }, false, {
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
    async authorize(token) {
      const row = await store.find(token)
      if (!row) return null
      const context = await sessions.resolveDigest(row.session_digest)
      if (!eligibleUser(context) || !await activeConnection()) return null
      return { revision: profile.revision, username: profile.username, grantId: row.grant_id }
    },
    audit: store.audit,
    async browserHandler({ request, response, publicOrigin, serverCa }) {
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
        await store.audit({ requestId, operation, outcome: 'denied', status })
        send(status)
      }
      try {
        if ((!availability && raw !== download) || request.method !== (availability ? 'GET' : 'POST')) return await deny(404)
        const context = await sessions.resolve(request.headers.cookie, { touch: false })
        if (!eligibleUser(context)) return await deny(403)
        if (!availability && (!validateCsrf({ method: request.method, origin: request.headers.origin, expectedOrigin,
          token: request.headers['x-csrf-token'], context }) || request.headers['transfer-encoding'] !== undefined ||
          (request.headers['content-length'] !== undefined && request.headers['content-length'] !== '0'))) return await deny(403)
        if (!await activeConnection()) return await deny(404)
        if (availability) return send(200, '{"available":true}', { 'Content-Type': 'application/json' })
        const token = await store.issue(context, requestId)
        if (!token) return await deny(403)
        const config = JSON.stringify({
          apiVersion: 'v1', kind: 'Config',
          clusters: [{ name: profile.clusterName, cluster: { server: publicOrigin, 'certificate-authority-data': serverCa } }],
          users: [{ name: 'openkubes-local', user: { token } }],
          contexts: [{ name: profile.clusterName, context: { cluster: profile.clusterName, user: 'openkubes-local', namespace: profile.namespace } }],
          'current-context': profile.clusterName,
        }) + '\n'
        send(200, config, { 'Content-Type': 'application/yaml', 'Content-Disposition': `attachment; filename="${profile.clusterName}.kubeconfig"` })
      } catch {
        if (!response.headersSent) send(503)
        else response.destroy()
      }
    },
  }
}
