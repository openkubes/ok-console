import { createHash, randomUUID } from 'node:crypto'
import { authorizeSecurityContext } from '../security/authorization.mjs'
import { validateCsrf } from '../security/session.mjs'
import { GRANT_ID } from '../accessGateway/credentials.mjs'
import { IssuerUnavailable, targetOf } from './issuer.mjs'
import { KubeconfigAuthorizationDenied, KubeconfigDenied } from '../kubeconfig/http.mjs'
import { serviceAccountPrincipal } from '../security/kubernetesDecisions.mjs'

// ADR-046 amendment (two-role access): plugin-free Developer kubeconfigs from native Secret-bound ServiceAccount tokens.
// The Console only issues and revokes; kubectl talks to the cluster API directly and Kubernetes RBAC stays authoritative.
// One isolated issuer per explicitly enabled cluster (see issuer.mjs). The routes mirror the Local gateway's:
//   GET  /api/console/v0/clusters/<id>/native-kubeconfig-availability
//   POST /api/console/v0/clusters/<id>/native-kubeconfig                 (CSRF; issues one credential)
//   POST /api/console/v0/clusters/<id>/native-kubeconfig-revoke[?grant=] (CSRF; one or all of the caller's credentials)
//   GET  /api/console/v0/clusters/<id>/native-kubeconfig-credentials
//   GET  /api/console/v0/native-access/mine                              (UAM-3a: the clusters where the caller has Native Access)
export const ACCESS_NAMESPACE = 'openkubes-access'
const ROUTE = /^\/api\/console\/v0\/clusters\/(cluster-[a-z0-9-]{1,63})\/native-kubeconfig(-availability|-revoke|-credentials)?$/
const MINE = '/api/console/v0/native-access/mine'
// UAM-3a decision D1: a federated user with Native Access and no Console access holds only this permission. It lets the
// session list and download its own kubeconfigs and releases no Console resource (R1 and every view need clusters.read).
export const NATIVE_KUBECONFIG_PERMISSION = 'native.kubeconfig'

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

// App Catalog M2 §6: a per-operation token is pinned like a kubeconfig token and additionally checked for its actual
// lifetime (`exp - iat` at most the requested 600 s and positive), its reported expiry (`status.expirationTimestamp`
// equal to `exp` within 5 s) and the remaining lifetime the next step needs. Refusal reasons: `overlong`,
// `insufficient-lifetime`, `claims-mismatch`.
export const CATALOG_TOKEN_SECONDS = 600
export class OperationTokenRefused extends Error {
  constructor(reason) {
    super(`The per-operation credential was refused (${reason}).`)
    this.name = 'OperationTokenRefused'
    this.reason = reason
  }
}
export function checkOperationToken(token, { mapping, anchor, audience, expirationTimestamp, seconds, requestedSeconds = CATALOG_TOKEN_SECONDS, minRemainingSeconds }) {
  let claims
  try { claims = claimsOf(token) } catch { throw new OperationTokenRefused('claims-mismatch') }
  const k = claims['kubernetes.io'] ?? {}
  const pinned = claims.sub === `system:serviceaccount:${ACCESS_NAMESPACE}:${mapping.serviceAccount.name}` &&
    k.namespace === ACCESS_NAMESPACE && k.serviceaccount?.name === mapping.serviceAccount.name &&
    k.serviceaccount?.uid === mapping.serviceAccount.uid && k.secret?.name === anchor.name && k.secret?.uid === anchor.uid &&
    Array.isArray(claims.aud) && claims.aud.length === 1 && claims.aud[0] === audience &&
    Number.isInteger(claims.iat) && Number.isInteger(claims.exp)
  if (!pinned) throw new OperationTokenRefused('claims-mismatch')
  const actualSeconds = claims.exp - claims.iat
  if (actualSeconds <= 0 || actualSeconds > requestedSeconds) throw new OperationTokenRefused('overlong')
  const reported = Date.parse(expirationTimestamp ?? '')
  if (!Number.isFinite(reported) || Math.abs(reported / 1000 - claims.exp) > 5) throw new OperationTokenRefused('claims-mismatch')
  if (claims.exp - seconds < minRemainingSeconds) throw new OperationTokenRefused('insufficient-lifetime')
  return { claims, actualSeconds, requestedSeconds, jti: typeof claims.jti === 'string' ? claims.jti : null }
}

// One UID-scoped anchor delete through a cluster's issuer, as the reconciler has always done it: a DELETE with a UID
// precondition, repeated once when accepted, so absence is confirmed by NotFound. Returns `absent`, `pending` (still
// there or not confirmed), `conflict` (another object holds the name: never deleted by name) or `unavailable`.
export async function deleteAnchorByUid(issuer, name, uid) {
  const remove = () => issuer.call({ method: 'DELETE', path: `/api/v1/namespaces/${ACCESS_NAMESPACE}/secrets/${name}`,
    body: { apiVersion: 'v1', kind: 'DeleteOptions', preconditions: { uid } } })
  let result
  try {
    result = await remove()
    if (result.status === 200 || result.status === 202) result = await remove()
  } catch (error) {
    return error instanceof IssuerUnavailable ? 'unavailable' : 'pending'
  }
  if (anchorGone(result)) return 'absent'
  if (result.status === 409) return 'conflict'
  return 'pending'
}

const kubeconfigFile = (profile, native, mapping, token) => JSON.stringify({
  apiVersion: 'v1', kind: 'Config',
  clusters: [{ name: native.clusterName, cluster: { server: profile.apiServer, 'certificate-authority-data': profile.apiCa } }],
  users: [{ name: mapping.serviceAccount.name, user: { token } }],
  contexts: [{ name: native.clusterName, context: { cluster: native.clusterName, user: mapping.serviceAccount.name,
    ...(mapping.namespace ? { namespace: mapping.namespace } : {}) } }],
  'current-context': native.clusterName,
}) + '\n'

// Interrupted issuance (process exit, lost anchor UID or audit) is recovered after this bound; a live request never takes
// that long because every Kubernetes call is bounded.
export const INTERRUPTED_AFTER_SECONDS = 300
export const RETRY_AFTER_SECONDS = 15
const anchorGone = result => result.status === 404 && result.json?.kind === 'Status' && result.json.reason === 'NotFound'
// A refused create created nothing; anything else (5xx, timeout) may have created the anchor.
const definitelyRefused = status => status >= 400 && status < 500 && status !== 408

const SUPER_ADMIN_CHECK_MS = 10_000
const SUPER_ADMIN_SERVICE_ACCOUNT = 'ok-super-admin'

export function createNativeAccess({ profiles, registry, store, kubeconfig, readCatalogue, authorize, sessions, expectedOrigin,
  environmentId, tenantId, now = Date.now, allowPeer = () => true, issuance = () => true, consoleMapping = async () => undefined }) {
  // UAM-3a: profiles may change at runtime (Console-managed onboarding): every use reads the current set.
  const currentProfiles = typeof profiles === 'function' ? profiles : () => profiles
  const byCluster = () => new Map([...currentProfiles().values()].filter(profile => profile.nativeIssuer).map(profile => [profile.nativeIssuer.clusterId, profile]))
  const request = { permission: 'clusters.read', environmentId, tenantId }
  const nativeOnly = { permission: NATIVE_KUBECONFIG_PERMISSION, environmentId, tenantId }

  // The authoritative target: the enabled profile with its ready issuer, verified by the kubeconfig service's native
  // fence (catalogue ownership, the one active enrollment of the pinned cluster UID, Pull or Outbound, with its pin,
  // fresh verified observation, session reauthorization). Runs before the journal and again immediately before Issued
  // is committed. Issuance alone also requires the enrollment lock check (023); revocation and reconciliation never
  // depend on it. Returns the target, or why it is unavailable:
  //   `not-offered` (404): native issuance is not enabled for this cluster or this installation (disabled profile,
  //     unreviewed lock functions), or the cluster's registration does not verify (revoked, replaced, re-pinned, UID,
  //     tenant or name mismatch);
  //   `forbidden` (403): the session no longer authorizes it;
  //   `issuer-starting` / `cluster-not-current` (503, transient, safe to show): the issuer is not ready yet, or the
  //     cluster's observation is not current right now.
  async function resolveTarget(clusterId, incoming, context) {
    const profile = byCluster().get(clusterId)
    const native = profile?.nativeIssuer
    if (issuance() !== true || !native?.enabled || native.disabling || !kubeconfig) return { unavailable: 'not-offered' }
    // No issuer (stopped by a disabled or replaced profile) is not offered; an issuer that is not ready yet (seed, renewal)
    // is transient.
    const issuer = registry.get(clusterId)
    if (!issuer || issuer.profile !== profile) return { unavailable: 'not-offered' }
    if (!issuer.ready()) return { unavailable: 'issuer-starting' }
    const reauthorize = () => authorize(incoming)
    let authorization
    try { authorization = await reauthorize() } catch { return { unavailable: 'forbidden' } }
    if (authorization?.allowed !== true || authorization.sessionId !== context.sessionId) return { unavailable: 'forbidden' }
    try {
      const { enrollment, binding } = await kubeconfig.prepare({ operation: 'native', clusterId, authorization, source: { readSnapshot: readCatalogue },
        now: () => new Date(now()), reauthorize })
      return { target: { profile, native, issuer, enrollment, binding } }
    } catch (error) {
      if (error instanceof KubeconfigAuthorizationDenied) return { unavailable: 'forbidden' }
      if (error instanceof KubeconfigDenied && error.reason !== 'OBSERVATION_UNVERIFIED') return { unavailable: 'not-offered' }
      return { unavailable: 'cluster-not-current' }
    }
  }
  const target = async (clusterId, incoming, context) => (await resolveTarget(clusterId, incoming, context)).target ?? null
  // ADR-046 amendment (final access model), decision 2: where the cluster owner enabled full administration (profile
  // `superAdmin`, written only from the owner's access setup), every enabled Local Super Admin of the tenant maps to
  // the owner-bound openkubes-access/ok-super-admin ServiceAccount; each issuance is journaled and audited per user and
  // grant like any other. Otherwise the file (GitOps) mapping wins; otherwise the Applied Console-owned assignments
  // (one shared ServiceAccount per user and cluster) in the same account shape. All are pinned by ServiceAccount name
  // and UID when the token is checked. Without the owner's switch no Super Admin mapping exists.
  // OK-269 Q1 follow-up: the owner's switch is read from the access setup at start, but the owner withdraws full
  // administration on the cluster (deleting the ClusterRoleBinding and ServiceAccount). So the mapping is offered only
  // while Kubernetes itself still grants the Super Admin ServiceAccount everything in kube-system (a
  // LocalSubjectAccessReview by this cluster's issuer, cached for SUPER_ADMIN_CHECK_MS). 'unknown' (issuer unready,
  // call failed) offers nothing and withdraws nothing.
  const superAdminChecks = new Map()
  async function superAdminState(native) {
    const cached = superAdminChecks.get(native.clusterId)
    if (cached && now() - cached.at < SUPER_ADMIN_CHECK_MS) return cached.state
    let state = 'unknown'
    try {
      const issuer = registry.get(native.clusterId)
      if (issuer?.ready()) {
        const response = await issuer.call({ method: 'POST', path: '/apis/authorization.k8s.io/v1/namespaces/kube-system/localsubjectaccessreviews',
          body: { apiVersion: 'authorization.k8s.io/v1', kind: 'LocalSubjectAccessReview', spec: { ...serviceAccountPrincipal(native.superAdmin.serviceAccount),
            resourceAttributes: { namespace: 'kube-system', verb: '*', group: '*', resource: '*' } } } })
        if (response?.status === 201) state = response.json?.status?.allowed === true && response.json.status.denied !== true ? 'allowed' : 'denied'
      }
    } catch { state = 'unknown' }
    if (state !== 'unknown') superAdminChecks.set(native.clusterId, { at: now(), state })
    return state
  }
  const superAdminMapping = async (native, subject) => native.superAdmin && subject.method === 'Local' && UUID.test(subject.subjectId) &&
    await store.superAdmin(accountIdOf(subject)) === true && await superAdminState(native) === 'allowed'
    ? Object.freeze({ providerId: subject.providerId, subjectId: subject.subjectId, serviceAccount: native.superAdmin.serviceAccount, superAdmin: true })
    : undefined
  const mappingFor = async (native, subject) => await superAdminMapping(native, subject) ??
    native.accounts.find(item => item.providerId === subject.providerId && item.subjectId === subject.subjectId) ??
    await consoleMapping(native.clusterId, subject)
  // An active, permitted account: a valid session with the existing kubeconfig permission, and an enabled Local account.
  const eligible = async (context) => Boolean(context?.subject && ['Local', 'OIDC'].includes(context.subject.method) &&
    (authorizeSecurityContext(context, request).allowed || authorizeSecurityContext(context, nativeOnly).allowed) &&
    (context.subject.method !== 'Local' || await store.accountEnabled(accountIdOf(context.subject))))

  async function issue(t, mapping, context, recheck, requestId) {
    const { profile, native, issuer } = t
    const { subject } = context
    const grantId = randomUUID()
    const anchorName = `${mapping.serviceAccount.name}-cred-${grantId.replaceAll('-', '')}`
    // The grant records the route of the enrollment it is issued on (for Outbound the enrollment's route_id), so the
    // 020 cluster guard and the reconciler find it from that enrollment. A Local Cluster grant has no enrollment: its
    // binding is the Local Cluster UID pin (030), and retireLocal withdraws it when that binding no longer holds.
    const local = native.local === true
    if (local !== (t.binding?.kind === 'Local')) return null
    const routeId = local ? null : t.enrollment.route_id
    const grant = { grant_id: grantId, account_id: accountIdOf(subject), revision: native.generation, lifetime_seconds: native.lifetimeSeconds,
      route_id: routeId, cluster_uid: profile.clusterUid, enrollment_id: local ? null : native.enrollmentId, binding: local ? 'Local' : 'Enrollment',
      service_account: mapping.serviceAccount.name, service_account_uid: mapping.serviceAccount.uid, anchor_name: anchorName }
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
      await store.settle(grantId, definitelyRefused(created.status) ? 'Revoked' : 'CleanupRequired', { requestId, reason: 'anchor-refused' })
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
    // Step 5: re-verify the target (network observation and catalogue stay outside SQL). Then, inside the issuance
    // transaction and under the account fence, recheck every mutable authorization with row locks, so each is current
    // at commit and serialized with its withdrawal: the Local account's enabled state and revision (role change, reset,
    // deactivation), the exact active enrollment (revocation, replacement, certificate or peer change) and the session
    // (logout, expiry, revocation). Only then commit Issued with its audit and release the bearer.
    let delivered = false
    try {
      const current = await recheck()
      const bound = local ? current?.binding?.kind === 'Local' && current.binding.clusterUid === profile.clusterUid : Boolean(current?.enrollment)
      delivered = bound && await store.issue(grantId, { requestId, expiresAt, authorized: async (db) => {
        if (subject.method === 'Local') {
          const { rows: [account] } = await db.query(`SELECT enabled, revision, super_admin FROM ok_identity.accounts WHERE id = $1 FOR SHARE`, [grant.account_id])
          if (account?.enabled !== true || `local:${grant.account_id}:${account.revision}` !== context.authorizationRevision) return false
          // The owner-authorized administration mapping holds only while the account is still a Super Admin.
          if (mapping.superAdmin && account.super_admin !== true) return false
        }
        // A Local Cluster binding is installation configuration (the UID pin, verified by the fence just now): there is
        // no enrollment row that a concurrent revocation could change, so only the enrollment lock is skipped.
        if (!local) {
          const row = current.enrollment
          // The shared row lock goes through the narrowly scoped definer function (023), so the issuing login needs no
          // UPDATE privilege on enrollments. The pin is the one the fence verified: the Pull server certificate, or the
          // Outbound connector's peer fingerprint.
          const method = row.connection_method
          const pin = method === 'Pull' ? row.server_certificate : method === 'Outbound' ? row.peer_fingerprint : null
          if (row.intent_id !== native.enrollmentId || row.route_id !== routeId || typeof pin !== 'string' || !pin) return false
          const { rows: [enrolled] } = await db.query(`SELECT ok_console.native_lock_binding($1, $2, $3, $4, $5, $6, $7) AS locked`,
            [routeId, native.enrollmentId, profile.clusterUid, environmentId, tenantId, method, pin])
          if (enrolled?.locked !== true) return false
        }
        const digest = /^sha256:([A-Za-z0-9_-]{43})$/.exec(context.sessionId ?? '')?.[1]
        if (!digest) return false
        // A Local session is locked directly (the canonical login sees its operator's sessions). An OIDC session goes
        // through the narrowly scoped definer function (019), which matches only an active OIDC session.
        if (subject.method === 'OIDC') {
          const { rows: [session] } = await db.query(`SELECT ok_console.native_lock_session($1) AS locked`, [digest])
          return session?.locked === true
        }
        const session = await db.query(`SELECT 1 FROM ok_console.sessions WHERE session_digest = $1 AND revoked_at IS NULL
            AND idle_expires_at > clock_timestamp() AND absolute_expires_at > clock_timestamp() FOR SHARE`, [digest])
        return session.rowCount === 1
      } })
    } catch { delivered = false }
    if (!delivered || !issuer.ready() || registry.get(native.clusterId) !== issuer) {
      await store.settle(grantId, 'RevokePending', { requestId, reason: 'delivery-cancelled' }).catch(() => {})
      return null
    }
    return { body: kubeconfigFile(profile, native, mapping, token), filename: `${native.clusterName}.kubeconfig`, expiresAt }
  }

  // Deletes pending anchors by UID, one cluster at a time and independently of the others. A grant is Revoked only
  // once its pinned anchor is confirmed absent: a UID-scoped DELETE answering NotFound (no Secret read access needed).
  async function reconcileCluster(clusterId) {
    const profile = byCluster().get(clusterId)
    if (!profile) return
    // Interrupted issuance: never minted from, never deleted by name. A known anchor UID is queued for deletion; an
    // unknown one needs the administrator cleanup of the journaled name.
    // A revoked or replaced enrollment withdraws every credential issued on it (issuance is already refused by 023).
    // Local Cluster credentials are withdrawn by retireLocal in reconcile(), never exempted.
    if (!profile.nativeIssuer.local) {
      await store.retire({ enrollmentId: profile.nativeIssuer.enrollmentId, clusterUid: profile.clusterUid, requestId: randomUUID() })
    }
    // OK-269 Q1 follow-up: credentials of withdrawn full administration are queued for revocation (and so stop counting
    // toward the per-user limit): all of them when the owner switch is off or Kubernetes denies the Super Admin
    // ServiceAccount, and those of an earlier ServiceAccount UID when it was re-created. Never on 'unknown'.
    const superAdmin = profile.nativeIssuer.superAdmin
    const state = superAdmin ? await superAdminState(profile.nativeIssuer) : 'denied'
    if (state !== 'unknown') {
      await store.retireServiceAccount({ clusterUid: profile.clusterUid, serviceAccount: SUPER_ADMIN_SERVICE_ACCOUNT,
        keepUid: state === 'allowed' ? superAdmin.serviceAccount.uid : null, requestId: randomUUID() })
    }
    for (const row of await store.interrupted(profile.clusterUid, INTERRUPTED_AFTER_SECONDS)) {
      await store.settle(row.grant_id, row.anchor_uid ? 'RevokePending' : 'CleanupRequired', { requestId: randomUUID(), reason: 'interrupted' })
    }
    const issuer = registry.get(clusterId)
    if (!issuer?.ready()) return
    for (const row of await store.pending(profile.clusterUid)) {
      const requestId = randomUUID()
      if (!row.anchor_uid) {
        await store.settle(row.grant_id, 'CleanupRequired', { requestId, reason: 'reconcile-unknown-uid' })
        continue
      }
      // Accepted is not absence: the helper repeats the UID-scoped DELETE to confirm; otherwise it stays pending.
      const outcome = await deleteAnchorByUid(issuer, row.anchor_name, row.anchor_uid)
      if (outcome === 'unavailable') return
      if (outcome === 'absent') await store.settle(row.grant_id, 'Revoked', { requestId, reason: 'reconcile' })
      else if (outcome === 'conflict') await store.settle(row.grant_id, 'CleanupRequired', { requestId, reason: 'reconcile-uid-mismatch' })
    }
  }

  // Local Cluster credentials whose binding no longer holds (another UID pin, or no enabled Local profile) are queued for
  // revocation first, on every pass, independently of any issuer; then every cluster's pass runs as before.
  const localUid = () => [...byCluster().values()].find(profile => profile.nativeIssuer.local && profile.nativeIssuer.enabled)?.clusterUid ?? null
  const reconcile = async () => {
    try { await store.retireLocal({ keepClusterUid: localUid(), requestId: randomUUID() }) } catch { /* retried on the next pass */ }
    await Promise.allSettled(registry.clusters().map(clusterId => reconcileCluster(clusterId)))
  }

  // App Catalog M2 §6: the personal Developer mapping only. The shared Super Admin mapping is skipped even where the owner
  // enabled it; a file and a Console mapping together are ambiguous; none is refused.
  async function personalMapping(native, subject) {
    const file = native.accounts.find(item => item.providerId === subject.providerId && item.subjectId === subject.subjectId)
    const assigned = await consoleMapping(native.clusterId, subject)
    if (file && assigned) return { refused: 'ambiguous' }
    const mapping = file ?? assigned
    if (!mapping || mapping.superAdmin || mapping.serviceAccount?.name === SUPER_ADMIN_SERVICE_ACCOUNT ||
      typeof mapping.serviceAccount?.uid !== 'string' || !mapping.serviceAccount.uid) return { refused: 'no-mapping' }
    return { mapping }
  }

  // UAM-3a: the enabled clusters where the caller has a Native Access mapping (file, Console-owned or the Super Admin
  // switch), names only. The download itself goes through the per-cluster routes with every existing check.
  async function mine(incoming, response) {
    const send = (status, body) => {
      response.writeHead(status, { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer',
        ...(body ? { 'Content-Type': 'application/json' } : {}) })
      response.end(body)
      return true
    }
    try {
      const url = new URL(incoming.url ?? '/', 'https://console.invalid')
      if (incoming.method !== 'GET' || url.search) return send(404)
      if (!allowPeer(incoming.socket)) return send(403)
      const context = await sessions.resolve(incoming.headers.cookie, { touch: false })
      if (!await eligible(context)) return send(403)
      const clusters = []
      for (const profile of byCluster().values()) {
        if (!profile.nativeIssuer.enabled || profile.nativeIssuer.disabling) continue
        if (await mappingFor(profile.nativeIssuer, context.subject)) clusters.push({ clusterId: profile.nativeIssuer.clusterId, clusterName: profile.nativeIssuer.clusterName })
      }
      clusters.sort((a, b) => a.clusterName.localeCompare(b.clusterName))
      return send(200, JSON.stringify({ clusters }))
    } catch {
      if (!response.headersSent) return send(503)
      response.destroy()
      return true
    }
  }

  const personal = Object.freeze({
    /** The verified target and the personal mapping, or `{ refused }`: forbidden, not-offered, issuer-starting,
     * cluster-not-current, ambiguous or no-mapping. Same eligibility and fence as kubeconfig issuance. */
    async resolve(clusterId, incoming, context) {
      if (!await eligible(context)) return { refused: 'forbidden' }
      const profile = byCluster().get(clusterId)
      if (!profile?.nativeIssuer) return { refused: 'not-offered' }
      const chosen = await personalMapping(profile.nativeIssuer, context.subject)
      if (chosen.refused) return chosen
      const resolved = await resolveTarget(clusterId, incoming, context)
      if (!resolved.target) return { refused: resolved.unavailable }
      return { target: resolved.target, mapping: chosen.mapping }
    },
    /** The pinned cluster UID of a native cluster (for audit of refusals before a target is resolved). */
    clusterUidOf: (clusterId) => byCluster().get(clusterId)?.clusterUid ?? null,
    /** The pinned API target of the resolved cluster, for requests with the personal token. */
    apiTarget: (t) => targetOf(t.profile),
    /**
     * One per-operation token. The caller has committed the start event with `anchorName` first. The issuer creates the
     * anchor; `onAnchor(uid)` must commit `anchor_created` before the TokenRequest. Throws OperationTokenRefused with
     * `anchor-unknown` (lost create result), `anchor-refused` (nothing created), `mint-refused`, `overlong`,
     * `insufficient-lifetime` or `claims-mismatch`. The anchor is never deleted here: the caller deletes it on every exit.
     */
    async mint(t, mapping, { anchorName, onAnchor, minRemainingSeconds, operationId }) {
      const { native, issuer } = t
      let created
      try {
        created = await issuer.call({ method: 'POST', path: `/api/v1/namespaces/${ACCESS_NAMESPACE}/secrets`, body: {
          apiVersion: 'v1', kind: 'Secret', type: 'Opaque', metadata: { name: anchorName, labels: {
            'openkubes.io/credential-anchor': mapping.serviceAccount.name, 'catalog.openkubes.io/operation': operationId } } } })
      } catch { throw new OperationTokenRefused('anchor-unknown') }
      const anchorUid = created.json?.metadata?.uid
      if (created.status !== 201 || typeof anchorUid !== 'string' || created.json?.metadata?.name !== anchorName) {
        throw new OperationTokenRefused(definitelyRefused(created.status) ? 'anchor-refused' : 'anchor-unknown')
      }
      await onAnchor(anchorUid)
      let minted
      try {
        minted = await issuer.call({ method: 'POST', path: `/api/v1/namespaces/${ACCESS_NAMESPACE}/serviceaccounts/${mapping.serviceAccount.name}/token`,
          body: { apiVersion: 'authentication.k8s.io/v1', kind: 'TokenRequest', spec: { audiences: [native.audience],
            expirationSeconds: CATALOG_TOKEN_SECONDS, boundObjectRef: { apiVersion: 'v1', kind: 'Secret', name: anchorName, uid: anchorUid } } } })
      } catch { throw new OperationTokenRefused('mint-refused') }
      if (minted.status !== 201 || typeof minted.json?.status?.token !== 'string') throw new OperationTokenRefused('mint-refused')
      const token = minted.json.status.token
      const checked = checkOperationToken(token, { mapping, anchor: { name: anchorName, uid: anchorUid }, audience: native.audience,
        expirationTimestamp: minted.json.status.expirationTimestamp, seconds: Math.floor(now() / 1000), minRemainingSeconds })
      return { token, anchorUid, jti: checked.jti, requestedSeconds: checked.requestedSeconds, actualSeconds: checked.actualSeconds,
        expiresAt: checked.claims.exp * 1000 }
    },
    /** UID-scoped anchor delete through the cluster's current issuer (see deleteAnchorByUid). */
    async deleteAnchor(clusterId, name, uid) {
      const issuer = registry.get(clusterId)
      if (!issuer?.ready()) return 'unavailable'
      return deleteAnchorByUid(issuer, name, uid)
    },
  })

  return {
    clusters: () => [...byCluster().keys()],
    reconcile,
    personal,
    async handler({ request: incoming, response }) {
      const pathname = new URL(incoming.url ?? '/', 'https://console.invalid').pathname
      if (pathname === MINE) return mine(incoming, response)
      const match = ROUTE.exec(pathname)
      if (!match) return false
      const requestId = randomUUID()
      const send = (status, body, headers = {}) => {
        response.writeHead(status, { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer',
          'X-Request-ID': requestId, ...(body && !headers['Content-Type'] ? { 'Content-Type': 'application/json' } : {}), ...headers })
        response.end(body)
        return true
      }
      const unavailable = reason => send(503, JSON.stringify({ error: { code: 'TEMPORARILY_UNAVAILABLE', reason } }),
        { 'Retry-After': String(RETRY_AFTER_SECONDS) })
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
        // Revocation works for the caller's own grants even while the cluster is unready; nothing else does.
        if (revoke || suffix === '-credentials') {
          const profile = byCluster().get(clusterId)
          if (!profile?.nativeIssuer) return send(404)
          const accountId = accountIdOf(context.subject)
          if (suffix === '-credentials') return send(200, JSON.stringify({ credentials: await store.list(accountId, profile.clusterUid) }))
          const count = await store.revoke(accountId, { clusterUid: profile.clusterUid, grantId: grant ?? undefined, requestId })
          if (grant !== null && count === 0) return send(404)
          void reconcile().catch(() => {})
          // Queued, not confirmed: the credential list shows Revoked once the anchor is confirmed absent.
          return send(202, JSON.stringify({ queued: count }))
        }
        // 404 NOT_PROVISIONED means exactly "no access for you on this cluster". Transient states answer 503
        // TEMPORARILY_UNAVAILABLE with a safe reason and Retry-After, so the page can say so and check again.
        const profile = byCluster().get(clusterId)
        const mapping = profile?.nativeIssuer ? await mappingFor(profile.nativeIssuer, context.subject) : undefined
        if (!mapping) return send(404, JSON.stringify({ error: { code: 'NOT_PROVISIONED' } }))
        const resolved = await resolveTarget(clusterId, incoming, context)
        if (resolved.unavailable === 'forbidden') return send(403)
        if (resolved.unavailable === 'not-offered') return send(404)
        if (!resolved.target) return unavailable(resolved.unavailable)
        const t = resolved.target
        if (suffix === '-availability') return send(200, JSON.stringify({ available: true, lifetimeSeconds: t.native.lifetimeSeconds,
          ...(mapping.superAdmin ? { access: 'cluster-admin' } : {}) }))
        const issued = await issue(t, mapping, context, () => target(clusterId, incoming, context), requestId)
        if (issued?.capped) return send(409, JSON.stringify({ error: { code: 'CREDENTIAL_LIMIT', limit: issued.limit } }))
        if (!issued) return unavailable('issuer-starting')
        return send(200, issued.body, { 'Content-Type': 'application/yaml',
          'Content-Disposition': `attachment; filename="${issued.filename}"`, 'X-Credential-Expires-At': issued.expiresAt })
      } catch {
        if (!response.headersSent) return unavailable('issuer-starting')
        response.destroy()
        return true
      }
    },
  }
}
