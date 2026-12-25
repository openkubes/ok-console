// @vitest-environment node
// ADR-046 amendment (GitOps optional), I2a: the assignment routes on the Local identity HTTP surface. Super Admin only,
// session + Origin + CSRF on writes like the neighbouring routes, fixed error codes and no raw IdP subjects.
import { describe, expect, it } from 'vitest'
import { LocalIdentity } from '../security/localIdentity.mjs'
import { createLocalIdentityHttp } from '../security/localIdentityHttp.mjs'
import { digestSessionValue } from '../security/session.mjs'

const origin = 'https://127.0.0.1:8787'
const scope = { environmentId: 'dev', tenantIds: ['operators'] }
const adminId = '00000000-0000-4000-8000-000000000100'
const superAdmin = { id: adminId, enabled: true, administrator: true, super_admin: true, revision: 3 }
const CSRF = 'csrf-token-value'

const poolFor = (row: Record<string, unknown> | null) => ({ connect: async () => ({ release: () => {}, query: async (sql: string) =>
  sql.startsWith('SELECT * FROM ok_identity.state') ? { rowCount: 1, rows: [{ initialized: true }] }
    : sql.startsWith('SELECT * FROM ok_identity.accounts WHERE id=$1') ? { rows: row ? [row] : [] }
      : sql.startsWith('SELECT enabled, administrator, super_admin, revision') ? { rows: row ? [row] : [] } : { rows: [], rowCount: 0 } }) })
const contextFor = (overrides: Record<string, unknown> = {}) => ({ subject: { id: adminId, method: 'Local' }, scope,
  permissions: ['local.users.admin', 'local.policy.admin', 'access.assign'], authorizationRevision: `local:${adminId}:3`, csrfDigest: digestSessionValue(CSRF), ...overrides })

function fakeAccess() {
  const calls: { op: string, actor?: string, input?: unknown, id?: unknown }[] = []
  return {
    calls,
    list: async () => { calls.push({ op: 'list' }); return { assignments: [], clusters: [{ clusterId: 'cluster-a', clusterName: 'a', writer: 'NotConfigured', namespaces: [], presets: ['Viewer'] }] } },
    create: async (actor: { id: string, current: (db: unknown) => Promise<boolean> }, input: Record<string, unknown>) => {
      calls.push({ op: 'create', actor: actor.id, input })
      if (input.identityId === 'file-owned') throw Object.assign(new Error('conflict'), { status: 409, code: 'FILE_OWNED' })
      if (input.identityId === 'boom') throw new Error('database detail must not leak')
      return { assignment: { id: 'a1', state: 'Applied' }, applied: true }
    },
    revoke: async (actor: { id: string }, id: unknown) => { calls.push({ op: 'revoke', actor: actor.id, id }); return { assignment: { id, state: 'Revoked' }, revoked: true } },
  }
}

async function send({ operation, row = superAdmin, context = contextFor(), body, headers = {}, method, access = fakeAccess() }: {
  operation: string, row?: Record<string, unknown> | null, context?: unknown, body?: unknown, headers?: Record<string, string>, method?: string,
  access?: ReturnType<typeof fakeAccess> | null }) {
  const identity = new LocalIdentity({ pool: poolFor(row), sessions: {}, throttle: {}, scope, authorizationRevision: 'bootstrap-revision', access: () => access,
    codec: { encrypt: () => ({ ciphertext: 'cipher', keyId: 'key' }), decrypt: () => ({}) } })
  let status = 0, text = ''
  const response = { writeHead: (code: number) => { status = code }, end: (value: string) => { text = value }, headersSent: false }
  const payload = body === undefined ? '' : JSON.stringify(body)
  const request = Object.assign((async function* () { yield Buffer.from(payload) })(), {
    method: method ?? (body === undefined ? 'GET' : 'POST'), socket: {},
    headers: { origin, cookie: 'c', ...(body === undefined ? {} : { 'content-type': 'application/json', 'x-csrf-token': CSRF }), ...headers } })
  await createLocalIdentityHttp({ identity, sessions: { resolve: async () => context }, expectedOrigin: origin })({
    request, response, pathname: `/api/console/v0/local-identity/${operation}`, correlationId: 'test' })
  return { status, body: text ? JSON.parse(text) : undefined, access }
}

const input = { method: 'Local', identityId: '00000000-0000-4000-8000-000000000500', clusterId: 'cluster-a', namespaces: ['demo'], level: 'Editor' }

describe('access assignment routes (Super Admin only)', () => {
  it('lists, creates and revokes for a current Super Admin', async () => {
    const listed = await send({ operation: 'assignments' })
    expect(listed.status).toBe(200)
    expect(listed.body.clusters[0]).toMatchObject({ writer: 'NotConfigured' })
    const created = await send({ operation: 'assign-access', body: input })
    expect(created).toMatchObject({ status: 200, body: { applied: true } })
    expect(created.access.calls).toEqual([{ op: 'create', actor: adminId, input }])
    const revoked = await send({ operation: 'revoke-access', body: { id: 'a1' } })
    expect(revoked).toMatchObject({ status: 200, body: { revoked: true } })
    expect(revoked.access.calls).toEqual([{ op: 'revoke', actor: adminId, id: 'a1' }])
  })

  it('refuses everyone who is not an enabled, current Local Super Admin of this scope', async () => {
    const denied: [string, Record<string, unknown> | null, unknown][] = [
      ['Administrator (not Super Admin)', { ...superAdmin, super_admin: false }, contextFor()],
      ['Administrator session without the policy permission', superAdmin, contextFor({ permissions: ['local.users.admin'] })],
      // access.assign is the gate: a Super Admin row with a session that lacks it (issued before, or tampered) is refused,
      // and the permission alone never suffices without the row-locked Super Admin recheck.
      ['Super Admin session without access.assign', superAdmin, contextFor({ permissions: ['local.users.admin', 'local.policy.admin'] })],
      ['Administrator row with access.assign in the session', { ...superAdmin, super_admin: false }, contextFor()],
      ['Reader row with access.assign in the session', { ...superAdmin, administrator: false, super_admin: false }, contextFor({ permissions: ['clusters.read', 'access.assign'] })],
      ['Reader', { ...superAdmin, administrator: false, super_admin: false }, contextFor({ permissions: ['clusters.read'] })],
      ['disabled Super Admin', { ...superAdmin, enabled: false }, contextFor()],
      ['stale authorization revision', { ...superAdmin, revision: 4 }, contextFor()],
      ['other tenant session', superAdmin, contextFor({ scope: { environmentId: 'dev', tenantIds: ['tenant-b'] } })],
      ['other environment session', superAdmin, contextFor({ scope: { environmentId: 'production', tenantIds: ['operators'] } })],
      ['OIDC identity', superAdmin, contextFor({ subject: { id: 'own-id', method: 'OIDC' } })],
      ['Bootstrap', superAdmin, contextFor({ subject: { id: 'boot', method: 'Bootstrap' }, authorizationRevision: 'bootstrap-revision' })],
      ['Bootstrap with every permission', superAdmin, contextFor({ subject: { id: 'boot', method: 'Bootstrap' }, authorizationRevision: 'bootstrap-revision',
        permissions: ['local.users.admin', 'local.policy.admin', 'access.assign', 'local.users.initialize'] })],
    ]
    for (const [name, row, context] of denied) {
      for (const [operation, body] of [['assignments', undefined], ['assign-access', input], ['revoke-access', { id: 'a1' }]] as const) {
        const result = await send({ operation, row, context, body })
        expect({ name, operation, status: result.status }).toEqual({ name, operation, status: 403 })
        expect(result.access.calls).toEqual([])
      }
    }
    expect((await send({ operation: 'assignments', context: null })).status).toBe(401)
  })

  it('rechecks the permission and the Super Admin row under lock when the journal starts (actor.current)', async () => {
    const access = fakeAccess()
    let current: ((db: unknown) => Promise<boolean>) | undefined
    access.create = async (actor: { id: string, current: (db: unknown) => Promise<boolean> }) => { current = actor.current; return { assignment: { id: 'a1', state: 'Applied' }, applied: true } }
    await send({ operation: 'assign-access', body: input, access })
    const db = (row: Record<string, unknown> | null) => ({ query: async () => ({ rows: row ? [row] : [] }) })
    expect(await current!(db(superAdmin))).toBe(true)
    expect(await current!(db({ ...superAdmin, super_admin: false }))).toBe(false)
    expect(await current!(db({ ...superAdmin, enabled: false }))).toBe(false)
    expect(await current!(db({ ...superAdmin, revision: 4 }))).toBe(false)
    expect(await current!(db(null))).toBe(false)
  })

  it('requires Origin and CSRF on writes and the right method on every route', async () => {
    for (const operation of ['assign-access', 'revoke-access']) {
      const body = operation === 'assign-access' ? input : { id: 'a1' }
      expect((await send({ operation, body, headers: { 'x-csrf-token': 'wrong' } })).status).toBe(403)
      expect((await send({ operation, body, headers: { origin: 'https://evil.example' } })).status).toBe(403)
      expect((await send({ operation, body, headers: { 'content-type': 'text/plain' } })).status).toBe(415)
      expect((await send({ operation, method: 'GET' })).status).toBe(405)
    }
    expect((await send({ operation: 'assignments', body: {} })).status).toBe(405)
  })

  it('returns fixed error codes only, never internal detail, and 404 without direct management', async () => {
    const conflict = await send({ operation: 'assign-access', body: { ...input, identityId: 'file-owned' } })
    expect(conflict).toMatchObject({ status: 409, body: { error: { code: 'FILE_OWNED' } } })
    const failure = await send({ operation: 'assign-access', body: { ...input, identityId: 'boom' } })
    expect(failure.status).toBe(503)
    expect(JSON.stringify(failure.body)).not.toMatch(/database|detail/)
    expect((await send({ operation: 'assignments', access: null })).status).toBe(404)
  })
})
