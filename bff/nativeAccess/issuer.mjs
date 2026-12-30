import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { kubernetesRequest } from '../../access-gateway/renewal.mjs'

// ADR-046 amendment (two-role access): one native issuer per explicitly enabled cluster. Each issuer holds its own
// short-lived token for `openkubes-system/<issuer>` in memory, renews it with a TokenRequest for itself over the
// cluster's pinned TLS, and never shares token, timer or readiness with another cluster or with the Access Gateway.
// The seed is a protected read-only mount, never written back or logged. It is read at start and, only while the issuer
// is not ready (seed expired, renewal lost), again every SEED_RETRY_MS: a cluster owner's reseed then takes effect
// without a Console restart (OK-269 Q3). A ready issuer never re-reads it. With custody (custody.mjs, founder-approved
// 2026-12-25), each renewed token is also kept sealed in PostgreSQL, and start adopts the later-expiring of seed and
// stored token, so a restart or upgrade within the token's lifetime recovers without a reseed.
export const ISSUER_NAMESPACE = 'openkubes-system'
export const ISSUER_LIFETIME_SECONDS = 3600
const SKEW_SECONDS = 30
const MIN_BACKOFF_MS = 5_000
const MAX_BACKOFF_MS = 300_000
export const SEED_RETRY_MS = 30_000

export class IssuerUnavailable extends Error {
  constructor() { super('The native issuer for this cluster is not ready.') }
}

// UAM-3a readiness (ADR-052 §16): why an issuer (or writer) is not ready, as a stable code the Console shows with its
// next action. Never a token, claim value or Kubernetes message.
export const ISSUER_HEALTH = Object.freeze({
  starting: 'starting', missing: 'credentials-missing', expired: 'credentials-expired', invalid: 'credentials-invalid',
  rejected: 'credentials-rejected',
  unreachable: 'api-unreachable', untrusted: 'api-untrusted', failed: 'renewal-failed', stopped: 'stopped',
})
const NETWORK_CODES = new Set(['ECONNREFUSED', 'ECONNRESET', 'EHOSTUNREACH', 'ENETUNREACH', 'ENOTFOUND', 'EAI_AGAIN', 'ETIMEDOUT', 'EPIPE'])
/** The health code of a failed Kubernetes call: unreachable, untrusted TLS, rejected credential or another failure. */
export const failureOf = (error, status) => {
  if (status === 401) return ISSUER_HEALTH.rejected
  if (status !== undefined) return ISSUER_HEALTH.failed
  const code = String(error?.code ?? '')
  if (NETWORK_CODES.has(code) || ['AbortError', 'TimeoutError'].includes(error?.name)) return ISSUER_HEALTH.unreachable
  if (code.startsWith('CERT_') || code.startsWith('ERR_TLS') || code.includes('SELF_SIGNED') || code === 'UNABLE_TO_VERIFY_LEAF_SIGNATURE' ||
    code === 'DEPTH_ZERO_SELF_SIGNED_CERT') return ISSUER_HEALTH.untrusted
  return ISSUER_HEALTH.failed
}

const claimsOf = (token) => {
  if (typeof token !== 'string' || !/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(token)) throw new IssuerUnavailable()
  return JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8'))
}

// Custody check before use: the exact issuer subject and ServiceAccount UID, the one approved audience, and at most
// one hour. Only the target API authenticates the token; this binds it to the configured cluster identity.
export function checkIssuerToken(native, token, seconds) {
  const claims = claimsOf(token)
  const sa = claims['kubernetes.io']?.serviceaccount
  const valid = claims.sub === `system:serviceaccount:${ISSUER_NAMESPACE}:${native.serviceAccount.name}` &&
    claims['kubernetes.io']?.namespace === ISSUER_NAMESPACE && sa?.name === native.serviceAccount.name &&
    sa?.uid === native.serviceAccount.uid && Array.isArray(claims.aud) && claims.aud.length === 1 &&
    claims.aud[0] === native.audience && Number.isInteger(claims.iat) && Number.isInteger(claims.exp) &&
    claims.exp - claims.iat <= ISSUER_LIFETIME_SECONDS && claims.exp - claims.iat > 0 && claims.exp > seconds + SKEW_SECONDS &&
    claims.iat <= seconds + SKEW_SECONDS
  if (!valid) throw new IssuerUnavailable()
  return claims
}

export const targetOf = profile => ({ apiOrigin: profile.apiServer, apiCa: Buffer.from(profile.apiCa, 'base64').toString('utf8') })

// The identity this issuer is bound to, including the pinned target (API endpoint and CA). A different key is a
// different issuer: old token, timer and target are never reused.
export const issuerKey = profile => JSON.stringify([profile.nativeIssuer.routeId, profile.nativeIssuer.tenantId ?? null,
  profile.nativeIssuer.enrollmentId, profile.clusterUid, profile.nativeIssuer.serviceAccount.uid, profile.nativeIssuer.generation,
  profile.apiServer, createHash('sha256').update(String(profile.apiCa)).digest('hex')])

// ADR-046 amendment (GitOps optional, I2a): the bounded writer reuses the issuer's custody, seed and renewal code with
// its own ServiceAccount and seed; it never shares token, timer or readiness with the issuer.
export const writerProfileOf = profile => Object.freeze({ ...profile, nativeIssuer: Object.freeze({ ...profile.nativeIssuer,
  serviceAccount: profile.nativeIssuer.writer.serviceAccount, seedFile: profile.nativeIssuer.writer.seedFile }) })

const NO_CUSTODY = Object.freeze({ load: async () => undefined, expired: async () => false, save: async () => false, forget: async () => {} })

export function createIssuer(profile, { request = kubernetesRequest, readSeed = path => readFile(path, 'utf8'),
  now = Date.now, schedule = (fn, ms) => setTimeout(fn, ms), cancel = clearTimeout, custody = NO_CUSTODY } = {}) {
  const native = profile.nativeIssuer
  const target = targetOf(profile)
  const state = { token: undefined, claims: undefined, timer: undefined, stopped: false, epoch: 0, failures: 0,
    started: false, lastFailure: undefined, candidate: undefined }
  const seconds = () => Math.floor(now() / 1000)
  const usable = () => !state.stopped && state.token !== undefined && state.claims.exp > seconds() + SKEW_SECONDS

  const later = (fn, delayMs) => {
    if (state.stopped) return
    cancel(state.timer)
    const epoch = state.epoch
    state.timer = schedule(() => { void fn(epoch) }, Math.max(0, delayMs))
    state.timer?.unref?.()
  }
  const plan = (delayMs) => later(renew, delayMs)
  // Not ready: watch the mounted seed (one timer per issuer, like renewal; never both).
  const planSeed = () => later(reseed, SEED_RETRY_MS)
  // Candidates: the mounted seed and the sealed stored token (another replica's or this Console's before a restart).
  // Each passes the same custody check; the one that expires last wins. Neither is ever logged.
  const candidate = async (read) => {
    let token
    try {
      token = String(await read() ?? '').trim()
      return { token, claims: checkIssuerToken(native, token, seconds()) }
    } catch {
      // Only for the health reason: an expired candidate, or one that fails the custody check otherwise (invalid wins).
      if (token) {
        let exp
        try { exp = claimsOf(token).exp } catch { /* unreadable */ }
        const reason = Number.isInteger(exp) && exp <= seconds() + SKEW_SECONDS ? ISSUER_HEALTH.expired : ISSUER_HEALTH.invalid
        if (state.candidate !== ISSUER_HEALTH.invalid) state.candidate = reason
      }
      return undefined
    }
  }
  async function adoptSeed() {
    state.candidate = undefined
    const [seed, stored] = await Promise.all([candidate(() => readSeed(native.seedFile)), candidate(() => custody.load(profile))])
    const best = [seed, stored].filter(Boolean).sort((a, b) => b.claims.exp - a.claims.exp)[0]
    // Nothing usable, but a stored token that expired: an outage longer than the renewal window (Renew needed).
    if (!best && !state.candidate && await custody.expired?.(profile).catch(() => false)) state.candidate = ISSUER_HEALTH.expired
    if (!best || state.stopped) return false
    state.token = best.token
    state.claims = best.claims
    state.failures = 0
    state.lastFailure = undefined
    return true
  }
  async function reseed(epoch) {
    if (state.stopped || epoch !== state.epoch || usable()) return
    if (await adoptSeed()) { if (!state.stopped && epoch === state.epoch) planRenewal() } else if (epoch === state.epoch) planSeed()
  }
  // Renew when one third of the issued lifetime remains, independent of credential reads.
  const planRenewal = () => plan((state.claims.exp - (state.claims.exp - state.claims.iat) / 3) * 1000 - now())

  async function renew(epoch) {
    if (state.stopped || epoch !== state.epoch) return
    if (!usable()) { planSeed(); return }
    let answered
    try {
      const { status, json } = await request(target, {
        method: 'POST', path: `/api/v1/namespaces/${ISSUER_NAMESPACE}/serviceaccounts/${native.serviceAccount.name}/token`,
        bearer: state.token,
        body: { apiVersion: 'authentication.k8s.io/v1', kind: 'TokenRequest',
          spec: { audiences: [native.audience], expirationSeconds: ISSUER_LIFETIME_SECONDS } },
      })
      // A late answer for a stopped, replaced or superseded issuer is discarded.
      if (state.stopped || epoch !== state.epoch) return
      answered = status
      if (status !== 201) throw new IssuerUnavailable()
      const token = json?.status?.token
      const claims = checkIssuerToken(native, token, seconds())
      state.token = token
      state.claims = claims
      state.failures = 0
      state.lastFailure = undefined
      planRenewal()
      void custody.save(profile, token, claims)
    } catch (error) {
      if (state.stopped || epoch !== state.epoch) return
      state.failures += 1
      state.lastFailure = failureOf(error, answered)
      // Bounded backoff while the current token is still valid; afterwards the issuer is unready and watches its seed.
      if (usable()) plan(Math.min(MIN_BACKOFF_MS * 2 ** (state.failures - 1), MAX_BACKOFF_MS,
        (state.claims.exp - SKEW_SECONDS) * 1000 - now()))
      else planSeed()
    }
  }

  return {
    profile,
    async start() {
      state.started = true
      if (await adoptSeed()) planRenewal()
      else { state.token = undefined; state.claims = undefined; planSeed() }
      return usable()
    },
    ready: usable,
    /**
     * Readiness with a reason code (ISSUER_HEALTH) and the current token's expiry, for the readiness view. A ready issuer
     * may still carry the last renewal failure (it retries while its token is valid).
     */
    health() {
      const expiresAt = state.claims ? new Date(state.claims.exp * 1000).toISOString() : undefined
      if (usable()) return { ready: true, ...(state.lastFailure ? { reason: state.lastFailure } : {}), expiresAt }
      // A held token that expired (renewal lost: the cause is the last failure), else the best candidate's state.
      const reason = state.stopped ? ISSUER_HEALTH.stopped : !state.started ? ISSUER_HEALTH.starting
        : state.claims ? ISSUER_HEALTH.expired : state.candidate ?? ISSUER_HEALTH.missing
      return { ready: false, reason, ...(state.claims && state.lastFailure ? { cause: state.lastFailure } : {}), ...(expiresAt ? { expiresAt } : {}) }
    },
    // Kubernetes call as this cluster's issuer. Fails closed when the issuer is stopped, expired or never seeded.
    async call(options) {
      if (!usable()) throw new IssuerUnavailable()
      return request(target, { ...options, bearer: state.token })
    },
    stop() {
      state.stopped = true
      state.epoch += 1
      cancel(state.timer)
      state.token = undefined
      state.claims = undefined
    },
    // Disabled or replaced (not a shutdown): stop and discard this identity's stored token.
    async retire() {
      this.stop()
      await custody.forget(profile)
    },
  }
}

// One issuer per explicitly enabled cluster, keyed by its bound identity. A disabled or replaced profile stops the old
// issuer (cancelling in-flight renewal and discarding its token) before a new one may start.
export function createIssuerRegistry({ custody = NO_CUSTODY, create = profile => createIssuer(profile, { custody }) } = {}) {
  const issuers = new Map()
  return {
    async sync(profiles) {
      const desired = new Map()
      for (const profile of profiles.values()) {
        if (profile.nativeIssuer?.enabled) desired.set(profile.nativeIssuer.clusterId, profile)
      }
      for (const [clusterId, entry] of issuers) {
        const next = desired.get(clusterId)
        if (!next || issuerKey(next) !== entry.key) {
          issuers.delete(clusterId)
          if (entry.issuer.retire) await entry.issuer.retire()
          else entry.issuer.stop()
        }
      }
      await Promise.all([...desired].filter(([clusterId]) => !issuers.has(clusterId)).map(async ([clusterId, profile]) => {
        const issuer = create(profile)
        issuers.set(clusterId, { key: issuerKey(profile), issuer })
        await issuer.start()
      }))
    },
    get: clusterId => issuers.get(clusterId)?.issuer,
    clusters: () => [...issuers.keys()],
    stopAll() {
      for (const entry of issuers.values()) entry.issuer.stop()
      issuers.clear()
    },
  }
}
