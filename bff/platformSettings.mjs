// Console v1.2.4 WP02 (F06): Console-wide platform settings (docs/architecture/console-v1.2.4-plan.md §3).
//
//   GET /api/console/v0/settings/platform   any signed-in user (platform.read)
//   PUT /api/console/v0/settings/platform   Super Admin + platform.settings.manage + CSRF + password and fresh TOTP
//
// The only setting is "Show Virtual Machines", off by default. The server is authoritative: while it is off or
// unknown (no row, read error, no store) the overview handler serves no VM inventory, whatever the browser asks for.
// Every VM request reads the database, with no cache, so an ON seen by one replica cannot outlive an OFF written on
// another (G2 round 2).
import { createHash, randomUUID } from 'node:crypto'
import { IdentityError } from './security/localIdentity.mjs'
import { sessionEnded } from './security/authorization.mjs'
import { validateCsrf } from './security/session.mjs'

export const PLATFORM_SETTINGS_PATH = '/api/console/v0/settings/platform'
export const PLATFORM_SETTINGS_PERMISSION = 'platform.settings.manage'
const WRITE_KEYS = ['revision', 'showVirtualMachines', 'password', 'code']
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

const OFF = Object.freeze({ showVirtualMachines: false, revision: null, updatedAt: null, updatedBy: null })
const fromRow = (row) => row ? { showVirtualMachines: row.show_virtual_machines === true, revision: row.revision,
  updatedAt: new Date(row.updated_at).toISOString(), updatedBy: row.updated_by } : OFF

export function createPlatformSettingsStore({ pool, environmentId, tenantId }) {
  const installation = JSON.stringify([environmentId, tenantId])
  async function current(db = pool) {
    const { rows: [row] } = await db.query('SELECT * FROM ok_console.platform_settings WHERE installation=$1', [installation])
    return fromRow(row)
  }
  // Read from the database on every VM request; any failure reads as off.
  async function showVirtualMachines() {
    try { return (await current()).showVirtualMachines === true } catch { return false }
  }

  async function apply({ expectedRevision, showVirtualMachines, actor, identity, correlationId, signal }) {
    const db = await pool.connect()
    try {
      await db.query('BEGIN')
      // Locks the Local actor row and re-checks Super Admin, the permission and the authorization revision.
      if (actor.subject.method !== 'Local') throw new IdentityError(403)
      await identity.actor(db, actor, PLATFORM_SETTINGS_PERMISSION)
      // Serializes writers, including the first one, when no row exists yet.
      await db.query('SELECT pg_advisory_xact_lock(hashtext($1), hashtext($2))', ['console-platform-settings', installation])
      const before = await current(db)
      if (before.revision !== expectedRevision) throw new IdentityError(409, 'PLATFORM_SETTINGS_CHANGED')
      const revision = randomUUID()
      const { rows: [row] } = await db.query(`INSERT INTO ok_console.platform_settings
        (installation,revision,show_virtual_machines,updated_by,updated_at) VALUES ($1,$2,$3,$4,clock_timestamp())
        ON CONFLICT (installation) DO UPDATE SET revision=EXCLUDED.revision, show_virtual_machines=EXCLUDED.show_virtual_machines,
          updated_by=EXCLUDED.updated_by, updated_at=EXCLUDED.updated_at RETURNING *`,
      [installation, revision, showVirtualMachines, String(actor.subject.displayName || actor.subject.subjectId).slice(0, 200)])
      const after = fromRow(row)
      // Written in the same transaction: a failed audit insert fails the change (A4).
      await db.query(`INSERT INTO ok_console.platform_settings_audit
        (revision,installation,actor,method,correlation_id,previous,effective) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
      [revision, installation, createHash('sha256').update(JSON.stringify([actor.subject.providerId, actor.subject.subjectId])).digest('hex'),
        actor.subject.method, String(correlationId ?? ''), { showVirtualMachines: before.showVirtualMachines },
        { showVirtualMachines: after.showVirtualMachines }])
      signal?.throwIfAborted()
      await db.query('COMMIT')
      return after
    } catch (error) {
      await db.query('ROLLBACK').catch(() => {})
      throw error
    } finally { db.release() }
  }
  return { current, showVirtualMachines, apply }
}

const validInput = (input) => input && typeof input === 'object' && !Array.isArray(input)
  && Object.keys(input).length === WRITE_KEYS.length && WRITE_KEYS.every(key => Object.hasOwn(input, key))
  && (input.revision === null || (typeof input.revision === 'string' && UUID.test(input.revision)))
  && typeof input.showVirtualMachines === 'boolean'
  && typeof input.password === 'string' && input.password.length > 0 && input.password.length <= 1024
  && typeof input.code === 'string' && /^[0-9]{6}$/.test(input.code)

export function createPlatformSettingsHandler({ store, identity, authorize, expectedOrigin }) {
  const reply = (response, status, payload) => {
    response.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
    response.end(JSON.stringify(payload))
    return true
  }
  const allowed = async (request, permission) => {
    const { decision, context } = await authorize(request, permission)
    return { allowed: Boolean(decision?.allowed), ended: sessionEnded(decision?.reason), reason: decision?.reason, context }
  }
  // G5-F1: a denial carries no session context (postgresSessionStore.authorizeContext), so whether the caller is a Local
  // Super Admin without an authenticator code is asked of the same session: it holds local.policy.admin but not
  // platform.settings.manage (A3). The answer concerns only the caller's own session.
  const mfaRequired = async (request, denied) => {
    if (denied.reason !== 'PERMISSION_DENIED') return false
    const admin = await allowed(request, 'local.policy.admin')
    return admin.allowed && admin.context?.subject?.method === 'Local'
  }

  return async function handlePlatformSettings({ request, response, readJson, correlationId }) {
    if (request.url !== PLATFORM_SETTINGS_PATH) return false
    const controller = new AbortController()
    const close = () => controller.abort()
    response.once('close', close)
    try {
      if (request.method === 'GET') {
        const reader = await allowed(request, 'platform.read')
        if (!reader.allowed) throw new IdentityError(reader.ended ? 401 : 403)
        const manager = await allowed(request, PLATFORM_SETTINGS_PERMISSION)
        const method = manager.allowed ? manager.context?.subject?.method : undefined
        return reply(response, 200, { data: { ...await store.current(), canManage: method === 'Local' || method === 'OIDC',
          reauthentication: method === 'Local' ? 'local-totp' : method === 'OIDC' ? 'oidc-unavailable' : null } })
      }
      if (request.method !== 'PUT') throw new IdentityError(405, 'METHOD_NOT_ALLOWED')
      const manager = await allowed(request, PLATFORM_SETTINGS_PERMISSION)
      const actor = manager.context
      if (!manager.allowed) {
        if (manager.ended) throw new IdentityError(401)
        // A Local Super Admin (local.policy.admin) whose session was not opened with an authenticator code holds no
        // platform.settings.manage (A3); everyone else is simply not allowed.
        throw new IdentityError(403, await mfaRequired(request, manager) ? 'MFA_REQUIRED' : 'FORBIDDEN')
      }
      // No verified OIDC step-up exists yet: federated Super Admins use a Local Super Admin for this switch.
      if (actor.subject.method === 'OIDC') throw new IdentityError(428, 'FEDERATED_REAUTHENTICATION_REQUIRED')
      if (actor.subject.method !== 'Local') throw new IdentityError(403, 'FORBIDDEN')
      if (!validateCsrf({ method: request.method, origin: request.headers.origin, expectedOrigin,
        token: request.headers['x-csrf-token'], context: actor })) throw new IdentityError(403, 'FORBIDDEN')
      if (request.headers['content-type']?.split(';')[0] !== 'application/json') throw new IdentityError(415)
      const input = await readJson(request, 4096)
      if (!validInput(input)) throw new IdentityError(400, 'VALIDATION_FAILED')
      if (input.revision !== (await store.current()).revision) throw new IdentityError(409, 'PLATFORM_SETTINGS_CHANGED')
      // Password and a fresh, single-use authenticator code in this request, always (stricter than Security settings):
      // the password check carries the Local sign-in throttle; the code step is consumed durably, so a replay fails.
      try {
        await identity().verifySecurityReauthentication(actor, { password: input.password, code: input.code }, correlationId, { relaxes: true })
      } catch (error) {
        if (error instanceof IdentityError && error.code === 'AUTHENTICATOR_REQUIRED') throw new IdentityError(403, 'MFA_REQUIRED')
        throw error
      }
      controller.signal.throwIfAborted()
      const after = await store.apply({ expectedRevision: input.revision, showVirtualMachines: input.showVirtualMachines,
        actor, identity: identity(), correlationId, signal: controller.signal })
      return reply(response, 200, { data: { ...after, canManage: true, reauthentication: 'local-totp' } })
    } catch (error) {
      if (response.destroyed) return true
      const status = error instanceof IdentityError ? error.status : 503
      return reply(response, status, { error: { code: error instanceof IdentityError && error.code
        ? error.code : status === 503 ? 'SOURCE_UNAVAILABLE' : 'PLATFORM_SETTINGS_REJECTED' } })
    } finally { response.off('close', close) }
  }
}
