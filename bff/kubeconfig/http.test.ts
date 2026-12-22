// @vitest-environment node
import { createHmac, randomBytes } from 'node:crypto'
import { createServer, request, type Server } from 'node:http'
import { createServer as createTlsServer } from 'node:https'
import type { AddressInfo } from 'node:net'
import { load as parseYaml } from 'js-yaml'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { createConsoleBffHandler } from '../app.mjs'
import { ConsoleBffError } from '../contract.mjs'
import { createRuntimeHttpHandler } from '../runtimeHttp.mjs'
import { authorizeSecurityContext, SECURITY_CONTRACT_VERSION } from '../security/authorization.mjs'
import { SessionEnvelopeCodec } from '../security/envelope.mjs'
import { PostgresSessionStore } from '../security/postgresSessionStore.mjs'
import { createSessionRuntime } from '../security/runtime.mjs'
import { digestSessionValue, opaqueSessionValue, sessionCookie } from '../security/session.mjs'
import { certificateFixture, otherUid, ownership, profile, route, uid } from './fixtures'
import { createKubeconfigService } from './http.mjs'
import { loadKubeconfigProfiles } from './profiles.mjs'

const correlation = 'corr-12345678-1234-1234-1234-123456789abc'
const pepper = randomBytes(32)
const fixtureTime = new Date('2026-11-01T12:00:00Z')
const clusterId = `cluster-${route.clusterName}`
const evidenceId = `ev-${route.clusterName}-hosting-state`
const path = `/api/console/v0/clusters/${clusterId}/kubeconfig`
const tls = certificateFixture(true)
const alternateCa = certificateFixture(true).cert
const entry = profile(tls.cert, alternateCa)
const session = {
  apiVersion: SECURITY_CONTRACT_VERSION, kind: 'AuthorizationContext', sessionId: 'fixture-session',
  subject: { id: 'principal-example', providerId: 'local-example', subjectId: 'subject-example', displayName: 'Operator Example',
    method: 'Local', assurance: ['Local'] },
  scope: { environmentId: ownership.environmentId, tenantIds: [ownership.tenantId] },
  permissions: ['clusters.read'],
  session: { idleExpiresAt: '2026-11-01T13:00:00Z', absoluteExpiresAt: '2026-11-01T14:00:00Z' },
}
const initialRow = {
  route_id: route.id, intent_id: '12345678-1234-1234-1234-123456789112', cluster_uid: uid,
  environment_id: ownership.environmentId, tenant_id: ownership.tenantId,
  activated_at: fixtureTime, revoked_at: null as Date | null, connection_method: 'Pull', server_certificate: tls.cert,
}
const host = {
  id: clusterId, name: route.clusterName, role: 'Workload cluster', profile: 'Kubernetes observation',
  provider: 'Kubernetes', kubernetesVersion: 'unknown', region: 'unknown', compatibility: 'Read only',
  readiness: 'Ready', contractVersion: 'unknown', revision: 'unknown', capabilities: [], lifecycle: [], evidenceId, ownership,
}
const proof = {
  id: evidenceId, clusterId, title: 'Hosting observation', type: 'Observation', outcome: 'Ready',
  contract: 'unknown', revision: 'unknown', source: 'Authenticated hosting-cluster Kubernetes API', summary: 'Cluster available',
  observedAt: fixtureTime.toISOString(), classification: 'Current', ownership,
}
const observation = () => ({
  apiVersion: 'observed.openkubes.io/v0alpha2', kind: 'ConsoleObservedState',
  metadata: { observedAt: fixtureTime.toISOString(), sourceRevision: 'unknown' },
  data: {
    environment: { id: ownership.environmentId, displayName: 'Development' }, metrics: [], placements: [],
    clusterIdentity: { schema: 'openkubes.cluster-identity/v1', kubeSystemUid: uid },
    clusters: [structuredClone(host), { ...host, id: 'cluster-management', name: 'management', role: 'Management plane', evidenceId: 'ev-management' }],
    evidence: [structuredClone(proof), { ...proof, id: 'ev-management', clusterId: 'cluster-management' }],
  },
})
const listen = async (server: Server) => {
  await new Promise<void>((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve))
  return (server.address() as AddressInfo).port
}
const close = (server: Server) => new Promise<void>((resolve, reject) => {
  server.closeAllConnections()
  server.close(error => error ? reject(error) : resolve())
})

let observer: Server
let origin: string
let envelope: ReturnType<typeof observation>
let beforeObservation: () => void
let mode: 'normal' | 'timeout' | 'malformed'
let observerReads: number

beforeAll(async () => {
  observer = createTlsServer({ ...tls, ca: tls.cert, requestCert: true, rejectUnauthorized: true }, (_request, response) => {
    observerReads++
    beforeObservation()
    if (mode === 'timeout') return
    response.writeHead(200, { 'Content-Type': 'application/json; profile="observed.openkubes.io/v0alpha2"' })
    response.end(mode === 'malformed' ? '{' : JSON.stringify(envelope))
  })
  origin = `https://127.0.0.1:${await listen(observer)}`
})
afterAll(async () => { if (observer) await close(observer) })

type Row = Omit<typeof initialRow, 'activated_at'> & { activated_at: Date | null }
type ResponseResult = { status: number; headers: ServerResponseHeaders; body: string }
type ServerResponseHeaders = import('node:http').IncomingHttpHeaders

const setup = async ({ enabled = true, systemTrust = false, noProfile = false, primary = false, useObservationFlags = false, localGatewayUnavailable = false } = {}) => {
  envelope = observation()
  mode = 'normal'
  beforeObservation = () => {}
  observerReads = 0
  const enrolled = { ...route, endpoint: new URL('/api/console-observed-state/v0alpha2', origin), readClientTls: () => ({ cert: tls.cert, key: tls.key }) }
  const otherRoute = { ...enrolled, id: 'secondary-pull', clusterName: 'secondary', expectedClusterUid: otherUid }
  const routes = new Map([[route.id, enrolled], [otherRoute.id, otherRoute]])
  const profiles = await loadKubeconfigProfiles('/mounted/profiles.json', routes, async () => Buffer.from(JSON.stringify(noProfile ? [{ ...entry, routeId: otherRoute.id, clusterUid: otherUid }] :
    [systemTrust ? { ...entry, oidcIssuerCa: undefined, oidcIssuerSystemTrust: true } : entry])))
  const audit = vi.fn()
  const requestObserver = vi.fn()
  const state = { row: { ...initialRow } as Row | undefined, context: structuredClone(session), time: fixtureTime, revoked: false, epoch: 'test-epoch' }
  const eligible = vi.fn(async () => state.row ? [{ ...state.row }] : [])
  const catalogue = {
    environment: { id: ownership.environmentId }, metrics: [], evidence: [] as (typeof proof)[],
    placements: [], clusters: [] as (typeof host)[],
  }
  const source = { readSnapshot: vi.fn(async () => catalogue) }
  const observed = {
    environment: catalogue.environment, sourceHealth: { freshness: 'Current' }, observedAt: fixtureTime.toISOString(),
    clusters: [structuredClone(host)], evidence: [{ ...structuredClone(proof), freshness: 'Current' }],
  }
  const now = () => state.time
  const opaque = opaqueSessionValue(randomBytes)
  const cookie = sessionCookie(opaque, 3600).split(';')[0]
  const digest = digestSessionValue(opaque)
  const codec = new SessionEnvelopeCodec({ primaryKeyId: 'fixture', keys: { fixture: randomBytes(32) } })
  const query = vi.fn(async (_sql: string, [requestedDigest, epoch]: string[]) => {
    const { subject, scope, permissions, session: deadlines } = state.context
    // Model the active-row result of the SQL predicate using the harness clock.
    if (requestedDigest !== digest || epoch !== state.epoch || state.revoked ||
      [deadlines.idleExpiresAt, deadlines.absoluteExpiresAt].some(at => Date.parse(at) <= now().getTime())) return { rows: [] }
    const wrapped = codec.encrypt({ subject, scope, permissions })
    return { rows: [{
      session_digest: digest, key_id: wrapped.keyId, context_envelope: wrapped.ciphertext, authentication_method: subject.method,
      deployment_epoch: epoch, authorization_revision: 'test-revision', issued_at: fixtureTime,
      idle_expires_at: deadlines.idleExpiresAt, absolute_expires_at: deadlines.absoluteExpiresAt,
    }] }
  })
  const sessions = new PostgresSessionStore({
    codec, deploymentEpoch: 'test-epoch', allowedMethods: ['Local'], now, authorizationRevisionValidator: async () => true,
    pool: { query, connect: vi.fn() },
  })
  const runtime = await createSessionRuntime({
    env: {
      OK_CONSOLE_SESSION_STORE_MODE: 'postgres', OK_CONSOLE_OBSERVED_STATE_MODE: 'openkubes',
      OK_CONSOLE_ORIGIN: 'https://console.example.test', OK_CONSOLE_ENVIRONMENT_ID: ownership.environmentId,
      OK_CONSOLE_TENANT_ID: ownership.tenantId, OK_CONSOLE_SESSION_EPOCH: 'test-epoch',
      OK_CONSOLE_AUTHORIZATION_REVISION: 'test-revision', OK_CONSOLE_SESSION_ENVELOPE_PRIMARY_KEY_ID: 'fixture',
      OK_CONSOLE_POSTGRES_URL_FILE: '/test/database-url', OK_CONSOLE_POSTGRES_CA_FILE: '/test/database-ca',
      OK_CONSOLE_SESSION_ENVELOPE_KEYS_FILE: '/test/keys',
    },
    fileReader: async name => Buffer.from({
      '/test/database-url': 'postgresql://console@127.0.0.1:5432/console',
      '/test/database-ca': tls.cert,
      '/test/keys': JSON.stringify({ fixture: randomBytes(32).toString('base64') }),
    }[name] ?? ''),
    poolFactory: () => ({ end: async () => {} }),
    storeFactory: () => sessions,
  })
  const authorizer = vi.fn(runtime.authorizer!)
  const kubeconfig = enabled ? createKubeconfigService({
    profiles, routes, store: { eligible }, pepper, createSource: useObservationFlags ? () => ({ readSnapshot: async () => observed }) : undefined,
    primaryClusterUid: primary ? uid : undefined, primaryEndpoint: primary ? enrolled.endpoint.href : undefined,
  }) : null
  const handler = createConsoleBffHandler({
    source, authorizer, kubeconfig, kubeconfigAudit: audit, now, requestObserver, correlationId: () => correlation,
  })
  const server = createServer(createRuntimeHttpHandler({
    apiHandler: handler, kubeconfigEnabled: enabled, deploymentPolicy: { name: 'observed-read-only', enrollment: true },
    localGatewayBrowser: localGatewayUnavailable
      ? (_request: import('node:http').IncomingMessage, response: import('node:http').ServerResponse) => response.writeHead(503).end()
      : undefined,
  }))
  const port = await listen(server)
  const get = (target = path, { signedIn = true, method = 'GET' } = {}) =>
    new Promise<ResponseResult>((resolve, reject) => {
      const client = request({ host: '127.0.0.1', port, path: target, method,
        headers: signedIn ? { cookie, 'x-test-private': 'private-header-marker' } : {},
      }, response => {
        response.setEncoding('utf8')
        let body = ''
        response.on('data', (chunk: string) => { body += chunk })
        response.once('end', () => resolve({ status: response.statusCode!, headers: response.headers, body }))
        response.once('error', reject)
      })
      client.once('error', reject)
      client.setTimeout(3500, () => client.destroy(new Error('Test HTTP request timed out.')))
      client.end()
    })
  return {
    close: async () => { try { await close(server) } finally { await runtime.close() } },
    get, audit, requestObserver, state, eligible, source, authorizer, catalogue, observed, cookie, query,
  }
}

const run = async (test: (harness: Awaited<ReturnType<typeof setup>>) => Promise<void>, options?: Parameters<typeof setup>[0]) => {
  const harness = await setup(options)
  try { await test(harness) } finally { await harness.close() }
}

const expectDenial = (result: ResponseResult, status = 404) => {
  expect(result.status).toBe(status)
  expect(result.headers['cache-control']).toBe('no-store')
  expect(result.headers['content-disposition']).toBeUndefined()
  expect(JSON.parse(result.body).error.code).toBe({ 400: 'VALIDATION_FAILED', 401: 'UNAUTHENTICATED', 403: 'FORBIDDEN', 404: 'NOT_FOUND', 405: 'FORBIDDEN' }[status])
  expect(result.body).not.toMatch(/private-header-marker|identity\.example\.test|192\.0\.2\.10|CERTIFICATE/)
}

// A session that no longer exists is unauthenticated (401); a valid session without access is forbidden (403).
const expectAuthorizationDenial = (result: ResponseResult, audit: ReturnType<typeof vi.fn>, reason: string) => {
  const ended = reason === 'INVALID_CONTEXT'
  expectDenial(result, ended ? 401 : 403)
  expect(JSON.parse(result.body).error).toEqual(ended
    ? { code: 'UNAUTHENTICATED', message: 'A valid Console session is required.', retryable: false }
    : { code: 'FORBIDDEN', message: 'This identity cannot read the requested Console projection.', retryable: false })
  expect(audit).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ outcome: 'deny', reason }))
  expect(audit.mock.calls[0][0]).not.toHaveProperty('principal')
}

describe('DEV kubeconfig HTTP surface', () => {
  it('still serves the federated kubeconfig while Local gateway access is unavailable', () => run(async ({ get }) => {
    expect((await get(path.replace(/kubeconfig$/, 'local-kubeconfig') + '-availability')).status).toBe(503)
    expect(await get(path + '-availability')).toMatchObject({ status: 200, body: '{"available":true}' })
    const download = await get()
    expect(download.status).toBe(200)
    expect(parseYaml(download.body)).toMatchObject({
      users: [{ user: { exec: { command: 'kubectl', args: expect.arrayContaining(['oidc-login', 'get-token']) } } }],
    })
  }, { localGatewayUnavailable: true }))
  it('rejects a missing audit key at service construction', () => {
    expect(() => createKubeconfigService({ profiles: new Map(), routes: new Map(), store: {}, pepper: undefined }))
      .toThrow('Kubeconfig auditing requires a configured pepper.')
  })
  it('serves both endpoints using the authenticated scope, route mapping and fresh mTLS', () => run(async ({ get, eligible, audit, authorizer, requestObserver, cookie, query }) => {
    const available = await get(`${path}-availability`)
    expect(available).toMatchObject({ status: 200, body: '{"available":true}', headers: { 'cache-control': 'no-store' } })
    const downloaded = await get()
    expect(downloaded.status).toBe(200)
    expect(downloaded.headers).toMatchObject({
      'content-type': 'application/yaml', 'content-disposition': 'attachment; filename="dev-example.kubeconfig"',
      'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'x-correlation-id': correlation,
    })
    expect(alternateCa).not.toBe(tls.cert)
    const apiCa = Buffer.from(tls.cert).toString('base64')
    const issuerCa = Buffer.from(alternateCa).toString('base64')
    expect(parseYaml(downloaded.body)).toEqual({
      apiVersion: 'v1', kind: 'Config', 'current-context': route.clusterName,
      clusters: [{ name: route.clusterName, cluster: { server: entry.apiServer, 'certificate-authority-data': apiCa } }],
      contexts: [{ name: route.clusterName, context: { cluster: route.clusterName, user: route.clusterName } }],
      users: [{ name: route.clusterName, user: { exec: {
        apiVersion: 'client.authentication.k8s.io/v1', command: 'kubectl', interactiveMode: 'IfAvailable',
        provideClusterInfo: false,
        args: ['oidc-login', 'get-token', '--grant-type=authcode', '--oidc-pkce-method=S256', '--token-cache-storage=keyring',
          '--listen-address=127.0.0.1:8000', '--oidc-redirect-url=http://127.0.0.1:8000',
          '--oidc-issuer-url=https://identity.example.test/issuer', '--oidc-client-id=example-kubectl', `--certificate-authority-data=${issuerCa}`],
      } } }],
    })
    expect(downloaded.body).not.toMatch(/"(?:token|refresh-token|client-key(?:-data)?|client-certificate(?:-data)?|password|namespace)":/)
    expect(eligible).toHaveBeenCalledTimes(4)
    expect(eligible).toHaveBeenCalledWith(session.scope)
    expect(authorizer).toHaveBeenCalledTimes(4)
    expect(authorizer).toHaveBeenLastCalledWith(expect.objectContaining({ permission: 'clusters.read', pathname: path, touch: false }))
    expect(query.mock.calls.map(([sql]) => sql.trim().split(/\s+/, 1)[0]))
      .toEqual(['SELECT', 'UPDATE', 'SELECT', 'SELECT', 'UPDATE', 'SELECT'])
    expect(observerReads).toBe(2)
    const principal = createHmac('sha256', pepper)
      .update('ok-console:kubeconfig-audit:principal:v1\0["Local","principal-example"]').digest('hex')
    expect(audit.mock.calls.map(([event]) => event)).toEqual(['kubeconfig-availability', 'kubeconfig'].map(operation => ({
      event: 'kubeconfig_access', timestamp: fixtureTime.toISOString(), operation, principal, clusterId,
      correlationId: correlation, outcome: 'allow', reason: 'AUTHORIZED',
    })))
    expect(JSON.stringify([audit.mock.calls, requestObserver.mock.calls]))
      .not.toMatch(/principal-example|private-header-marker|identity\.example\.test|192\.0\.2\.10|CERTIFICATE/)
    expect(JSON.stringify([audit.mock.calls, requestObserver.mock.calls])).not.toContain(cookie)
    expect(requestObserver).toHaveBeenLastCalledWith({
      stage: 'REQUEST_RECEIVED', method: 'GET', correlationId: correlation, pathname: '/api/console/v0/clusters/[redacted]/kubeconfig',
    })
  }))

  it('omits the issuer CA argument when system trust is selected', () => run(async ({ get }) => {
    const result = await get()
    expect(result.status).toBe(200)
    expect(result.body).not.toContain('--certificate-authority-data=')
    expect(result.body).toContain('"certificate-authority-data"')
  }, { systemTrust: true }))

  it('returns 404-equivalent with no registered service', () => run(async ({ get, audit, authorizer }) => {
    expectDenial(await get())
    expectDenial(await get(`${path}-availability`))
    expect(audit).not.toHaveBeenCalled()
    expect(authorizer).not.toHaveBeenCalled()
  }, { enabled: false }))

  it('denies signed-out sessions and logs an anonymous denial', () => run(async ({ get, audit, eligible }) => {
    expectDenial(await get(path, { signedIn: false }), 401)
    expect(audit).toHaveBeenCalledExactlyOnceWith({
      event: 'kubeconfig_access', timestamp: fixtureTime.toISOString(), operation: 'kubeconfig', clusterId,
      correlationId: correlation, outcome: 'deny', reason: 'INVALID_CONTEXT',
    })
    expect(eligible).not.toHaveBeenCalled()
  }))

  it.each([
    ['revoked cookie session', { revoked: true }],
    ['stale cookie epoch', { epoch: 'old-epoch' }],
  ])('denies a %s through the session authorizer', (_label, change) => run(async ({ get, state, eligible }) => {
    Object.assign(state, change)
    expectDenial(await get(path), 401)
    expectDenial(await get(`${path}-availability`), 401)
    expect(eligible).not.toHaveBeenCalled()
  }))

  it('audits an expired session as INVALID_CONTEXT through the session store', () => run(async ({ get, state, eligible, audit }) => {
    state.context.session.idleExpiresAt = '2026-11-01T11:00:00Z'
    expectAuthorizationDenial(await get(), audit, 'INVALID_CONTEXT')
    expect(eligible).not.toHaveBeenCalled()
  }))

  it('authorizes the download again after successful availability and session expiry', () => run(async ({ get, state, eligible }) => {
    await expect(get(`${path}-availability`)).resolves.toMatchObject({ status: 200 })
    state.time = new Date(session.session.absoluteExpiresAt)
    expectDenial(await get(), 401)
    expect(eligible).toHaveBeenCalledTimes(2)
  }))

  it.each([
    ['CROSS_ENVIRONMENT', { scope: { ...session.scope, environmentId: 'foreign' } }],
    ['CROSS_TENANT', { scope: { ...session.scope, tenantIds: ['foreign'] } }],
    ['PERMISSION_DENIED', { permissions: ['platform.read'] }],
  ] as const)('audits the session authorizer decision %s', (reason, change) => run(async ({ get, state, eligible, audit }) => {
    Object.assign(state.context, change)
    expectAuthorizationDenial(await get(), audit, reason)
    expect(eligible).not.toHaveBeenCalled()
  }))

  it('audits ASSURANCE_INSUFFICIENT from the authorizer', () => run(async ({ get, authorizer, audit }) => {
    authorizer.mockResolvedValueOnce(authorizeSecurityContext(session, {
      environmentId: ownership.environmentId, permission: 'clusters.read', requiredAssurance: ['Federated'],
    }, () => fixtureTime))
    expectAuthorizationDenial(await get(), audit, 'ASSURANCE_INSUFFICIENT')
  }))

  it('uses AUTHORIZATION_DENIED for a sensitive unknown reason and drops the denied identity', () => run(async ({ get, authorizer, audit }) => {
    const allowed = authorizeSecurityContext(session, { environmentId: ownership.environmentId, permission: 'clusters.read' }, () => fixtureTime)
    authorizer.mockResolvedValueOnce({ ...allowed, allowed: false, reason: 'private-authorizer-detail-marker' })
    const result = await get()
    expectAuthorizationDenial(result, audit, 'AUTHORIZATION_DENIED')
    expect(JSON.stringify([result, audit.mock.calls])).not.toContain('private-authorizer-detail-marker')
  }))

  it('audits a thrown authorizer denial without its exception text or extra data', () => run(async ({ get, authorizer, audit }) => {
    authorizer.mockRejectedValueOnce(new ConsoleBffError(403, 'FORBIDDEN', 'exception-detail-marker', false, { private: 'header-marker' }))
    const result = await get()
    expectDenial(result, 403)
    expect(result.body).not.toContain('exception-detail-marker')
    expect(audit).toHaveBeenCalledWith(expect.objectContaining({ outcome: 'deny', reason: 'AUTHORIZATION_DENIED' }))
    expect(JSON.stringify(audit.mock.calls)).not.toMatch(/exception-detail-marker|header-marker/)
  }))

  it('rejects a missing authorized identity schema', () => run(async ({ get, authorizer }) => {
    authorizer.mockResolvedValueOnce({ ...authorizeSecurityContext(session, { environmentId: ownership.environmentId, permission: 'clusters.read' }, () => fixtureTime), identity: null })
    expectDenial(await get())
  }))

  it('rejects a denial by route environment even after a successful authorizer decision', () => run(async ({ get, authorizer, eligible }) => {
    const allowed = authorizeSecurityContext(session, { environmentId: ownership.environmentId, permission: 'clusters.read' }, () => fixtureTime)
    authorizer.mockResolvedValueOnce({ ...allowed, scope: { ...session.scope, environmentId: 'other' } })
    expectDenial(await get())
    expect(eligible).not.toHaveBeenCalled()
  }))

  it('rejects a foreign tenant even after a successful authorizer decision', () => run(async ({ get, authorizer, eligible, audit }) => {
    const allowed = authorizeSecurityContext(session, { environmentId: ownership.environmentId, permission: 'clusters.read' }, () => fixtureTime)
    authorizer.mockResolvedValue({ ...allowed, scope: { ...session.scope, tenantIds: ['other'] } })
    expectDenial(await get())
    expectDenial(await get(`${path}-availability`))
    expect(eligible).not.toHaveBeenCalled()
    expect(audit).toHaveBeenLastCalledWith({
      event: 'kubeconfig_access', timestamp: fixtureTime.toISOString(), operation: 'kubeconfig-availability',
      principal: createHmac('sha256', pepper).update('ok-console:kubeconfig-audit:principal:v1\0["Local","principal-example"]').digest('hex'),
      clusterId, correlationId: correlation, outcome: 'deny', reason: 'OUTSIDE_SCOPE',
    })
  }))

  it('rejects an unknown detail ID without logging the rejected ID', () => run(async ({ get, audit, requestObserver }) => {
    expectDenial(await get(path.replace(clusterId, 'cluster-raw-rejected-identifier')))
    expect(audit).toHaveBeenCalledWith(expect.objectContaining({ clusterId: 'invalid', reason: 'UNKNOWN_CLUSTER' }))
    expect(JSON.stringify([audit.mock.calls, requestObserver.mock.calls])).not.toContain('raw-rejected-identifier')
  }))

  it('refuses the route ID as a substitute for the Console detail ID', () => run(async ({ get }) => {
    expectDenial(await get(path.replace(clusterId, `cluster-${route.id}`)))
  }))

  it.each([
    ['encoded dot segments in place of the cluster', path.replace(clusterId, '%2e%2e')],
    ['encoded slash in the cluster segment', path.replace(clusterId, `foreign%2f${clusterId}`)],
    ['double-encoded slash', path.replace(clusterId, `foreign%252f${clusterId}`)],
    ['duplicate slashes', path.replace(clusterId, `/${clusterId}`)],
    ['malformed escape', path.replace(clusterId, 'cluster-malformed%zz')],
    ['dot traversal to the exact route', path.replace(clusterId, `foreign/%2e%2e/${clusterId}`)],
    ['literal traversal to the exact route', path.replace(clusterId, `foreign/../${clusterId}`)],
    ['encoded operation', path.replace('kubeconfig', '%6bubeconfig')],
    ['encoded backslash', path.replace(clusterId, `foreign%5c..%5c${clusterId}`)],
    ['upper-case operation', path.replace('kubeconfig', 'KUBECONFIG')],
    ['trailing slash', `${path}/`],
    ['raw fragment', `${path}#private-target-marker`],
    ['encoded NUL', path.replace(clusterId, `${clusterId}%00`)],
    ['overlong label', path.replace(clusterId, `cluster-${'x'.repeat(64)}`)],
    ['operation path parameter', `${path};private-target-marker`],
    ['absolute-form target', `http://console.example.test${path}`],
  ])('rejects %s before normalization and redacts its target', (_name, target) => run(async ({ get, audit, requestObserver, authorizer }) => {
    expectDenial(await get(target))
    expect(authorizer).not.toHaveBeenCalled()
    expect(audit).toHaveBeenCalledWith(expect.objectContaining({ clusterId: 'invalid', reason: 'INVALID_TARGET' }))
    expect(requestObserver).toHaveBeenCalledWith(expect.objectContaining({ pathname: '/api/console/v0/clusters/[redacted]/kubeconfig' }))
    expect(JSON.stringify([audit.mock.calls, requestObserver.mock.calls])).not.toContain(target)
  }))

  it.each(['?', '?failure=forbidden'])('rejects any query delimiter (%s)', query => run(async ({ get, audit }) => {
    expectDenial(await get(path + query), 400)
    expect(audit).toHaveBeenCalledWith(expect.objectContaining({ outcome: 'deny', reason: 'INVALID_QUERY' }))
    expect(JSON.stringify(audit.mock.calls)).not.toContain(query)
  }))

  it('denies and audits a non-GET method through the runtime read-only policy', () => run(async ({ get, audit, eligible }) => {
    expectDenial(await get(path, { method: 'POST' }), 405)
    expect(audit).toHaveBeenCalledWith(expect.objectContaining({ outcome: 'deny', reason: 'INVALID_METHOD' }))
    expect(eligible).not.toHaveBeenCalled()
  }))

  it.each([
    ['pending enrollment', { activated_at: null }, 'INACTIVE_ENROLLMENT'],
    ['an already revoked enrollment', { revoked_at: fixtureTime }, 'INACTIVE_ENROLLMENT'],
    ['deregistered enrollment', undefined, 'INACTIVE_ENROLLMENT'],
    ['an outbound row sharing the route ID', { connection_method: 'Outbound' }, 'INACTIVE_ENROLLMENT'],
    ['an enrollment in a different environment', { environment_id: 'other' }, 'INACTIVE_ENROLLMENT'],
    ['an enrollment owned by a different tenant', { tenant_id: 'other' }, 'INACTIVE_ENROLLMENT'],
    ['an enrollment for a different route', { route_id: 'other' }, 'INACTIVE_ENROLLMENT'],
    ['a different enrollment UID', { cluster_uid: otherUid }, 'ENROLLMENT_UID_MISMATCH'],
    ['an enrollment without an intent', { intent_id: '' }, 'INACTIVE_ENROLLMENT'],
  ] as const)('applies identical eligibility to both endpoints for %s', (_name, change, reason) => run(async ({ get, state, audit }) => {
    state.row = change ? { ...initialRow, ...change } : undefined
    expectDenial(await get(`${path}-availability`))
    expectDenial(await get())
    expect(observerReads).toBe(0)
    expect(audit.mock.calls.map(([event]) => event.reason)).toEqual([reason, reason])
  }))

  it('uses the single scoped Pull row even when an outbound row comes first', () => run(async ({ get, eligible }) => {
    eligible.mockResolvedValue([{ ...initialRow, connection_method: 'Outbound' }, initialRow])
    expect((await get()).status).toBe(200)
    expect((await get(`${path}-availability`)).status).toBe(200)
  }))

  it.each([
    ['two active Pull rows on the first read', [initialRow, { ...initialRow, intent_id: 'second' }], null, 'INACTIVE_ENROLLMENT'],
    ['an additional pending Pull row on the first read', [initialRow, { ...initialRow, activated_at: null }], null, 'INACTIVE_ENROLLMENT'],
    ['a second Pull row appearing on the reread', [initialRow], [initialRow, { ...initialRow, activated_at: null }], 'ENROLLMENT_CHANGED'],
    ['zero Pull rows on the reread', [initialRow], [{ ...initialRow, connection_method: 'Outbound' }], 'ENROLLMENT_CHANGED'],
  ] as [string, Row[], Row[] | null, string][])('denies %s on both endpoints', async (_name, first, second, reason) => {
    for (const target of [path, `${path}-availability`]) {
      await run(async ({ get, eligible, audit }) => {
        eligible.mockResolvedValueOnce(first)
        if (second) eligible.mockResolvedValueOnce(second)
        expectDenial(await get(target))
        expect(observerReads).toBe(second ? 1 : 0)
        expect(audit).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ outcome: 'deny', reason }))
      })
    }
  })

  it('denies a route without an access profile', () => run(async ({ get, audit }) => {
    expectDenial(await get(`${path}-availability`))
    expectDenial(await get())
    expect(observerReads).toBe(0)
    expect(audit).toHaveBeenLastCalledWith(expect.objectContaining({ reason: 'NO_PROFILE' }))
  }, { noProfile: true }))

  it('does not substitute the primary catalogue for the enrolled observation', () => run(async ({ get }) => {
    expectDenial(await get())
    expect(observerReads).toBe(0)
  }, { primary: true }))

  it('denies a contradictory catalogue owner even if the authenticated scope covers both owners', () => run(async ({ get, state, authorizer, catalogue, audit }) => {
    state.context.scope.tenantIds.push('other')
    authorizer.mockResolvedValueOnce(authorizeSecurityContext(state.context, {
      environmentId: ownership.environmentId, permission: 'clusters.read',
    }, () => fixtureTime))
    catalogue.clusters.push({ ...host, ownership: { ...ownership, tenantId: 'other' } })
    expectDenial(await get())
    expect(audit).toHaveBeenLastCalledWith(expect.objectContaining({ reason: 'CATALOGUE_OWNER_MISMATCH' }))
    expect(observerReads).toBe(0)
  }))

  it('denies immutable catalogue evidence at the enrolled reference', () => run(async ({ get, catalogue, audit }) => {
    catalogue.evidence.push({ ...proof, classification: 'Immutable' })
    expectDenial(await get())
    expect(audit).toHaveBeenLastCalledWith(expect.objectContaining({ reason: 'CATALOGUE_EVIDENCE_MISMATCH' }))
    expect(observerReads).toBe(0)
  }))

  it.each(['source', 'evidence'])('denies a non-current %s flag alone on a non-current observation with recent timestamps', flag => run(async ({ get, observed, audit }) => {
    if (flag === 'source') observed.sourceHealth.freshness = 'Unknown'
    else observed.evidence[0].freshness = 'Unknown'
    expectDenial(await get())
    expect(audit).toHaveBeenLastCalledWith(expect.objectContaining({ reason: 'OBSERVATION_UNVERIFIED' }))
  }, { useObservationFlags: true }))

  it.each(['host', 'evidence'])('rejects mismatched normalized %s ownership independently', field => run(async ({ get, observed, audit }) => {
    const item = field === 'host' ? observed.clusters[0] : observed.evidence[0]
    item.ownership = { ...ownership, tenantId: 'other' }
    expectDenial(await get())
    expect(audit).toHaveBeenLastCalledWith(expect.objectContaining({ reason: 'OBSERVATION_UNVERIFIED' }))
  }, { useObservationFlags: true }))

  it.each([
    ['observation UID mismatch', () => { envelope.data.clusterIdentity.kubeSystemUid = otherUid }],
    ['missing identity schema', () => { envelope.data.clusterIdentity.schema = '' }],
    ['stale source', () => { envelope.metadata.observedAt = '2026-11-01T11:54:59Z' }],
    ['stale evidence with a current source', () => { envelope.data.evidence[0].observedAt = '2026-11-01T11:54:59Z' }],
    ['future source outside clock skew', () => { envelope.metadata.observedAt = '2026-11-01T12:01:01Z' }],
    ['future evidence outside clock skew', () => { envelope.data.evidence[0].observedAt = '2026-11-01T12:01:01Z' }],
    ['missing host evidence record', () => { envelope.data.evidence.shift() }],
    ['wrong host name with matching UID', () => { envelope.data.clusters[0].name = 'different-host' }],
    ['wrong environment with matching UID', () => { envelope.data.environment.id = 'other' }],
    ['wrong host owner with matching UID', () => { envelope.data.clusters[0].ownership.tenantId = 'other'; envelope.data.evidence[0].ownership.tenantId = 'other' }],
    ['wrong evidence owner with matching UID', () => { envelope.data.evidence[0].ownership.tenantId = 'other' }],
    ['wrong evidence cluster binding with matching UID', () => { envelope.data.evidence[0].clusterId = 'cluster-management' }],
    ['missing canonical host evidence binding', () => { envelope.data.clusters[0].evidenceId = 'ev-management' }],
    ['immutable evidence', () => { envelope.data.evidence[0].classification = 'Immutable' }],
    ['non-observation evidence', () => { envelope.data.evidence[0].type = 'Transition' }],
    ['malformed adapter response', () => { mode = 'malformed' }],
  ] as const)('denies %s on both endpoints', (_name, change) => run(async ({ get, audit, eligible }) => {
    change()
    expectDenial(await get(`${path}-availability`))
    expectDenial(await get())
    expect(observerReads).toBe(2)
    expect(eligible).toHaveBeenCalledTimes(2)
    expect(audit.mock.calls.map(([event]) => event.reason)).toEqual(['OBSERVATION_UNVERIFIED', 'OBSERVATION_UNVERIFIED'])
  }))

  it('denies a real enrolled mTLS trust failure', () => run(async ({ get, state }) => {
    state.row!.server_certificate = alternateCa
    expectDenial(await get())
    expect(observerReads).toBe(0)
  }))

  it('fails closed when the real adapter times out before headers', () => run(async ({ get }) => {
    mode = 'timeout'
    expectDenial(await get())
    expect(observerReads).toBe(1)
  }))

  it.each([
    ['revoked', () => ({ revoked_at: fixtureTime })],
    ['replaced', () => ({ intent_id: '12345678-1234-1234-1234-123456789113' })],
    ['rebound UID', () => ({ cluster_uid: otherUid })],
    ['changed tenant', () => ({ tenant_id: 'other' })],
    ['changed certificate', () => ({ server_certificate: alternateCa })],
  ] as const)('fails closed when enrollment is %s during the observation fetch', async (_name, change) => {
    for (const target of [path, `${path}-availability`]) {
      await run(async ({ get, state, audit }) => {
        beforeObservation = () => { state.row = { ...initialRow, ...change() } }
        expectDenial(await get(target))
        expect(observerReads).toBe(1)
        expect(audit).toHaveBeenLastCalledWith(expect.objectContaining({ reason: 'ENROLLMENT_CHANGED' }))
      })
    }
  })

  it.each([
    ['session expires', 'INVALID_CONTEXT'],
    ['session is revoked', 'INVALID_CONTEXT'],
    ['revalidation throws', 'AUTHORIZATION_DENIED'],
    ['allowed identity changes', 'AUTHORIZATION_DENIED'],
    ['allowed scope changes', 'AUTHORIZATION_DENIED'],
    ['allowed session changes', 'AUTHORIZATION_DENIED'],
    ['allowed session binding is missing', 'AUTHORIZATION_DENIED'],
  ])('denies both endpoints when %s during the observation fetch', async (scenario, reason) => {
    for (const target of [path, `${path}-availability`]) {
      await run(async ({ get, state, authorizer, query, audit }) => {
        if (scenario === 'allowed session binding is missing') {
          const authorize = authorizer.getMockImplementation()!
          authorizer.mockImplementation(async input => ({ ...await authorize(input), sessionId: undefined }))
        }
        beforeObservation = () => {
          switch (scenario) {
            case 'session expires':
              state.context.session.idleExpiresAt = new Date(fixtureTime.getTime() + 1000).toISOString()
              state.time = new Date(state.context.session.idleExpiresAt)
              break
            case 'session is revoked':
              state.revoked = true
              break
            case 'revalidation throws':
              authorizer.mockRejectedValueOnce(new Error('private-revalidation-marker'))
              break
            case 'allowed identity changes':
              state.context.subject.id = 'replacement-principal'
              break
            case 'allowed scope changes': {
              const authorize = authorizer.getMockImplementation()!
              authorizer.mockImplementationOnce(async input => {
                const allowed = await authorize(input)
                return { ...allowed, scope: { ...allowed.scope, tenantIds: [ownership.tenantId, 'additional'] } }
              })
              break
            }
            case 'allowed session changes': {
              const authorize = authorizer.getMockImplementation()!
              authorizer.mockImplementationOnce(async input => ({ ...await authorize(input), sessionId: 'replacement-session' }))
              break
            }
          }
        }
        const result = await get(target)
        expectAuthorizationDenial(result, audit, reason)
        expect(JSON.stringify([result, audit.mock.calls])).not.toContain('private-revalidation-marker')
        expect(observerReads).toBe(1)
        expect(authorizer).toHaveBeenCalledTimes(2)
        expect(query.mock.calls.filter(([sql]) => sql.trim().startsWith('UPDATE'))).toHaveLength(1)
      })
    }
  })

  it('fails closed when the observation ages out during the final enrollment read', () => run(async ({ get, state, eligible, audit }) => {
    eligible.mockImplementationOnce(async () => [initialRow]).mockImplementationOnce(async () => {
      state.time = new Date(fixtureTime.getTime() + 300_001)
      return [initialRow]
    })
    expectDenial(await get())
    expect(observerReads).toBe(1)
    expect(audit).toHaveBeenLastCalledWith(expect.objectContaining({ reason: 'OBSERVATION_UNVERIFIED' }))
  }))

  it.each(['source', 'evidence'])('denies when the %s alone ages out before response', aged => run(async ({ get, state, eligible }) => {
    const bound = new Date(fixtureTime.getTime() - 300_000).toISOString()
    if (aged === 'source') envelope.metadata.observedAt = bound
    else envelope.data.evidence[0].observedAt = bound
    eligible.mockImplementationOnce(async () => [initialRow]).mockImplementationOnce(async () => {
      state.time = new Date(fixtureTime.getTime() + 1)
      return [initialRow]
    })
    expectDenial(await get())
    expect(observerReads).toBe(1)
    expect(eligible).toHaveBeenCalledTimes(2)
  }))

  it('fails closed on the initial enrollment database failure', () => run(async ({ get, eligible, audit }) => {
    eligible.mockRejectedValueOnce(new Error('private-DB-marker'))
    const result = await get()
    expectDenial(result)
    expect(JSON.stringify([result, audit.mock.calls])).not.toContain('private-DB-marker')
  }))

  it('fails closed on the final enrollment database failure', () => run(async ({ get, eligible }) => {
    eligible.mockImplementationOnce(async () => [initialRow]).mockRejectedValueOnce(new Error('private-DB-marker'))
    expectDenial(await get())
    expect(observerReads).toBe(1)
  }))

  it('denies availability too when both audit writes fail', () => run(async ({ get, audit }) => {
    audit.mockImplementation(() => { throw new Error('private-audit-marker') })
    expectDenial(await get(`${path}-availability`))
    expect(audit).toHaveBeenCalledTimes(2)
  }))

  it('does not return an attachment when the audit sink throws', () => run(async ({ get, audit }) => {
    audit.mockImplementationOnce(() => { throw new Error('private-audit-marker') })
    const result = await get()
    expectDenial(result)
    expect(result.body).not.toContain('private-audit-marker')
    expect(audit).toHaveBeenLastCalledWith(expect.objectContaining({ outcome: 'deny', reason: 'AUDIT_UNAVAILABLE' }))
  }))
})
