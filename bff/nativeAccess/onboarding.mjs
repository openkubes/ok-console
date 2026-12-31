import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { kubernetesRequest } from '../../access-gateway/renewal.mjs'
import { ACCESS_NAMESPACE, CLUSTER_VIEWER, ISSUER, renderAccessSetup, SUPER_ADMIN_SERVICE_ACCOUNT, SYSTEM_NAMESPACE, WRITER } from '../accessAssignments/accessSetup.mjs'
import { DEFAULT_PROTECTED_NAMESPACES } from '../accessAssignments/protectedNamespaces.mjs'
import { API_AUDIENCE, validAudience } from '../kubeconfig/profiles.mjs'
import { checkIssuerToken, failureOf, ISSUER_HEALTH, ISSUER_LIFETIME_SECONDS, writerProfileOf } from './issuer.mjs'
import { OnboardingConflict } from './onboardingStore.mjs'
import { onboardingScript } from './onboardingScript.mjs'

// UAM-3a (ADR-052 §16.3, §16.5, §16.6; decisions D3, D4, D8): attended, owner-authorized onboarding of a registered
// cluster or the Local Cluster, without a Secret edit or a restart.
//   start    Super Admin (fresh authentication): a single-use code bound to the cluster, its pinned UID and its enrollment
//            (or the Local pin), valid 30 minutes, stored as a hash; the owner script is returned once.
//   submit   cluster owner (the script): refused, storing nothing but the refusal reason, unless the code is valid and
//            consumed, the token claims match exactly, both tokens authenticate over the submitted CA, the cluster's
//            kube-system UID is the registered pin, both identities hold exactly the access setup (positive and negative
//            access reviews) and the setup objects match what the Console renders (D4). Bootstrap tokens stay in memory.
//   approve  Super Admin (fresh authentication): both identities renew once from the bootstrap tokens; only then is the
//            profile generation stored and the renewed tokens sealed in custody. The bootstrap tokens are discarded.
//   disable  every assignment and kubeconfig on the cluster is requested for removal; issuance stops at once. Disabled
//            only after every removal is confirmed.
export const CODE_WINDOW_SECONDS = 30 * 60
export const MIN_BOOTSTRAP_SECONDS = 45 * 60
const RENEWAL_MARGIN_SECONDS = 10 * 60
const MAX_BODY = 256 * 1024
const SUBMIT_PATH = '/api/console/v0/native-access/onboarding/submit'
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const CODE = /^okon_[A-Za-z0-9_-]{43}$/
const CLUSTER_ID = /^cluster-[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?$/

export class OnboardingError extends Error {
  constructor(status, code) { super(code); this.status = status; this.code = code }
}

export const codeHash = code => createHash('sha256').update(code).digest('hex')
const pemOf = value => String(value ?? '').replace(/\r\n/g, '\n').trim() + '\n'
const caFingerprint = pem => createHash('sha256').update(pemOf(pem)).digest('hex')
const subjectOf = name => `system:serviceaccount:${SYSTEM_NAMESPACE}:${name}`

// Access reviews every Console identity must be denied: the access setup grants none of these (no silent elevation).
// UAM-3b: the writer creates ClusterRoleBindings (to the cluster viewer only; the writer guard fixes their shape), the
// issuer never; neither may bind any other ClusterRole.
const FORBIDDEN = [
  { verb: '*', group: '*', resource: '*' },
  { verb: 'escalate', group: 'rbac.authorization.k8s.io', resource: 'clusterroles' },
  { verb: 'bind', group: 'rbac.authorization.k8s.io', resource: 'clusterroles', name: 'cluster-admin' },
  { verb: 'bind', group: 'rbac.authorization.k8s.io', resource: 'clusterroles', name: 'admin' },
  { verb: 'bind', group: 'rbac.authorization.k8s.io', resource: 'clusterroles', name: 'edit' },
  { verb: 'bind', group: 'rbac.authorization.k8s.io', resource: 'clusterroles', name: 'view' },
  { verb: 'update', group: 'rbac.authorization.k8s.io', resource: 'clusterrolebindings' },
  { verb: 'patch', group: 'rbac.authorization.k8s.io', resource: 'clusterrolebindings' },
  { verb: 'impersonate', group: '', resource: 'users' },
  { verb: 'get', group: '', resource: 'secrets', namespace: 'kube-system' },
  { verb: 'list', group: '', resource: 'secrets', namespace: 'default' },
  { verb: 'create', group: '', resource: 'pods', namespace: 'kube-system' },
  { verb: 'create', group: '', resource: 'serviceaccounts', subresource: 'token', namespace: 'kube-system' },
  { verb: 'update', group: 'admissionregistration.k8s.io', resource: 'validatingadmissionpolicies' },
  { verb: 'delete', group: 'admissionregistration.k8s.io', resource: 'validatingadmissionpolicybindings' },
]
const FORBIDDEN_FOR = {
  [ISSUER]: [{ verb: 'create', group: 'rbac.authorization.k8s.io', resource: 'clusterrolebindings' },
    { verb: 'delete', group: 'rbac.authorization.k8s.io', resource: 'clusterrolebindings' },
    { verb: 'bind', group: 'rbac.authorization.k8s.io', resource: 'clusterroles', name: CLUSTER_VIEWER }],
  [WRITER]: [],
}
// And what each must be allowed (the setup is applied).
const REQUIRED = {
  [ISSUER]: [
    { verb: 'create', group: '', resource: 'serviceaccounts', subresource: 'token', namespace: ACCESS_NAMESPACE },
    { verb: 'create', group: 'authorization.k8s.io', resource: 'localsubjectaccessreviews', namespace: 'default' },
  ],
  [WRITER]: [
    { verb: 'list', group: 'rbac.authorization.k8s.io', resource: 'rolebindings' },
    { verb: 'create', group: '', resource: 'serviceaccounts', namespace: ACCESS_NAMESPACE },
    // UAM-3b: the cluster-wide read of all-namespaces assignments.
    { verb: 'create', group: 'rbac.authorization.k8s.io', resource: 'clusterrolebindings' },
    { verb: 'bind', group: 'rbac.authorization.k8s.io', resource: 'clusterroles', name: CLUSTER_VIEWER },
  ],
}

// Expected ⊆ actual: every field the Console renders is present with the same value (the API server adds defaults).
export function contains(actual, expected) {
  if (Array.isArray(expected)) return Array.isArray(actual) && actual.length === expected.length && expected.every((item, i) => contains(actual[i], item))
  if (expected && typeof expected === 'object') return !!actual && typeof actual === 'object' && Object.entries(expected).every(([key, value]) => contains(actual[key], value))
  return actual === expected
}

const PATHS = {
  ServiceAccount: o => `/api/v1/namespaces/${o.metadata.namespace}/serviceaccounts/${o.metadata.name}`,
  Role: o => `/apis/rbac.authorization.k8s.io/v1/namespaces/${o.metadata.namespace}/roles/${o.metadata.name}`,
  RoleBinding: o => `/apis/rbac.authorization.k8s.io/v1/namespaces/${o.metadata.namespace}/rolebindings/${o.metadata.name}`,
  ClusterRole: o => `/apis/rbac.authorization.k8s.io/v1/clusterroles/${o.metadata.name}`,
  ClusterRoleBinding: o => `/apis/rbac.authorization.k8s.io/v1/clusterrolebindings/${o.metadata.name}`,
  ValidatingAdmissionPolicy: o => `/apis/admissionregistration.k8s.io/v1/validatingadmissionpolicies/${o.metadata.name}`,
  ValidatingAdmissionPolicyBinding: o => `/apis/admissionregistration.k8s.io/v1/validatingadmissionpolicybindings/${o.metadata.name}`,
}
// Independent qualification m8: extra fields are tolerated as API defaults, except those that narrow or switch off an
// admission guard: a selector, exclusion or match condition the Console did not render.
const extraSelection = (actual, expected) => Object.keys(actual?.matchLabels ?? {}).length > Object.keys(expected?.matchLabels ?? {}).length
  || (actual?.matchExpressions?.length ?? 0) > (expected?.matchExpressions?.length ?? 0)
const narrowsMatch = (actual, expected = {}) => Boolean(actual) && (
  extraSelection(actual.namespaceSelector, expected.namespaceSelector) || extraSelection(actual.objectSelector, expected.objectSelector)
  || (!expected.excludeResourceRules?.length && actual.excludeResourceRules?.length > 0)
  || (!expected.resourceRules && actual.resourceRules?.length > 0))
export function narrowsGuard(kind, actual, expected) {
  if (kind === 'ValidatingAdmissionPolicy') {
    return (!expected.spec?.matchConditions?.length && actual?.spec?.matchConditions?.length > 0)
      || narrowsMatch(actual?.spec?.matchConstraints, expected.spec?.matchConstraints)
  }
  if (kind === 'ValidatingAdmissionPolicyBinding') return narrowsMatch(actual?.spec?.matchResources, expected.spec?.matchResources)
  return false
}

const COMPARED = { Role: ['rules'], ClusterRole: ['rules'], RoleBinding: ['roleRef', 'subjects'], ClusterRoleBinding: ['roleRef', 'subjects'],
  ValidatingAdmissionPolicy: ['spec'], ValidatingAdmissionPolicyBinding: ['spec'], ServiceAccount: [] }

/**
 * D4 drift check: the writer reads each setup object it may read by name and compares it with the rendered one. Returns
 * the names that differ or are missing ([] when the setup matches). The ok-super-admin ServiceAccount in
 * openkubes-access is read through the writer's list there.
 */
export async function setupDrift(call, expected) {
  const drift = []
  for (const object of expected) {
    const path = PATHS[object.kind]?.(object)
    if (!path || (object.kind === 'ServiceAccount' && object.metadata.namespace === ACCESS_NAMESPACE)) continue
    const { status, json } = await call({ method: 'GET', path })
    if (status !== 200 || !COMPARED[object.kind].every(field => contains(json?.[field], object[field])) || narrowsGuard(object.kind, json, object)) {
      drift.push(`${object.kind}/${object.metadata.name}`)
    }
  }
  return drift
}

export function createOnboarding({ store, live, catalogue, custody, assignments, credentials, origin, protectedNamespaces = DEFAULT_PROTECTED_NAMESPACES,
  request = kubernetesRequest, now = Date.now, random = randomBytes, onChange = async () => {}, log = () => {} }) {
  const seconds = () => Math.floor(now() / 1000)
  // Verified bootstrap tokens by request ID, until approval, rejection or the end of the approval window. Memory only.
  const held = new Map()
  let pendingCache = []
  const forget = id => held.delete(id)
  const sweep = () => { for (const [id, entry] of held) if (entry.until <= seconds()) held.delete(id) }

  const sourceOf = clusterId => {
    const profile = [...live.get().values()].find(item => item.nativeIssuer?.clusterId === clusterId)
    return profile ? (profile.nativeIssuer.source === 'Console' ? 'Console' : 'ProfileFile') : undefined
  }

  async function catalogueEntry(clusterId) {
    const entry = (await catalogue()).find(item => item.clusterId === clusterId)
    if (!entry) throw new OnboardingError(404, 'UNKNOWN_CLUSTER')
    return entry
  }

  async function view() {
    sweep()
    const pending = await store.pending()
    pendingCache = pending
    const managed = await store.liveProfiles()
    return {
      requests: pending.map(row => ({ id: row.id, clusterId: row.cluster_id, kind: row.kind, state: row.state, audience: row.audience,
        superAdminClusterAdmin: row.super_admin_cluster_admin, createdAt: new Date(row.created_at).toISOString(),
        expiresAt: new Date(row.expires_at).toISOString(), ...(row.submission ? { submission: summaryOf(row.submission) } : {}),
        ...(row.state === 'Submitted' && !held.has(row.id) ? { submissionLost: true } : {}) })),
      profiles: managed.map(row => ({ clusterId: row.cluster_id, generation: row.generation, state: row.state, audience: row.audience,
        apiServer: row.api_server, caSha256: caFingerprint(row.api_ca), approvedAt: new Date(row.approved_at).toISOString(),
        fullAdministration: Boolean(row.super_admin_sa_uid),
        ...(row.disable_requested_at ? { disableRequestedAt: new Date(row.disable_requested_at).toISOString() } : {}) })),
    }
  }
  // The non-secret part of a submission shown for approval (the CA itself is not repeated, only its fingerprint).
  const summaryOf = submission => ({ apiServer: submission.apiServer, caSha256: submission.caSha256, audience: submission.audience,
    issuerUid: submission.issuerUid, writerUid: submission.writerUid, ...(submission.superAdminUid ? { superAdminUid: submission.superAdminUid } : {}),
    tokensExpireAt: submission.tokensExpireAt, checks: submission.checks, ...(submission.changes ? { changes: submission.changes } : {}) })

  async function start(actor, input, correlationId) {
    if (!input || typeof input !== 'object' || Array.isArray(input) ||
      Object.keys(input).some(key => !['clusterId', 'audience', 'superAdminClusterAdmin'].includes(key))) throw new OnboardingError(400, 'INVALID')
    const { clusterId, superAdminClusterAdmin = false } = input
    if (typeof clusterId !== 'string' || !CLUSTER_ID.test(clusterId) || typeof superAdminClusterAdmin !== 'boolean') throw new OnboardingError(400, 'INVALID')
    const entry = await catalogueEntry(clusterId)
    const source = sourceOf(clusterId)
    // D8: one credential source per cluster; a profile-file cluster is managed in its file.
    if (source === 'ProfileFile') throw new OnboardingError(409, 'FILE_PROFILE')
    const current = await store.profile(clusterId)
    if (current?.state === 'DisablePending') throw new OnboardingError(409, 'CLUSTER_DISABLING')
    const kind = current ? 'Renew' : 'Setup'
    const audience = input.audience ?? current?.audience ?? API_AUDIENCE
    if (!validAudience(audience)) throw new OnboardingError(400, 'INVALID_AUDIENCE')
    const code = `okon_${random(32).toString('base64url')}`
    let row
    try {
      row = await store.start({ id: randomUUID(), clusterId, kind, binding: entry.binding, clusterUid: entry.clusterUid, enrollmentId: entry.enrollmentId,
        audience, superAdminClusterAdmin, codeHash: codeHash(code), windowSeconds: CODE_WINDOW_SECONDS }, { actorId: actor.id, correlationId, actorCurrent: actor.current })
    } catch (error) {
      if (error instanceof OnboardingConflict) throw new OnboardingError(error.code === 'ACTOR_CHANGED' ? 403 : 409, error.code)
      throw error
    }
    const script = onboardingScript({ origin, code, cluster: { name: entry.clusterName, uid: entry.clusterUid }, audience, kind,
      expiresAt: new Date(row.expires_at).toISOString(), superAdmin: superAdminClusterAdmin,
      accessSetup: renderAccessSetup({ protectedNamespaces, superAdminClusterAdmin, audience }).map(object => JSON.stringify(object, null, 2)).join('\n---\n') })
    return { request: { id: row.id, clusterId, kind, state: row.state, audience, expiresAt: new Date(row.expires_at).toISOString() }, code, script }
  }

  // ---- owner submission --------------------------------------------------------------------------------------------
  const FIELDS = ['issuerToken', 'writerToken', 'issuerUid', 'writerUid', 'superAdminUid', 'apiServer', 'apiCa', 'audience']
  function parseSubmission(body) {
    const params = new URLSearchParams(body)
    if ([...params.keys()].some(key => !FIELDS.includes(key)) || FIELDS.some(key => params.getAll(key).length > 1)) return undefined
    const value = key => (params.get(key) ?? '').trim()
    const fields = Object.fromEntries(FIELDS.map(key => [key, value(key)]))
    if (!UUID.test(fields.issuerUid) || !UUID.test(fields.writerUid) || fields.issuerUid === fields.writerUid ||
      (fields.superAdminUid && !UUID.test(fields.superAdminUid)) || !/^https:\/\/[^\s/?#@]+(\/[^\s?#]*)?$/.test(fields.apiServer) ||
      !fields.apiCa.includes('-----BEGIN CERTIFICATE-----') || fields.apiCa.length > 64 * 1024 || !validAudience(fields.audience)) return undefined
    return { ...fields, apiServer: fields.apiServer.replace(/\/$/, ''), apiCa: pemOf(fields.apiCa) }
  }

  async function verify(row, fields) {
    if (!fields) return { refusal: 'invalid-submission' }
    if (fields.audience !== row.audience) return { refusal: 'audience-mismatch' }
    if (Boolean(fields.superAdminUid) !== row.super_admin_cluster_admin) return { refusal: 'super-admin-mismatch' }
    const t = seconds()
    let issuerClaims, writerClaims
    try {
      issuerClaims = checkIssuerToken({ serviceAccount: { name: ISSUER, uid: fields.issuerUid }, audience: row.audience }, fields.issuerToken, t)
      writerClaims = checkIssuerToken({ serviceAccount: { name: WRITER, uid: fields.writerUid }, audience: row.audience }, fields.writerToken, t)
    } catch { return { refusal: 'token-claims-mismatch' } }
    if (Math.min(issuerClaims.exp, writerClaims.exp) - t < MIN_BOOTSTRAP_SECONDS) return { refusal: 'token-lifetime-short' }
    const target = { apiOrigin: fields.apiServer, apiCa: fields.apiCa }
    const as = token => options => request(target, { ...options, bearer: token })
    const asIssuer = as(fields.issuerToken)
    const asWriter = as(fields.writerToken)
    let answered
    try {
      // Each token authenticates as exactly its ServiceAccount over the submitted CA.
      for (const [call, name, uid] of [[asIssuer, ISSUER, fields.issuerUid], [asWriter, WRITER, fields.writerUid]]) {
        const { status, json } = await call({ method: 'POST', path: '/apis/authentication.k8s.io/v1/selfsubjectreviews',
          body: { apiVersion: 'authentication.k8s.io/v1', kind: 'SelfSubjectReview' } })
        answered = status
        if (status === 401) return { refusal: 'token-rejected' }
        const user = json?.status?.userInfo
        if (status !== 201 || user?.username !== subjectOf(name) || user?.uid !== uid) return { refusal: 'identity-mismatch' }
      }
      answered = undefined
      const { status, json } = await asWriter({ method: 'GET', path: '/api/v1/namespaces/kube-system' })
      answered = status
      if (status !== 200 || json?.metadata?.uid !== row.cluster_uid) return { refusal: 'cluster-uid-mismatch' }
      // Least privilege: no forbidden access, every required access present.
      for (const [call, name] of [[asIssuer, ISSUER], [asWriter, WRITER]]) {
        const review = async attributes => {
          const result = await call({ method: 'POST', path: '/apis/authorization.k8s.io/v1/selfsubjectaccessreviews',
            body: { apiVersion: 'authorization.k8s.io/v1', kind: 'SelfSubjectAccessReview', spec: { resourceAttributes: attributes } } })
          answered = result.status
          if (result.status !== 201 || typeof result.json?.status?.allowed !== 'boolean') throw new Error('review failed')
          return result.json.status.allowed
        }
        for (const attributes of [...FORBIDDEN, ...FORBIDDEN_FOR[name]]) if (await review(attributes)) return { refusal: 'excess-privilege' }
        for (const attributes of REQUIRED[name]) if (!await review(attributes)) return { refusal: 'setup-incomplete' }
      }
      answered = undefined
      const expected = renderAccessSetup({ protectedNamespaces, superAdminClusterAdmin: row.super_admin_cluster_admin, audience: row.audience })
      if ((await setupDrift(asWriter, expected)).length) return { refusal: 'setup-drift' }
      const { status: listed, json: accounts } = await asWriter({ method: 'GET', path: `/api/v1/namespaces/${ACCESS_NAMESPACE}/serviceaccounts` })
      answered = listed
      if (listed !== 200 || !Array.isArray(accounts?.items)) throw new Error('list failed')
      const account = accounts.items.find(item => item?.metadata?.name === SUPER_ADMIN_SERVICE_ACCOUNT)
      if (row.super_admin_cluster_admin) {
        if (account?.metadata?.uid !== fields.superAdminUid) return { refusal: 'super-admin-mismatch' }
      } else {
        // Independent qualification M2: with the switch off, full administration from an earlier setup must be gone
        // (the script removes it), so Renew can withdraw it.
        const { status: bound } = await asWriter({ method: 'GET', path: '/apis/rbac.authorization.k8s.io/v1/clusterrolebindings/openkubes-super-admin' })
        answered = bound
        if (bound !== 404) {
          if (bound !== 200) throw new Error('get failed')
          return { refusal: 'super-admin-present' }
        }
        if (account) return { refusal: 'super-admin-present' }
      }
      answered = undefined
    } catch (error) {
      const reason = failureOf(error, answered)
      return { refusal: reason === ISSUER_HEALTH.unreachable ? 'api-unreachable' : reason === ISSUER_HEALTH.untrusted ? 'api-untrusted' : 'verification-failed' }
    }
    const entry = await catalogueEntry(row.cluster_id).catch(() => undefined)
    if (!entry || entry.clusterUid !== row.cluster_uid || (entry.enrollmentId ?? null) !== (row.enrollment_id ?? null)) return { refusal: 'registration-changed' }
    const profileRow = rowFor(row, fields, entry, { id: randomUUID(), generation: 1 })
    if (!live.candidate(profileRow)) return { refusal: 'profile-invalid' }
    const previous = row.kind === 'Renew' ? await store.profile(row.cluster_id) : undefined
    const changes = previous ? ['apiServer', 'caSha256', 'audience', 'issuerUid', 'writerUid', 'superAdminUid'].filter(key => ({
      apiServer: previous.api_server !== fields.apiServer, caSha256: caFingerprint(previous.api_ca) !== caFingerprint(fields.apiCa),
      audience: previous.audience !== fields.audience, issuerUid: previous.issuer_sa_uid !== fields.issuerUid,
      writerUid: previous.writer_sa_uid !== fields.writerUid, superAdminUid: (previous.super_admin_sa_uid ?? '') !== fields.superAdminUid })[key]) : undefined
    const approveBy = Math.min(issuerClaims.exp, writerClaims.exp) - RENEWAL_MARGIN_SECONDS
    return {
      submission: { apiServer: fields.apiServer, apiCa: fields.apiCa, caSha256: caFingerprint(fields.apiCa), audience: fields.audience,
        issuerUid: fields.issuerUid, writerUid: fields.writerUid, ...(fields.superAdminUid ? { superAdminUid: fields.superAdminUid } : {}),
        tokensExpireAt: new Date(Math.min(issuerClaims.exp, writerClaims.exp) * 1000).toISOString(),
        checks: ['claims', 'authenticated', 'cluster-uid', 'least-privilege', 'setup-matches'], ...(changes ? { changes } : {}) },
      approveBy,
      tokens: { issuer: fields.issuerToken, writer: fields.writerToken, until: approveBy },
    }
  }

  // The profile row an approval stores (also the candidate validated at submission).
  const rowFor = (request, fields, entry, { id, generation }) => ({ id, cluster_id: request.cluster_id, cluster_name: entry.clusterName,
    binding: request.binding, route_id: request.binding === 'Pull' ? entry.routeId : request.binding === 'Outbound' ? entry.clusterName : null,
    cluster_uid: request.cluster_uid, enrollment_id: request.enrollment_id ?? null, api_server: fields.apiServer, api_ca: fields.apiCa,
    audience: request.audience, issuer_sa_uid: fields.issuerUid, writer_sa_uid: fields.writerUid, super_admin_sa_uid: fields.superAdminUid || null,
    generation, state: 'Active' })

  async function submit(code, body) {
    if (typeof code !== 'string' || !CODE.test(code)) return { status: 404 }
    const fields = parseSubmission(body)
    let tokens
    const result = await store.consume(codeHash(code), async (row) => {
      const outcome = await verify(row, fields)
      tokens = outcome.tokens
      return outcome
    })
    if (!result) return { status: 404 }
    if (result.refusal) return { status: 400, body: { error: { code: 'REFUSED', reason: result.refusal } } }
    held.set(result.row.id, tokens)
    return { status: 202, body: { state: 'Submitted', approveBy: new Date(result.row.expires_at).toISOString() } }
  }

  // ---- approval ----------------------------------------------------------------------------------------------------
  async function renewOnce(target, name, uid, audience, token) {
    let answered
    try {
      const { status, json } = await request(target, { method: 'POST', bearer: token,
        path: `/api/v1/namespaces/${SYSTEM_NAMESPACE}/serviceaccounts/${name}/token`,
        body: { apiVersion: 'authentication.k8s.io/v1', kind: 'TokenRequest', spec: { audiences: [audience], expirationSeconds: ISSUER_LIFETIME_SECONDS } } })
      answered = status
      if (status !== 201) throw new Error('renewal refused')
      const renewed = json?.status?.token
      return { token: renewed, claims: checkIssuerToken({ serviceAccount: { name, uid }, audience }, renewed, seconds()) }
    } catch (error) {
      throw new OnboardingError(409, `RENEWAL_${failureOf(error, answered).toUpperCase().replaceAll('-', '_')}`)
    }
  }

  async function approve(actor, id, correlationId) {
    if (typeof id !== 'string' || !UUID.test(id)) throw new OnboardingError(400, 'INVALID')
    sweep()
    const request0 = await store.request(id)
    if (!request0 || request0.state !== 'Submitted') throw new OnboardingError(409, 'NOT_PENDING')
    const tokens = held.get(id)
    if (!tokens) throw new OnboardingError(409, 'SUBMISSION_LOST')
    const submission = request0.submission
    const entry = await catalogueEntry(request0.cluster_id)
    if (entry.clusterUid !== request0.cluster_uid || (entry.enrollmentId ?? null) !== (request0.enrollment_id ?? null)) throw new OnboardingError(409, 'REGISTRATION_CHANGED')
    const fields = { apiServer: submission.apiServer, apiCa: submission.apiCa, issuerUid: submission.issuerUid, writerUid: submission.writerUid,
      superAdminUid: submission.superAdminUid ?? '' }
    const draft = rowFor(request0, fields, entry, { id: randomUUID(), generation: 1 })
    const profile = live.candidate(draft)
    if (!profile) throw new OnboardingError(409, 'PROFILE_INVALID')
    // §16.5: activation only after both identities renewed themselves once; the bootstrap tokens are not used again.
    const target = { apiOrigin: submission.apiServer, apiCa: submission.apiCa }
    let issuer, writer
    try {
      issuer = await renewOnce(target, ISSUER, submission.issuerUid, request0.audience, tokens.issuer)
      writer = await renewOnce(target, WRITER, submission.writerUid, request0.audience, tokens.writer)
    } catch (error) {
      await store.approvalFailed(id, { clusterId: request0.cluster_id, reason: String(error.code ?? 'renewal-failed').toLowerCase().replaceAll('_', '-').slice(0, 64),
        actorId: actor.id, correlationId }).catch(() => {})
      throw error
    }
    let approved
    try {
      approved = await store.approve(id, { id: draft.id, clusterName: entry.clusterName, routeId: draft.route_id, apiServer: submission.apiServer,
        apiCa: submission.apiCa, issuerUid: submission.issuerUid, writerUid: submission.writerUid, superAdminUid: submission.superAdminUid },
      { actorId: actor.id, correlationId, actorCurrent: actor.current, activate: async () => {
        const writerProfile = writerProfileOf(profile)
        if (!await custody.save(profile, issuer.token, issuer.claims) || !await custody.save(writerProfile, writer.token, writer.claims)) {
          throw new OnboardingError(503, 'CUSTODY_UNAVAILABLE')
        }
      } })
    } catch (error) {
      if (error instanceof OnboardingConflict) throw new OnboardingError(error.code === 'ACTOR_CHANGED' ? 403 : 409, error.code)
      throw error
    } finally {
      forget(id)
    }
    await live.refresh().catch(error => log({ event: 'NATIVE_PROFILES_REFRESH_FAILED', error: error?.code ?? 'unknown' }))
    await onChange()
    return { clusterId: approved.profile.cluster_id, generation: approved.profile.generation, state: 'Active', replaced: Boolean(approved.previous) }
  }

  async function reject(actor, id, correlationId) {
    if (typeof id !== 'string' || !UUID.test(id)) throw new OnboardingError(400, 'INVALID')
    try {
      const row = await store.reject(id, { actorId: actor.id, correlationId, actorCurrent: actor.current })
      return { id: row.id, state: 'Rejected' }
    } catch (error) {
      if (error instanceof OnboardingConflict) throw new OnboardingError(error.code === 'ACTOR_CHANGED' ? 403 : 409, error.code)
      throw error
    } finally { forget(id) }
  }

  // ---- disable -----------------------------------------------------------------------------------------------------
  async function disable(actor, input, correlationId) {
    const clusterId = input?.clusterId
    if (typeof clusterId !== 'string' || !CLUSTER_ID.test(clusterId)) throw new OnboardingError(400, 'INVALID')
    if (sourceOf(clusterId) === 'ProfileFile') throw new OnboardingError(409, 'FILE_PROFILE')
    let row
    try {
      row = await store.requestDisable(clusterId, { actorId: actor.id, correlationId, actorCurrent: actor.current })
    } catch (error) {
      if (error instanceof OnboardingConflict) throw new OnboardingError(error.code === 'ACTOR_CHANGED' ? 403 : 409, error.code)
      throw error
    }
    await live.refresh().catch(() => {})
    const removals = await assignments?.revokeCluster(actor, clusterId, correlationId).catch(() => 0) ?? 0
    const kubeconfigs = await credentials?.retireCluster({ clusterUid: row.cluster_uid, requestId: randomUUID() }).catch(() => 0) ?? 0
    await onChange()
    return { clusterId, state: 'DisablePending', removalsRequested: removals, kubeconfigsQueued: kubeconfigs }
  }

  /** Periodic: a DisablePending cluster becomes Disabled once every removal on it is confirmed. */
  async function reconcile() {
    let changed = false
    for (const row of await store.liveProfiles()) {
      if (row.state !== 'DisablePending') continue
      try {
        await assignments?.revokeCluster({ id: 'reconciler' }, row.cluster_id, randomUUID())
        await credentials?.retireCluster({ clusterUid: row.cluster_uid, requestId: randomUUID() })
        const settled = (await assignments?.settled(row.cluster_id) ?? true) && (await credentials?.unconfirmed(row.cluster_uid) ?? 0) === 0
        if (settled && await store.completeDisable(row.id, { clusterId: row.cluster_id })) changed = true
      } catch { /* retried on the next pass */ }
    }
    if (changed) { await live.refresh().catch(() => {}); await onChange() }
  }

  /** Readiness: a pending onboarding (code issued, or submission waiting for approval), from the last view. */
  const pendingOf = clusterId => {
    const row = pendingCache.find(item => item.cluster_id === clusterId)
    return row ? { state: row.state === 'Submitted' ? 'WaitingForApproval' : 'WaitingForOwner', expiresAt: new Date(row.expires_at).toISOString() } : undefined
  }

  // POST SUBMIT_PATH: the owner script. Authorization: Bearer <code>; application/x-www-form-urlencoded; no session.
  async function handler({ request: incoming, response }) {
    const url = new URL(incoming.url ?? '/', 'https://console.invalid')
    if (url.pathname !== SUBMIT_PATH) return false
    const send = (status, body) => {
      response.writeHead(status, { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer',
        ...(body ? { 'Content-Type': 'application/json' } : {}) })
      response.end(body ? JSON.stringify(body) : undefined)
      return true
    }
    try {
      if (incoming.method !== 'POST' || url.search) return send(404)
      if ((incoming.headers['content-type'] ?? '').split(';')[0].trim() !== 'application/x-www-form-urlencoded') return send(415)
      const code = /^Bearer (\S+)$/.exec(incoming.headers.authorization ?? '')?.[1]
      const chunks = []
      let length = 0
      for await (const chunk of incoming) {
        length += chunk.length
        if (length > MAX_BODY) return send(413)
        chunks.push(chunk)
      }
      const result = await submit(code, Buffer.concat(chunks).toString('utf8'))
      return send(result.status, result.body)
    } catch {
      if (!response.headersSent) return send(503)
      response.destroy()
      return true
    }
  }

  return { view, start, submit, approve, reject, disable, reconcile, sourceOf, pendingOf, handler }
}
