// @vitest-environment node
// Console v1.2.6 WP03: Sources visibility follows catalog.sources.manage on the real session state. canManageSources on
// the catalog and every Sources route use the same session decision, so the tab is shown exactly when the routes allow
// it; a session that ended answers 401 on both. Sessions come from the in-memory session store (same expiry and
// revocation rules as the PostgreSQL store), with the permission sets that local sign-in and the OIDC mapping produce:
// a local Super Admin holds catalog.sources.manage only with an authenticator code where TOTP is required
// (bff/security/localIdentity.mjs); an OIDC session holds it only when its subject mapping lists it.
import { createServer, type Server } from 'node:http'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { authorizeSecurityContext } from '../security/authorization.mjs'
import { InMemorySessionStore } from '../security/session.mjs'
import { createAppCatalogHandler } from './http.mjs'
import { createCatalogService } from './service.mjs'
import { createMemorySourceStore } from './sourcesStore.mjs'

const ORIGIN = 'https://console.example.test'
const ENVIRONMENT = 'env-test'
const TENANT = 'platform'
const READER = ['platform.read', 'clusters.read']
const ADMIN = [...READER, 'local.users.admin']
const SOURCES = 'catalog.sources.manage'

const clock = { now: Date.parse('2026-12-28T12:00:00.000Z') }
const sessions = new InMemorySessionStore({ now: () => new Date(clock.now) })
// The runtime's authorize: one session decision per request and permission; an allowed request extends the idle
// lifetime (as InMemorySessionStore.authorize and the PostgreSQL authorizeContext do).
const authorize = async (request: { headers: Record<string, string | undefined> }, permission: string) => {
  const context = sessions.resolve(request.headers.cookie, { touch: false })
  const decision = authorizeSecurityContext(context, { permission, environmentId: ENVIRONMENT, tenantId: TENANT }, () => new Date(clock.now))
  if (decision.allowed) sessions.resolve(request.headers.cookie)
  return { decision, context }
}
const store = createMemorySourceStore()
const connector = { resolve: async () => { throw new Error('no Git in this test') } }
let server: Server
let base: string

beforeAll(async () => {
  const handler = createAppCatalogHandler({ store, service: createCatalogService({ store, connector } as never), authorize, expectedOrigin: ORIGIN })
  server = createServer(async (request, response) => {
    if (!await handler({ request, response, readJson: async () => ({}), correlationId: 'corr-test' })) response.writeHead(404).end()
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}/api/console/v0/catalog`
})
afterAll(async () => { await new Promise(resolve => server?.close(resolve)) })

const signIn = (method: 'Local' | 'OIDC', permissions: string[], assurance: string[]) => {
  const issued = sessions.create({ subject: { id: `${method}-${permissions.length}-${assurance.join('')}`, providerId: method === 'OIDC' ? 'idp' : 'local',
    subjectId: 'subject', displayName: 'Subject', method, assurance }, scope: { environmentId: ENVIRONMENT, tenantIds: [TENANT] }, permissions })
  return issued.cookie.split(';')[0]
}
const read = async (cookie: string) => {
  const catalog = await fetch(base, { headers: { cookie } })
  const sources = await fetch(`${base}/sources`, { headers: { cookie } })
  const body = catalog.status === 200 ? (await catalog.json()).data : null
  const denial = sources.status === 200 ? null : (await sources.json()).error
  return { catalog: catalog.status, canManageSources: body?.canManageSources ?? null, sources: sources.status, denial }
}

describe('Sources visibility and access by session (WP03)', () => {
  const cases: [string, 'Local' | 'OIDC', string[], string[], boolean][] = [
    ['local Super Admin signed in with an authenticator code', 'Local', [...ADMIN, 'local.policy.admin', SOURCES], ['Password', 'TOTP'], true],
    ['local Super Admin with a password only where TOTP is required', 'Local', [...ADMIN, 'local.policy.admin'], ['Password'], false],
    ['local Administrator', 'Local', ADMIN, ['Password', 'TOTP'], false],
    ['federated session with local.policy.admin but without catalog.sources.manage (no Local MFA applies)', 'OIDC', [...READER, 'local.policy.admin'], ['Federated'], false],
    ['local Reader', 'Local', READER, ['Password'], false],
    ['federated session whose mapping lists catalog.sources.manage', 'OIDC', [...READER, SOURCES], ['Federated'], true],
    ['federated session without it', 'OIDC', READER, ['Federated'], false],
  ]
  it.each(cases)('%s: the tab and the routes agree', async (_name, method, permissions, assurance, allowed) => {
    const state = await read(signIn(method, permissions, assurance))
    expect(state.catalog).toBe(200)
    expect(state.canManageSources).toBe(allowed)
    expect(state.sources).toBe(allowed ? 200 : 403)
    if (!allowed) {
      expect(state.denial).toEqual(permissions.includes('local.policy.admin') && method === 'Local'
        ? { code: 'MFA_REQUIRED', message: 'Sign in again with your authenticator code to manage catalog sources.' }
        : { code: 'FORBIDDEN', message: 'Only a Super Admin can manage catalog sources.' })
    }
  })

  it('an expired or revoked session answers 401 on the catalog and on Sources; a new sign-in reads its own permissions', async () => {
    const idle = signIn('Local', [...ADMIN, SOURCES], ['Password', 'TOTP'])
    expect((await read(idle)).canManageSources).toBe(true)
    clock.now += 5 * 60_000 // local idle lifetime
    expect(await read(idle)).toMatchObject({ catalog: 401, canManageSources: null, sources: 401, denial: { code: 'UNAUTHENTICATED' } })

    const absolute = signIn('OIDC', [...READER, SOURCES], ['Federated'])
    for (let step = 0; step < 4; step += 1) { clock.now += 14 * 60_000; expect((await fetch(base, { headers: { cookie: absolute } })).status).toBe(200) }
    clock.now += 5 * 60_000
    expect((await read(absolute)).sources).toBe(401) // the absolute lifetime (1 h) passed despite activity within the idle lifetime

    const revoked = signIn('Local', [...ADMIN, SOURCES], ['Password', 'TOTP'])
    expect((await read(revoked)).sources).toBe(200)
    sessions.revoke(revoked)
    expect(await read(revoked)).toMatchObject({ catalog: 401, sources: 401 })

    // Signing in again without the authenticator code (TOTP required): a fresh session without the permission.
    expect(await read(signIn('Local', [...ADMIN, 'local.policy.admin'], ['Password']))).toMatchObject({ catalog: 200, canManageSources: false, sources: 403, denial: { code: 'MFA_REQUIRED' } })
  })

  it('a Sources write needs the permission and this Console\'s CSRF token, also for a Super Admin', async () => {
    const issued = sessions.create({ subject: { id: 'sa', providerId: 'local', subjectId: 'sa', displayName: 'SA', method: 'Local', assurance: ['Password', 'TOTP'] },
      scope: { environmentId: ENVIRONMENT, tenantIds: [TENANT] }, permissions: [...ADMIN, SOURCES] })
    const cookie = issued.cookie.split(';')[0]
    const remove = (headers: Record<string, string>) => fetch(`${base}/sources/11111111-1111-4111-8111-111111111111?revision=22222222-2222-4222-8222-222222222222`,
      { method: 'DELETE', headers: { cookie, ...headers } })
    expect((await remove({})).status).toBe(403)
    expect((await remove({ origin: ORIGIN, 'x-csrf-token': issued.csrfToken })).status).toBe(404)
    const reader = signIn('Local', READER, ['Password'])
    expect((await fetch(`${base}/sources/11111111-1111-4111-8111-111111111111?revision=22222222-2222-4222-8222-222222222222`,
      { method: 'DELETE', headers: { cookie: reader, origin: ORIGIN } })).status).toBe(403)
  })
})
