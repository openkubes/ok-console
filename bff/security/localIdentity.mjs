import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { classifyPgError } from './pgFailure.mjs'
import { createKdf } from './kdf.mjs'

export const LOCAL_IDENTITY_HASH = { N: 131072, r: 8, p: 1, maxmem: 256 * 1024 * 1024 }
const READER = ['platform.read', 'clusters.read', 'evidence.read']
const ADMIN = 'local.users.admin'
const REGISTER = 'clusters.register'
const INITIALIZE = 'local.users.initialize'
const RECOVER = 'local.users.recover'
export class IdentityError extends Error {
  constructor(status = 503) { super('Local identity request could not be completed.'); this.status = status }
}
export const normalizeUsername = (value) => typeof value === 'string' ? value.normalize('NFKC').trim().toLowerCase() : ''
const validUsername = (value) => /^[a-z][a-z0-9._-]{2,31}$/.test(value)
const validPassword = (value) => typeof value === 'string' && value.length >= 15 && Buffer.byteLength(value) <= 256
const revisionFor = (row) => `local:${row.id}:${row.revision}`
const publicAccount = (row) => ({ id: row.id, username: row.username, enabled: row.enabled, administrator: row.administrator })

export class LocalIdentity {
  constructor({ pool, sessions, throttle, scope, authorizationRevision, recoveryEnabled = false, assurance = ['Password', 'LocalDevelopment'], kdf = createKdf({ slots: 2 }) }) {
    Object.assign(this, { pool, sessions, throttle, scope, authorizationRevision, recoveryEnabled, assurance, kdf })
  }
  // Slots held by derivations, including timed-out ones whose worker has not exited yet.
  get hashing() { return this.kdf.held }
  hashSlot() {
    try { return this.kdf.acquire() } catch { throw new IdentityError() }
  }
  async hash(password, salt, lease = this.hashSlot()) {
    try { return await lease.derive(password, salt, 32, LOCAL_IDENTITY_HASH) } catch { throw new IdentityError() } finally { lease.release() }
  }
  async audit(db, actor, target, action, correlationId) {
    await db.query('INSERT INTO ok_identity.audit(actor_id,target_id,action,correlation_id) VALUES($1,$2,$3,$4)', [actor, target, action, correlationId])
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
    } else if (context.subject.method !== 'Bootstrap' || permission === ADMIN
      || context.authorizationRevision !== this.authorizationRevision) throw new IdentityError(403)
  }
  async manage(operation, context, input, correlationId) {
    if (operation === 'recover' && !this.recoveryEnabled) throw new IdentityError(403)
    const permission = operation === 'initialize' ? INITIALIZE : operation === 'recover' ? RECOVER : ADMIN
    // Hash only after authenticating/authorizing the request. Never expose verifier fields.
    return this.transaction(async (db) => {
      // One durable lock serializes last-admin decisions, one-time bootstrap and recovery.
      const lockedState = await db.query('SELECT * FROM ok_identity.state WHERE singleton=true FOR UPDATE')
      if (lockedState.rowCount !== 1) throw new IdentityError()
      if (operation === 'recover' && !lockedState.rows[0].initialized) throw new IdentityError(409)
      await this.actor(db, context, permission)
      if (operation === 'list') {
        const result = await db.query('SELECT id,username,enabled,administrator FROM ok_identity.accounts ORDER BY username LIMIT 1000')
        return { users: result.rows.map(publicAccount) }
      }
      if (operation === 'disable') {
        if (typeof input.id !== 'string' || !/^[0-9a-f-]{36}$/.test(input.id)) throw new IdentityError(400)
        const selected = await db.query('SELECT * FROM ok_identity.accounts WHERE id=$1 FOR UPDATE', [input.id])
        const row = selected.rows[0]
        if (!row) throw new IdentityError(400)
        if (row.enabled && row.administrator) {
          const admins = await db.query('SELECT count(*)::int AS count FROM ok_identity.accounts WHERE administrator AND enabled')
          if (admins.rows[0].count <= 1) throw new IdentityError(409)
        }
        await db.query('UPDATE ok_identity.accounts SET enabled=false,revision=revision+1 WHERE id=$1', [row.id])
        await this.revoke(db, row)
        await this.audit(db, context.subject.id, row.id, 'Disabled', correlationId)
        return { user: { ...publicAccount(row), enabled: false } }
      }
      const username = normalizeUsername(input.username)
      if (!validUsername(username) || !validPassword(input.password)) throw new IdentityError(400)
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
      const verifier = (await this.hash(input.password, Buffer.from(salt, 'base64'))).toString('base64')
      let row
      if (operation === 'recover') {
        if (context.subject.method !== 'Bootstrap') throw new IdentityError(403)
        const selected = await db.query('SELECT * FROM ok_identity.accounts WHERE username=$1 AND administrator FOR UPDATE', [username])
        if (!selected.rows[0]) throw new IdentityError(400)
        const updated = await db.query('UPDATE ok_identity.accounts SET salt=$2,verifier=$3,enabled=true,revision=revision+1 WHERE id=$1 RETURNING *', [selected.rows[0].id, salt, verifier])
        row = updated.rows[0]
        await this.revoke(db, selected.rows[0])
      } else {
        const inserted = await db.query(`INSERT INTO ok_identity.accounts(id,username,salt,verifier,hash_profile,administrator)
          VALUES($1,$2,$3,$4,'scrypt-v1',$5) RETURNING *`, [randomUUID(), username, salt, verifier, operation === 'initialize'])
        row = inserted.rows[0]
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
    if (!row?.enabled || row.hash_profile !== 'scrypt-v1' || expected.length !== 32 || !timingSafeEqual(actual, expected)) {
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
        scope: this.scope, permissions: row.administrator ? [...READER, ADMIN, REGISTER] : [...READER], authorizationRevision: revisionFor(row),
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
