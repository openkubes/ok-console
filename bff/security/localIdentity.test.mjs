// @vitest-environment node
import { describe, expect, it, vi } from 'vitest'
import { validateLocalIdentityProfile, createLocalIdentityHttp } from './localIdentityHttp.mjs'
import { LocalIdentityClient } from '../cli/localIdentity.mjs'
const env = { OK_CONSOLE_LOCAL_IDENTITY_ENABLED:'true', OK_CONSOLE_PROFILE:'ok-local', NODE_ENV:'development', OK_CONSOLE_SESSION_STORE_MODE:'postgres', OK_CONSOLE_BFF_HOST:'127.0.0.1', OK_CONSOLE_ORIGIN:'https://127.0.0.1:8787' }
describe('OK-214 ordinary-local startup boundary', () => {
  it('requires opt-in and accepts only the explicit host-process profile', () => {
    expect(validateLocalIdentityProfile({})).toBe(false)
    expect(validateLocalIdentityProfile(env)).toBe(true)
  })
  it.each([
    {OK_CONSOLE_LOCAL_IDENTITY_ENABLED:'yes'}, {OK_CONSOLE_PROFILE:'production'}, {NODE_ENV:'production'}, {NODE_ENV:undefined},
    {OK_CONSOLE_SESSION_STORE_MODE:'disabled'}, {OK_CONSOLE_DEV_PROTOTYPE_ENABLED:'true'}, {OK_CONSOLE_BFF_HOST:'0.0.0.0'},
    {OK_CONSOLE_BFF_HOST:'localhost'}, {OK_CONSOLE_ORIGIN:'https://example.com'}, {OK_CONSOLE_ORIGIN:'http://127.0.0.1:8787'},
    {OK_CONSOLE_ORIGIN:'https://127.0.0.1:9999'}, {OK_CONSOLE_ORIGIN:'https://127.0.0.1:8787/path'},
    {KUBERNETES_SERVICE_HOST:'10.0.0.1'}, {OK_CONSOLE_BFF_ENABLE_FAILURE_INJECTION:'true'},
    {OK_CONSOLE_LOCAL_IDENTITY_RECOVERY_ENABLED:'true'},
  ])('rejects forbidden configuration even with a disposable-cluster acknowledgement: %j', (override) => {
    expect(()=>validateLocalIdentityProfile({...env,OK_CONSOLE_DISPOSABLE_LOCAL_CLUSTER_ACKNOWLEDGED:'true',...override})).toThrow()
  })
  it('never allows CLI plaintext, public endpoints or URL credential material', () => {
    for (const origin of ['http://127.0.0.1','https://example.com','https://name:password@127.0.0.1']) expect(()=>new LocalIdentityClient({origin})).toThrow()
  })
  it('checks Origin before reading mutation credentials and fails closed on session-store outage', async () => {
    let status
    const response={writeHead:(code)=>{status=code},end:()=>{}}
    const handler=createLocalIdentityHttp({identity:{},sessions:{resolve:async()=>{throw new Error('secret db detail')}},expectedOrigin:env.OK_CONSOLE_ORIGIN})
    await handler({request:{method:'POST',headers:{origin:'https://evil.example'}},response,pathname:'/api/console/v0/local-identity/create',correlationId:'test'})
    expect(status).toBe(403)
    await handler({request:{method:'GET',headers:{}},response,pathname:'/api/console/v0/local-identity/list',correlationId:'test'})
    expect(status).toBe(503)
  })
})

describe('OK-260 user-management routes', () => {
  const origin = 'https://127.0.0.1:8787'
  const call = async (handler, operation, { method = 'POST', body = '{}' } = {}) => {
    let status
    const response = { writeHead: (code) => { status = code }, end: () => {}, headersSent: false }
    const request = Object.assign((async function* () { yield Buffer.from(body) })(), { method, headers: { origin, 'content-type': 'application/json' }, socket: {} })
    await handler({ request, response, pathname: `/api/console/v0/local-identity/${operation}`, correlationId: 'test' })
    return status
  }
  it('serves redeem without a session and requires one for change-password and admin operations', async () => {
    const identity = { redeem: vi.fn(async () => ({ changed: true })), changePassword: vi.fn(), manage: vi.fn() }
    const handler = createLocalIdentityHttp({ identity, sessions: { resolve: async () => null }, expectedOrigin: origin })
    expect(await call(handler, 'redeem', { body: '{"username":"bob","code":"x","password":"y"}' })).toBe(200)
    expect(identity.redeem).toHaveBeenCalledWith({ username: 'bob', code: 'x', password: 'y' }, 'test')
    for (const operation of ['change-password', 'set-role', 'enable', 'reset']) expect(await call(handler, operation)).toBe(401)
    expect(identity.changePassword).not.toHaveBeenCalled()
    expect(identity.manage).not.toHaveBeenCalled()
    expect(await call(handler, 'delete')).toBe(404)
    expect(await call(handler, 'redeem', { method: 'GET' })).toBe(405)
  })
  it('keeps every operation except login closed when management is disabled', async () => {
    const identity = { redeem: vi.fn() }
    const handler = createLocalIdentityHttp({ identity, sessions: { resolve: async () => null }, expectedOrigin: origin, management: false })
    expect(await call(handler, 'redeem')).toBe(404)
    expect(identity.redeem).not.toHaveBeenCalled()
  })
})

describe('ordinary throttle pool boundary', () => {
  it('rewrites pool and transaction queries, forwards listeners and releases errors', async () => {
    const { ordinaryThrottlePool } = await import('./localIdentity.mjs')
    const { EventEmitter } = await import('node:events')
    const calls = []
    const client = Object.assign(new EventEmitter(), {
      query: async (...args) => { calls.push(args); return {rows:[]} },
      release: (error) => { calls.push(['release',error]) },
    })
    const wrapped = ordinaryThrottlePool({query:client.query,connect:async()=>client})
    const sql = 'SELECT * FROM ok_console.local_access_throttle'
    await wrapped.query(sql,['pool'])
    const db = await wrapped.connect()
    await db.query(sql,['client'])
    expect(calls.slice(0,2)).toEqual([
      ['SELECT * FROM ok_identity.login_throttle',['pool']],
      ['SELECT * FROM ok_identity.login_throttle',['client']],
    ])
    const observed = []
    const listener = (error) => observed.push(error)
    db.on('error',listener)
    client.emit('error',Object.assign(new Error('private ok_identity.login_throttle'),{code:'42501',detail:'private SQL'}))
    expect(observed[0].code).toBe('42501')
    expect(JSON.stringify(observed)).not.toContain('private')
    expect(observed[0].message).not.toContain('ok_identity')
    expect(observed[0].cause).toBeUndefined()
    db.off('error',listener)
    expect(client.listenerCount('error')).toBe(0)
    db.on('error',listener)
    db.removeListener('error',listener)
    expect(client.listenerCount('error')).toBe(0)
    db.release(observed[0])
    expect(calls[2]).toEqual(['release',observed[0]])
  })
  it('sanitizes pool query and connection acquisition errors', async () => {
    // Real-driver error coverage lives in the PostgreSQL integration suite.
    const { ordinaryThrottlePool } = await import('./localIdentity.mjs')
    const error = Object.assign(new Error('private ok_identity.login_throttle'),{code:'42501',detail:'private SQL'})
    const fail = async () => { throw error }
    const wrapped = ordinaryThrottlePool({query:fail,connect:fail})
    for (const operation of [()=>wrapped.query('SELECT 1'),()=>wrapped.connect()]) {
      await expect(operation()).rejects.toMatchObject({message:'Ordinary login throttle operation failed.',code:'42501'})
      await expect(operation()).rejects.not.toHaveProperty('detail')
    }
  })
})

describe('D3 unified user directory (read-only configuration projection)', () => {
  const origin = 'https://127.0.0.1:8787'
  const scope = { environmentId: 'community-preview', tenantIds: ['platform'] }
  // What the browser receives: no environment or tenant tags.
  const projection = {
    federated: [{ identityId: 'operator-1', displayName: 'Federated Operator', providerId: 'keycloak', subjectId: 'sub-1', permissions: ['clusters.read'] }],
    kubernetesAccounts: [{ clusterId: 'cluster-e1', clusterName: 'e1', providerId: 'installation-local', subjectId: 'local-2', serviceAccount: 'dev-a', namespace: 'app-a' }],
  }
  // What the runtime configures: the same entries tagged with their environment and tenant(s).
  const configured = {
    federated: [{ ...projection.federated[0], environmentId: 'community-preview', tenantIds: ['platform'] }],
    kubernetesAccounts: [{ ...projection.kubernetesAccounts[0], environmentId: 'community-preview', tenantId: 'platform' }],
  }
  // A pool answering the two queries the directory runs: the singleton state lock and the actor's account row.
  const poolFor = (row) => ({ connect: async () => ({ release: () => {}, query: async (sql) =>
    sql.startsWith('SELECT * FROM ok_identity.state') ? { rowCount: 1, rows: [{ initialized: true }] }
      : sql.startsWith('SELECT * FROM ok_identity.accounts WHERE id=$1') ? { rows: row ? [row] : [] } : { rows: [], rowCount: 0 } }) })
  const context = (permissions = ['local.users.admin']) => ({ subject: { id: 'admin-1', method: 'Local' }, scope, permissions, authorizationRevision: 'local:admin-1:3' })
  const identity = async (row, directory = configured) => {
    const { LocalIdentity } = await import('./localIdentity.mjs')
    return new LocalIdentity({ pool: poolFor(row), sessions: {}, throttle: {}, scope, authorizationRevision: 'x', directory: () => directory })
  }
  it('returns the configured federated subjects and Kubernetes accounts to an enabled Local administrator only', async () => {
    const admin = { id: 'admin-1', enabled: true, administrator: true, revision: 3 }
    expect(await (await identity(admin)).manage('directory', context(), {}, 'corr')).toEqual(projection)
    await expect((await identity({ ...admin, administrator: false })).manage('directory', context(), {}, 'corr')).rejects.toMatchObject({ status: 403 })
    await expect((await identity({ ...admin, enabled: false })).manage('directory', context(), {}, 'corr')).rejects.toMatchObject({ status: 403 })
    await expect((await identity(admin)).manage('directory', context(['clusters.read']), {}, 'corr')).rejects.toMatchObject({ status: 403 })
  })
  it('never discloses another tenant or environment: foreign and untagged entries are omitted, tags are stripped', async () => {
    const admin = { id: 'admin-1', enabled: true, administrator: true, revision: 3 }
    const subject = (identityId, tags) => ({ identityId, displayName: identityId, providerId: 'keycloak', subjectId: `${identityId}-sub`, permissions: ['clusters.read'], ...tags })
    const account = (clusterName, tags) => ({ clusterId: `cluster-${clusterName}`, clusterName, providerId: 'keycloak', subjectId: 'x-sub', serviceAccount: 'sa', namespace: 'ns', ...tags })
    const result = await (await identity(admin, {
      federated: [
        subject('own', { environmentId: 'community-preview', tenantIds: ['platform'] }),
        subject('shared', { environmentId: 'community-preview', tenantIds: ['tenant-b', 'platform'] }),
        subject('foreign', { environmentId: 'community-preview', tenantIds: ['tenant-b'] }),
        subject('other-environment', { environmentId: 'production', tenantIds: ['platform'] }),
        subject('untagged', {}),
      ],
      kubernetesAccounts: [
        account('own', { environmentId: 'community-preview', tenantId: 'platform' }),
        account('foreign', { environmentId: 'community-preview', tenantId: 'tenant-b' }),
        account('other-environment', { environmentId: 'production', tenantId: 'platform' }),
        account('untagged', {}),
      ],
    })).manage('directory', context(), {}, 'corr')
    expect(result.federated.map(item => item.identityId)).toEqual(['own', 'shared'])
    expect(result.kubernetesAccounts.map(item => item.clusterName)).toEqual(['own'])
    // The other tenant's name never reaches the browser, not even through a subject shared with this tenant.
    expect(JSON.stringify(result)).not.toMatch(/tenant-b|tenantId|environmentId|production/)
  })
  it('is a session-bound GET: no session 401, POST 405', async () => {
    const manage = vi.fn(async () => projection)
    const respond = async (sessions, method) => {
      let status, body
      const response = { writeHead: (code) => { status = code }, end: (text) => { body = text }, headersSent: false }
      const request = Object.assign((async function* () { yield Buffer.from('{}') })(), { method, headers: { origin, cookie: 'c', 'content-type': 'application/json' }, socket: {} })
      await createLocalIdentityHttp({ identity: { manage }, sessions, expectedOrigin: origin })({ request, response, pathname: '/api/console/v0/local-identity/directory', correlationId: 'test' })
      return { status, body }
    }
    expect((await respond({ resolve: async () => null }, 'GET')).status).toBe(401)
    expect((await respond({ resolve: async () => context() }, 'POST')).status).toBe(405)
    const ok = await respond({ resolve: async () => context() }, 'GET')
    expect(ok.status).toBe(200)
    expect(JSON.parse(ok.body)).toEqual(projection)
    expect(manage).toHaveBeenCalledWith('directory', expect.objectContaining({ subject: expect.objectContaining({ id: 'admin-1' }) }), {}, 'test')
  })
})
