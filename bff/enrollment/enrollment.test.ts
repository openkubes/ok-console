// @vitest-environment node
import Ajv from 'ajv/dist/2020'
import schema from '../../contracts/cluster-connection/v0alpha1/observation-identity.schema.json'
import upstream from '../../contracts/cluster-connection/v0alpha1/UPSTREAM.json'
import { createHash, X509Certificate } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { createEnrollmentHttp, enrollmentNonce } from './http.mjs'
import { createEnrollmentProjection } from './project.mjs'
import { createOutboundReceiver, MAX_SNAPSHOT_BYTES, outboundSource } from './outbound.mjs'
import { resourceInventoryFixture } from '../../src/addons/resourceExplorer/fixture'
import { enrollmentSettings, outboundRoute, OUTBOUND_OBSERVATION_PATH, vmInventorySettings } from './settings.mjs'
import { OpenKubesObservedStateAdapter } from '../adapters/openKubesObservedState.mjs'
import { deploymentPolicyAllows, resolveDeploymentPolicy } from '../deploymentPolicy.mjs'
import { digestSessionValue } from '../security/session.mjs'

const origin = 'https://console.example.test'
const endpoint = new URL('https://localhost:8443/api/console-observed-state/v0alpha2')
const uid = '86710122-dc59-44a8-a9f9-5b94956bdc4e'
const intent = '26398037-ace5-4731-a1d4-43c06ff90af4'
const scope = { environmentId: 'lab', tenantIds: ['team'] }
const csrf = 'unit-csrf-token'
const context = { authorizationRevision: 'rev-1', sessionId: 'sha256:requesting-browser', permissions: ['clusters.register'], csrfDigest: digestSessionValue(csrf),
  subject: { subjectId: 'operator', method: 'OIDC' }, scope }
const route = { id: 'target', clusterName: 'target', endpoint, tenantId: 'team', environmentId: 'lab' }
const row = { intent_id: intent, route_id: 'target', created_at: new Date(), expires_at: new Date(Date.now() + 600_000),
  subject_id: 'operator', authorization_revision: 'rev-1', authentication_method: 'OIDC', tenant_id: 'team', environment_id: 'lab', cluster_uid: uid,
  activated_at: new Date() }
let root: string, certificate: string
beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'openkubes-enroll-test-'))
  execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-days', '1',
    '-keyout', join(root, 'key.pem'), '-out', join(root, 'cert.pem'), '-subj', '/CN=observer',
    '-addext', 'basicConstraints=critical,CA:FALSE', '-addext', 'subjectAltName=DNS:localhost'], { stdio: 'ignore' })
  certificate = readFileSync(join(root, 'cert.pem'), 'utf8')
})
afterAll(() => { if (root) rmSync(root, { recursive: true, force: true }) })

const createHttp = (changes = {}) => {
  const store = { begin: vi.fn(async () => row), pending: vi.fn(async () => row), bind: vi.fn(async () => true), revoke: vi.fn(async () => true) }
  const verifyAssertion = vi.fn(async () => ({ sub: 'operator', iat: Math.floor(row.created_at.getTime() / 1000), aud: 'terminal',
    nonce: enrollmentNonce(intent, uid, new X509Certificate(certificate).fingerprint256) }))
  const http = createEnrollmentHttp({ readCatalogue: async () => ({ clusters: [] }), settings: { issuer: 'https://identity.example.test', terminal: { clientId: 'terminal' },
    chart: {}, routes: new Map([[route.id, route]]) }, store, identityMapper: async () => context,
    authorize: async () => ({ decision: { allowed: true }, context }), installer: 'installer source', origin, verifyAssertion, ...changes })
  const send = vi.fn()
  async function request(method: string, suffix: string, input: unknown, requestOrigin = origin, token = csrf) {
    await http({ request: { method, headers: { origin: requestOrigin, 'x-csrf-token': token } }, response: {}, pathname: `/api/console/v0/enrollment${suffix}`,
      readJson: async () => input, send })
  }
  return { request, store, send, verifyAssertion }
}

describe('Console enrollment boundary', () => {
  it('pins the upstream identity schema and keeps legacy consumers opt-in', () => {
    const stable = readFileSync(new URL('../../contracts/cluster-connection/v0alpha1/observation-identity.schema.json', import.meta.url))
    expect(createHash('sha256').update(stable).digest('hex')).toBe(upstream.sha256)
    const validate = new Ajv().compile(schema)
    expect(validate({ schema: 'openkubes.cluster-identity/v1', kubeSystemUid: uid })).toBe(true)
    expect(validate({ schema: 'openkubes.cluster-identity/v1', kubeSystemUid: 'wrong tenant' })).toBe(false)
    expect(validate({ schema: 'openkubes.cluster-identity/v1', kubeSystemUid: uid, token: 'unexpected' })).toBe(false)
  })

  it('refuses re-enrollment with a retryable 409 while the previous cluster still has unconfirmed native credentials', async () => {
    const { request, store, send } = createHttp()
    store.begin.mockRejectedValueOnce(Object.assign(new Error('not yet confirmed revoked'), { code: '55000' }))
    await expect(request('POST', '', { routeId: 'target' })).rejects.toMatchObject({ status: 409, code: 'NATIVE_REVOCATION_PENDING', retryable: true })
    store.begin.mockRejectedValueOnce(Object.assign(new Error('unavailable'), { code: '57P01' }))
    await expect(request('POST', '', { routeId: 'target' })).rejects.toMatchObject({ code: '57P01' })
    expect(send).not.toHaveBeenCalled()
  })

  it('creates a public reference only under the existing operator session and exact origin', async () => {
    const { request, store, send } = createHttp()
    await expect(request('POST', '', { routeId: 'target' }, 'https://foreign.test')).rejects.toMatchObject({ status: 403 })
    await expect(request('POST', '', { routeId: 'target' }, origin, 'wrong-csrf')).rejects.toMatchObject({ status: 403 })
    expect(store.begin).not.toHaveBeenCalled()
    await request('POST', '', { routeId: 'target', tenantId: 'tampered' })
    expect(store.begin).toHaveBeenCalledWith(expect.objectContaining({ tenantId: 'team', subjectId: 'operator' }))
    expect(send).toHaveBeenCalledWith(201, { intent, expiresAt: row.expires_at.toISOString(),
      installerSha256: createHash('sha256').update('installer source').digest('hex') })
  })

  it('uses the existing local session and refuses a different issuer, subject or pinned Kubernetes UID', async () => {
    const local = { ...context, subject: { ...context.subject, method: 'Local' } }
    let operator = local
    const pending = { ...row, authentication_method: 'Local' }
    const bind = vi.fn(async () => true)
    const { request } = createHttp({
      settings: { chart: {}, routes: new Map([[route.id, { ...route, expectedClusterUid: uid }]]) },
      localAuth: true,
      store: { pending: async () => pending, bind },
      authorize: async () => ({ decision: { allowed: true }, context: operator }),
    })
    const proof = { intent, certificate, clusterUid: uid }
    await expect(request('POST', '/terminal', { ...proof, clusterUid: intent })).rejects.toMatchObject({ status: 403 })
    await expect(request('POST', '/terminal', proof, origin, 'wrong-csrf')).rejects.toMatchObject({ status: 403 })
    operator = { ...local, subject: { ...local.subject, subjectId: 'different-operator' } }
    await expect(request('POST', '/terminal', proof)).rejects.toMatchObject({ status: 403 })
    operator = { ...local, subject: { ...local.subject, method: 'OIDC' } }
    await expect(request('POST', '/terminal', proof)).rejects.toMatchObject({ status: 403 })
    expect(bind).not.toHaveBeenCalled()
    operator = local
    await request('POST', '/terminal', proof)
    expect(bind).toHaveBeenCalledExactlyOnceWith(intent, uid, certificate)
  })

  it('rejects a proof for a substituted UID, then binds the original certificate and scope', async () => {
    const { request, store } = createHttp()
    await expect(request('POST', '/terminal', { intent, certificate, clusterUid: intent, assertion: 'fixture' })).rejects.toMatchObject({ status: 403 })
    expect(store.bind).not.toHaveBeenCalled()
    await request('POST', '/terminal', { intent, certificate, clusterUid: uid, assertion: 'fixture' })
    expect(store.bind).toHaveBeenCalledWith(intent, uid, certificate)
  })

  it('does not accept an assertion issued to a different authorized client', async () => {
    const { request, store } = createHttp({ verifyAssertion: async () => ({ sub: 'operator', iat: Math.floor(row.created_at.getTime() / 1000),
      aud: 'terminal', azp: 'foreign-client', nonce: enrollmentNonce(intent, uid, new X509Certificate(certificate).fingerprint256) }) })
    await expect(request('POST', '/terminal', { intent, certificate, clusterUid: uid, assertion: 'fixture' })).rejects.toMatchObject({ status: 403 })
    expect(store.bind).not.toHaveBeenCalled()
  })

  it('denies a foreign session and never returns application credentials', async () => {
    const { request, store, send } = createHttp({ authorize: async () => ({ decision: { allowed: true }, context: { ...context, scope: { ...scope, tenantIds: ['foreign'] } } }) })
    await expect(request('POST', '', { routeId: 'target' })).rejects.toMatchObject({ status: 403 })
    expect(store.begin).not.toHaveBeenCalled()
    await request('GET', '', {})
    expect(send).toHaveBeenCalledWith(200, { routes: [] })
  })

  it('only revokes the promoted hosting connection after the primary endpoint has moved', async () => {
    const active = createHttp({ primaryEndpoint: endpoint.href })
    await expect(active.request('DELETE', '', { routeId: route.id })).rejects.toMatchObject({ status: 409 })
    expect(active.store.revoke).not.toHaveBeenCalled()
    const standby = createHttp()
    await standby.request('DELETE', '', { routeId: route.id })
    expect(standby.store.revoke).toHaveBeenCalledOnce()
  })

  it('exposes and revokes only scoped connections outside authoritative lifecycle management', async () => {
    const { request, send, store } = createHttp({
      readCatalogue: async () => ({ clusters: [{ name: 'target', role: 'Management plane' }] }),
    })
    await expect(request('DELETE', '', { routeId: 'target', intent })).rejects.toMatchObject({ status: 409 })
    expect(store.revoke).not.toHaveBeenCalled()
    const revoke = vi.fn(async () => true)
    const listed = createHttp({ store: { eligible: async () => [row, { ...row, tenant_id: 'foreign' }], revoke } })
    await listed.request('GET', '/connections', undefined)
    expect(listed.send).toHaveBeenCalledWith(200, { connections: [{ clusterId: 'cluster-target', intent, routeId: 'target' }] })
    await listed.request('DELETE', '', { routeId: 'target', intent })
    expect(revoke).toHaveBeenCalledWith({ routeId: 'target', environmentId: 'lab', tenantId: 'team', subjectId: 'operator', intent }, false)
    expect(send).not.toHaveBeenCalled()
  })

  it('lists the public install facts and actionable connection states for Outbound onboarding', async () => {
    const now = Date.now()
    const settings = { terminal: { clientId: 'terminal' }, routes: new Map(),
      chart: { archive: 'https://charts.example.test/openkubes-observer-0.5.0.tgz', sha256: 'a'.repeat(64), image: `registry.example.test/observer@sha256:${'b'.repeat(64)}` },
      outbound: { environmentId: 'lab', tenantId: 'team', namespace: 'openkubes-observer', url: new URL('https://receiver.example.test/api/cluster-connection/v0alpha1/observations') } }
    const outboundStatus = vi.fn(async () => [
      { route_id: 'current', expires_at: new Date(now + 60_000), activated_at: new Date(now - 60_000), outbound_observed_at: new Date(now - 1_000) },
      { route_id: 'waiting', expires_at: new Date(now + 60_000), activated_at: null, bound: false },
    ])
    const listed = createHttp({ settings, store: { outboundStatus } })
    await listed.request('GET', '', undefined)
    expect(listed.send).toHaveBeenCalledWith(200, { routes: [], outbound: {
      environmentId: 'lab', receiverUrl: 'https://receiver.example.test/api/cluster-connection/v0alpha1/observations', namespace: 'openkubes-observer',
      producer: { version: '0.5.0', image: `registry.example.test/observer@sha256:${'b'.repeat(64)}` },
      connections: [expect.objectContaining({ clusterName: 'current', state: 'Current' }), expect.objectContaining({ clusterName: 'waiting', state: 'WaitingForInstallation' })],
    } })
    const unversioned = createHttp({ settings: { ...settings, chart: { ...settings.chart, archive: 'https://charts.example.test/producer.tgz' } }, store: { outboundStatus } })
    await unversioned.request('GET', '', undefined)
    expect(unversioned.send.mock.calls[0][1].outbound.producer).not.toHaveProperty('version')
  })

  it('passes a scoped Pull route to Outbound enrollment and preserves its public alias and pinned UID', async () => {
    const pull = { ...route, id: 'legacy-route', expectedClusterUid: uid }
    const settings = { terminal: { clientId: 'terminal' }, chart: {}, routes: new Map([[pull.id, pull]]),
      outbound: { environmentId: 'lab', tenantId: 'team', namespace: 'observations', url: new URL('https://receiver.example.test') } }
    const migrated = { ...row, route_id: pull.id, outbound_cluster_name: pull.clusterName, connection_method: 'Outbound' }
    const ownership = { environmentId: 'lab', tenantId: 'team' }
    const cluster = { id: 'cluster-target', name: 'target', role: 'Workload cluster', ownership }
    const beginOutbound = vi.fn(async () => migrated)
    const configured = createHttp({ settings, primaryClusterUid: intent, store: { beginOutbound, pending: async () => migrated },
      readCatalogue: async () => ({ clusters: [cluster] }) })
    const input = { method: 'Outbound', clusterName: pull.clusterName, environmentId: 'lab' }
    await configured.request('POST', '', input)
    expect(beginOutbound).toHaveBeenCalledWith(expect.objectContaining({ routeId: pull.clusterName, pullRoute: pull, primaryClusterUid: intent }))
    await configured.request('POST', '/terminal', { intent })
    expect(configured.send).toHaveBeenLastCalledWith(200, expect.objectContaining({ expectedClusterUid: uid, clusterName: pull.clusterName }))
    const rejected = createHttp({ settings, primaryClusterUid: uid, store: { beginOutbound },
      readCatalogue: async () => ({ clusters: [cluster] }) })
    await expect(rejected.request('POST', '', input)).rejects.toMatchObject({ status: 403 })
    const foreign = createHttp({ settings, store: { beginOutbound },
      readCatalogue: async () => ({ clusters: [{ ...cluster, ownership: { ...ownership, tenantId: 'foreign' } }] }) })
    await expect(foreign.request('POST', '', input)).rejects.toMatchObject({ status: 403 })
    expect(beginOutbound).toHaveBeenCalledOnce()
  })

  it('issues a short terminal grant through the same scoped operator session and CSRF boundary', async () => {
    const issueTerminalGrant = vi.fn(async () => true)
    const challenge = createHash('sha256').update('ephemeral-verifier').digest('base64url')
    const peer = new X509Certificate(certificate).fingerprint256
    const input = { intent, clusterUid: uid, peer, challenge }
    const environment = { environmentId: 'lab', tenantId: 'team', namespace: 'observations', url: endpoint }
    const settings = { terminal: { clientId: 'terminal' }, chart: {}, routes: new Map(), outbound: environment }
    const grant = createHttp({ settings, primaryClusterUid: intent, store: { issueTerminalGrant } })
    await expect(grant.request('POST', '/terminal-grant', { ...input, clusterUid: intent })).rejects.toMatchObject({ status: 403 })
    await expect(grant.request('POST', '/terminal-grant', input, 'https://other.invalid')).rejects.toMatchObject({ status: 403 })
    await expect(grant.request('POST', '/terminal-grant', input, origin, 'wrong-csrf')).rejects.toMatchObject({ status: 403 })
    await grant.request('POST', '/terminal-grant', input)
    const [{ code }] = grant.send.mock.calls.at(-1)!.slice(1)
    expect(code).toMatch(/^[a-zA-Z0-9_-]{43}$/)
    expect(issueTerminalGrant).toHaveBeenCalledExactlyOnceWith({
      intent, subjectId: 'operator', method: 'OIDC', revision: 'rev-1', environmentId: 'lab', tenantId: 'team', sessionId: context.sessionId,
      clusterUid: uid, peer, challenge, digest: createHash('sha256').update(code).digest('base64url'),
    })
    expect(issueTerminalGrant.mock.calls[0][0]).not.toHaveProperty('code')
  })

  it('allows only enrollment writes in an explicitly opted-in live installation', () => {
    const env = { OK_CONSOLE_DEPLOYMENT_POLICY: 'observed-read-only', OK_CONSOLE_OBSERVED_STATE_MODE: 'openkubes',
      OK_CONSOLE_OBSERVED_STATE_URL: endpoint.href, OK_CONSOLE_SESSION_STORE_MODE: 'postgres',
      OK_CONSOLE_OBSERVED_STATE_CA_FILE: '/ca', OK_CONSOLE_OBSERVED_STATE_CLIENT_CERT_FILE: '/cert', OK_CONSOLE_OBSERVED_STATE_CLIENT_KEY_FILE: '/key' }
    expect(deploymentPolicyAllows(resolveDeploymentPolicy(env), 'POST', '/api/console/v0/enrollment')).toBe(false)
    const policy = resolveDeploymentPolicy({ ...env, OK_CONSOLE_ENROLLMENT_FILE: '/settings' })
    expect(deploymentPolicyAllows(policy, 'POST', '/api/console/v0/enrollment')).toBe(true)
    expect(deploymentPolicyAllows(policy, 'POST', '/api/console/v0/enrollment/terminal')).toBe(true)
    expect(deploymentPolicyAllows(policy, 'POST', '/api/console/v0/clusters')).toBe(false)
    expect(deploymentPolicyAllows(policy, 'POST', '/api/console/v0/operations/create-cluster/dry-run')).toBe(false)
    const mixed = resolveDeploymentPolicy({ ...env, OK_CONSOLE_DEPLOYMENT_POLICY: undefined,
      OK_CONSOLE_ENROLLMENT_FILE: '/settings', OK_CONSOLE_DRY_RUN_URL: 'https://runner.invalid/dry-run' })
    expect(mixed).toMatchObject({ name: 'default', enrollment: true, clusterLifecycle: true })
    expect(deploymentPolicyAllows(mixed, 'POST', '/api/console/v0/operations/create-cluster/dry-run')).toBe(true)
  })

  it('requests cluster identity opt-in and rejects a different UID before presenting anything', async () => {
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({ data: { clusterIdentity: {
      schema: 'openkubes.cluster-identity/v1', kubeSystemUid: intent,
    } } }), { headers: { 'Content-Type': 'application/json; profile="observed.openkubes.io/v0alpha2"' } }))
    const adapter = new OpenKubesObservedStateAdapter({ url: endpoint, expectedClusterUid: uid, fetchImpl })
    await expect(adapter.readSnapshot()).rejects.toThrow('cluster identity does not match')
    expect(fetchImpl).toHaveBeenCalledWith(endpoint, expect.objectContaining({ headers: expect.objectContaining({ 'X-OpenKubes-Cluster-Identity': 'v1' }) }))
  })

  it('keeps an activated target Unknown on timeout while preserving the original primary', async () => {
    const primaryCluster = { id: 'cluster-primary', readiness: 'Ready' }
    const primary = { clusters: [primaryCluster], evidence: [], sourceHealth: { freshness: 'Current' } }
    const createSource = vi.fn(() => ({ readSnapshot: async () => { throw new Error('test timeout') } }))
    const pending = { ...row, activated_at: null }
    const store = { eligible: vi.fn().mockResolvedValueOnce([pending]).mockResolvedValueOnce([row]).mockResolvedValueOnce([]), activate: vi.fn() }
    const project = createEnrollmentProjection({ store, routes: new Map([[route.id, route]]), createSource })
    await expect(project({ primary, scope, resource: '/clusters' })).resolves.toEqual(primary)
    const result = await project({ primary, scope, resource: '/clusters' })
    expect(result.clusters[0]).toBe(primaryCluster)
    expect(result.clusters[1]).toMatchObject({ id: 'cluster-target', readiness: 'Unknown' })
    expect(result.sourceHealth.freshness).toBe('Current')
    await expect(project({ primary, scope, resource: '/clusters' })).resolves.toEqual(primary)
    expect(createSource).toHaveBeenCalledTimes(2)
    expect(store.activate).not.toHaveBeenCalled()
  })

  it.each([true, false])('keeps a pinned Evidence address with Pull activation enabled %s', async (activatePull) => {
    const migrated = { ...route, expectedClusterUid: uid, stableEvidenceId: 'ev-original-address' }
    const ownership = { environmentId: 'lab', tenantId: 'team' }
    const primary = { environment: { id: 'lab' }, clusters: [], evidence: [], sourceHealth: { freshness: 'Current' } }
    const observation = {
      ...primary,
      clusters: [{ id: 'cluster-target', name: 'target', role: 'Workload cluster', profile: 'Kubernetes observation',
        evidenceId: 'ev-target-hosting-state', readiness: 'Ready', ownership }],
      evidence: [{ id: 'ev-target-hosting-state', clusterId: 'cluster-target', freshness: 'Current', ownership }],
    }
    const store = { eligible: vi.fn().mockResolvedValueOnce([row]), activate: vi.fn().mockResolvedValue(true) }
    const createSource = vi.fn(() => ({ readSnapshot: async () => observation }))
    const project = createEnrollmentProjection({ store, routes: new Map([[route.id, migrated]]),
      createSource, activatePull })
    const result = await project({ primary, scope, resource: '/evidence/ev-original-address' })
    expect(result.clusters).toMatchObject([{ id: 'cluster-target', evidenceId: 'ev-original-address' }])
    expect(result.evidence).toMatchObject([{ id: 'ev-original-address', freshness: 'Current' }])
    expect(store.activate).toHaveBeenCalledTimes(activatePull ? 1 : 0)
    if (!activatePull) {
      store.eligible.mockResolvedValueOnce([{ ...row, activated_at: null }])
      await expect(project({ primary, scope, resource: '/clusters' })).resolves.toBe(primary)
      expect(createSource).toHaveBeenCalledOnce()
      expect(store.activate).not.toHaveBeenCalled()
    }
  })

  it('projects the verified Outbound source at the original Pull Evidence address after the catalogue placeholder is removed', async () => {
    const pull = { ...route, id: 'legacy-route', expectedClusterUid: uid, stableEvidenceId: 'ev-original-address' }
    const ownership = { environmentId: 'lab', tenantId: 'team' }
    const primary = { environment: { id: 'lab' }, clusters: [], placements: [], evidence: [], sourceHealth: { freshness: 'Current' } }
    const migrated = { ...row, route_id: pull.id, outbound_cluster_name: pull.clusterName, connection_method: 'Outbound',
      outbound_snapshot: {
        ...primary, observedAt: new Date().toISOString(),
        clusters: [{ id: 'cluster-target', name: 'target', role: 'Workload cluster', profile: 'Kubernetes observation',
          evidenceId: 'ev-target-hosting-state', readiness: 'Ready', ownership }],
        evidence: [{ id: 'ev-target-hosting-state', clusterId: 'cluster-target', observedAt: new Date().toISOString(), freshness: 'Current', ownership }],
      } }
    const store = { eligible: async () => [migrated], revokedPullRoutes: async () => [migrated] }
    const project = createEnrollmentProjection({ store, routes: new Map([[pull.id, pull]]),
      outbound: { url: new URL('https://receiver.example.test'), namespace: 'observations' } })
    const result = await project({ primary, scope, resource: '/evidence/ev-original-address' })
    expect(result.clusters).toMatchObject([{ id: 'cluster-target', evidenceId: 'ev-original-address' }])
    expect(result.evidence).toMatchObject([{ id: 'ev-original-address', freshness: 'Current' }])
  })

  it('keeps the lifecycle authority and immutable receipt while exposing the independent Kubernetes observation', async () => {
    const ownership = { environmentId: 'lab', tenantId: 'team' }
    const managed = { id: 'cluster-target', name: 'target', role: 'Workload cluster', profile: 'Managed',
      evidenceId: 'ev-lifecycle-receipt', readiness: 'Pending', compatibility: 'Supported', ownership }
    const receipt = { id: managed.evidenceId, clusterId: managed.id, type: 'Transition', classification: 'Immutable' }
    const managedRoute = { ...route, expectedClusterUid: uid, stableEvidenceId: receipt.id }
    const primary = { environment: { id: 'lab' }, clusters: [managed], evidence: [receipt], sourceHealth: { freshness: 'Current' } }
    const observation = {
      ...primary,
      clusters: [{ ...managed, profile: 'Kubernetes observation', evidenceId: 'ev-target-hosting-state', readiness: 'Ready' }],
      evidence: [{ id: 'ev-target-hosting-state', clusterId: managed.id, freshness: 'Current', ownership }],
    }
    const store = { eligible: async () => [row], activate: async () => true }
    const project = createEnrollmentProjection({ store, routes: new Map([[route.id, managedRoute]]),
      createSource: () => ({ readSnapshot: async () => observation }) })
    const result = await project({ primary, scope, resource: '/clusters' })
    expect(result.clusters).toEqual([managed])
    expect(result.evidence).toMatchObject([receipt, { id: 'ev-target-hosting-state', freshness: 'Current' }])
  })

  it('updates the pinned management observation without changing the catalogue or lifecycle', async () => {
    const ownership = { environmentId: 'lab', tenantId: 'team' }
    const managed = { id: 'cluster-target', name: 'target', role: 'Management plane', profile: 'Management plane',
      evidenceId: 'ev-management-external-observation', readiness: 'Unknown', compatibility: 'Read only', ownership,
      lifecycle: [{ label: 'Management capabilities', state: 'Unknown' }] }
    const fallback = { id: managed.evidenceId, clusterId: managed.id, type: 'Observation', classification: 'Current',
      freshness: 'Stale', ownership }
    const primary = { environment: { id: 'lab' }, clusters: [managed], evidence: [fallback], sourceHealth: { freshness: 'Current' } }
    const managedRoute = { ...route, expectedClusterUid: uid, stableEvidenceId: fallback.id }
    const freshEvidence = { ...fallback, id: 'ev-target-hosting-state', freshness: 'Current' }
    const inventory = { clusterId: managed.id, status: 'observed' }
    const observation = {
      ...primary,
      clusters: [{ ...managed, role: 'Workload cluster', profile: 'Kubernetes observation', evidenceId: freshEvidence.id, readiness: 'Ready' }],
      evidence: [freshEvidence],
      workloadInventory: inventory,
    }
    const store = { eligible: async () => [row], activate: async () => true }
    const project = createEnrollmentProjection({ store, routes: new Map([[route.id, managedRoute]]),
      createSource: () => ({ readSnapshot: async () => observation }) })

    for (const resource of ['/clusters', `/clusters/${managed.id}`, `/evidence/${fallback.id}`]) {
      const result = await project({ primary, scope, resource })
      expect(result.clusters).toEqual([managed])
      expect(result.evidence).toEqual([{ ...freshEvidence, id: fallback.id }])
    }
    const result = await project({ primary, scope, resource: '/overview', inventoryClusterId: managed.id })
    expect(result.workloadInventory).toEqual(inventory)
  })

  const vmSchema = 'openkubes.virtual-machine-inventory/v1'
  const vmRow = { name: 'vm-a', namespace: 'vms', management: 'CAPK', status: 'Running', conditions: [], vcpu: 2, memory: '2Gi',
    operatingSystem: null, storage: [], ipAddresses: [] }
  const observedVMs = (observedAt = new Date().toISOString()) =>
    ({ schema: vmSchema, clusterId: 'cluster-target', status: 'observed', observedAt, virtualMachines: [vmRow] })
  const ownership = { environmentId: 'lab', tenantId: 'team' }
  const targetObservation = (extra = {}) => ({
    environment: { id: 'lab' }, observedAt: new Date().toISOString(), sourceRevision: 'r1', sourceHealth: { freshness: 'Current' },
    clusters: [{ id: 'cluster-target', name: 'target', role: 'Workload cluster', profile: 'Kubernetes observation',
      evidenceId: 'ev-target-hosting-state', readiness: 'Ready', ownership, lifecycle: [] }],
    evidence: [{ id: 'ev-target-hosting-state', clusterId: 'cluster-target', observedAt: new Date().toISOString(), freshness: 'Current', ownership }],
    ...extra,
  })
  const vmPrimary = () => ({ environment: { id: 'lab' }, clusters: [], placements: [], evidence: [], sourceHealth: { freshness: 'Current' },
    virtualMachineInventory: { schema: vmSchema, clusterId: 'cluster-primary', status: 'observed', observedAt: new Date().toISOString(), virtualMachines: [] } })

  it('requests and returns a Pull cluster VM inventory only for the selected cluster', async () => {
    const inventory = observedVMs()
    const readSnapshot = vi.fn(async () => targetObservation({ virtualMachineInventory: inventory }))
    const project = createEnrollmentProjection({ store: { eligible: async () => [row], activate: async () => true },
      routes: new Map([[route.id, route]]), createSource: () => ({ readSnapshot }) })
    const result = await project({ primary: vmPrimary(), scope, resource: '/overview', vmClusterId: 'cluster-target' })
    expect(result.virtualMachineInventory).toEqual(inventory)
    expect(readSnapshot).toHaveBeenCalledWith({ includeWorkloadInventory: false, includeVMInventory: true })
    // A different selected cluster is not read and keeps the primary snapshot untouched.
    readSnapshot.mockClear()
    const other = await project({ primary: vmPrimary(), scope, resource: '/overview', vmClusterId: 'cluster-other' })
    expect(other.virtualMachineInventory.clusterId).toBe('cluster-primary')
    expect(readSnapshot).not.toHaveBeenCalled()
    // The plain overview never requests VM inventory from enrolled sources.
    await project({ primary: vmPrimary(), scope, resource: '/overview' })
    expect(readSnapshot).toHaveBeenCalledWith({ includeWorkloadInventory: false })
  })

  it('never introduces a Pull VM inventory for a stale or unreachable cluster that has not reported one', async () => {
    let observation: unknown = targetObservation()
    const project = createEnrollmentProjection({ store: { eligible: async () => [row], activate: async () => true },
      routes: new Map([[route.id, route]]), createSource: () => ({ readSnapshot: async () => {
        if (!observation) throw new Error('source unavailable')
        return observation
      } }) })
    const select = () => project({ primary: vmPrimary(), scope, resource: '/overview', vmClusterId: 'cluster-target' })
    expect((await select()).virtualMachineInventory).toBeUndefined()
    observation = targetObservation({ sourceHealth: { freshness: 'Stale' } })
    expect((await select()).virtualMachineInventory).toBeUndefined()
    observation = undefined
    expect((await select()).virtualMachineInventory).toBeUndefined()
    // A Producer-reported failure stays unavailable.
    const unavailable = { schema: vmSchema, clusterId: 'cluster-target', status: 'unavailable' }
    observation = targetObservation({ virtualMachineInventory: unavailable })
    expect((await select()).virtualMachineInventory).toEqual(unavailable)
  })

  it('keeps the last observed Pull VM rows visible as stale while the source is stale or unreachable', async () => {
    const inventory = observedVMs()
    let observation: unknown = targetObservation({ virtualMachineInventory: inventory })
    const createSource = () => ({ readSnapshot: async () => {
      if (!observation) throw new Error('source unavailable')
      return observation
    } })
    const project = createEnrollmentProjection({ store: { eligible: async () => [row], activate: async () => true },
      routes: new Map([[route.id, route]]), createSource })
    const select = () => project({ primary: vmPrimary(), scope, resource: '/overview', vmClusterId: 'cluster-target' })
      .then(result => result.virtualMachineInventory)
    expect(await select()).toEqual(inventory)
    observation = undefined
    expect(await select()).toEqual({ ...inventory, stale: true })
    observation = targetObservation({ sourceHealth: { freshness: 'Stale' } })
    expect(await select()).toEqual({ ...inventory, stale: true })
    // The Producer now reports no inventory (not configured or KubeVirt removed): hidden, and forgotten.
    observation = targetObservation()
    expect(await select()).toBeUndefined()
    observation = undefined
    expect(await select()).toBeUndefined()
    // A different enrollment of the same cluster never receives the remembered rows.
    observation = targetObservation({ virtualMachineInventory: inventory })
    await select()
    observation = undefined
    const reEnrolled = createEnrollmentProjection({ store: { eligible: async () => [{ ...row, intent_id: uid }], activate: async () => true },
      routes: new Map([[route.id, route]]), createSource })
    expect((await reEnrolled({ primary: vmPrimary(), scope, resource: '/overview', vmClusterId: 'cluster-target' })).virtualMachineInventory)
      .toBeUndefined()
  })

  it('replays the persisted Outbound VM inventory with the same freshness handling', async () => {
    const stored = targetObservation({ virtualMachineInventory: observedVMs() })
    const pushed = { ...row, connection_method: 'Outbound', outbound_cluster_name: 'target', outbound_snapshot: stored }
    expect((await outboundSource(pushed).readSnapshot()).virtualMachineInventory).toEqual(stored.virtualMachineInventory)
    const aged = { ...stored, virtualMachineInventory: observedVMs(new Date(Date.now() - 10 * 60_000).toISOString()) }
    expect((await outboundSource({ ...pushed, outbound_snapshot: aged }).readSnapshot()).virtualMachineInventory)
      .toEqual({ ...aged.virtualMachineInventory, stale: true })
    expect((await outboundSource(pushed, Date.now() + 10 * 60_000).readSnapshot()).virtualMachineInventory)
      .toEqual({ ...stored.virtualMachineInventory, stale: true })
    const failed = { schema: vmSchema, clusterId: 'cluster-target', status: 'unavailable' }
    expect((await outboundSource({ ...pushed, outbound_snapshot: { ...stored, virtualMachineInventory: failed } }, Date.now() + 10 * 60_000)
      .readSnapshot()).virtualMachineInventory).toEqual(failed)
    const absent = { ...pushed, outbound_snapshot: targetObservation() }
    expect((await outboundSource(absent).readSnapshot()).virtualMachineInventory).toBeUndefined()

    const project = createEnrollmentProjection({ store: { eligible: async () => [pushed] }, routes: new Map(),
      outbound: { url: new URL('https://receiver.example.test'), namespace: 'observations' } })
    const result = await project({ primary: vmPrimary(), scope, resource: '/overview', vmClusterId: 'cluster-target' })
    expect(result.virtualMachineInventory).toEqual(stored.virtualMachineInventory)
    const stale = createEnrollmentProjection({ store: { eligible: async () => [{ ...pushed, outbound_snapshot: {
      ...stored, observedAt: new Date(Date.now() - 10 * 60_000).toISOString() } }] }, routes: new Map(),
    outbound: { url: new URL('https://receiver.example.test'), namespace: 'observations' } })
    expect((await stale({ primary: vmPrimary(), scope, resource: '/overview', vmClusterId: 'cluster-target' })).virtualMachineInventory)
      .toEqual({ ...stored.virtualMachineInventory, stale: true })
    const neverReported = createEnrollmentProjection({ store: { eligible: async () => [{ ...pushed, outbound_snapshot: {
      ...targetObservation(), observedAt: new Date(Date.now() - 10 * 60_000).toISOString() } }] }, routes: new Map(),
    outbound: { url: new URL('https://receiver.example.test'), namespace: 'observations' } })
    expect((await neverReported({ primary: vmPrimary(), scope, resource: '/overview', vmClusterId: 'cluster-target' })).virtualMachineInventory)
      .toBeUndefined()
  })

  it('persists the pushed VM inventory alongside the workload inventory', async () => {
    const fixtures = JSON.parse(readFileSync(new URL('../openKubesObservedState.fixtures.json', import.meta.url), 'utf8'))
    const envelope = structuredClone(fixtures.snapshots['hosting-cluster'])
    const now = new Date().toISOString()
    envelope.metadata.observedAt = now
    for (const item of envelope.data.evidence) item.observedAt = now
    const host = envelope.data.clusters.find((cluster: { role: string }) => cluster.role === 'Workload cluster')
    host.profile = 'Kubernetes observation'
    envelope.data.clusterIdentity = { schema: 'openkubes.cluster-identity/v1', kubeSystemUid: uid }
    envelope.data.virtualMachineInventory = { ...observedVMs(now), clusterId: host.id, truncated: true }
    const name = host.name
    const peer = new X509Certificate(certificate)
    const receiveOutbound = vi.fn(async () => true)
    const outboundRow = { intent_id: intent, route_id: name, outbound_cluster_name: name, cluster_uid: uid,
      environment_id: envelope.data.environment.id, tenant_id: host.ownership.tenantId }
    const receive = createOutboundReceiver({ store: { outboundPeer: async () => outboundRow, receiveOutbound },
      settings: { environmentId: outboundRow.environment_id, tenantId: outboundRow.tenant_id, namespace: 'observations' } })
    const body = Buffer.from(JSON.stringify(envelope))
    const request = Object.assign((async function* () { yield body })(), {
      method: 'POST', url: OUTBOUND_OBSERVATION_PATH, headers: { 'content-type': 'application/json; profile="observed.openkubes.io/v0alpha2"' },
      socket: { encrypted: true, getPeerCertificate: () => ({ raw: peer.raw }) },
    })
    const writeHead = vi.fn(() => ({ end: () => {} }))
    await receive(request as never, { writeHead } as never)
    expect(writeHead.mock.calls[0]).toEqual([204, expect.anything()])
    const [, , snapshot] = receiveOutbound.mock.calls[0] as unknown as [string, string, { virtualMachineInventory: unknown }]
    expect(snapshot.virtualMachineInventory).toMatchObject({ clusterId: host.id, status: 'observed', truncated: true, virtualMachines: [vmRow] })
  })

  describe('default resource inventory on the Outbound receiver', () => {
    const pushed = (mutate: (envelope: Record<string, any>) => void = () => {}) => { // eslint-disable-line @typescript-eslint/no-explicit-any
      const fixtures = JSON.parse(readFileSync(new URL('../openKubesObservedState.fixtures.json', import.meta.url), 'utf8'))
      const envelope = structuredClone(fixtures.snapshots['hosting-cluster'])
      const now = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z')
      envelope.metadata.observedAt = now
      for (const item of envelope.data.evidence) item.observedAt = now
      const host = envelope.data.clusters.find((cluster: { role: string }) => cluster.role === 'Workload cluster')
      host.profile = 'Kubernetes observation'
      envelope.data.clusterIdentity = { schema: 'openkubes.cluster-identity/v1', kubeSystemUid: uid }
      envelope.data.resourceInventory = resourceInventoryFixture(host.id, now)
      mutate(envelope)
      return { envelope, host }
    }
    const deliver = async (envelope: unknown, host: { name: string, ownership: { tenantId: string } }, raw?: Buffer) => {
      const environmentId = (envelope as { data: { environment: { id: string } } }).data.environment.id
      const receiveOutbound = vi.fn(async () => true)
      const outboundRow = { intent_id: intent, route_id: host.name, outbound_cluster_name: host.name, cluster_uid: uid, environment_id: environmentId, tenant_id: host.ownership.tenantId }
      const receive = createOutboundReceiver({ store: { outboundPeer: async () => outboundRow, receiveOutbound },
        settings: { environmentId, tenantId: host.ownership.tenantId, namespace: 'observations' } })
      const body = raw ?? Buffer.from(JSON.stringify(envelope))
      const request = Object.assign((async function* () { for (let offset = 0; offset < body.length; offset += 65536) yield body.subarray(offset, offset + 65536) })(), {
        method: 'POST', url: OUTBOUND_OBSERVATION_PATH, headers: { 'content-type': 'application/json; profile="observed.openkubes.io/v0alpha2"' },
        socket: { encrypted: true, getPeerCertificate: () => ({ raw: new X509Certificate(certificate).raw }) },
      })
      const writeHead = vi.fn(() => ({ end: () => {} }))
      await receive(request as never, { writeHead } as never)
      return { status: (writeHead.mock.calls[0] as unknown[])[0], receiveOutbound }
    }

    it('accepts and persists a multi-namespace inventory with no per-Deployment scope (204)', async () => {
      const { envelope, host } = pushed()
      const { status, receiveOutbound } = await deliver(envelope, host)
      expect(status).toBe(204)
      const [, , snapshot] = receiveOutbound.mock.calls[0] as unknown as [string, string, { resourceInventory: ReturnType<typeof resourceInventoryFixture> }]
      expect(snapshot.resourceInventory).toEqual(envelope.data.resourceInventory)
      expect(new Set(snapshot.resourceInventory.kinds.deployments.items.map(item => item.namespace))).toEqual(new Set(['demo', 'shop']))
      // Replayed while current; reported unavailable once the push ages out.
      const row = { outbound_snapshot: snapshot }
      expect((await outboundSource(row).readSnapshot()).resourceInventory).toEqual(envelope.data.resourceInventory)
      expect((await outboundSource(row, Date.now() + 10 * 60_000).readSnapshot()).resourceInventory)
        .toEqual({ schema: 'openkubes.resource-inventory/v1', clusterId: host.id, status: 'unavailable' })
    })

    it('still accepts a workload inventory of any namespace from the released Producer', async () => {
      const { envelope, host } = pushed(value => {
        delete value.data.resourceInventory
        value.data.workloadInventory = { schema: 'openkubes.workload-inventory/v1', clusterId: value.data.clusters.find((item: { role: string }) => item.role === 'Workload cluster').id,
          status: 'observed', observedAt: value.metadata.observedAt, deployments: [{ name: 'web', uid: 'web-uid', resourceVersion: '1', namespace: 'demo',
            readiness: 'Ready', desiredReplicas: 1, availableReplicas: 1, replicaSets: [], pods: [], events: null }] }
      })
      const { status, receiveOutbound } = await deliver(envelope, host)
      expect(status).toBe(204)
      expect((receiveOutbound.mock.calls[0] as unknown as [string, string, { workloadInventory: { deployments: unknown[] } }])[2].workloadInventory.deployments).toHaveLength(1)
    })

    it('rejects an inventory that does not survive the closed normalizer (422) and an oversize body (413)', async () => {
      for (const mutate of [
        (value: Record<string, any>) => { value.data.resourceInventory.kinds.pods.items[0].labels = Object.fromEntries(Array.from({ length: 17 }, (_, index) => [`k${index}`, 'v'])) }, // eslint-disable-line @typescript-eslint/no-explicit-any
        (value: Record<string, any>) => { value.data.resourceInventory.clusterId = 'cluster-elsewhere' }, // eslint-disable-line @typescript-eslint/no-explicit-any
        (value: Record<string, any>) => { value.data.resourceInventory.kinds.pods.items[0].labels = { leak: 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.abc' } }, // eslint-disable-line @typescript-eslint/no-explicit-any
      ]) {
        const { envelope, host } = pushed(mutate)
        const { status, receiveOutbound } = await deliver(envelope, host)
        expect(status).toBe(422)
        expect(receiveOutbound).not.toHaveBeenCalled()
      }
      expect(MAX_SNAPSHOT_BYTES).toBe(4 * 1024 * 1024)
      const { envelope, host } = pushed()
      const { status, receiveOutbound } = await deliver(envelope, host, Buffer.alloc(MAX_SNAPSHOT_BYTES + 1, 32))
      expect(status).toBe(413)
      expect(receiveOutbound).not.toHaveBeenCalled()
    })

    it('accepts a body just under the 4 MiB cap', async () => {
      const { envelope, host } = pushed()
      const json = JSON.stringify(envelope)
      const { status } = await deliver(envelope, host, Buffer.concat([Buffer.from(json), Buffer.alloc(MAX_SNAPSHOT_BYTES - Buffer.byteLength(json), 32)]))
      expect(status).toBe(204)
    })

    it('sends Outbound installs no per-namespace or per-Deployment scope', () => {
      expect(outboundRoute({ namespace: 'observations', url: new URL(`https://receiver.example.test${OUTBOUND_OBSERVATION_PATH}`) }, { ...row, route_id: 'pushed' }).scopes).toEqual({})
    })
  })

  it('validates explicit VM inventory namespaces and passes them to the Producer installation plan', async () => {
    expect(vmInventorySettings(undefined)).toBeUndefined()
    const sixteen = Array.from({ length: 16 }, (_, index) => `vms-${index}`)
    expect(vmInventorySettings({ namespaces: sixteen })).toEqual({ namespaces: sixteen })
    for (const invalid of [{}, { namespaces: [] }, { namespaces: [...sixteen, 'vms-16'] }, { namespaces: ['a', 'a'] },
      { namespaces: ['Not_A_Label'] }, { namespaces: ['a'], extra: true }, ['a'], null]) {
      expect(() => vmInventorySettings(invalid), JSON.stringify(invalid)).toThrow('VM inventory')
    }
    const pem = join(root, 'cert.pem')
    const document = (routeExtra: object, outboundExtra?: object) => {
      const file = join(root, 'settings.json')
      writeFileSync(file, JSON.stringify({
        chart: { archive: 'https://charts.example.test/producer.tgz', sha256: 'a'.repeat(64), image: `registry.example.test/observer@sha256:${'b'.repeat(64)}` },
        routes: [{ id: 'target', clusterName: 'target', namespace: 'observations', endpoint: endpoint.href, clientIdentity: 'spiffe://lab/console',
          clientCaFile: pem, clientCertificateFile: pem, clientKeyFile: pem, ingressPeers: [], ...routeExtra }],
        ...(outboundExtra ? { outbound: { url: `https://receiver.example.test${OUTBOUND_OBSERVATION_PATH}`, namespace: 'observations',
          listenPort: 9443, ...outboundExtra } } : {}),
      }))
      return enrollmentSettings(file, { environmentId: 'lab', tenantId: 'team', readOnly: true })
    }
    const settings = await document({ vmInventory: { namespaces: ['vms'] } }, { vmInventory: { pushed: { namespaces: ['tenant-vms'] } } })
    expect(settings.routes.get('target').vmInventory).toEqual({ namespaces: ['vms'] })
    expect((await document({})).routes.get('target')).not.toHaveProperty('vmInventory')
    await expect(document({ vmInventory: { namespaces: [] } })).rejects.toThrow('VM inventory')
    await expect(document({}, { vmInventory: { 'Not_A_Label': { namespaces: ['vms'] } } })).rejects.toThrow('VM inventory')
    expect(outboundRoute(settings.outbound, { ...row, route_id: 'pushed', outbound_cluster_name: null }).vmInventory).toEqual({ namespaces: ['tenant-vms'] })
    expect(outboundRoute(settings.outbound, { ...row, route_id: 'other' })).not.toHaveProperty('vmInventory')

    const configured = createHttp({ settings: { ...settings, issuer: 'https://identity.example.test', terminal: { clientId: 'terminal' }, chart: {} } })
    await configured.request('POST', '/terminal', { intent })
    expect(configured.send).toHaveBeenLastCalledWith(200, expect.objectContaining({ vmInventory: { namespaces: ['vms'] } }))
    const plain = createHttp()
    await plain.request('POST', '/terminal', { intent })
    expect(plain.send.mock.calls.at(-1)![1]).not.toHaveProperty('vmInventory')
  })
})
