import { X509Certificate } from 'node:crypto'
import { rootCertificates } from 'node:tls'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { SECURITY_CONTRACT_VERSION } from '../security/authorization.mjs'
import { digestSessionValue } from '../security/session.mjs'
import { createGatewayConsoleAdapter } from './console.mjs'

const profile = {
  operator: { issuer: 'installation-local', subject: 'fixture-operator' },
  environmentId: 'dev', tenantId: 'fixture', clusterName: 'fixture', clusterId: 'cluster-fixture',
  clusterUid: '11111111-1111-4111-8111-111111111111', enrollmentId: 'fixture-enrollment',
  routeId: 'fixture-route', namespace: 'fixture', revision: 'fixture-revision', username: 'ok-access:fixture',
}
const certificate = new X509Certificate(rootCertificates[0])
const now = (Date.parse(certificate.validFrom) + Date.parse(certificate.validTo)) / 2
const observedAt = new Date(now).toISOString()
const expiry = new Date(now + 60_000).toISOString()
const expectedOrigin = 'https://console.example'
const download = '/api/console/v0/clusters/cluster-fixture/local-kubeconfig'
const csrf = 'fixture-csrf'

const setup = () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(now)
  const ownership = { environmentId: profile.environmentId, tenantId: profile.tenantId }
  const evidenceId = 'ev-fixture-hosting-state'
  const row = {
    activated_at: observedAt, revoked_at: null, connection_method: 'Outbound',
    environment_id: profile.environmentId, tenant_id: profile.tenantId, cluster_uid: profile.clusterUid,
    intent_id: profile.enrollmentId, route_id: profile.routeId, outbound_cluster_name: profile.clusterName,
    peer_fingerprint: certificate.fingerprint256, server_certificate: certificate.toString(), outbound_observed_at: observedAt,
    outbound_snapshot: {
      environment: { id: profile.environmentId }, observedAt,
      clusters: [{ id: profile.clusterId, name: profile.clusterName, role: 'Workload cluster',
        profile: 'Kubernetes observation', evidenceId, ownership }],
      evidence: [{ id: evidenceId, clusterId: profile.clusterId, classification: 'Current',
        freshness: 'Current', type: 'Observation', ownership, observedAt }],
    },
  }
  const context = {
    apiVersion: SECURITY_CONTRACT_VERSION, kind: 'AuthorizationContext', sessionId: 'fixture-session',
    subject: { id: 'fixture', providerId: profile.operator.issuer, subjectId: profile.operator.subject,
      displayName: 'Fixture operator', method: 'Local', assurance: [] },
    permissions: ['clusters.read'], scope: { environmentId: profile.environmentId, tenantIds: [profile.tenantId] },
    session: { idleExpiresAt: expiry, absoluteExpiresAt: expiry }, csrfDigest: digestSessionValue(csrf),
  }
  const store = { find: vi.fn(async () => ({ account_id: profile.operator.subject, grant_id: 'fixture-grant' })),
    accountEnabled: vi.fn(async () => true), revoke: vi.fn(async () => 1), revokeGrant: vi.fn(async () => 1),
    list: vi.fn(async () => [{ grantId: 'g', issuedAt: observedAt, expiresAt: null, state: 'Active' }]),
    audit: vi.fn(async () => {}), issue: vi.fn(async () => ({ token: 'fixture-gateway-token', expiresAt: new Date('2027-01-18T00:00:00Z') })) }
  const sessions = { resolve: vi.fn(async () => context), resolveDigest: vi.fn(async () => context) }
  const enrollment = { eligible: vi.fn(async () => [row]), revokedPullRoutes: vi.fn(async () => []) }
  const adapter = createGatewayConsoleAdapter({ profile, store, enrollment, sessions, expectedOrigin,
    readCatalogue: async () => ({ environment: { id: profile.environmentId }, sourceHealth: { freshness: 'Current' },
      clusters: [], evidence: [] }), routes: new Map(), outbound: { namespace: profile.namespace, url: new URL(expectedOrigin) },
    primaryEndpoint: undefined, primaryClusterUid: undefined })
  const browse = async (method: 'GET' | 'POST', extra: Record<string, string> = {}) => {
    const response = { writeHead: vi.fn(), end: vi.fn(), headersSent: false, destroy: vi.fn() }
    const verify = vi.fn(async () => true)
    await adapter.browserHandler({ request: { method, url: method === 'GET' ? download + '-availability' : download,
      headers: { cookie: 'fixture-cookie', origin: expectedOrigin, 'x-csrf-token': csrf, ...extra } },
    response, publicOrigin: expectedOrigin, serverCa: 'fixture-ca', generation: 'fixture-generation', verify, isActive: () => true })
    return { response, verify }
  }
  return { adapter, browse, context, enrollment, row, sessions, store }
}

afterEach(() => vi.useRealTimers())

describe('Local gateway Console adapter', () => {
  it('rejects an otherwise authorized Local user who is not the configured operator', async () => {
    const { browse, context, enrollment } = setup()
    const allowed = await browse('GET')
    expect(allowed.response.writeHead).toHaveBeenCalledWith(200, expect.anything())
    enrollment.eligible.mockClear()
    context.subject.subjectId = 'another-subject'

    const denied = await browse('GET')
    expect(denied.response.writeHead).toHaveBeenCalledWith(403, expect.anything())
    expect(enrollment.eligible).not.toHaveBeenCalled()
  })

  it.each([
    ['non-Local method', { method: 'OIDC' }],
    ['different issuer', { providerId: 'https://other.example' }],
  ] as const)('rejects the configured subject with a %s', async (_case, change) => {
    const { browse, context, enrollment } = setup()
    const allowed = await browse('GET')
    expect(allowed.response.writeHead).toHaveBeenCalledWith(200, expect.anything())
    enrollment.eligible.mockClear()
    Object.assign(context.subject, change)

    const denied = await browse('GET')
    expect(denied.response.writeHead).toHaveBeenCalledWith(403, expect.anything())
    expect(enrollment.eligible).not.toHaveBeenCalled()
  })

  it('authorizes a credential without any browser session and denies it once the account is disabled', async () => {
    const { adapter, sessions, store } = setup()
    await expect(adapter.authorize('fixture-token')).resolves.toMatchObject({ grantId: 'fixture-grant' })
    expect(sessions.resolve).not.toHaveBeenCalled()
    expect(sessions.resolveDigest).not.toHaveBeenCalled()
    expect(store.accountEnabled).toHaveBeenCalledWith(profile.operator.subject)
    store.accountEnabled.mockResolvedValueOnce(false)
    await expect(adapter.authorize('fixture-token')).resolves.toBeNull()
  })

  it('passes an optional label, rejects an invalid one and reports the active credential limit (OK-262)', async () => {
    const { browse, store } = setup()
    const status = async (extra: Record<string, string>) => (await browse('POST', extra)).response.writeHead.mock.calls[0][0]
    expect(await status({ 'x-credential-label': 'laptop' })).toBe(200)
    expect(store.issue).toHaveBeenLastCalledWith(expect.anything(), expect.any(String), { label: 'laptop' })
    expect(await status({})).toBe(200)
    expect(store.issue).toHaveBeenLastCalledWith(expect.anything(), expect.any(String), {})
    store.issue.mockClear()
    expect(await status({ 'x-credential-label': '../etc' })).toBe(400)
    expect(await status({ 'x-credential-label': 'x'.repeat(41) })).toBe(400)
    expect(store.issue).not.toHaveBeenCalled()
    store.issue.mockResolvedValueOnce({ capped: true, limit: 3 } as never)
    const capped = await browse('POST')
    expect(capped.response.writeHead.mock.calls[0][0]).toBe(409)
    expect(JSON.parse(capped.response.end.mock.calls[0][0])).toEqual({ error: { code: 'CREDENTIAL_LIMIT', limit: 3 } })
    expect(store.audit).toHaveBeenLastCalledWith(expect.objectContaining({ outcome: 'denied', status: 409 }))
  })

  it('records the last use of an authorized credential, and a recording failure never denies (OK-262)', async () => {
    const { adapter, store } = setup()
    Object.assign(store, { touch: vi.fn(async () => { throw new Error('read-only replica') }) })
    await expect(adapter.authorize('fixture-gateway-token')).resolves.toMatchObject({ grantId: 'fixture-grant' })
    expect((store as unknown as { touch: ReturnType<typeof vi.fn> }).touch).toHaveBeenCalledWith('fixture-grant')
  })

  it('rejects a credential issued to another account', async () => {
    const { adapter, store } = setup()
    store.find.mockResolvedValueOnce({ account_id: '99999999-9999-4999-8999-999999999999', grant_id: 'fixture-grant' })
    await expect(adapter.authorize('fixture-token')).resolves.toBeNull()
    expect(store.accountEnabled).not.toHaveBeenCalled()
  })

  it('revokes only the signed-in operator credentials and requires CSRF', async () => {
    const { adapter, store } = setup()
    const revoke = async (headers: Record<string, string>, url = download + '-revoke', method = 'POST') => {
      const response = { writeHead: vi.fn(), end: vi.fn(), headersSent: false, destroy: vi.fn() }
      await adapter.revokeHandler({ request: { method, url, headers }, response })
      return response.writeHead.mock.calls[0][0]
    }
    expect(await revoke({ cookie: 'fixture-cookie', origin: expectedOrigin })).toBe(403)
    expect(await revoke({ cookie: 'fixture-cookie', origin: expectedOrigin, 'x-csrf-token': csrf }, download + '-revoke', 'GET')).toBe(404)
    expect(store.revoke).not.toHaveBeenCalled()
    expect(await revoke({ cookie: 'fixture-cookie', origin: expectedOrigin, 'x-csrf-token': csrf })).toBe(204)
    expect(store.revoke).toHaveBeenCalledWith(profile.operator.subject, expect.any(String))
  })

  it('lists the caller\'s own credentials and revokes one grant of the caller only (OK-214 S1)', async () => {
    const { adapter, store, sessions, context } = setup()
    const grant = '11111111-1111-4111-8111-111111111111'
    const call = async (method: string, url: string, headers: Record<string, string> = { cookie: 'fixture-cookie', origin: expectedOrigin, 'x-csrf-token': csrf }) => {
      const response = { writeHead: vi.fn(), end: vi.fn(), headersSent: false, destroy: vi.fn() }
      await adapter.revokeHandler({ request: { method, url, headers }, response })
      return { status: response.writeHead.mock.calls[0][0], body: response.end.mock.calls[0][0] }
    }
    const listed = await call('GET', download + '-credentials')
    expect(listed.status).toBe(200)
    expect(JSON.parse(listed.body)).toEqual({ credentials: [{ grantId: 'g', issuedAt: observedAt, expiresAt: null, state: 'Active' }] })
    expect(store.list).toHaveBeenCalledWith(profile.operator.subject)
    expect(listed.body).not.toMatch(/okg_v1_|digest/)
    // Only GET without parameters lists; a revocation needs CSRF; a malformed or repeated grant is rejected.
    expect((await call('POST', download + '-credentials')).status).toBe(404)
    expect((await call('GET', download + '-credentials?account=x')).status).toBe(404)
    expect((await call('POST', `${download}-revoke?grant=${grant}`, { cookie: 'fixture-cookie', origin: expectedOrigin })).status).toBe(403)
    expect((await call('POST', `${download}-revoke?grant=not-a-grant`)).status).toBe(400)
    expect((await call('POST', `${download}-revoke?grant=${grant}&grant=${grant}`)).status).toBe(404)
    expect((await call('POST', `${download}-revoke?grant=${grant}&account=other`)).status).toBe(404)
    expect(store.revokeGrant).not.toHaveBeenCalled()
    expect((await call('POST', `${download}-revoke?grant=${grant}`)).status).toBe(204)
    expect(store.revokeGrant).toHaveBeenCalledWith(profile.operator.subject, grant, expect.any(String))
    expect(store.revoke).not.toHaveBeenCalled()
    // A grant that is not the caller's (or no longer active) is reported as not found.
    store.revokeGrant.mockResolvedValueOnce(0)
    expect((await call('POST', `${download}-revoke?grant=${grant}`)).status).toBe(404)
    // A Local user who is not the profile's operator sees and revokes nothing.
    sessions.resolve.mockResolvedValue({ ...context, subject: { ...context.subject, subjectId: '99999999-9999-4999-8999-999999999999' } })
    expect((await call('GET', download + '-credentials')).status).toBe(403)
    expect((await call('POST', `${download}-revoke?grant=${grant}`)).status).toBe(403)
  })

  it('rejects a grant when the enrollment belongs to another cluster UID', async () => {
    const { adapter, row } = setup()
    await expect(adapter.authorize('fixture-token')).resolves.toMatchObject({ grantId: 'fixture-grant' })
    row.cluster_uid = '22222222-2222-4222-8222-222222222222'
    await expect(adapter.authorize('fixture-token')).resolves.toBeNull()
  })

  it('rejects a stored grant when its active connection is absent', async () => {
    const { adapter, enrollment } = setup()
    await expect(adapter.authorize('fixture-token')).resolves.toMatchObject({ grantId: 'fixture-grant' })
    enrollment.eligible.mockResolvedValueOnce([])
    await expect(adapter.authorize('fixture-token')).resolves.toBeNull()
  })

  it.each([['GET', 'availability'], ['POST', 'issue']] as const)(
    'denies %s %s when the active connection is absent', async (method, operation) => {
      const { browse, enrollment, store } = setup()
      const allowed = await browse(method)
      expect(allowed.response.writeHead).toHaveBeenCalledWith(200, expect.anything())
      store.issue.mockClear()
      enrollment.eligible.mockResolvedValueOnce([])

      const { response, verify } = await browse(method)
      expect(response.writeHead).toHaveBeenCalledWith(404, expect.anything())
      expect(response.end).toHaveBeenCalledWith(undefined)
      expect(store.audit).toHaveBeenLastCalledWith(expect.objectContaining({ operation, outcome: 'denied', status: 404 }))
      expect(verify).not.toHaveBeenCalled()
      expect(store.issue).not.toHaveBeenCalled()
    },
  )
})
