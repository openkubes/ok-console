import { createServer, type IncomingMessage } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createPlatformSettingsHandler, createPlatformSettingsStore, PLATFORM_SETTINGS_PERMISSION } from './platformSettings.mjs'
import { IdentityError } from './security/localIdentity.mjs'

// WP02 (F06) Show Virtual Machines: authorization, refusals and the fail-closed read. Real PostgreSQL, real Local
// reauthentication and atomic audit are covered in bff/security/localIdentity.integration.test.mjs.
const origin = 'https://console.example.test'
const csrf = 'c'.repeat(43)
type Who = 'reader' | 'admin' | 'super-password-only' | 'super' | 'oidc-super' | 'oidc-reader' | 'ended'
const contexts: Record<Exclude<Who, 'ended'>, object> = {
  reader: { subject: { method: 'Local', subjectId: 'r' }, permissions: ['platform.read'] },
  admin: { subject: { method: 'Local', subjectId: 'a' }, permissions: ['platform.read', 'local.users.admin'] },
  'super-password-only': { subject: { method: 'Local', subjectId: 's' }, permissions: ['platform.read', 'local.users.admin', 'local.policy.admin'] },
  super: { subject: { method: 'Local', subjectId: 's', displayName: 'root' }, permissions: ['platform.read', 'local.policy.admin', PLATFORM_SETTINGS_PERMISSION] },
  'oidc-super': { subject: { method: 'OIDC', subjectId: 'o' }, permissions: ['platform.read', PLATFORM_SETTINGS_PERMISSION] },
  'oidc-reader': { subject: { method: 'OIDC', subjectId: 'o' }, permissions: ['platform.read'] },
}
const authorize = async (request: IncomingMessage, permission: string) => {
  const who = request.headers['x-test-who'] as Who
  if (who === 'ended') return { decision: { allowed: false, reason: 'SESSION_EXPIRED' } }
  const context = { ...contexts[who], csrfToken: csrf } as { permissions: string[] }
  // As postgresSessionStore.authorizeContext: a denial carries a reason and no context (G5-F1).
  if (!context.permissions.includes(permission)) return { decision: { allowed: false, reason: 'PERMISSION_DENIED' } }
  return { decision: { allowed: true }, context }
}
vi.mock('./security/session.mjs', () => ({ validateCsrf: ({ token, origin: sent }: { token?: string, origin?: string }) => token === csrf && sent === origin }))

let server: ReturnType<typeof createServer> | undefined
afterEach(() => { server?.close(); server = undefined })
async function start({ current = { showVirtualMachines: false, revision: null, updatedAt: null, updatedBy: null } as Record<string, unknown>,
  reauth = async () => {} } = {}) {
  const store = { current: vi.fn(async () => current), apply: vi.fn(async (input: { showVirtualMachines: boolean }) =>
    ({ showVirtualMachines: input.showVirtualMachines, revision: '11111111-2222-4333-8444-555555555555', updatedAt: '2026-12-27T12:00:00.000Z', updatedBy: 'root' })) }
  const identity = { verifySecurityReauthentication: vi.fn(reauth) }
  const handler = createPlatformSettingsHandler({ store, identity: () => identity, authorize, expectedOrigin: origin } as never)
  server = createServer(async (request, response) => {
    const readJson = async () => JSON.parse(await new Promise<string>(resolve => { let body = ''; request.on('data', c => { body += c }); request.on('end', () => resolve(body)) }))
    if (!await handler({ request, response, readJson, correlationId: 'test' })) { response.writeHead(404); response.end() }
  }).listen(0, '127.0.0.1')
  await new Promise(resolve => server!.once('listening', resolve))
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/console/v0/settings/platform`
  const call = async (who: Who, body?: unknown, headers: Record<string, string> = {}) => {
    const response = await fetch(url, { method: body === undefined ? 'GET' : 'PUT', headers: { 'x-test-who': who, Origin: origin,
      'X-CSRF-Token': csrf, 'Content-Type': 'application/json', ...headers }, body: body === undefined ? undefined : JSON.stringify(body) })
    return { status: response.status, json: await response.json() }
  }
  return { call, store, identity }
}
const change = { revision: null, showVirtualMachines: true, password: 'p', code: '123456' }

describe('WP02 platform settings handler', () => {
  it('lets every signed-in reader see the setting and tells who may change it', async () => {
    const { call } = await start()
    expect(await call('reader')).toEqual({ status: 200, json: { data: { showVirtualMachines: false, revision: null, updatedAt: null, updatedBy: null, canManage: false, reauthentication: null } } })
    expect((await call('super')).json.data).toMatchObject({ canManage: true, reauthentication: 'local-totp' })
    expect((await call('oidc-super')).json.data).toMatchObject({ canManage: true, reauthentication: 'oidc-unavailable' })
    expect((await call('ended')).status).toBe(401)
  })

  it('A3: refuses non-Super-Admins, password-only Super Admins, OIDC (428), bad CSRF, bad input and a stale revision', async () => {
    const { call, store, identity } = await start({ current: { showVirtualMachines: false, revision: '99999999-2222-4333-8444-555555555555' } })
    expect(await call('reader', change)).toEqual({ status: 403, json: { error: { code: 'FORBIDDEN' } } })
    expect(await call('admin', change)).toEqual({ status: 403, json: { error: { code: 'FORBIDDEN' } } })
    expect(await call('oidc-reader', change)).toEqual({ status: 403, json: { error: { code: 'FORBIDDEN' } } })
    expect(await call('super-password-only', change)).toEqual({ status: 403, json: { error: { code: 'MFA_REQUIRED' } } })
    expect(await call('oidc-super', change)).toEqual({ status: 428, json: { error: { code: 'FEDERATED_REAUTHENTICATION_REQUIRED' } } })
    expect((await call('ended', change)).status).toBe(401)
    expect((await call('super', change, { 'X-CSRF-Token': 'wrong' })).status).toBe(403)
    expect((await call('super', change, { 'Content-Type': 'text/plain' })).status).toBe(415)
    for (const body of [{ ...change, code: undefined }, { ...change, code: '12345' }, { ...change, password: '' },
      { ...change, showVirtualMachines: 'yes' }, { ...change, revision: 'not-a-uuid' }, { ...change, extra: true }]) {
      expect((await call('super', body)).status, JSON.stringify(body)).toBe(400)
    }
    expect(await call('super', change)).toEqual({ status: 409, json: { error: { code: 'PLATFORM_SETTINGS_CHANGED' } } })
    expect(identity.verifySecurityReauthentication).not.toHaveBeenCalled()
    expect(store.apply).not.toHaveBeenCalled()
  })

  it('A3: a Super Admin without an authenticator gets MFA_REQUIRED; failed or replayed codes pass through', async () => {
    const without = await start({ reauth: async () => { throw new IdentityError(403, 'AUTHENTICATOR_REQUIRED') } })
    expect(await without.call('super', change)).toEqual({ status: 403, json: { error: { code: 'MFA_REQUIRED' } } })
    server!.close()
    const replayed = await start({ reauth: async () => { throw new IdentityError(401) } })
    expect((await replayed.call('super', change)).status).toBe(401)
    expect(replayed.store.apply).not.toHaveBeenCalled()
  })

  it('A2: applies a verified change with the password and code always passed to reauthentication', async () => {
    const { call, store, identity } = await start()
    expect(await call('super', change)).toMatchObject({ status: 200, json: { data: { showVirtualMachines: true, canManage: true } } })
    expect(identity.verifySecurityReauthentication).toHaveBeenCalledWith(expect.anything(), { password: 'p', code: '123456' }, 'test', { relaxes: true })
    expect(store.apply).toHaveBeenCalledWith(expect.objectContaining({ expectedRevision: null, showVirtualMachines: true }))
  })
})

describe('WP02 platform settings store', () => {
  const row = (value: boolean) => ({ rows: [{ show_virtual_machines: value, revision: 'r', updated_at: new Date(0), updated_by: 'root' }] })

  it('A7: a missing row or a read error is off', async () => {
    const query = vi.fn().mockResolvedValueOnce({ rows: [] }).mockRejectedValueOnce(new Error('down')).mockResolvedValue(row(true))
    const store = createPlatformSettingsStore({ pool: { query } as never, environmentId: 'e', tenantId: 't' })
    expect(await store.showVirtualMachines()).toBe(false)
    expect(await store.showVirtualMachines()).toBe(false)
    expect(await store.showVirtualMachines()).toBe(true)
  })

  it('A6: reads the database on every call, so OFF written through one replica applies at once on another', async () => {
    let stored = true
    const query = vi.fn(async () => row(stored))
    const replicaA = createPlatformSettingsStore({ pool: { query } as never, environmentId: 'e', tenantId: 't' })
    const replicaB = createPlatformSettingsStore({ pool: { query } as never, environmentId: 'e', tenantId: 't' })
    expect(await replicaA.showVirtualMachines()).toBe(true)
    expect(await replicaB.showVirtualMachines()).toBe(true)
    stored = false
    expect(await replicaA.showVirtualMachines()).toBe(false)
    expect(query).toHaveBeenCalledTimes(3)
  })

  it('A4: writes the row and its audit in one transaction', async () => {
    const statements: string[] = []
    const db = { query: vi.fn(async (sql: string) => {
      statements.push(sql.trim().split(/\s+/).slice(0, 3).join(' '))
      if (sql.startsWith('SELECT * FROM ok_console.platform_settings')) return { rows: [] }
      if (sql.includes('RETURNING *')) return { rows: [{ show_virtual_machines: true, revision: 'r2', updated_at: new Date(0), updated_by: 'root' }] }
      return { rows: [] }
    }), release: vi.fn() }
    const query = vi.fn().mockResolvedValue(row(false))
    const store = createPlatformSettingsStore({ pool: { query, connect: async () => db } as never, environmentId: 'e', tenantId: 't' })
    expect(await store.showVirtualMachines()).toBe(false)
    const identity = { actor: vi.fn(async () => ({})) }
    const actor = { subject: { method: 'Local', providerId: 'installation-local', subjectId: 's', displayName: 'root' } }
    expect(await store.apply({ expectedRevision: null, showVirtualMachines: true, actor, identity, correlationId: 'c' } as never))
      .toMatchObject({ showVirtualMachines: true, revision: 'r2' })
    expect(identity.actor).toHaveBeenCalledWith(db, actor, PLATFORM_SETTINGS_PERMISSION)
    expect(statements[0]).toBe('BEGIN')
    expect(statements.at(-1)).toBe('COMMIT')
    expect(statements.some(s => s.startsWith('INSERT INTO ok_console.platform_settings_audit'))).toBe(true)
    query.mockResolvedValue(row(true))
    expect(await store.showVirtualMachines()).toBe(true)
    // An OIDC actor never reaches the write.
    await expect(store.apply({ expectedRevision: 'r2', showVirtualMachines: false, actor: { subject: { method: 'OIDC' } }, identity } as never)).rejects.toMatchObject({ status: 403 })
    expect(statements.at(-1)).toBe('ROLLBACK')
  })
})
