// @vitest-environment node

import { generateKeyPairSync } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import { request as transport } from 'node:https'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough, Writable } from 'node:stream'
import { jwtVerify } from 'jose'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { prototypeAuthorizer } from '../app.mjs'
import { authorizeSecurityContext } from '../security/authorization.mjs'
import { InMemorySessionStore } from '../security/session.mjs'
import { createConsoleServer } from '../server.mjs'

vi.mock('node:https', async (importOriginal) => ({
  ...await importOriginal<typeof import('node:https')>(), request: vi.fn(),
}))

const origin = 'https://console.example.test'
const facade = 'https://facade.okai-diagnostics-eval.svc.cluster.local:8080'
const path = '/api/console/v0/investigations'
const sharedScenario = 'wp01-healthy'
const mgmtScenario = 'ok-mgmt-synthetic-deployment'
const scope = { environmentId: 'approved-env', tenantIds: ['approved-tenant'] }
const servers: Server[] = []
const directories: string[] = []

afterEach(async () => {
  for (const server of servers.splice(0)) {
    server.closeAllConnections()
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
  for (const dir of directories.splice(0)) await rm(dir, { recursive: true, force: true })
  vi.resetAllMocks()
})

async function setup({ enabled = true, authorizer = true, isolatedKind = false, okMgmtSyntheticEvaluation }: {
  enabled?: boolean; authorizer?: boolean; isolatedKind?: boolean; okMgmtSyntheticEvaluation?: unknown
} = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'okai-live-composition-'))
  directories.push(dir)
  const key = generateKeyPairSync('rsa', { modulusLength: 2048 })
  const privateKeyFile = join(dir, 'signing.pem')
  const caFile = join(dir, 'ca.pem')
  const config = join(dir, 'config.json')
  const identity = { providerId: 'approved-provider', subjectId: 'pilot', deploymentEpoch: 'approved-epoch' }
  await writeFile(privateKeyFile, key.privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o440 })
  await writeFile(caFile, 'offline-test-ca')
  await writeFile(config, JSON.stringify({ ...identity, privateKeyFile, caFile, facadeOrigin: facade,
    okMgmtSyntheticEvaluation }))
  const store = new InMemorySessionStore()
  const issue = (subjectId = identity.subjectId) => {
    const session = store.create({
      subject: { id: subjectId, providerId: identity.providerId, subjectId, method: 'OIDC',
        displayName: 'Synthetic pilot', assurance: [] },
      permissions: ['evidence.read', 'clusters.read'], scope,
    })
    return { cookie: session.cookie.split(';')[0], 'x-csrf-token': session.csrfToken, origin }
  }
  const authorize = vi.fn(async ({ request }: { request: { headers: { cookie?: string } } }) => {
    const context = store.resolve(request.headers.cookie, { touch: false })
    if (!context) return { decision: { allowed: false } }
    return {
      context: { ...context, deploymentEpoch: identity.deploymentEpoch },
      decision: authorizeSecurityContext(context, { permission: 'evidence.read', ...scope, tenantId: scope.tenantIds[0] }),
    }
  })
  const close = vi.fn()
  const compose = () => createConsoleServer({
    env: { NODE_ENV: 'production', OK_CONSOLE_PROFILE: 'ok-kubernetes-dev', OK_CONSOLE_ORIGIN: origin,
      OK_CONSOLE_OBSERVED_STATE_MODE: 'openkubes', OK_CONSOLE_SESSION_STORE_MODE: 'postgres',
      OK_CONSOLE_OIDC_ENABLED: 'true', OK_CONSOLE_OIDC_PROVIDER_ID: identity.providerId,
      OK_CONSOLE_SESSION_EPOCH: identity.deploymentEpoch, OK_CONSOLE_DEPLOYMENT_POLICY: 'observed-read-only',
      OK_CONSOLE_LOCAL_TLS_CERT_FILE: caFile, OK_CONSOLE_LOCAL_TLS_KEY_FILE: privateKeyFile,
      OK_CONSOLE_OBSERVED_STATE_URL: 'https://state.example.test/api/console-observed-state/v0alpha2',
      OK_CONSOLE_OBSERVED_STATE_CA_FILE: caFile, OK_CONSOLE_OBSERVED_STATE_CLIENT_CERT_FILE: caFile,
      OK_CONSOLE_OBSERVED_STATE_CLIENT_KEY_FILE: privateKeyFile,
      ...(enabled && { OK_CONSOLE_WP04B_CONFIG_FILE: config }),
      ...(isolatedKind && { OK_CONSOLE_WP06_KIND_EVALUATION: 'true' }),
    },
    serverFactory: createServer, sourceFactory: () => ({ readSnapshot: vi.fn() }),
    sessionRuntimeFactory: async () => ({ mode: 'postgres', expectedOrigin: origin, authorizer: prototypeAuthorizer,
      close, ...(authorizer && { investigationAuthorizer: authorize }) }),
  })
  if (!authorizer) return { compose, close }
  const runtime = await compose()
  servers.push(runtime.server)
  await new Promise<void>((resolve) => runtime.server.listen(0, '127.0.0.1', resolve))
  const base = `http://127.0.0.1:${(runtime.server.address() as AddressInfo).port}`
  const get = (route: string, headers = issue()) => fetch(base + route, { headers })
  const start = (headers = issue(), at = path, body: Record<string, string> = { scenarioId: sharedScenario }) =>
    fetch(base + at, { method: 'POST', headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify(body) })
  return { runtime, get, start, authorize, issue, store, key: key.publicKey }
}

const invocation = 'inv-' + 'a'.repeat(32)
const target = { cluster: 'ok-shared', namespace: 'okai-diagnostics-synthetic', workload: 'wp01-healthy' }
const healthy = () => {
  const end = Date.now()
  const iso = (value: number) => new Date(value).toISOString()
  return {
    ...target, invocation_id: invocation, generated_at: iso(end),
    effective_time_range: { start: iso(end - 3600_000), end: iso(end) },
    summary: 'The Deployment has the requested number of ready replicas.', probable_causes: [],
    evidence: [{ id: 'wp04b-deployment-status', source: 'wp04b-live-synthetic', type: 'deployment-status',
      status: 'available', collected_at: iso(end),
      uri: 'k8s://ok-shared/namespaces/okai-diagnostics-synthetic/workloads/wp01-healthy/deployment-status' }],
  }
}

function provider(status: number, reply: () => object) {
  const received = vi.fn()
  vi.mocked(transport).mockImplementation((...args) => {
    const [url, options, callback] = args as unknown as [
      string, { headers: Record<string, string>; rejectUnauthorized: boolean }, (response: PassThrough) => void,
    ]
    return new Writable({ write(chunk, _encoding, done) {
      received(url, options, JSON.parse(chunk.toString()))
      const response = Object.assign(new PassThrough(), {
        statusCode: status,
        headers: { 'content-type': 'application/json', 'x-invocation-id': invocation },
      })
      callback(response)
      response.end(JSON.stringify(reply()))
      done()
    } }) as unknown as ReturnType<typeof transport>
  })
  return received
}

describe('WP04b production Console composition', () => {
  it('starts default-off and rejects a pilot without an investigation authorizer', async () => {
    const dark = await setup({ enabled: false })
    expect(dark.runtime?.deploymentPolicy.liveWorkloadPilot).toBeUndefined()
    expect((await dark.get!(path + '/scenarios')).status).toBe(403)
    const bad = await setup({ authorizer: false })
    await expect(bad.compose!()).rejects.toThrow('validated session runtime')
    expect(bad.close).toHaveBeenCalledOnce()
  })

  it('checks exact routes, CSRF, all three authorization stages and evidence ownership', async () => {
    const app = await setup()
    const received = provider(200, healthy)
    const session = app.issue!()
    const cases = await (await app.get!(path + '/scenarios', session)).json()
    expect(app.runtime?.deploymentPolicy.liveWorkloadPilot).toBe(true)
    expect(cases.data.scenarios).toHaveLength(5)
    expect((await app.get!(path + '/scenarios', app.issue!('different-user')).then(r => r.json())).data.scenarios).toEqual([])
    expect((await app.start!(session, '/api/console/v0/%69nvestigations')).status).toBe(403)
    expect((await app.get!(path + '/%73cenarios', session)).status).toBe(403)
    expect((await app.start!({ ...session, 'x-csrf-token': 'wrong' })).status).toBe(403)
    expect(received).not.toHaveBeenCalled()
    app.authorize!.mockClear()

    const response = await app.start!(session)
    expect(response.status).toBe(201)
    expect(app.authorize).toHaveBeenCalledTimes(3)
    const [url, options, body] = received.mock.calls[0]
    expect(url).toBe(facade + '/v1/investigate_workload')
    expect(options.rejectUnauthorized).toBe(true)
    expect(body).toEqual({ ...target, time_range: 'PT1H' })
    const proof = await jwtVerify(options.headers.Authorization.slice(7), app.key!, {
      issuer: origin + '/okai/wp04b', audience: 'okai-wp04b', subject: 'console-wp04b',
    })
    expect(proof.payload.exp! - proof.payload.iat!).toBe(45)
    const { data } = await response.json()
    expect(data.analysis).toEqual({ kind: 'port-produced', liveModel: true })
    expect(data.evidence[0].integrity).toBe('facade_verified')
    const href = data.evidence[0].href
    expect((await app.get!(href, session)).status).toBe(200)
    expect((await app.get!(href, app.issue!())).status).toBe(404)
    const readback = await (await app.get!(path + '/' + data.investigationId, session)).json()
    expect(readback.data.analysis).toEqual(data.analysis)
  })

  it('rejects a result if the owning session is revoked before commit', async () => {
    const app = await setup()
    const session = app.issue!()
    provider(200, () => { app.store!.revoke(session.cookie); return healthy() })
    expect((await app.start!(session)).status).toBe(403)
    expect(app.authorize).toHaveBeenCalledTimes(3)
  })

  it('returns a separate unavailable response for a closed model data release', async () => {
    const app = await setup()
    provider(403, () => ({ invocation_id: invocation, code: 'model_release_closed' }))
    const response = await app.start!()
    expect(response.status).toBe(503)
    expect((await response.json()).error).toMatchObject({
      code: 'SOURCE_UNAVAILABLE', details: [{ reason: 'MODEL_RELEASE_CLOSED' }],
    })
  })

  it('keeps OK Mgmt off by default and rejects a non-boolean flag', async () => {
    const app = await setup()
    const received = provider(200, healthy)
    expect((await app.start!(app.issue!(), path, { scenarioId: mgmtScenario })).status).toBe(403)
    expect(received).not.toHaveBeenCalled()
    const invalid = await setup({ authorizer: false, okMgmtSyntheticEvaluation: 'true' })
    await expect(invalid.compose!()).rejects.toThrow('Invalid OK Mgmt synthetic evaluation configuration')
    const mixed = await setup({ authorizer: false, isolatedKind: true, okMgmtSyntheticEvaluation: true })
    await expect(mixed.compose!()).rejects.toThrow('Invalid OK Mgmt synthetic evaluation configuration')
  })

  it('maps one opt-in server-owned target and preserves closed-release denial on both clusters', async () => {
    const app = await setup({ okMgmtSyntheticEvaluation: true })
    const session = app.issue!()
    const received = provider(403, () => ({ invocation_id: invocation, code: 'model_release_closed' }))
    const { data } = await (await app.get!(path + '/scenarios', session)).json()
    expect(data.scenarios).toHaveLength(6)
    expect(data.scenarios.find(({ id }: { id: string }) => id === mgmtScenario)).toMatchObject({
      target: { cluster: 'ok-mgmt', namespace: target.namespace, workload: { kind: 'Deployment', name: target.workload } },
    })
    expect((await app.start!(app.issue!('different-user'), path, { scenarioId: mgmtScenario })).status).toBe(403)
    expect((await app.start!(session, path, { scenarioId: mgmtScenario, cluster: 'ok-shared' })).status).toBe(400)
    expect(received).not.toHaveBeenCalled()
    for (const id of [sharedScenario, mgmtScenario]) {
      const response = await app.start!(session, path, { scenarioId: id })
      expect(response.status).toBe(503)
      expect((await response.json()).error).toMatchObject({
        code: 'SOURCE_UNAVAILABLE', details: [{ reason: 'MODEL_RELEASE_CLOSED' }],
      })
    }
    expect(received.mock.calls.map(([, , body]) => body)).toEqual([
      { ...target, time_range: 'PT1H' },
      { ...target, cluster: 'ok-mgmt', time_range: 'PT1H' },
    ])
  })

  it('rejects crossed evidence and suppresses a valid OK Mgmt result after session revocation', async () => {
    const app = await setup({ okMgmtSyntheticEvaluation: true })
    const session = app.issue!()
    const startMgmt = () => app.start!(session, path, { scenarioId: mgmtScenario })
    provider(200, () => ({ ...healthy(), cluster: 'ok-mgmt' }))
    expect((await startMgmt()).status).toBe(503)

    const mgmt = () => {
      const report = healthy()
      return { ...report, cluster: 'ok-mgmt', evidence: report.evidence.map(ref => ({
        ...ref, uri: ref.uri.replace('k8s://ok-shared/', 'k8s://ok-mgmt/'),
      })) }
    }
    provider(200, mgmt)
    const success = await startMgmt()
    expect(success.status).toBe(201)
    const { data } = await success.json()
    expect(data.target.cluster).toBe('ok-mgmt')
    expect(data.evidence[0].integrity).toBe('facade_verified')
    expect((await app.get!(data.evidence[0].href, app.issue!())).status).toBe(404)
    expect((await app.get!(data.evidence[0].href, session)).status).toBe(200)

    app.authorize!.mockClear()
    provider(200, () => { app.store!.revoke(session.cookie); return mgmt() })
    expect((await startMgmt()).status).toBe(403)
    expect(app.authorize).toHaveBeenCalledTimes(3)
  })
})
