import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { classifyPgError } from './pgFailure.mjs'
import { createKdf } from './kdf.mjs'
import { CREDENTIAL_COLUMNS, CREDENTIAL_LIST_LIMIT, GRANT_ID, credentialView } from '../accessGateway/credentials.mjs'
import { scopeDirectory } from './directory.mjs'
import { UNRESTRICTED_INVENTORY } from './assignments.mjs'

export const LOCAL_IDENTITY_HASH = { N: 131072, r: 8, p: 1, maxmem: 256 * 1024 * 1024 }
const READER = ['platform.read', 'clusters.read', 'evidence.read']
const ADMIN = 'local.users.admin'
const REGISTER = 'clusters.register'
const INITIALIZE = 'local.users.initialize'
const RECOVER = 'local.users.recover'
const POLICY = 'local.policy.admin'
const ROLES = ['Reader', 'Administrator', 'Super Admin']
export class IdentityError extends Error {
  // `code` is a fixed, non-sensitive reason the browser may show (access assignments); absent everywhere else.
  constructor(status = 503, code = undefined) { super('Local identity request could not be completed.'); this.status = status; if (code) this.code = code }
}
export const normalizeUsername = (value) => typeof value === 'string' ? value.normalize('NFKC').trim().toLowerCase() : ''
const validUsername = (value) => /^[a-z][a-z0-9._-]{2,31}$/.test(value)
const validPassword = (value) => typeof value === 'string' && value.length >= 15 && Buffer.byteLength(value) <= 256
const revisionFor = (row) => `local:${row.id}:${row.revision}`
const publicAccount = (row) => ({ id: row.id, username: row.username, enabled: row.enabled, administrator: row.administrator, superAdmin: !!row.super_admin,
  ...(row.created_at ? { createdAt: new Date(row.created_at).toISOString() } : {}), resetPending: !!row.reset_digest })
// Single-use reset codes: 100 random bits in Crockford base32, shown once. Only the SHA-256 digest is stored;
// the code is never logged, audited or persisted. Expiry is set by the database clock.
const RESET_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'
const newResetCode = () => [...randomBytes(20)].map((byte) => RESET_ALPHABET[byte & 31]).join('').match(/.{4}/g).join('-')
const normalizeResetCode = (value) => typeof value === 'string' ? value.toUpperCase().replace(/[\s-]/g, '') : ''
const validResetCode = (value) => /^[0-9A-HJKMNP-TV-Z]{20}$/.test(value)
const resetDigest = (code) => createHash('sha256').update(code).digest('hex')
const validId = (value) => typeof value === 'string' && /^[0-9a-f-]{36}$/.test(value)

export class LocalIdentity {
  constructor({ pool, sessions, throttle, scope, authorizationRevision, recoveryEnabled = false, assurance = ['Password', 'LocalDevelopment'], kdf = createKdf({ slots: 2 }),
    credentialRevision = async () => undefined, directory = () => ({ federated: [], kubernetesAccounts: [] }), access = () => null }) {
    Object.assign(this, { pool, sessions, throttle, scope, authorizationRevision, recoveryEnabled, assurance, kdf, credentialRevision, directory, access })
  }
  // ADR-046 amendment (GitOps optional, I2a): direct access assignments, Super Admin only. The actor is authorized in a
  // short transaction; the Kubernetes writes run outside it (never while holding identity locks), and the journal
  // transaction rechecks the actor's Super Admin row under a row lock.
  async assignments(operation, context, input, correlationId) {
    const access = this.access()
    if (!access) throw new IdentityError(404)
    const actorRow = await this.transaction(async (db) => this.actor(db, context, POLICY))
    if (!actorRow?.super_admin) throw new IdentityError(403)
    const actor = { id: actorRow.id, current: async (db) => {
      const { rows: [row] } = await db.query('SELECT enabled, administrator, super_admin, revision FROM ok_identity.accounts WHERE id=$1 FOR SHARE', [actorRow.id])
      return !!row?.enabled && !!row.administrator && !!row.super_admin && revisionFor({ id: actorRow.id, revision: row.revision }) === context.authorizationRevision
    } }
    try {
      if (operation === 'assignments') return await access.list()
      if (operation === 'assign-access') return await access.create(actor, input, correlationId)
      return await access.revoke(actor, input.id, correlationId)
    } catch (error) {
      if (error instanceof IdentityError) throw error
      if (Number.isInteger(error?.status) && typeof error.code === 'string') throw new IdentityError(error.status, error.code)
      throw new IdentityError()
    }
  }
  // Slots held by derivations, including timed-out ones whose worker has not exited yet.
  get hashing() { return this.kdf.held }
  hashSlot() {
    try { return this.kdf.acquire() } catch { throw new IdentityError() }
  }
  async hash(password, salt, lease = this.hashSlot()) {
    try { return await lease.derive(password, salt, 32, LOCAL_IDENTITY_HASH) } catch { throw new IdentityError() } finally { lease.release() }
  }
  async audit(db, actor, target, action, correlationId, grantId) {
    if (grantId === undefined) {
      await db.query('INSERT INTO ok_identity.audit(actor_id,target_id,action,correlation_id) VALUES($1,$2,$3,$4)', [actor, target, action, correlationId])
    } else {
      await db.query('INSERT INTO ok_identity.audit(actor_id,target_id,action,correlation_id,grant_id) VALUES($1,$2,$3,$4,$5)', [actor, target, action, correlationId, grantId])
    }
  }
  async transaction(fn) {
    const db = await this.pool.connect()
    let failure
    try {
      await db.query('BEGIN')
      const result = await fn(db)
      await db.query('COMMIT')
      return result
    } catch (error) {
      // Match session-store transactions: evict on failure without queuing a rollback
      // behind a query that may still be running after a client-side timeout.
      failure = error
      if (error instanceof IdentityError) throw error
      throw new IdentityError()
    } finally { db.release(failure) }
  }
  async current(context, db = this.pool) {
    if (context.subject.method !== 'Local') return true
    const result = await db.query('SELECT id,enabled,revision FROM ok_identity.accounts JOIN ok_identity.state ON singleton AND initialized WHERE id=$1', [context.subject.id])
    const row = result.rows[0]
    return !!row?.enabled && revisionFor(row) === context.authorizationRevision
  }
  async actor(db, context, permission = ADMIN) {
    if (!context || context.scope.environmentId !== this.scope.environmentId
      || !context.scope.tenantIds.includes(this.scope.tenantIds[0])
      || !context.permissions.includes(permission)) throw new IdentityError(403)
    if (context.subject.method === 'Local') {
      const result = await db.query('SELECT * FROM ok_identity.accounts WHERE id=$1 FOR UPDATE', [context.subject.id])
      const row = result.rows[0]
      if (!row?.enabled || !row.administrator || revisionFor(row) !== context.authorizationRevision) throw new IdentityError(403)
      if (permission === POLICY && !row.super_admin) throw new IdentityError(403)
      return row
    } else if (context.subject.method !== 'Bootstrap' || permission === ADMIN
      || context.authorizationRevision !== this.authorizationRevision) throw new IdentityError(403)
  }
  // The directory shows only this installation's environment and tenant (bff/security/directory.mjs).
  directoryView() { return scopeDirectory(this.directory(), this.scope) }
  async manage(operation, context, input, correlationId) {
    if (['assignments', 'assign-access', 'revoke-access'].includes(operation)) return this.assignments(operation, context, input, correlationId)
    if (operation === 'recover' && !this.recoveryEnabled) throw new IdentityError(403)
    const permission = operation === 'initialize' ? INITIALIZE : operation === 'recover' ? RECOVER : operation === 'set-policy' ? POLICY : ADMIN
    // Hash only after authenticating/authorizing the request. Never expose verifier fields.
    return this.transaction(async (db) => {
      // One durable lock serializes last-admin decisions, one-time bootstrap and recovery.
      const lockedState = await db.query('SELECT * FROM ok_identity.state WHERE singleton=true FOR UPDATE')
      if (lockedState.rowCount !== 1) throw new IdentityError()
      if (operation === 'recover' && !lockedState.rows[0].initialized) throw new IdentityError(409)
      const actorRow = await this.actor(db, context, permission)
      if (operation === 'policy') return { policy: await this.policy(db) }
      // Unified user directory (D3): owner-controlled configuration only, read-only. Federated subjects come from the
      // OIDC subject mapping file, Kubernetes accounts from the native issuer mappings of the kubeconfig profiles.
      if (operation === 'directory') return this.directoryView()
      if (operation === 'set-policy') return this.setPolicy(db, context, input, correlationId)
      if (operation === 'list') {
        const result = await db.query('SELECT id,username,enabled,administrator,super_admin,created_at,reset_digest FROM ok_identity.accounts ORDER BY username LIMIT 1000')
        return { users: result.rows.map(publicAccount) }
      }
      if (['enable','set-role','reset'].includes(operation)) return this.administer(db, operation, context, input, correlationId, actorRow)
      if (operation === 'credentials' || operation === 'revoke-credential') return this.credentials(db, operation, context, input, correlationId, actorRow)
      if (operation === 'disable') {
        if (typeof input.id !== 'string' || !/^[0-9a-f-]{36}$/.test(input.id)) throw new IdentityError(400)
        const selected = await db.query('SELECT * FROM ok_identity.accounts WHERE id=$1 FOR UPDATE', [input.id])
        const row = selected.rows[0]
        if (!row) throw new IdentityError(400)
        if (row.enabled && row.administrator) {
          const admins = await db.query('SELECT count(*)::int AS count FROM ok_identity.accounts WHERE administrator AND enabled')
          if (admins.rows[0].count <= 1) throw new IdentityError(409)
        }
        if (row.enabled && row.super_admin && await this.lastEnabledSuperAdmin(db, row)) throw new IdentityError(409)
        await db.query('UPDATE ok_identity.accounts SET enabled=false,revision=revision+1 WHERE id=$1', [row.id])
        await this.revoke(db, row)
        // ADR-046 two-role access: deactivation fences native issuance and durably queues every native grant of the
        // account, on every cluster, for anchor deletion. Kubernetes cannot see Console account state.
        // Installations without native access (no migration 017) have nothing to queue.
        const native = await db.query(`SELECT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='ok_console'
          AND table_name='local_gateway_credentials' AND column_name='native_state') AS present`)
        if (native.rows[0]?.present) {
          await db.query(`SELECT pg_advisory_xact_lock(hashtextextended('ok-native-access:' || $1, 0))`, [row.id])
          await db.query(`UPDATE ok_console.local_gateway_credentials SET revoked_at=COALESCE(revoked_at, clock_timestamp()),
              revoke_reason=COALESCE(revoke_reason, 'Revoked'), native_state='RevokePending'
            WHERE kind='native' AND account_id=$1 AND native_state IN ('Starting', 'Issued')`, [row.id])
        }
        await this.audit(db, context.subject.id, row.id, 'Disabled', correlationId)
        return { user: { ...publicAccount(row), enabled: false } }
      }
      const username = normalizeUsername(input.username)
      // Create may omit the password: the account then starts with a pending single-use reset code.
      const viaReset = operation === 'create' && input.password === undefined
      if (!validUsername(username) || (!viaReset && !validPassword(input.password))) throw new IdentityError(400)
      if (operation === 'create' && input.administrator !== undefined && typeof input.administrator !== 'boolean') throw new IdentityError(400)
      if (operation === 'initialize') {
        const state = await db.query('SELECT initialized FROM ok_identity.state WHERE singleton=true')
        if (context.subject.method !== 'Bootstrap' || state.rows[0]?.initialized !== false) throw new IdentityError(409)
      }
      if (operation === 'create' && input.consoleReader !== true) throw new IdentityError(400)
      if (operation === 'create') {
        const count = await db.query('SELECT count(*)::int AS count FROM ok_identity.accounts')
        if (count.rows[0].count >= 1000) throw new IdentityError(409)
      }
      const salt = randomBytes(16).toString('base64')
      // Without a password the verifier is random and unusable; login is refused anyway while a reset is pending.
      const verifier = viaReset ? randomBytes(32).toString('base64') : (await this.hash(input.password, Buffer.from(salt, 'base64'))).toString('base64')
      let row
      if (operation === 'recover') {
        if (context.subject.method !== 'Bootstrap') throw new IdentityError(403)
        const selected = await db.query('SELECT * FROM ok_identity.accounts WHERE username=$1 AND administrator FOR UPDATE', [username])
        if (!selected.rows[0]) throw new IdentityError(400)
        const updated = await db.query('UPDATE ok_identity.accounts SET salt=$2,verifier=$3,enabled=true,revision=revision+1 WHERE id=$1 RETURNING *', [selected.rows[0].id, salt, verifier])
        row = updated.rows[0]
        await this.revoke(db, selected.rows[0])
      } else {
        // The first administrator of a new installation is its Super Admin.
        const inserted = await db.query(`INSERT INTO ok_identity.accounts(id,username,salt,verifier,hash_profile,administrator,super_admin)
          VALUES($1,$2,$3,$4,'scrypt-v1',$5,$6) RETURNING *`, [randomUUID(), username, salt, verifier, operation === 'initialize' || input.administrator === true, operation === 'initialize'])
        row = inserted.rows[0]
        if (viaReset) {
          const issued = await this.issueReset(db, row)
          await this.audit(db, context.subject.id, row.id, 'Created', correlationId)
          return issued
        }
        if (operation === 'initialize') await db.query('UPDATE ok_identity.state SET initialized=true WHERE singleton=true')
      }
      await this.audit(db, context.subject.id, row.id, operation === 'recover' ? 'Recovered' : operation === 'initialize' ? 'Initialized' : 'Created', correlationId)
      return { user: publicAccount(row) }
    })
  }
  async revoke(db, row) {
    await db.query(`UPDATE ok_console.sessions SET revoked_at=COALESCE(revoked_at,clock_timestamp()),revoke_reason=COALESCE(revoke_reason,'LOCAL_ACCOUNT_CHANGED')
      WHERE authentication_method='Local' AND authorization_revision=$1`, [revisionFor(row)])
  }
  // OK-214 S1: an Administrator inspects and revokes another user's kubeconfig credentials (metadata only, never tokens)
  // within the existing hierarchy: only a Super Admin acts on a Super Admin. Revoking one credential leaves its siblings
  // valid; disabling the account remains the way to deny all of them.
  async credentials(db, operation, context, input, correlationId, actorRow) {
    const row = await this.target(db, input)
    if (row.super_admin && !actorRow?.super_admin) throw new IdentityError(403)
    if (operation === 'revoke-credential') {
      if (typeof input.grantId !== 'string' || !GRANT_ID.test(input.grantId)) throw new IdentityError(400)
      // Native credentials (ADR-046 two-role access) get a durable revocation intent; the reconciler deletes the anchor.
      await db.query(`SELECT pg_advisory_xact_lock(hashtextextended('ok-native-access:' || $1, 0))`, [row.id])
      const revoked = await db.query(`UPDATE ok_console.local_gateway_credentials SET revoked_at=clock_timestamp(), revoke_reason='Revoked',
          native_state=CASE WHEN kind='native' THEN 'RevokePending' ELSE native_state END
        WHERE grant_id=$1 AND account_id=$2 AND revoked_at IS NULL RETURNING grant_id`, [input.grantId, row.id])
      if (revoked.rowCount !== 1) throw new IdentityError(404)
      await this.audit(db, context.subject.id, row.id, 'CredentialRevoked', correlationId, input.grantId)
    }
    const listed = await db.query(`SELECT ${CREDENTIAL_COLUMNS} FROM ok_console.local_gateway_credentials
      WHERE account_id=$1 ORDER BY issued_at DESC, grant_id LIMIT ${CREDENTIAL_LIST_LIMIT}`, [row.id])
    const revision = await this.credentialRevision().catch(() => undefined)
    return { user: publicAccount(row), credentials: listed.rows.map(item => credentialView(item, { revision })) }
  }
  // OK-261 installation-wide kubeconfig credential lifetime. null means "Never expires".
  async policy(db) {
    const result = await db.query('SELECT lifetime_days, max_active_credentials, updated_at FROM ok_console.local_credential_policy WHERE singleton')
    const row = result.rows[0]
    if (!row) throw new IdentityError()
    return { lifetimeDays: row.lifetime_days, maxActiveCredentials: row.max_active_credentials, updatedAt: new Date(row.updated_at).toISOString() }
  }
  async setPolicy(db, context, input, correlationId) {
    const days = input.lifetimeDays
    const cap = input.maxActiveCredentials
    if (days !== null && !(Number.isInteger(days) && days >= 1 && days <= 3650)) throw new IdentityError(400)
    // OK-262: optional, so a lifetime-only request keeps working. Applies at issuance; a lowered cap revokes nothing.
    if (cap !== undefined && !(Number.isInteger(cap) && cap >= 1 && cap <= 20)) throw new IdentityError(400)
    const before = (await db.query('SELECT max_active_credentials FROM ok_console.local_credential_policy WHERE singleton FOR UPDATE')).rows[0]
    await db.query(`UPDATE ok_console.local_credential_policy SET lifetime_days=$1, max_active_credentials=COALESCE($3, max_active_credentials),
      updated_at=clock_timestamp(), updated_by=$2 WHERE singleton`, [days, context.subject.id, cap ?? null])
    // The policy value is not secret; the audit target records it. Existing credentials are unchanged.
    await this.audit(db, context.subject.id, days === null ? 'credential-lifetime:never' : `credential-lifetime:${days}d`, 'PolicyChanged', correlationId)
    if (cap !== undefined && cap !== before?.max_active_credentials) {
      await this.audit(db, context.subject.id, `credential-limit:${cap}`, 'PolicyChanged', correlationId)
    }
    return { policy: await this.policy(db) }
  }
  async target(db, input) {
    if (!validId(input.id)) throw new IdentityError(400)
    const selected = await db.query('SELECT * FROM ok_identity.accounts WHERE id=$1 FOR UPDATE', [input.id])
    if (!selected.rows[0]) throw new IdentityError(400)
    return selected.rows[0]
  }
  async lastEnabledAdmin(db, row) {
    if (!row.enabled || !row.administrator) return false
    const admins = await db.query('SELECT count(*)::int AS count FROM ok_identity.accounts WHERE administrator AND enabled')
    return admins.rows[0].count <= 1
  }
  // Replaces any pending code, bumps the revision and revokes every session of the account.
  async issueReset(db, row, { enable = false } = {}) {
    const code = newResetCode()
    const updated = await db.query(`UPDATE ok_identity.accounts SET reset_digest=$2, reset_expires_at=clock_timestamp() + interval '15 minutes',
      revision=revision+1, enabled=enabled OR $3 WHERE id=$1 RETURNING *`, [row.id, resetDigest(normalizeResetCode(code)), enable])
    await this.revoke(db, row)
    const account = updated.rows[0]
    return { user: publicAccount(account), resetCode: code, resetExpiresAt: new Date(account.reset_expires_at).toISOString() }
  }
  // Administrator operations on another account. Self-service uses change-password instead.
  async lastEnabledSuperAdmin(db, row) {
    if (!row.enabled || !row.super_admin) return false
    const supers = await db.query('SELECT count(*)::int AS count FROM ok_identity.accounts WHERE super_admin AND enabled')
    return supers.rows[0].count <= 1
  }
  async administer(db, operation, context, input, correlationId, actorRow) {
    const row = await this.target(db, input)
    if (row.id === context.subject.id) throw new IdentityError(409)
    if (operation === 'set-role') {
      if (!ROLES.includes(input.role)) throw new IdentityError(400)
      const administrator = input.role !== 'Reader'
      const superAdmin = input.role === 'Super Admin'
      if (row.administrator === administrator && !!row.super_admin === superAdmin) return { user: publicAccount(row) }
      // Only a Super Admin grants, removes or changes the role of a Super Admin.
      if ((superAdmin || row.super_admin) && !actorRow?.super_admin) throw new IdentityError(403)
      if (!administrator && await this.lastEnabledAdmin(db, row)) throw new IdentityError(409)
      if (!superAdmin && await this.lastEnabledSuperAdmin(db, row)) throw new IdentityError(409)
      // Every Local role keeps clusters.read, so a role change removes no native kubeconfig entitlement; the revision bump
      // still cancels any in-flight native delivery (ADR-046 two-role access). Deactivation queues native grants.
      const updated = await db.query('UPDATE ok_identity.accounts SET administrator=$2,super_admin=$3,revision=revision+1 WHERE id=$1 RETURNING *', [row.id, administrator, superAdmin])
      await this.revoke(db, row)
      await this.audit(db, context.subject.id, row.id, 'RoleChanged', correlationId)
      return { user: publicAccount(updated.rows[0]) }
    }
    // ADR-046 §3.3: enabling requires a password reset; reset applies only to enabled accounts.
    if ((operation === 'enable') === row.enabled) throw new IdentityError(409)
    const issued = await this.issueReset(db, row, { enable: operation === 'enable' })
    await this.audit(db, context.subject.id, row.id, operation === 'enable' ? 'Enabled' : 'PasswordReset', correlationId)
    return issued
  }
  // Public: username + single-use code + new password. Consumed by one conditional UPDATE, so concurrent
  // redemptions cannot both succeed. Failures are generic and counted by the ordinary login throttle.
  async redeem(input, correlationId) {
    const username = normalizeUsername(input.username)
    const code = normalizeResetCode(input.code)
    const deny = async () => {
      await this.audit(this.pool, 'anonymous', 'unresolved', 'LoginDenied', correlationId)
      throw new IdentityError(401)
    }
    if (!validUsername(username) || !validResetCode(code)) await deny()
    if (!validPassword(input.password)) throw new IdentityError(400)
    const lease = this.hashSlot()
    let reservation
    try { reservation = await this.throttle.reserve(`ordinary:${username}`) } catch { lease.release(); throw new IdentityError() }
    if (reservation.blocked) { lease.release(); await deny() }
    const salt = randomBytes(16)
    let verifier
    try { verifier = await this.hash(input.password, salt, lease) } catch (error) {
      try { await this.throttle.release(`ordinary:${username}`, reservation) } catch { /* stays counted: fail closed */ }
      throw error
    }
    const changed = await this.transaction(async (db) => {
      const updated = await db.query(`UPDATE ok_identity.accounts SET salt=$3, verifier=$4, reset_digest=NULL, reset_expires_at=NULL,
        revision=revision+1 WHERE username=$1 AND enabled AND reset_digest=$2 AND reset_expires_at > clock_timestamp() RETURNING *`,
      [username, resetDigest(code), salt.toString('base64'), verifier.toString('base64')])
      const row = updated.rows[0]
      if (!row) return false
      await this.revoke(db, { ...row, revision: row.revision - 1 })
      await this.audit(db, row.id, row.id, 'PasswordChanged', correlationId)
      return true
    })
    if (!changed) await deny()
    try { await this.throttle.success(`ordinary:${username}`, reservation) } catch { /* the change committed */ }
    return { changed: true }
  }
  // Self-service for a signed-in Local user. Revokes all of the user's sessions, including this one.
  async changePassword(context, input, correlationId) {
    if (context?.subject?.method !== 'Local' || context.scope.environmentId !== this.scope.environmentId) throw new IdentityError(403)
    if (typeof input.currentPassword !== 'string' || Buffer.byteLength(input.currentPassword) > 256 || !validPassword(input.newPassword)) throw new IdentityError(400)
    const selected = await this.pool.query('SELECT * FROM ok_identity.accounts WHERE id=$1', [context.subject.id])
    const row = selected.rows[0]
    if (!row?.enabled || row.reset_digest || revisionFor(row) !== context.authorizationRevision) throw new IdentityError(403)
    const key = `ordinary:${row.username}`
    let reservation
    try { reservation = await this.throttle.reserve(key) } catch { throw new IdentityError() }
    if (reservation.blocked) throw new IdentityError(401)
    const actual = await this.hash(input.currentPassword, Buffer.from(row.salt, 'base64'))
    const expected = Buffer.from(row.verifier, 'base64')
    if (expected.length !== 32 || !timingSafeEqual(actual, expected)) {
      await this.audit(this.pool, row.id, row.id, 'LoginDenied', correlationId)
      throw new IdentityError(401)
    }
    const salt = randomBytes(16)
    const verifier = await this.hash(input.newPassword, salt)
    await this.transaction(async (db) => {
      const updated = await db.query(`UPDATE ok_identity.accounts SET salt=$3, verifier=$4, revision=revision+1
        WHERE id=$1 AND revision=$2 AND enabled AND reset_digest IS NULL RETURNING id`, [row.id, row.revision, salt.toString('base64'), verifier.toString('base64')])
      if (!updated.rows[0]) throw new IdentityError(409)
      await this.revoke(db, row)
      await this.audit(db, row.id, row.id, 'PasswordChanged', correlationId)
    })
    try { await this.throttle.success(key, reservation) } catch { /* the change committed */ }
    return { changed: true }
  }
  async login(input, correlationId) {
    const username = normalizeUsername(input.username)
    if (!validUsername(username) || typeof input.password !== 'string' || Buffer.byteLength(input.password) > 256) {
      await this.audit(this.pool, 'anonymous', 'unresolved', 'LoginDenied', correlationId)
      throw new IdentityError(401)
    }
    // Capacity refusals must not consume a principal or global attempt.
    const hashLease = this.hashSlot()
    let reservation, row, expected, actual
    try {
      try { reservation = await this.throttle.reserve(`ordinary:${username}`) } catch { throw new IdentityError() }
      if (reservation.blocked) {
        await this.audit(this.pool, 'anonymous', 'unresolved', 'LoginDenied', correlationId)
        throw new IdentityError(401)
      }
      const selected = await this.pool.query('SELECT a.* FROM ok_identity.accounts a JOIN ok_identity.state s ON s.singleton AND s.initialized WHERE username=$1', [username])
      row = selected.rows[0]
      const salt = row ? Buffer.from(row.salt, 'base64') : Buffer.alloc(16, 23)
      expected = row ? Buffer.from(row.verifier, 'base64') : Buffer.alloc(32, 42)
      try { actual = await this.hash(input.password, salt, hashLease) } catch (error) {
        // The credential was never evaluated: return this attempt (see PostgresLocalAccessThrottle.release).
        try { await this.throttle.release(`ordinary:${username}`, reservation) } catch { /* stays counted: fail closed */ }
        throw error
      }
    } finally { hashLease.release() }
    if (!row?.enabled || row.reset_digest || row.hash_profile !== 'scrypt-v1' || expected.length !== 32 || !timingSafeEqual(actual, expected)) {
      await this.audit(this.pool, 'anonymous', 'unresolved', 'LoginDenied', correlationId)
      throw new IdentityError(401)
    }
    let outcome
    try { outcome = await this.throttle.success(`ordinary:${username}`, reservation) } catch { throw new IdentityError() }
    if (outcome?.refused) {
      await this.audit(this.pool, 'anonymous', 'unresolved', 'LoginDenied', correlationId)
      throw new IdentityError(401)
    }
    const issued = await this.transaction(async (db) => {
      const checked = await db.query('SELECT * FROM ok_identity.accounts WHERE id=$1 FOR SHARE', [row.id])
      const current = checked.rows[0]
      if (!current?.enabled || current.revision !== row.revision) throw new IdentityError(401)
      const issued = await this.sessions.create({
        subject: { id: row.id, providerId: 'installation-local', subjectId: row.id, displayName: row.username, method: 'Local', assurance: this.assurance },
        scope: this.scope, permissions: row.administrator ? [...READER, ADMIN, REGISTER, UNRESTRICTED_INVENTORY, ...(row.super_admin ? [POLICY] : [])] : [...READER], authorizationRevision: revisionFor(row),
      }, db)
      await this.audit(db, row.id, row.id, 'LoginGranted', correlationId)
      return issued
    })
    return issued
  }
}

// Ordinary login failures cannot exhaust the independent exceptional-access throttle.
// Sanitize at this boundary: pg errors can include the rewritten SQL/table in detail.
const throttleError = (error) => {
  const classified = classifyPgError(error)
  const safe = new Error('Ordinary login throttle operation failed.')
  const code = Object.getOwnPropertyDescriptor(classified ?? {}, 'code')?.value
  if (typeof code === 'string') safe.code = code
  return safe
}
export const ordinaryThrottlePool = (pool, { kubernetesLocal = false } = {}) => {
  const throttleTable = kubernetesLocal ? 'ok_identity.ok258_login_throttle' : 'ok_identity.login_throttle'
  const query = (target) => async (sql, ...args) => {
    try { return await target.query(sql.replaceAll('ok_console.local_access_throttle', throttleTable), ...args) }
    catch (error) { throw throttleError(error) }
  }
  return {
    query: query(pool),
    connect: async () => {
      let client
      try { client = await pool.connect() } catch (error) { throw throttleError(error) }
      const listeners = new Map()
      const wrapped = {
        query: query(client),
        on: (event, listener) => {
          const safe = event === 'error' ? (error) => listener(throttleError(error)) : listener
          listeners.set(listener, safe)
          client.on(event, safe)
          return wrapped
        },
        removeListener: (event, listener) => {
          client.removeListener(event, listeners.get(listener) ?? listener)
          listeners.delete(listener)
          return wrapped
        },
        off: (event, listener) => wrapped.removeListener(event, listener),
        release: (error) => {
          try { return client.release(error) } catch (failure) { throw throttleError(failure) }
        },
      }
      return wrapped
    },
  }
}
