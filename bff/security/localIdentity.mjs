import { settingsPermission } from './securityPolicy.mjs'
import { SUPER_ADMIN_SERVICE_ACCOUNT } from '../kubeconfig/profiles.mjs'
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { classifyPgError } from './pgFailure.mjs'
import { createKdf } from './kdf.mjs'
import { CREDENTIAL_COLUMNS, CREDENTIAL_LIST_LIMIT, GRANT_ID, credentialView } from '../accessGateway/credentials.mjs'
import { scopeDirectory } from './directory.mjs'
import { UNRESTRICTED_INVENTORY } from './assignments.mjs'
import { TOTP_SECRET_BYTES, base32Encode, matchTotp, otpauthUri } from './totp.mjs'

export const LOCAL_IDENTITY_HASH = { N: 131072, r: 8, p: 1, maxmem: 256 * 1024 * 1024 }
const READER = ['platform.read', 'clusters.read', 'evidence.read']
const ADMIN = 'local.users.admin'
const REGISTER = 'clusters.register'
const INITIALIZE = 'local.users.initialize'
const RECOVER = 'local.users.recover'
const POLICY = 'local.policy.admin'
// Granular permission for direct access assignments (ADR-046 amendment, final access model). Granted only to Super Admins
// at sign-in; every use also rechecks the account row (enabled Super Admin, unchanged revision) under a row lock.
export const ACCESS_ASSIGN = 'access.assign'
export const NATIVE_ONBOARDING_OPERATIONS = Object.freeze(['start-native-onboarding', 'approve-native-onboarding', 'reject-native-onboarding', 'disable-native-access'])
// App Catalog sources (bff/appCatalog/sourcesStore.mjs): Super Admins only, under the same TOTP rule as Security settings.
const CATALOG_SOURCES = 'catalog.sources.manage'
// Console v1.2.4 WP02: platform settings (Show Virtual Machines). Only a Super Admin session opened with an authenticator
// code holds it; every change also needs the password and a fresh code (bff/platformSettings.mjs).
const PLATFORM_SETTINGS = 'platform.settings.manage'
const ROLES = ['Reader', 'Administrator', 'Super Admin']
export class IdentityError extends Error {
  // `code` is a fixed, non-sensitive reason the browser may show (access assignments); absent everywhere else.
  constructor(status = 503, code = undefined) { super('Local identity request could not be completed.'); this.status = status; if (code) this.code = code }
}
export const normalizeUsername = (value) => typeof value === 'string' ? value.normalize('NFKC').trim().toLowerCase() : ''
const validUsername = (value) => /^[a-z][a-z0-9._-]{2,31}$/.test(value)
const validPassword = (value) => typeof value === 'string' && value.length >= 15 && Buffer.byteLength(value) <= 256
const revisionFor = (row) => `local:${row.id}:${row.revision}`
// A Local account without a confirmed TOTP factor receives a session with this revision and no permissions. The
// ordinary revision check never matches it, so every route fails closed; only the explicit MFA enrolment operations
// resolve it (current(..., { enrolment: true })).
const enrolmentRevisionFor = (row) => `local-mfa:${row.id}:${row.revision}`
const TOTP_ENVELOPE = 'local-totp/v1'
const TOTP_ISSUER = 'OpenKubes Console'
// The sealed form of a Local TOTP secret (session envelope codec), bound to its account. Also used by lab seeding.
export const sealLocalTotp = (codec, accountId, secret) => codec.encrypt({ kind: TOTP_ENVELOPE, accountId, secret: secret.toString('base64') })
const publicAccount = (row) => ({ id: row.id, username: row.username, enabled: row.enabled, administrator: row.administrator, superAdmin: !!row.super_admin,
  ...(row.created_at ? { createdAt: new Date(row.created_at).toISOString() } : {}), resetPending: !!row.reset_digest, mfaEnrolled: !!row.totp_confirmed })
// Single-use reset codes: 100 random bits in Crockford base32, shown once. Only the SHA-256 digest is stored;
// the code is never logged, audited or persisted. Expiry is set by the database clock.
const RESET_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'
const newResetCode = () => [...randomBytes(20)].map((byte) => RESET_ALPHABET[byte & 31]).join('').match(/.{4}/g).join('-')
const normalizeResetCode = (value) => typeof value === 'string' ? value.toUpperCase().replace(/[\s-]/g, '') : ''
const validResetCode = (value) => /^[0-9A-HJKMNP-TV-Z]{20}$/.test(value)
const resetDigest = (code) => createHash('sha256').update(code).digest('hex')
export const SETUP_MINUTES = 15
export const SETUP_REASON = 'Browser first-time setup with a single-use code'
const validId = (value) => typeof value === 'string' && /^[0-9a-f-]{36}$/.test(value)

export class LocalIdentity {
  // totp (default true): every Local account presents password + TOTP (ADR-046 standalone amendment). Only the OK-258
  // Kubernetes profile passes false, where the pinned client certificate is the possession factor (or the DEV-only
  // single-operator waiver applies). TOTP secrets are sealed with the session envelope codec.
  constructor({ pool, sessions, throttle, scope, authorizationRevision, recoveryEnabled = false, assurance = ['Password', 'LocalDevelopment'], kdf = createKdf({ slots: 2 }),
    credentialRevision = async () => undefined, directory = () => ({ federated: [], kubernetesAccounts: [] }), okai = false, totp = true, totpRequired = true, getSecurityPolicy = null, securitySettings = false, appCatalog = false, codec, clock = () => Date.now(), access = () => null, consoleAccess = () => null, onboarding = () => null }) {
    if (totp && (typeof codec?.encrypt !== 'function' || typeof codec?.decrypt !== 'function')) throw new IdentityError()
    Object.assign(this, { pool, sessions, throttle, scope, authorizationRevision, recoveryEnabled, assurance, kdf, credentialRevision, directory, totp: totp !== false, totpRequired, getSecurityPolicy, securitySettings, appCatalog, codec, clock, access, consoleAccess, onboarding, okai })
  }
  sealTotp(row, secret) {
    try { return sealLocalTotp(this.codec, row.id, secret) } catch { throw new IdentityError() }
  }
  // The envelope binds the secret to its account: a ciphertext copied to another row does not open.
  openTotp(row) {
    try {
      const value = this.codec.decrypt({ keyId: row.totp_key_id, ciphertext: row.totp_secret })
      const secret = Buffer.from(value?.secret ?? '', 'base64')
      if (value?.kind !== TOTP_ENVELOPE || value.accountId !== row.id || secret.length !== TOTP_SECRET_BYTES) throw new Error()
      return secret
    } catch { throw new IdentityError() }
  }
  // The matched time step, or null for a missing, malformed, wrong, skewed or already used code.
  totpStep(row, code) {
    if (!row?.totp_secret) return null
    const step = matchTotp(this.openTotp(row), code, this.clock())
    return step !== null && (row.totp_last_step === null || row.totp_last_step === undefined || step > Number(row.totp_last_step)) ? step : null
  }
  // ADR-046 amendment (GitOps optional, I2a): direct access assignments, Super Admin only. The actor is authorized in a
  // short transaction; the Kubernetes writes run outside it (never while holding identity locks), and the journal
  // transaction rechecks the actor's Super Admin row under a row lock.
  async assignments(operation, context, input, correlationId) {
    const access = this.access()
    if (!access) throw new IdentityError(404)
    // The session must carry access.assign; actor() then rechecks the Local account row under lock (enabled Super Admin,
    // unchanged revision). Bootstrap and federated sessions have no account row and are refused.
    const actorRow = await this.transaction(async (db) => this.actor(db, context, ACCESS_ASSIGN))
    if (!actorRow) throw new IdentityError(403)
    const actor = { id: actorRow.id, current: async (db) => {
      const { rows: [row] } = await db.query('SELECT enabled, administrator, super_admin, revision FROM ok_identity.accounts WHERE id=$1 FOR SHARE', [actorRow.id])
      return context.permissions.includes(ACCESS_ASSIGN) && !!row?.enabled && !!row.administrator && !!row.super_admin &&
        revisionFor({ id: actorRow.id, revision: row.revision }) === context.authorizationRevision
    } }
    try {
      if (operation === 'assignments') return await access.list()
      // UAM-3a (D5): several explicitly named clusters at once, reported per cluster.
      if (operation === 'assign-access') return await (input && typeof input === 'object' && 'clusterIds' in input ? access.createMany : access.create)(actor, input, correlationId)
      return await access.revoke(actor, input.id, correlationId)
    } catch (error) {
      if (error instanceof IdentityError) throw error
      if (Number.isInteger(error?.status) && typeof error.code === 'string') throw new IdentityError(error.status, error.code)
      throw new IdentityError()
    }
  }
  // UAM-3a (ADR-052 §16.3, D3): attended Native Access onboarding. Super Admin only, with the same actor rules as access
  // assignments; starting, approving and disabling also need a fresh authentication (password, and the authenticator
  // code when one is enrolled). Rejecting a request needs none.
  async nativeOnboarding(operation, context, input, correlationId) {
    const service = this.onboarding?.()
    if (!service) throw new IdentityError(404)
    const actorRow = await this.transaction(async (db) => this.actor(db, context, ACCESS_ASSIGN))
    if (!actorRow) throw new IdentityError(403)
    const actor = { id: actorRow.id, current: async (db) => {
      const { rows: [row] } = await db.query('SELECT enabled, administrator, super_admin, revision FROM ok_identity.accounts WHERE id=$1 FOR SHARE', [actorRow.id])
      return context.permissions.includes(ACCESS_ASSIGN) && !!row?.enabled && !!row.administrator && !!row.super_admin &&
        revisionFor({ id: actorRow.id, revision: row.revision }) === context.authorizationRevision
    } }
    const { reauthentication, ...request } = input && typeof input === 'object' && !Array.isArray(input) ? input : {}
    if (operation !== 'reject-native-onboarding') {
      if (!reauthentication || typeof reauthentication !== 'object' || typeof reauthentication.password !== 'string') throw new IdentityError(428, 'REAUTHENTICATION_REQUIRED')
      await this.verifySecurityReauthentication(context, { password: reauthentication.password, code: reauthentication.code }, correlationId, { relaxes: false })
    }
    try {
      if (operation === 'start-native-onboarding') return await service.start(actor, request, correlationId)
      if (operation === 'approve-native-onboarding') return await service.approve(actor, request.id, correlationId)
      if (operation === 'reject-native-onboarding') return await service.reject(actor, request.id, correlationId)
      return await service.disable(actor, request, correlationId)
    } catch (error) {
      if (error instanceof IdentityError) throw error
      if (Number.isInteger(error?.status) && typeof error.code === 'string') throw new IdentityError(error.status, error.code)
      throw new IdentityError()
    }
  }
  // UAM-1 (ADR-Platform-052): Console resource access grants and per-user options, Super Admin only, with the same actor rules as direct
  // access assignments: access.assign on the session, rechecked against the Local account row inside the write.
  async consoleGrants(operation, context, input, correlationId) {
    const service = this.consoleAccess()
    if (!service) throw new IdentityError(404)
    const actorRow = await this.transaction(async (db) => this.actor(db, context, ACCESS_ASSIGN))
    if (!actorRow) throw new IdentityError(403)
    const actor = { id: actorRow.id, current: async (db) => {
      const { rows: [row] } = await db.query('SELECT enabled, administrator, super_admin, revision FROM ok_identity.accounts WHERE id=$1 FOR SHARE', [actorRow.id])
      return context.permissions.includes(ACCESS_ASSIGN) && !!row?.enabled && !!row.administrator && !!row.super_admin &&
        revisionFor({ id: actorRow.id, revision: row.revision }) === context.authorizationRevision
    } }
    try {
      if (operation === 'console-access') return await service.view()
      if (operation === 'grant-console-access') return await service.grant(actor, input, correlationId)
      if (operation === 'resume-console-access') return await service.resume(actor, correlationId)
      if (operation === 'set-console-access-option') return await service.setSeeAllClusters(actor, input, correlationId)
      if (operation === 'move-to-console') return await service.moveToConsole(actor, input, correlationId)
      return await service.revoke(actor, input.id, correlationId)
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
  async audit(db, actor, target, action, correlationId, grantId, extra) {
    if (extra) {
      await db.query('INSERT INTO ok_identity.audit(actor_id,target_id,action,correlation_id,reason,host) VALUES($1,$2,$3,$4,$5,$6)', [actor, target, action, correlationId, extra.reason, extra.host])
    } else if (grantId === undefined) {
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
  async current(context, db = this.pool, { enrolment = false } = {}) {
    if (context.subject.method !== 'Local') return true
    const result = await db.query('SELECT id,enabled,revision,totp_confirmed FROM ok_identity.accounts JOIN ok_identity.state ON singleton AND initialized WHERE id=$1', [context.subject.id])
    const row = result.rows[0]
    if (!row?.enabled) return false
    if (context.authorizationRevision === enrolmentRevisionFor(row)) return enrolment === true && this.totp && !row.totp_confirmed && context.permissions?.length === 0
    return revisionFor(row) === context.authorizationRevision
  }
  async actor(db, context, permission = ADMIN) {
    if (!context || context.scope.environmentId !== this.scope.environmentId
      || !context.scope.tenantIds.includes(this.scope.tenantIds[0])
      || !context.permissions.includes(permission)) throw new IdentityError(403)
    if (context.subject.method === 'Local') {
      const result = await db.query('SELECT * FROM ok_identity.accounts WHERE id=$1 FOR UPDATE', [context.subject.id])
      const row = result.rows[0]
      if (!row?.enabled || !row.administrator || revisionFor(row) !== context.authorizationRevision) throw new IdentityError(403)
      if ((permission === POLICY || permission === ACCESS_ASSIGN || permission === 'okai.settings.manage' || permission === settingsPermission || permission === CATALOG_SOURCES || permission === PLATFORM_SETTINGS) && !row.super_admin) throw new IdentityError(403)
      return row
    } else if (context.subject.method !== 'Bootstrap' || permission === ADMIN
      || context.authorizationRevision !== this.authorizationRevision) throw new IdentityError(403)
  }
  // The directory shows only this installation's environment and tenant (bff/security/directory.mjs).
  directoryView() { return scopeDirectory(this.directory(), this.scope) }
  // auditDetail ({ reason, host }) is recorded with the Initialized event of the attended bootstrap-admin command.
  async manage(operation, context, input, correlationId, auditDetail, setupDigest) {
    if (['assignments', 'assign-access', 'revoke-access'].includes(operation)) return this.assignments(operation, context, input, correlationId)
    if (NATIVE_ONBOARDING_OPERATIONS.includes(operation)) return this.nativeOnboarding(operation, context, input, correlationId)
    if (['console-access', 'grant-console-access', 'revoke-console-access', 'resume-console-access', 'set-console-access-option', 'move-to-console'].includes(operation)) return this.consoleGrants(operation, context, input, correlationId)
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
        const result = await db.query('SELECT id,username,enabled,administrator,super_admin,created_at,reset_digest,totp_confirmed FROM ok_identity.accounts ORDER BY username LIMIT 1000')
        return { users: result.rows.map(publicAccount) }
      }
      if (['enable','set-role','reset','reset-mfa'].includes(operation)) return this.administer(db, operation, context, input, correlationId, actorRow)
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
        await this.queueNative(db, row)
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
        const admins = await db.query('SELECT EXISTS (SELECT 1 FROM ok_identity.accounts WHERE administrator) AS present')
        if (admins.rows[0]?.present !== false) throw new IdentityError(409)
        // Browser setup (founder D3): the single-use code is consumed in this transaction, so a failure keeps it.
        if (setupDigest !== undefined) {
          const consumed = await db.query(`UPDATE ok_identity.state SET setup_digest=NULL, setup_expires_at=NULL
            WHERE singleton AND setup_digest=$1 AND setup_expires_at > clock_timestamp() RETURNING singleton`, [setupDigest])
          if (consumed.rowCount !== 1) throw new IdentityError(401)
        }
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
        // Offline recovery also clears the TOTP factor: the recovered administrator enrols again at first sign-in.
        const updated = await db.query(`UPDATE ok_identity.accounts SET salt=$2,verifier=$3,enabled=true,revision=revision+1,
          totp_key_id=NULL,totp_secret=NULL,totp_confirmed=false,totp_last_step=NULL WHERE id=$1 RETURNING *`, [selected.rows[0].id, salt, verifier])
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
      await this.audit(db, context.subject.id, row.id, operation === 'recover' ? 'Recovered' : operation === 'initialize' ? 'Initialized' : 'Created', correlationId,
        undefined, operation === 'initialize' ? auditDetail : undefined)
      return { user: publicAccount(row) }
    })
  }
  // ADR-046 two-role access: durably queues the account's live native grants (all, or those of one ServiceAccount) for
  // anchor deletion by the reconciler. Installations without native access (no migration 017) have nothing to queue.
  async queueNative(db, row, serviceAccount = null) {
    const native = await db.query(`SELECT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='ok_console'
      AND table_name='local_gateway_credentials' AND column_name='native_state') AS present`)
    if (!native.rows[0]?.present) return
    await db.query(`SELECT pg_advisory_xact_lock(hashtextextended('ok-native-access:' || $1, 0))`, [row.id])
    await db.query(`UPDATE ok_console.local_gateway_credentials SET revoked_at=COALESCE(revoked_at, clock_timestamp()),
        revoke_reason=COALESCE(revoke_reason, 'Revoked'), native_state='RevokePending'
      WHERE kind='native' AND account_id=$1 AND native_state IN ('Starting', 'Issued') AND ($2::text IS NULL OR service_account=$2)`, [row.id, serviceAccount])
  }
  async revoke(db, row) {
    await db.query(`UPDATE ok_console.sessions SET revoked_at=COALESCE(revoked_at,clock_timestamp()),revoke_reason=COALESCE(revoke_reason,'LOCAL_ACCOUNT_CHANGED')
      WHERE authentication_method='Local' AND authorization_revision IN ($1,$2)`, [revisionFor(row), enrolmentRevisionFor(row)])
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
      // OK-269 (UAM-3a qualification): leaving Super Admin withdraws the owner-authorized full administration at once,
      // including kubeconfigs already issued for the Super Admin ServiceAccount (Kubernetes cannot see Console roles).
      // The account's own assignment kubeconfigs stay valid.
      if (row.super_admin && !superAdmin) await this.queueNative(db, row, SUPER_ADMIN_SERVICE_ACCOUNT)
      await this.audit(db, context.subject.id, row.id, 'RoleChanged', correlationId)
      return { user: publicAccount(updated.rows[0]) }
    }
    // Clears the TOTP factor: the account enrols again at its next sign-in. Only a Super Admin acts on a Super Admin.
    if (operation === 'reset-mfa') {
      if (row.super_admin && !actorRow?.super_admin) throw new IdentityError(403)
      const updated = await db.query(`UPDATE ok_identity.accounts SET totp_key_id=NULL, totp_secret=NULL, totp_confirmed=false, totp_last_step=NULL,
        revision=revision+1 WHERE id=$1 RETURNING *`, [row.id])
      await this.revoke(db, row)
      await this.audit(db, context.subject.id, row.id, 'MfaReset', correlationId)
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
  // Founder D3: browser first-time setup. Whether the installation still needs its first Super Admin.
  async setupRequired() {
    const state = await this.pool.query(`SELECT s.initialized OR EXISTS (SELECT 1 FROM ok_identity.accounts WHERE administrator) AS done
      FROM ok_identity.state s WHERE s.singleton`)
    return state.rows[0]?.done === false
  }

  // Issued by the operator's pods/exec authority (bff/cli/setupCode.mjs). Replaces any earlier pending code.
  async issueSetupCode(minutes = SETUP_MINUTES) {
    return this.transaction(async (db) => {
      const state = await db.query('SELECT initialized FROM ok_identity.state WHERE singleton=true FOR UPDATE')
      const admins = await db.query('SELECT EXISTS (SELECT 1 FROM ok_identity.accounts WHERE administrator) AS present')
      if (state.rows[0]?.initialized !== false || admins.rows[0]?.present !== false) throw new IdentityError(409)
      const code = newResetCode()
      const updated = await db.query(`UPDATE ok_identity.state SET setup_digest=$1, setup_expires_at=clock_timestamp() + make_interval(mins => $2)
        WHERE singleton RETURNING setup_expires_at`, [resetDigest(normalizeResetCode(code)), minutes])
      return { code, expiresAt: updated.rows[0].setup_expires_at.toISOString() }
    })
  }

  // The same one-time initialize as bootstrap-admin and the existingSecret, authorized by the single-use code.
  async setup(input, correlationId) {
    const code = normalizeResetCode(input.code)
    const deny = async () => {
      await this.audit(this.pool, 'anonymous', 'unresolved', 'LoginDenied', correlationId)
      throw new IdentityError(401)
    }
    if (!validResetCode(code)) await deny()
    if (!validUsername(normalizeUsername(input.username)) || !validPassword(input.password)) throw new IdentityError(400)
    let reservation
    try { reservation = await this.throttle.reserve('setup:installation') } catch { throw new IdentityError() }
    if (reservation.blocked) await deny()
    const context = { subject: { id: 'bootstrap', method: 'Bootstrap' }, scope: this.scope, permissions: [INITIALIZE],
      authorizationRevision: this.authorizationRevision }
    try {
      const result = await this.manage('initialize', context, { username: input.username, password: input.password }, correlationId,
        { reason: SETUP_REASON, host: 'browser' }, resetDigest(code))
      try { await this.throttle.success('setup:installation', reservation) } catch { /* initialized */ }
      return { user: result.user }
    } catch (error) {
      if (error?.status === 401) await deny()
      throw error
    }
  }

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
  async verifyPassword(input, correlationId) {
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
    return { row, reservation, username }
  }

  async finishAuthentication(row, reservation, username, correlationId) {
    let outcome
    try { outcome = await this.throttle.success(`ordinary:${username}`, reservation) } catch { throw new IdentityError() }
    if (outcome?.refused) {
      await this.audit(this.pool, 'anonymous', 'unresolved', 'LoginDenied', correlationId)
      throw new IdentityError(401)
    }
  }

  async consumeTotp(row, code, correlationId) {
    const step = this.totpStep(row, code)
    let consumed = false
    if (step !== null) {
      try {
        consumed = (await this.pool.query(`UPDATE ok_identity.accounts SET totp_last_step=$2 WHERE id=$1 AND revision=$3 AND enabled AND totp_confirmed
          AND (totp_last_step IS NULL OR totp_last_step < $2) RETURNING id`, [row.id, step, row.revision])).rowCount === 1
      } catch { throw new IdentityError() }
    }
    if (!consumed) {
      try { await this.audit(this.pool, row.id, row.id, 'MfaDenied', correlationId) } catch { throw new IdentityError() }
      throw new IdentityError(401)
    }
  }

  async verifySecurityReauthentication(context, input, correlationId, { relaxes = true } = {}) {
    const { rows: [account] } = await this.pool.query('SELECT username FROM ok_identity.accounts WHERE id=$1', [context.subject.id])
    if (!account) throw new IdentityError(403)
    const { row, reservation, username } = await this.verifyPassword({ username: account.username, password: input.password }, correlationId)
    if (row.id !== context.subject.id || !row.administrator || !row.super_admin
      || revisionFor(row) !== context.authorizationRevision) throw new IdentityError(403)
    // A supplied code is always verified. Relaxing the policy requires one, so the account needs an authenticator.
    const code = typeof input.code === 'string' && input.code !== ''
    if (relaxes && !(row.totp_confirmed && code)) throw new IdentityError(403, 'AUTHENTICATOR_REQUIRED')
    if (code) {
      if (!row.totp_confirmed) throw new IdentityError(403)
      await this.consumeTotp(row, input.code, correlationId)
    }
    await this.finishAuthentication(row, reservation, username, correlationId)
  }

  async login(input, correlationId) {
    const { row, reservation, username } = await this.verifyPassword(input, correlationId)
    // Second factor, after the password and before the throttle counts the attempt as a success: a missing, wrong,
    // skewed or replayed code is an ordinary failed attempt. The accepted step is consumed durably first, so a
    // concurrent login with the same code cannot also succeed.
    const currentPolicy = await this.getSecurityPolicy?.()
    const totpRequired = currentPolicy ? currentPolicy.localTotp === 'required' : this.totpRequired
    const expectedSecurityPolicyRevision = currentPolicy?.revision
    const enrolment = this.totp && !row.totp_confirmed && (totpRequired || input.enrolMfa === true)
    // TOTP Disabled (founder D1): nobody is asked for a code, but an enrolled user who supplies one gets a TOTP session.
    const usesTotp = this.totp && row.totp_confirmed && (totpRequired || (typeof input.code === 'string' && input.code !== ''))
    if (usesTotp) await this.consumeTotp(row, input.code, correlationId)
    await this.finishAuthentication(row, reservation, username, correlationId)
    const issued = await this.transaction(async (db) => {
      const checked = await db.query('SELECT * FROM ok_identity.accounts WHERE id=$1 FOR SHARE', [row.id])
      const current = checked.rows[0]
      if (!current?.enabled || current.revision !== row.revision || !!current.totp_confirmed !== !!row.totp_confirmed) throw new IdentityError(401)
      const subject = { id: row.id, providerId: 'installation-local', subjectId: row.id, displayName: row.username, method: 'Local' }
      // Without a confirmed factor: a session that only the MFA enrolment operations accept.
      const issued = enrolment
        ? await this.sessions.create({ subject: { ...subject, assurance: ['Password', 'MfaEnrolmentPending'] }, scope: this.scope, permissions: [],
          authorizationRevision: enrolmentRevisionFor(row), expectedSecurityPolicyRevision }, db)
        : await this.sessions.create({
          subject: { ...subject, assurance: usesTotp ? [...this.assurance, 'TOTP'] : this.assurance },
          scope: this.scope, permissions: row.administrator ? [...READER, ADMIN, REGISTER, UNRESTRICTED_INVENTORY, ...(row.super_admin ? [POLICY, ACCESS_ASSIGN, ...(this.okai && usesTotp ? ['okai.settings.manage'] : []), ...(usesTotp ? [PLATFORM_SETTINGS] : []), ...(this.securitySettings && (usesTotp || !totpRequired) ? [settingsPermission] : []), ...(this.appCatalog && (usesTotp || !totpRequired) ? [CATALOG_SOURCES] : [])] : [])] : [...READER], authorizationRevision: revisionFor(row), expectedSecurityPolicyRevision,
        }, db)
      await this.audit(db, row.id, row.id, enrolment ? 'MfaEnrolmentSession' : 'LoginGranted', correlationId)
      return enrolment ? { ...issued, mfaEnrolmentRequired: true } : issued
    })
    return issued
  }
  // The enrolment session's own account, locked. Anything else (an ordinary session, a confirmed factor, a changed
  // account) is refused.
  async enrolmentAccount(db, context) {
    if (!this.totp || context?.subject?.method !== 'Local' || context.scope?.environmentId !== this.scope.environmentId
      || context.permissions?.length !== 0) throw new IdentityError(403)
    const selected = await db.query('SELECT a.* FROM ok_identity.accounts a JOIN ok_identity.state s ON s.singleton AND s.initialized WHERE a.id=$1 FOR UPDATE OF a', [context.subject.id])
    const row = selected.rows[0]
    if (!row?.enabled || row.totp_confirmed || row.reset_digest || enrolmentRevisionFor(row) !== context.authorizationRevision) throw new IdentityError(403)
    return row
  }
  // Generates a new secret (replacing an unconfirmed one) and returns it once. It is never readable again.
  async enrolMfa(context, correlationId) {
    return this.transaction(async (db) => {
      const row = await this.enrolmentAccount(db, context)
      const secret = randomBytes(TOTP_SECRET_BYTES)
      const sealed = this.sealTotp(row, secret)
      await db.query('UPDATE ok_identity.accounts SET totp_key_id=$2, totp_secret=$3, totp_confirmed=false, totp_last_step=NULL WHERE id=$1', [row.id, sealed.keyId, sealed.ciphertext])
      await this.audit(db, row.id, row.id, 'MfaEnrolmentStarted', correlationId)
      const encoded = base32Encode(secret)
      return { secret: encoded, otpauthUri: otpauthUri({ issuer: TOTP_ISSUER, account: row.username, secret: encoded }), issuer: TOTP_ISSUER, account: row.username,
        algorithm: 'SHA1', digits: 6, period: 30 }
    })
  }
  // Confirms the pending secret with a valid code. Revokes every session of the account (including this enrolment
  // session): the user signs in again with password and a later code.
  async confirmMfa(context, input, correlationId) {
    const selected = await this.pool.query('SELECT username FROM ok_identity.accounts WHERE id=$1', [context?.subject?.id]).catch(() => { throw new IdentityError() })
    const username = selected.rows[0]?.username
    if (!username) throw new IdentityError(403)
    const key = `ordinary:${username}`
    let reservation
    try { reservation = await this.throttle.reserve(key) } catch { throw new IdentityError() }
    if (reservation.blocked) throw new IdentityError(401)
    const confirmed = await this.transaction(async (db) => {
      const row = await this.enrolmentAccount(db, context)
      const step = this.totpStep(row, input.code)
      if (step === null) return false
      await db.query('UPDATE ok_identity.accounts SET totp_confirmed=true, totp_last_step=$2, revision=revision+1 WHERE id=$1', [row.id, step])
      await this.revoke(db, row)
      await this.audit(db, row.id, row.id, 'MfaEnrolled', correlationId)
      return true
    })
    if (!confirmed) {
      try { await this.audit(this.pool, context.subject.id, context.subject.id, 'MfaDenied', correlationId) } catch { throw new IdentityError() }
      throw new IdentityError(401)
    }
    try { await this.throttle.success(key, reservation) } catch { /* the enrolment committed */ }
    return { enrolled: true }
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
