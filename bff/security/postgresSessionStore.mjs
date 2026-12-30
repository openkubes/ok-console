import { randomBytes } from 'node:crypto'
import { boundedCorrelation, boundedMs, currentLifecycle, startErrorCode } from '../diagnostics.mjs'
import { classifyPgError, pgQuery, pgConnect } from './pgFailure.mjs'
import { SECURITY_CONTRACT_VERSION, authorizeSecurityContext } from './authorization.mjs'
import { CONSOLE_ACCESS_PERMISSIONS } from '../consoleAccess/service.mjs'
import { SessionEnvelopeError } from './envelope.mjs'
import {
  consoleSessionProjection,
  csrfCookie,
  digestSessionValue,
  opaqueSessionValue,
  readSessionCookie,
  sessionCookie,
  sessionLifetimesFor,
  normalizeAmr,
  validRecordedAmr,
  validateSessionCreationInput,
  validSessionString,
} from './session.mjs'

const ACTIVE_PREDICATE = `
  session_digest = $1
  AND deployment_epoch = $2
  AND revoked_at IS NULL
  AND idle_expires_at > clock_timestamp()
  AND absolute_expires_at > clock_timestamp()
  AND authentication_method = ANY($3::text[])`

export const SESSION_METHODS = Object.freeze(['OIDC', 'BreakGlass', 'Bootstrap', 'Local'])

const validAllowedMethods = (value) => Array.isArray(value)
  && Array.from(value).every(method => SESSION_METHODS.includes(method))
  && new Set(value).size === value.length

export class SessionStoreError extends Error {
  constructor(code, cause) {
    super('Console session store operation failed.', { cause })
    this.name = 'SessionStoreError'
    this.code = code
  }
}

const asDate = (value) => {
  const parsed = value instanceof Date ? value : new Date(value)
  if (!Number.isFinite(parsed.getTime())) throw new SessionStoreError('INVALID_ROW')
  return parsed
}

const asIso = (value) => asDate(value).toISOString()

const assertStoreInput = ({ authorizationRevision, deploymentEpoch }) => {
  if (!validSessionString(authorizationRevision) || !validSessionString(deploymentEpoch)) {
    throw new SessionStoreError('INVALID_INPUT')
  }
}

const issueValues = ({ random, lifetime, databaseNow }) => {
  const sessionId = opaqueSessionValue(random)
  const csrfToken = opaqueSessionValue(random)
  const sessionDigest = digestSessionValue(sessionId)
  const nowMs = asDate(databaseNow).getTime()
  return {
    sessionId,
    csrfToken,
    sessionDigest,
    csrfDigest: digestSessionValue(csrfToken),
    issuedAt: new Date(nowMs),
    idleExpiresAt: new Date(nowMs + lifetime.idleMs),
    absoluteExpiresAt: new Date(nowMs + lifetime.absoluteMs),
  }
}

const recordedIssuer = ({ subject, authenticatedIssuer }) => subject?.method === 'OIDC' && validSessionString(authenticatedIssuer)

const rowContext = (row, codec) => {
  let payload
  try {
    payload = codec.decrypt({ keyId: row.key_id, ciphertext: row.context_envelope })
    validateSessionCreationInput(payload)
    if (!validRecordedAmr(payload)) throw new Error('Invalid amr.')
  } catch (error) {
    if (error instanceof SessionEnvelopeError || error instanceof Error) {
      throw new SessionStoreError('DECRYPT_FAILED')
    }
    throw error
  }
  // The SQL filter trusts the authentication_method column; the encrypted context must agree.
  if (payload.subject.method !== row.authentication_method) throw new SessionStoreError('SESSION_METHOD_MISMATCH')
  return {
    apiVersion: SECURITY_CONTRACT_VERSION,
    kind: 'AuthorizationContext',
    sessionId: `sha256:${row.session_digest}`,
    subject: payload.subject,
    scope: payload.scope,
    permissions: payload.permissions,
    // Only the OIDC callback records it; sessions from before it existed have none.
    verifiedAmr: payload.verifiedAmr ?? [],
    // v1.2.7: the issuer that signed this session's ID token (OIDC only, internal). Absent or unusable metadata keeps
    // the session valid for ordinary access; only the visibility.all gate requires it.
    ...(recordedIssuer(payload) ? { authenticatedIssuer: payload.authenticatedIssuer } : {}),
    authorizationRevision: row.authorization_revision,
    securityPolicyRevision: payload.securityPolicyRevision,
    deploymentEpoch: row.deployment_epoch,
    session: {
      issuedAt: asIso(row.issued_at),
      idleExpiresAt: asIso(row.idle_expires_at),
      absoluteExpiresAt: asIso(row.absolute_expires_at),
      ...(row.revoked_at ? { revokedAt: asIso(row.revoked_at) } : {}),
    },
    csrfDigest: row.csrf_digest,
    idleLifetimeMs: Number(row.idle_lifetime_ms),
  }
}

const publicIssue = ({ values, context, maxAgeSeconds }) => ({
  cookie: sessionCookie(values.sessionId, maxAgeSeconds),
  csrfCookie: csrfCookie(values.csrfToken, maxAgeSeconds),
  csrfToken: values.csrfToken,
  session: consoleSessionProjection(context),
})

const normalizeStoreFailure = (error) => {
  if (error instanceof SessionStoreError) return error
  if (error?.code === '23505') return new SessionStoreError('SESSION_COLLISION', error)
  const failure = new SessionStoreError('STORE_UNAVAILABLE', error)
  if (error?.step === 'SESSION_ROTATE_COMMIT' || error?.step === 'SESSION_REVOKE_COMMIT') failure.step = error.step
  return failure
}

export class PostgresSessionStore {
  constructor({
    pool,
    codec,
    deploymentEpoch,
    allowedMethods,
    authorizationRevisionValidator = null,
    contextValidator = null,
    random = randomBytes,
    lifetimesFor = sessionLifetimesFor,
    getSecurityPolicy = null,
    consoleAccessGrants = null,
    now = () => new Date(),
  }) {
    if (!pool?.query || !pool?.connect || !codec?.encrypt || !codec?.decrypt || !validSessionString(deploymentEpoch)
      || !validAllowedMethods(allowedMethods)) {
      throw new SessionStoreError('INVALID_CONFIGURATION')
    }
    this.pool = pool
    this.allowedMethods = Object.freeze([...allowedMethods])
    this.codec = codec
    this.deploymentEpoch = deploymentEpoch
    this.authorizationRevisionValidator = authorizationRevisionValidator
    this.contextValidator = contextValidator
    this.random = random
    this.lifetimesFor = lifetimesFor
    this.getSecurityPolicy = getSecurityPolicy
    // UAM-1 (ADR-Platform-052): (subject) => active Console access grants, read for every decision. Set by the runtime
    // once the Console access service exists; null keeps the v1.2.7 behaviour.
    this.consoleAccessGrants = consoleAccessGrants
    this.now = now
  }

  async create({ subject, scope, permissions, authorizationRevision, verifiedAmr = [], authenticatedIssuer, expectedSecurityPolicyRevision }, database = this.pool) {
    validateSessionCreationInput({ subject, scope, permissions })
    if (authenticatedIssuer !== undefined && !recordedIssuer({ subject, authenticatedIssuer })) throw new SessionStoreError('INVALID_INPUT')
    const amr = normalizeAmr(verifiedAmr)
    if (!amr || amr.length !== verifiedAmr.length || (amr.length && subject.method !== 'OIDC')) throw new SessionStoreError('INVALID_INPUT')
    if (!this.allowedMethods.includes(subject.method)) throw new SessionStoreError('INVALID_INPUT')
    assertStoreInput({ authorizationRevision, deploymentEpoch: this.deploymentEpoch })
    try {
      const clock = await pgQuery(database, 'SELECT clock_timestamp() AS database_now')
      const policy = this.getSecurityPolicy && ['Local', 'OIDC'].includes(subject.method)
        ? await this.getSecurityPolicy(database) : null
      if (expectedSecurityPolicyRevision !== undefined && policy?.revision !== expectedSecurityPolicyRevision) {
        throw new SessionStoreError('INVALID_INPUT')
      }
      const lifetime = this.lifetimesFor(subject.method, authorizationRevision, policy)
      const values = issueValues({ random: this.random, lifetime, databaseNow: clock.rows[0].database_now })
      const envelope = this.codec.encrypt({ subject, scope, permissions, ...(amr.length ? { verifiedAmr: amr } : {}),
        ...(authenticatedIssuer !== undefined ? { authenticatedIssuer } : {}),
        ...(policy ? { securityPolicyRevision: policy.revision } : {}) })
      const result = await pgQuery(database, `
        INSERT INTO ok_console.sessions (
          session_digest, session_family_digest, context_envelope, key_id, csrf_digest,
          authentication_method, authorization_revision, deployment_epoch,
          idle_lifetime_ms, issued_at, idle_expires_at, absolute_expires_at
        ) VALUES ($1, $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
        RETURNING *`, [
        values.sessionDigest,
        envelope.ciphertext,
        envelope.keyId,
        values.csrfDigest,
        subject.method,
        authorizationRevision,
        this.deploymentEpoch,
        lifetime.idleMs,
        values.issuedAt,
        values.idleExpiresAt,
        values.absoluteExpiresAt,
      ])
      const context = rowContext(result.rows[0], this.codec)
      return publicIssue({ values, context, maxAgeSeconds: Math.floor(lifetime.absoluteMs / 1_000) })
    } catch (error) {
      throw normalizeStoreFailure(error)
    }
  }

  // enrolment: only the Local MFA enrolment operations pass it; it lets the context validator accept a session that
  // is limited to enrolment (and nothing else). Every other caller resolves such a session to null.
  async resolve(cookieHeader, { touch = true, enrolment = false, activity = false } = {}) {
    const sessionId = readSessionCookie(cookieHeader)
    if (!sessionId) return null
    const digest = digestSessionValue(sessionId)
    if (!this.getSecurityPolicy || !touch || activity) return this.resolveDigest(digest, { touch, enrolment })
    const context = await this.resolveDigest(digest, { touch: false, enrolment })
    if (!context || ['Local', 'OIDC'].includes(context.subject.method)) return context
    return this.resolveDigest(digest, { touch, enrolment })
  }

  async resolveDigest(digest, { touch = false, enrolment = false } = {}) {
    if (typeof digest !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(digest)) return null
    try {
      const result = touch
        ? await pgQuery(this.pool, `
          UPDATE ok_console.sessions
          SET idle_expires_at = LEAST(
            clock_timestamp() + make_interval(secs => idle_lifetime_ms / 1000.0),
            absolute_expires_at
          )
          WHERE ${ACTIVE_PREDICATE}
          RETURNING *`, [digest, this.deploymentEpoch, this.allowedMethods])
        : await pgQuery(this.pool, `
          SELECT * FROM ok_console.sessions
          WHERE ${ACTIVE_PREDICATE}`, [digest, this.deploymentEpoch, this.allowedMethods])
      const context = result.rows[0] ? await this.contextOrRevoke(result.rows[0]) : null
      // Fail closed even without a validator: an enrolment-only session never resolves for another caller.
      if (context?.authorizationRevision.startsWith('local-mfa:') && enrolment !== true) return null
      if (context && this.contextValidator && !await this.contextValidator(context, undefined, enrolment === true ? { enrolment: true } : undefined)) return null
      return context
    } catch (error) {
      throw normalizeStoreFailure(error)
    }
  }

  // A row whose column and encrypted method disagree is revoked, so a touch that already
  // extended it cannot leave a live session behind.
  async contextOrRevoke(row) {
    try {
      return rowContext(row, this.codec)
    } catch (error) {
      if (error?.code === 'SESSION_METHOD_MISMATCH') await this.revokeMismatched(row.session_digest)
      throw error
    }
  }

  async revokeMismatched(digest) {
    await pgQuery(this.pool, `
      UPDATE ok_console.sessions
      SET revoked_at = COALESCE(revoked_at, clock_timestamp()),
          revoke_reason = COALESCE(revoke_reason, 'METHOD_MISMATCH')
      WHERE session_digest = $1`, [digest])
  }

  async transaction(operation) {
    const client = await pgConnect(this.pool).catch((error) => { throw normalizeStoreFailure(error) })
    let failure, result
    const recordFailure = error => { failure ??= classifyPgError(error) }
    client.on('error', recordFailure)
    const checked = { query: async (...args) => {
      try {
        if (failure) throw failure
        const value = await pgQuery(client, ...args)
        if (failure) throw failure
        return value
      } catch (error) {
        recordFailure(error)
        throw failure
      }
    } }
    try {
      result = await operation(checked)
    } catch (error) {
      recordFailure(error)
    } finally {
      try { client.release(failure) } catch (error) { recordFailure(error) }
      finally { client.removeListener('error', recordFailure) }
    }
    if (failure) throw normalizeStoreFailure(failure)
    return result
  }

  async rotate(cookieHeader) {
    const oldSessionId = readSessionCookie(cookieHeader)
    if (!oldSessionId) return null
    let mismatched = null
    return this.transaction(async client => {
      await pgQuery(client, 'BEGIN')
      const selected = await pgQuery(client, `
        SELECT *, clock_timestamp() AS database_now
        FROM ok_console.sessions
        WHERE ${ACTIVE_PREDICATE}
        FOR UPDATE`, [digestSessionValue(oldSessionId), this.deploymentEpoch, this.allowedMethods])
      const row = selected.rows[0]
      if (!row) {
        await pgQuery(client, 'ROLLBACK')
        return null
      }
      let oldContext
      try {
        oldContext = rowContext(row, this.codec)
      } catch (error) {
        if (error?.code === 'SESSION_METHOD_MISMATCH') mismatched = row.session_digest
        throw error
      }
      if (this.contextValidator && !await this.contextValidator(oldContext, client)) {
        await client.query('ROLLBACK')
        return null
      }
      const payload = {
        subject: oldContext.subject,
        scope: oldContext.scope,
        permissions: oldContext.permissions,
        ...(oldContext.securityPolicyRevision ? { securityPolicyRevision: oldContext.securityPolicyRevision } : {}),
        ...(oldContext.verifiedAmr.length ? { verifiedAmr: oldContext.verifiedAmr } : {}),
        ...(oldContext.authenticatedIssuer ? { authenticatedIssuer: oldContext.authenticatedIssuer } : {}),
      }
      const newSessionId = opaqueSessionValue(this.random)
      const csrfToken = opaqueSessionValue(this.random)
      const newDigest = digestSessionValue(newSessionId)
      const envelope = this.codec.encrypt(payload)
      await pgQuery(client, `
        UPDATE ok_console.sessions
        SET revoked_at = clock_timestamp(), revoke_reason = 'ROTATED'
        WHERE session_digest = $1`, [row.session_digest])
      const inserted = await pgQuery(client, `
        INSERT INTO ok_console.sessions (
          session_digest, session_family_digest, context_envelope, key_id, csrf_digest,
          authentication_method, authorization_revision, deployment_epoch,
          idle_lifetime_ms, issued_at, idle_expires_at, absolute_expires_at
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
        RETURNING *`, [
        newDigest,
        row.session_family_digest,
        envelope.ciphertext,
        envelope.keyId,
        digestSessionValue(csrfToken),
        row.authentication_method,
        row.authorization_revision,
        row.deployment_epoch,
        row.idle_lifetime_ms,
        row.issued_at,
        row.idle_expires_at,
        row.absolute_expires_at,
      ])
      await pgQuery(client, 'COMMIT').catch((error) => {
        error.step = 'SESSION_ROTATE_COMMIT'
        throw error
      })
      const values = { sessionId: newSessionId, csrfToken }
      const context = rowContext(inserted.rows[0], this.codec)
      if (this.contextValidator && !await this.contextValidator(context, client)) {
        await pgQuery(client, "UPDATE ok_console.sessions SET revoked_at=clock_timestamp(),revoke_reason='LOCAL_ACCOUNT_CHANGED' WHERE session_digest=$1", [newDigest])
        return null
      }
      const remainingSeconds = Math.max(0, Math.floor((asDate(row.absolute_expires_at).getTime() - asDate(row.database_now).getTime()) / 1_000))
      return publicIssue({ values, context, maxAgeSeconds: remainingSeconds })
    }).catch(async (error) => {
      // The aborted transaction cannot revoke the row, so revoke it once the lock is released.
      if (mismatched) await this.revokeMismatched(mismatched).catch(() => {})
      throw error
    })
  }

  async revoke(cookieHeader, reason = 'LOGOUT') {
    const sessionId = readSessionCookie(cookieHeader)
    if (!sessionId) return false
    if (!validSessionString(reason)) throw new SessionStoreError('INVALID_INPUT')
    return this.transaction(async client => {
      await pgQuery(client, 'BEGIN')
      const selected = await pgQuery(client, `
        SELECT session_family_digest
        FROM ok_console.sessions
        WHERE session_digest = $1 AND deployment_epoch = $2
        FOR UPDATE`, [digestSessionValue(sessionId), this.deploymentEpoch])
      if (!selected.rows[0]) {
        await pgQuery(client, 'ROLLBACK')
        return false
      }
      await pgQuery(client, `
        UPDATE ok_console.sessions
        SET revoked_at = COALESCE(revoked_at, clock_timestamp()),
            revoke_reason = COALESCE(revoke_reason, $2)
        WHERE session_family_digest = $1`, [selected.rows[0].session_family_digest, reason])
      await pgQuery(client, 'COMMIT').catch((error) => {
        error.step = 'SESSION_REVOKE_COMMIT'
        throw error
      })
      return true
    })
  }

  async authorize(cookieHeader, request) {
    const { decision } = await this.authorizeContext(cookieHeader, request, { touch: true })
    return decision
  }

  // Internal consumers can bind work to the exact validated session without exposing it to clients.
  // UAM-1 (ADR-Platform-052): active Console access grants add the read permissions of the Console views for this
  // request only; they are never stored in the session, so a revoke applies on the next request. A failed read adds
  // nothing (fail closed). An enrolment-limited Local session (no confirmed TOTP yet) never gains anything.
  async withConsoleAccess(context) {
    if (typeof this.consoleAccessGrants !== 'function' || !['Local', 'OIDC'].includes(context?.subject?.method) ||
      context.authorizationRevision?.startsWith('local-mfa:')) return { effective: context, consoleAccess: undefined }
    let consoleAccess
    try { consoleAccess = await this.consoleAccessGrants(context.subject) } catch { consoleAccess = [] }
    if (!Array.isArray(consoleAccess)) consoleAccess = []
    if (!consoleAccess.length) return { effective: context, consoleAccess }
    // The permissions only Console access gives: routes outside the release filter (OIDC kubeconfig, dry-run) refuse them.
    const consoleAccessOnly = CONSOLE_ACCESS_PERMISSIONS.filter(permission => !context.permissions.includes(permission))
    return { effective: { ...context, permissions: [...new Set([...context.permissions, ...CONSOLE_ACCESS_PERMISSIONS])] }, consoleAccess, consoleAccessOnly }
  }

  async authorizeContext(cookieHeader, request, { touch = false, additionalPermissions = [] } = {}) {
    const denied = (reason) => ({ decision: { allowed: false, reason, identity: null } })
    const context = await this.resolve(cookieHeader, { touch: false })
    if (!context) return denied('INVALID_CONTEXT')
    if (typeof this.authorizationRevisionValidator !== 'function') {
      return denied('AUTHORIZATION_REVISION_UNVERIFIED')
    }
    let revisionCurrent = false
    try {
      revisionCurrent = await this.authorizationRevisionValidator({
        revision: context.authorizationRevision,
        subjectId: context.subject.id,
        environmentId: context.scope.environmentId,
      })
    } catch {
      return denied('AUTHORIZATION_REVISION_UNAVAILABLE')
    }
    if (revisionCurrent !== true) {
      return denied('AUTHORIZATION_REVISION_STALE')
    }
    const { effective, consoleAccess, consoleAccessOnly } = await this.withConsoleAccess(context)
    const authorized = authorizeSecurityContext(effective, request, this.now)
    const result = consoleAccess && authorized.allowed ? { ...authorized, consoleAccess, consoleAccessOnly: consoleAccessOnly ?? [] } : authorized
    if (!result.allowed) return { decision: result }
    for (const permission of additionalPermissions) {
      const check = authorizeSecurityContext(effective, { ...request, permission }, this.now)
      if (!check.allowed) return { decision: check }
    }
    if (!touch || (this.getSecurityPolicy && ['Local', 'OIDC'].includes(context.subject.method))) return { decision: result, context }
    const touched = await this.resolve(cookieHeader)
    return touched ? { decision: result, context: touched } : denied('SESSION_CHANGED')
  }

  async purgeExpired(limit = 500) {
    const started = performance.now()
    if (!Number.isInteger(limit) || limit < 1 || limit > 10_000) throw new SessionStoreError('INVALID_INPUT')
    try {
      const result = await pgQuery(this.pool, `
        DELETE FROM ok_console.sessions
        WHERE session_digest IN (
          SELECT session_digest
          FROM ok_console.sessions
          WHERE revoked_at IS NOT NULL
             OR idle_expires_at <= clock_timestamp()
             OR absolute_expires_at <= clock_timestamp()
          ORDER BY LEAST(idle_expires_at, absolute_expires_at)
          LIMIT $1
          FOR UPDATE SKIP LOCKED
        )
        RETURNING session_digest`, [limit])
      return result.rowCount ?? 0
    } catch (error) {
      const lifecycle = currentLifecycle()
      console.error(JSON.stringify({ stage: lifecycle?.stages.at(-1)?.stage ?? 'REQUEST_RECEIVED', correlationId: boundedCorrelation(lifecycle?.correlationId), event: 'SESSION_FAILED', cause: 'SESSION_PURGE', errorCode: startErrorCode(error), elapsedMs: boundedMs(performance.now() - started) }))
      const failure = normalizeStoreFailure(error)
      lifecycle?.recordFailure(failure)
      throw failure
    }
  }
}
