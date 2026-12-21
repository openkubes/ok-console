import { createHash, randomUUID } from 'node:crypto'
import { authorizeSecurityContext } from '../security/authorization.mjs'
import { validateCsrf } from '../security/session.mjs'
import { GRANT_ID } from '../accessGateway/credentials.mjs'
import { IssuerUnavailable } from './issuer.mjs'

// ADR-046 amendment (two-role access): plugin-free Developer kubeconfigs from native Secret-bound ServiceAccount tokens.
// The Console only issues and revokes; kubectl talks to the cluster API directly and Kubernetes RBAC stays authoritative.
// One isolated issuer per explicitly enabled cluster (see issuer.mjs). The routes mirror the Local gateway's:
//   GET  /api/console/v0/clusters/<id>/native-kubeconfig-availability
//   POST /api/console/v0/clusters/<id>/native-kubeconfig                 (CSRF; issues one credential)
//   POST /api/console/v0/clusters/<id>/native-kubeconfig-revoke[?grant=] (CSRF; one or all of the caller's credentials)
//   GET  /api/console/v0/clusters/<id>/native-kubeconfig-credentials
export const ACCESS_NAMESPACE = 'openkubes-access'
const ROUTE = /^\/api\/console\/v0\/clusters\/(cluster-[a-z0-9-]{1,63})\/native-kubeconfig(-availability|-revoke|-credentials)?$/

const claimsOf = token => JSON.parse(Buffer.from(String(token).split('.')[1] ?? '', 'base64url').toString('utf8'))
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

// Local accounts keep their UUID; any other subject gets a stable UUID derived from provider and subject.
export function accountIdOf(subject) {
  if (subject.method === 'Local' && UUID.test(subject.subjectId)) return subject.subjectId
  const hex = createHash('sha256').update(`ok-native-access:account:v1\0${subject.providerId}\0${subject.subjectId}`).digest('hex')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`
}

// Pin the minted token to the approved mapping and the journaled anchor before it is delivered.
export function checkDeveloperToken(token, { mapping, anchor, native, seconds }) {
  const claims = claimsOf(token)
  const k = claims['kubernetes.io'] ?? {}
  const valid = claims.sub === `system:serviceaccount:${ACCESS_NAMESPACE}:${mapping.serviceAccount.name}` &&
    k.namespace === ACCESS_NAMESPACE && k.serviceaccount?.name === mapping.serviceAccount.name &&
    k.serviceaccount?.uid === mapping.serviceAccount.uid && k.secret?.name === anchor.name && k.secret?.uid === anchor.uid &&
    Array.isArray(claims.aud) && claims.aud.length === 1 && claims.aud[0] === native.audience &&
    Number.isInteger(claims.iat) && Number.isInteger(claims.exp) && claims.exp - claims.iat <= native.lifetimeSeconds &&
    claims.exp > seconds
  if (!valid) throw new Error('The minted credential does not match the approved mapping.')
  return claims
}

const kubeconfig = (profile, native, mapping, token) => JSON.stringify({
  apiVersion: 'v1', kind: 'Config',
  clusters: [{ name: native.clusterName, cluster: { server: profile.apiServer, 'certificate-authority-data': profile.apiCa } }],
  users: [{ name: mapping.serviceAccount.name, user: { token } }],
  contexts: [{ name: native.clusterName, context: { cluster: native.clusterName, user: mapping.serviceAccount.name,
    ...(mapping.namespace ? { namespace: mapping.namespace } : {}) } }],
  'current-context': native.clusterName,
}) + '\n'

export function createNativeAccess({ profiles, registry, store, enrollment, sessions, expectedOrigin, environmentId, tenantId,
  now = Date.now, allowPeer = () => true }) {
  const byCluster = new Map([...profiles.values()].filter(profile => profile.nativeIssuer).map(profile => [profile.nativeIssuer.clusterId, profile]))
  const request = { permission: 'clusters.read', environmentId, tenantId }

  // The enabled profile, its ready issuer and the matching active enrollment (same route, enrollment and cluster UID).
  async function target(clusterId) {
    const profile = byCluster.get(clusterId)
    const native = profile?.nativeIssuer
    const issuer = native?.enabled ? registry.get(clusterId) : undefined
    if (!issuer || issuer.profile !== profile) return null
    const rows = (await enrollment.eligible({ environmentId, tenantIds: [tenantId] }))
      .filter(row => row.route_id === native.routeId && row.intent_id === native.enrollmentId)
    if (rows.length !== 1) return null
    const [row] = rows
    if (!row.activated_at || row.revoked_at !== null || row.cluster_uid !== profile.clusterUid ||
        row.environment_id !== environmentId || row.tenant_id !== tenantId) return null
    return { profile, native, issuer, row }
  }
  const mappingFor = (native, subject) => native.accounts.find(item => item.providerId === subject.providerId && item.subjectId === subject.subjectId)
  // An active, permitted account: a valid session with the existing kubeconfig permission, and an enabled Local account.
  const eligible = async (context) => Boolean(context?.subject && ['Local', 'OIDC'].includes(context.subject.method) &&
    authorizeSecurityContext(context, request).allowed &&
    (context.subject.method !== 'Local' || await store.accountEnabled(accountIdOf(context.subject))))

  async function issue(t, mapping, subject, requestId) {
    const { profile, native, issuer, row } = t
    const grantId = randomUUID()
    const anchorName = `${mapping.serviceAccount.name}-cred-${grantId.replaceAll('-', '')}`
    const grant = { grant_id: grantId, account_id: accountIdOf(subject), revision: native.generation, lifetime_seconds: native.lifetimeSeconds,
      route_id: native.routeId, cluster_uid: profile.clusterUid, enrollment_id: native.enrollmentId, environment_id: row.environment_id,
      tenant_id: row.tenant_id, service_account: mapping.serviceAccount.name, service_account_uid: mapping.serviceAccount.uid, anchor_name: anchorName }
    const journaled = await store.journal(grant, requestId)
    if (journaled.capped) return { capped: true, limit: journaled.limit }
    // Step 3: create the empty anchor. A refused create created nothing; a lost result needs administrator cleanup.
    let created
    try {
      created = await issuer.call({ method: 'POST', path: `/api/v1/namespaces/${ACCESS_NAMESPACE}/secrets`, body: {
        apiVersion: 'v1', kind: 'Secret', type: 'Opaque',
        metadata: { name: anchorName, labels: { 'openkubes.io/credential-anchor': mapping.serviceAccount.name } } } })
    } catch {
      await store.settle(grantId, 'CleanupRequired', { requestId, reason: 'anchor-unknown' })
      return null
    }
    const anchorUid = created.json?.metadata?.uid
    if (created.status !== 201 || typeof anchorUid !== 'string' || created.json?.metadata?.name !== anchorName) {
      await store.settle(grantId, created.status === 201 ? 'CleanupRequired' : 'Revoked', { requestId, reason: 'anchor-refused' })
      return null
    }
    if (await store.anchored(grantId, anchorUid) !== 'Starting') {
      // Fenced meanwhile (revoke-all or deactivation): never mint; the reconciler deletes the anchor by UID.
      return null
    }
    // Step 4: mint a token bound to this anchor by name and UID, then pin its claims.
    let token
    let expiresAt
    try {
      const minted = await issuer.call({ method: 'POST',
        path: `/api/v1/namespaces/${ACCESS_NAMESPACE}/serviceaccounts/${mapping.serviceAccount.name}/token`, body: {
          apiVersion: 'authentication.k8s.io/v1', kind: 'TokenRequest',
          spec: { audiences: [native.audience], expirationSeconds: native.lifetimeSeconds,
            boundObjectRef: { apiVersion: 'v1', kind: 'Secret', name: anchorName, uid: anchorUid } } } })
      if (minted.status !== 201) throw new Error('refused')
      token = minted.json?.status?.token
      const claims = checkDeveloperToken(token, { mapping, anchor: { name: anchorName, uid: anchorUid }, native, seconds: Math.floor(now() / 1000) })
      expiresAt = new Date(claims.exp * 1000).toISOString()
    } catch {
      await store.settle(grantId, 'RevokePending', { requestId, reason: 'mint-failed' })
      return null
    }
    // Step 5: recheck under the fence and commit Issued with its audit before the bearer leaves the process.
    let delivered = false
    try {
      delivered = await store.issue(grantId, { requestId, expiresAt, accountCheck: async (db) => subject.method !== 'Local' ||
        (await db.query(`SELECT enabled FROM ok_identity.accounts WHERE id = $1 FOR SHARE`, [grant.account_id])).rows[0]?.enabled === true })
    } catch { delivered = false }
    if (!delivered || !issuer.ready() || registry.get(native.clusterId) !== issuer) {
      await store.settle(grantId, 'RevokePending', { requestId, reason: 'delivery-cancelled' }).catch(() => {})
      return null
    }
    return { body: kubeconfig(profile, native, mapping, token), filename: `${native.clusterName}.kubeconfig`, expiresAt }
  }

  // Deletes pending anchors by UID, one cluster at a time and independently of the others.
  async function reconcileCluster(clusterId) {
    const profile = byCluster.get(clusterId)
    const issuer = registry.get(clusterId)
    if (!profile || !issuer?.ready()) return
    for (const row of await store.pending(profile.clusterUid)) {
      const requestId = randomUUID()
      if (!row.anchor_uid) {
        await store.settle(row.grant_id, 'CleanupRequired', { requestId, reason: 'reconcile-unknown-uid' })
        continue
      }
      let status
      try {
        ({ status } = await issuer.call({ method: 'DELETE', path: `/api/v1/namespaces/${ACCESS_NAMESPACE}/secrets/${row.anchor_name}`,
          body: { apiVersion: 'v1', kind: 'DeleteOptions', preconditions: { uid: row.anchor_uid } } }))
      } catch (error) {
        if (error instanceof IssuerUnavailable) return
        continue
      }
      if (status === 200 || status === 202 || status === 404) await store.settle(row.grant_id, 'Revoked', { requestId, reason: 'reconcile' })
      else if (status === 409) await store.settle(row.grant_id, 'CleanupRequired', { requestId, reason: 'reconcile-uid-mismatch' })
    }
  }

  const reconcile = async () => { await Promise.allSettled(registry.clusters().map(clusterId => reconcileCluster(clusterId))) }

  return {
    clusters: () => [...byCluster.keys()],
    reconcile,
    async handler({ request: incoming, response }) {
      const match = ROUTE.exec(new URL(incoming.url ?? '/', 'https://console.invalid').pathname)
      if (!match) return false
      const requestId = randomUUID()
      const send = (status, body, headers = {}) => {
        response.writeHead(status, { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer',
          'X-Request-ID': requestId, ...(body && !headers['Content-Type'] ? { 'Content-Type': 'application/json' } : {}), ...headers })
        response.end(body)
        return true
      }
      try {
        const [, clusterId, suffix = ''] = match
        const url = new URL(incoming.url, 'https://console.invalid')
        const revoke = suffix === '-revoke'
        const grant = revoke ? url.searchParams.get('grant') : null
        const read = suffix === '-availability' || suffix === '-credentials'
        if (incoming.method !== (read ? 'GET' : 'POST') || (url.search && !revoke) ||
          (revoke && ([...url.searchParams.keys()].some(key => key !== 'grant') || url.searchParams.getAll('grant').length > 1))) return send(404)
        if (grant !== null && !GRANT_ID.test(grant)) return send(400)
        if (!allowPeer(incoming.socket)) return send(403)
        const context = await sessions.resolve(incoming.headers.cookie, { touch: false })
        if (!await eligible(context)) return send(403)
        if (!read && (!validateCsrf({ method: incoming.method, origin: incoming.headers.origin, expectedOrigin,
          token: incoming.headers['x-csrf-token'], context }) || incoming.headers['transfer-encoding'] !== undefined ||
          (incoming.headers['content-length'] !== undefined && incoming.headers['content-length'] !== '0'))) return send(403)
        const t = await target(clusterId)
        const mapping = t && mappingFor(t.native, context.subject)
        // Revocation works for the caller's own grants even while the cluster is unready; nothing else does.
        if (revoke || suffix === '-credentials') {
          const profile = byCluster.get(clusterId)
          if (!profile?.nativeIssuer) return send(404)
          const accountId = accountIdOf(context.subject)
          if (suffix === '-credentials') return send(200, JSON.stringify({ credentials: await store.list(accountId, profile.clusterUid) }))
          const count = await store.revoke(accountId, { clusterUid: profile.clusterUid, grantId: grant ?? undefined, requestId })
          if (grant !== null && count === 0) return send(404)
          void reconcile().catch(() => {})
          return send(204)
        }
        if (!t || !t.issuer.ready()) return send(404)
        // Without an explicit mapping record the cluster page says "not provisioned on this cluster".
        if (!mapping) return send(404, JSON.stringify({ error: { code: 'NOT_PROVISIONED' } }))
        if (suffix === '-availability') return send(200, JSON.stringify({ available: true, lifetimeSeconds: t.native.lifetimeSeconds }))
        const issued = await issue(t, mapping, context.subject, requestId)
        if (issued?.capped) return send(409, JSON.stringify({ error: { code: 'CREDENTIAL_LIMIT', limit: issued.limit } }))
        if (!issued) return send(503)
        return send(200, issued.body, { 'Content-Type': 'application/yaml',
          'Content-Disposition': `attachment; filename="${issued.filename}"`, 'X-Credential-Expires-At': issued.expiresAt })
      } catch {
        if (!response.headersSent) return send(503)
        response.destroy()
        return true
      }
    },
  }
}
