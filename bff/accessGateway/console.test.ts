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
  const store = { find: vi.fn(async () => ({ session_digest: 'fixture-session', grant_id: 'fixture-grant' })),
    audit: vi.fn(async () => {}), issue: vi.fn(async () => 'fixture-gateway-token') }
  const sessions = { resolve: vi.fn(async () => context), resolveDigest: vi.fn(async () => context) }
  const enrollment = { eligible: vi.fn(async () => [row]), revokedPullRoutes: vi.fn(async () => []) }
  const adapter = createGatewayConsoleAdapter({ profile, store, enrollment, sessions, expectedOrigin,
    readCatalogue: async () => ({ environment: { id: profile.environmentId }, sourceHealth: { freshness: 'Current' },
      clusters: [], evidence: [] }), routes: new Map(), outbound: { namespace: profile.namespace, url: new URL(expectedOrigin) },
    primaryEndpoint: undefined, primaryClusterUid: undefined })
  const browse = async (method: 'GET' | 'POST') => {
    const response = { writeHead: vi.fn(), end: vi.fn(), headersSent: false, destroy: vi.fn() }
    const verify = vi.fn(async () => true)
    await adapter.browserHandler({ request: { method, url: method === 'GET' ? download + '-availability' : download,
      headers: { cookie: 'fixture-cookie', origin: expectedOrigin, 'x-csrf-token': csrf } },
    response, publicOrigin: expectedOrigin, serverCa: 'fixture-ca', generation: 'fixture-generation', verify, isActive: () => true })
    return { response, verify }
  }
  return { adapter, browse, context, enrollment, row, store }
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

  it('rejects a grant when the enrollment belongs to another cluster UID', async () => {
    const { adapter, row } = setup()
    await expect(adapter.authorize('fixture-token', 'fixture-generation')).resolves.toMatchObject({ grantId: 'fixture-grant' })
    row.cluster_uid = '22222222-2222-4222-8222-222222222222'
    await expect(adapter.authorize('fixture-token', 'fixture-generation')).resolves.toBeNull()
  })

  it('rejects a stored grant when its active connection is absent', async () => {
    const { adapter, enrollment } = setup()
    await expect(adapter.authorize('fixture-token', 'fixture-generation')).resolves.toMatchObject({ grantId: 'fixture-grant' })
    enrollment.eligible.mockResolvedValueOnce([])
    await expect(adapter.authorize('fixture-token', 'fixture-generation')).resolves.toBeNull()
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
