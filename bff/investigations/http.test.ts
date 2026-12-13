// @vitest-environment node

import dns from 'node:dns'
import http, { createServer, type Server } from 'node:http'
import https from 'node:https'
import net from 'node:net'
import tls from 'node:tls'
import type { AddressInfo } from 'node:net'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createConsoleBffHandler, prototypeAuthorizer } from '../app.mjs'
import { createConsoleServer } from '../server.mjs'
import { handleInvestigationHttp } from './http.mjs'
import { sha256Digest } from './canonical.mjs'
import { loadInvestigationPacks } from './pack.mjs'
import { createInvestigationService } from './service.mjs'
import { authorizeSecurityContext } from '../security/authorization.mjs'
import { InMemorySessionStore } from '../security/session.mjs'

const PACKS_DIR = fileURLToPath(new URL('./test-fixtures/', import.meta.url))
const API = '/api/console/v0'
const servers: Server[] = []
afterEach(async () => {
  for (const server of servers.splice(0)) await new Promise<void>((resolve) => server.close(() => resolve()))
  sessionsByBase.clear()
  vi.restoreAllMocks()
})

const listen = async (server: Server) => {
  servers.push(server)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`
}

const origin = 'https://127.0.0.1:8787'
const scope = { environmentId: 'fixture-env', tenantIds: ['same-tenant'] }
const permissions = ['evidence.read', 'clusters.read']
const newSessions = (now = () => Date.now()) => {
  const store = new InMemorySessionStore({ now: () => new Date(now()) })
  const issue = (id = 'fixture-a', method = 'OIDC', grants = permissions) => store.create({
    subject: { id, providerId: 'fixture-issuer', subjectId: id, displayName: id, method, assurance: [] },
    scope, permissions: grants,
  })
  const authorize = async ({ request, starting }: { request: { headers: { cookie?: string } }; starting: boolean }) => {
    const context = store.resolve(request.headers.cookie, { touch: false })
    if (!context) return { decision: { allowed: false } }
    const decision = authorizeSecurityContext(context, { permission: 'evidence.read', environmentId: scope.environmentId, tenantId: scope.tenantIds[0] }, () => new Date(now()))
    if (starting && !context.permissions.includes('clusters.read')) return { decision: { allowed: false } }
    return { decision, context: { ...context, deploymentEpoch: 'fixture-epoch' } }
  }
  return { store, issue, authorize }
}

const headersFor = (session: { cookie: string; csrfToken: string }) => ({
  cookie: session.cookie.split(';')[0],
  'x-csrf-token': session.csrfToken,
  origin,
})
const sessionsByBase = new Map<string, ReturnType<typeof headersFor>>()

const consoleServer = async (env: Record<string, string> = {}) => {
  const sessions = newSessions()
  const runtime = await createConsoleServer({
    env: {
      NODE_ENV: 'test', OK_CONSOLE_DEPLOYMENT_POLICY: 'fixture-read-only', OK_CONSOLE_ORIGIN: origin,
      OK_CONSOLE_OBSERVED_STATE_MODE: 'fixture', OK_CONSOLE_SESSION_STORE_MODE: 'postgres',
      OK_CONSOLE_INVESTIGATION_PACKS_DIR: PACKS_DIR, ...env,
    },
    fixtureInvestigations: true,
    serverFactory: createServer,
    sessionRuntimeFactory: async () => ({
      mode: 'postgres', expectedOrigin: origin, authorizer: prototypeAuthorizer,
      investigationAuthorizer: sessions.authorize,
    }),
  })
  const base = await listen(runtime.server)
  sessionsByBase.set(base, headersFor(sessions.issue()))
  return base
}

const get = (base: string, path: string, headers = sessionsByBase.get(base)) => fetch(`${base}${path}`, { headers })
const start = (base: string, body: unknown = { scenarioId: 'example-crashloop' }, headers: Record<string, string> = {}) =>
  fetch(`${base}${API}/investigations`, { method: 'POST', headers: { 'content-type': 'application/json', ...sessionsByBase.get(base), ...headers }, body: typeof body === 'string' ? body : JSON.stringify(body) })

describe('fixture investigation API under fixture-read-only', () => {
  it('lists scenarios, starts an investigation, returns the result and its evidence', async () => {
    const base = await consoleServer({ OK_CONSOLE_DEPLOYMENT_POLICY: 'fixture-read-only' })

    const list = await (await get(base, `${API}/investigations/scenarios`)).json()
    expect(list.kind).toBe('InvestigationScenarioList')
    expect(list.data.scenarios).toEqual([expect.objectContaining({ id: 'example-crashloop', synthetic: true, fixture: 'example-crashloop@1', packDigest: expect.stringMatching(/^sha256:/) })])
    expect(list.meta.warnings).toEqual([expect.objectContaining({ code: 'SYNTHETIC_FIXTURE' })])
    expect(list.meta).toMatchObject({ freshness: 'Unknown', observedAt: '2026-01-01T00:00:00Z' })

    const started = await start(base)
    expect(started.status).toBe(201)
    const created = await started.json()
    expect(created.kind).toBe('InvestigationResult')
    const result = created.data
    expect(result).toMatchObject({
      correlationId: created.meta.correlationId,
      scenario: { id: 'example-crashloop', synthetic: true },
      source: { kind: 'fixture', liveClusterAccess: false },
      analysis: { kind: 'recorded', liveModel: false },
      verification: { basis: 'established', assessment: 'fully_supported' },
      outcome: 'completed',
    })
    expect(result.recommendations.every((recommendation: { executionStatus: string }) => recommendation.executionStatus === 'not_executed')).toBe(true)

    // Fixture time, response time and freshness are kept apart.
    expect(created.meta).toMatchObject({ observedAt: '2026-01-01T00:00:00Z', freshness: 'Unknown' })
    expect(result.source).toMatchObject({ observedAt: '2026-01-01T00:00:00Z', freshness: 'Unknown' })
    expect(Date.parse(result.startedAt)).toBeGreaterThan(Date.parse(result.source.observedAt))

    const fetched = await (await get(base, `${API}/investigations/${result.investigationId}`)).json()
    expect(fetched.data).toEqual(result)
    expect(fetched.meta).toMatchObject({ observedAt: '2026-01-01T00:00:00Z', freshness: 'Unknown' })

    const evidenceRef = result.evidence[0]
    const evidence = await (await get(base, evidenceRef.href)).json()
    expect(evidence.kind).toBe('InvestigationEvidence')
    expect(evidence.data).toMatchObject({ id: evidenceRef.id, digest: evidenceRef.digest, integrity: 'verified', synthetic: true })
    expect(sha256Digest(evidence.data.data)).toBe(evidenceRef.digest)
    expect(evidence.meta).toMatchObject({ observedAt: evidenceRef.collectedAt, freshness: 'Unknown' })
  })

  it('offers no way to act on an eligible recommendation', async () => {
    const base = await consoleServer({ OK_CONSOLE_DEPLOYMENT_POLICY: 'fixture-read-only' })
    const { data } = await (await start(base)).json()
    const recommendation = data.recommendations.find((candidate: { eligible: boolean }) => candidate.eligible)
    expect(recommendation).toMatchObject({ eligible: true, executionStatus: 'not_executed' })
    for (const suffix of [`/recommendations/${recommendation.id}`, `/recommendations/${recommendation.id}/execute`, '/execute']) {
      const response = await fetch(`${base}${API}/investigations/${data.investigationId}${suffix}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })
      expect([403, 405], `${base} ${suffix}`).toContain(response.status)
    }
    const again = await (await get(base, `${API}/investigations/${data.investigationId}`)).json()
    expect(again.data.recommendations.every((candidate: { executionStatus: string }) => candidate.executionStatus === 'not_executed')).toBe(true)
  })

  it('starts reproducibly: different ids, same result digest', async () => {
    const base = await consoleServer({ OK_CONSOLE_DEPLOYMENT_POLICY: 'fixture-read-only' })
    const [a, b] = [await (await start(base)).json(), await (await start(base)).json()]
    expect(a.data.investigationId).not.toBe(b.data.investigationId)
    expect(a.data.reproducibility.resultDigest).toBe(b.data.reproducibility.resultDigest)
  })

  it.each([
    ['an unknown scenario', { scenarioId: 'does-not-exist' }, {}, 404],
    ['an extra field', { scenarioId: 'example-crashloop', cluster: 'prod-cluster' }, {}, 400],
    ['a kubeconfig in the body', { scenarioId: 'example-crashloop', kubeconfig: 'apiVersion: v1' }, {}, 400],
    ['a malformed scenario id', { scenarioId: '../etc/passwd' }, {}, 400],
    ['invalid JSON', '{"scenarioId":', {}, 400],
    ['a list body', ['example-crashloop'], {}, 400],
    ['a wrong content type', '{"scenarioId":"example-crashloop"}', { 'content-type': 'text/plain' }, 415],
    ['an oversized body', JSON.stringify({ scenarioId: 'example-crashloop', pad: 'x'.repeat(8 * 1024) }), {}, 413],
  ])('rejects a start with %s', async (_name, body, headers, status) => {
    const base = await consoleServer({ OK_CONSOLE_DEPLOYMENT_POLICY: 'fixture-read-only' })
    expect((await start(base, body, headers)).status).toBe(status)
  })

  it.each([
    ['PUT', `${API}/investigations`],
    ['PATCH', `${API}/investigations`],
    ['DELETE', `${API}/investigations`],
    ['POST', `${API}/investigations/`],
    ['POST', `${API}/investigations/scenarios`],
    ['POST', `${API}/investigations/inv-00000000-0000-4000-8000-000000000000`],
    ['POST', `${API}/investigations/inv-00000000-0000-4000-8000-000000000000/evidence/ev-status`],
    ['DELETE', `${API}/investigations/inv-00000000-0000-4000-8000-000000000000`],
    ['POST', `${API}/%69nvestigations`],
    ['POST', `${API}/INVESTIGATIONS`],
    ['POST', `${API}/investigations?scenarioId=example-crashloop&execute=true`.replace('?', '/run?')],
    ['POST', `${API}/operations/create-cluster/dry-run`],
  ])('the policy refuses %s %s before any handler runs', async (method, path) => {
    const base = await consoleServer({ OK_CONSOLE_DEPLOYMENT_POLICY: 'fixture-read-only' })
    const response = await fetch(`${base}${path}`, { method, headers: { 'content-type': 'application/json' }, body: method === 'DELETE' ? undefined : '{"scenarioId":"example-crashloop"}' })
    expect(response.status).toBe(403)
    expect((await response.json()).error.code).toBe('DEPLOYMENT_POLICY_READ_ONLY')
  })

  it('answers GET on the start path with 405 and unknown ids with 404', async () => {
    const base = await consoleServer({ OK_CONSOLE_DEPLOYMENT_POLICY: 'fixture-read-only' })
    expect((await get(base, `${API}/investigations`)).status).toBe(405)
    expect((await get(base, `${API}/investigations/inv-00000000-0000-4000-8000-000000000000`)).status).toBe(404)
    expect((await get(base, `${API}/investigations/not-an-id`)).status).toBe(404)
    const { data } = await (await start(base)).json()
    expect((await get(base, `${API}/investigations/${data.investigationId}/evidence/ev-unknown`)).status).toBe(404)
  })

  it('keeps the routes absent when no packs are configured', async () => {
    const runtime = await createConsoleServer({ env: { OK_CONSOLE_DEV_PROTOTYPE_ENABLED: 'true' } })
    const base = await listen(runtime.server)
    expect((await get(base, `${API}/investigations/scenarios`)).status).toBe(404)
    expect((await start(base)).status).toBe(405)
  })

  it('refuses to start with an invalid pack directory', async () => {
    await expect(consoleServer({ OK_CONSOLE_INVESTIGATION_PACKS_DIR: 'relative/packs' })).rejects.toThrow('Invalid investigation pack configuration')
  })
})

describe('fixture investigation authorization', () => {
  const handlerServer = async (sessions = newSessions(), options: Record<string, unknown> = {}) => {
    const packs = await loadInvestigationPacks(PACKS_DIR)
    const service = createInvestigationService({ packs: packs! })
    const source = { readSnapshot: vi.fn() }
    const handler = createConsoleBffHandler({
      source, authorizer: prototypeAuthorizer, investigationService: service,
      investigationAuthorizer: sessions.authorize, expectedOrigin: origin, ...options,
    } as never)
    const base = await listen(createServer((request, response) => { void handler(request, response) }))
    return { base, service, source }
  }

  it('requires current session, both permissions, OIDC, Origin and CSRF before evaluating', async () => {
    const sessions = newSessions()
    const { base, service, source } = await handlerServer(sessions)
    const evaluate = vi.spyOn(service, 'evaluate')
    const good = headersFor(sessions.issue())
    const bad = [
      {}, { ...good, cookie: 'not-a-session' },
      headersFor(sessions.issue('a', 'OIDC', ['evidence.read'])),
      headersFor(sessions.issue('a', 'OIDC', ['clusters.read'])),
      ...['Local', 'Bootstrap', 'BreakGlass'].map((method) => headersFor(sessions.issue('a', method))),
      { ...good, origin: 'https://foreign.example' }, { ...good, origin: '' },
      { ...good, 'x-csrf-token': '' }, { ...good, 'x-csrf-token': 'wrong' },
    ]
    for (const headers of bad) expect((await start(base, undefined, headers)).status).toBe(403)
    expect(evaluate).not.toHaveBeenCalled()
    expect(source.readSnapshot).not.toHaveBeenCalled()
    expect((await start(base, undefined, good)).status).toBe(201)
    expect(evaluate).toHaveBeenCalledTimes(1)
  })

  it('requires the exact subject and exact admitting session for copied result and evidence IDs', async () => {
    const sessions = newSessions()
    const { base } = await handlerServer(sessions, { correlationId: () => 'corr-owner-test' })
    const owner = headersFor(sessions.issue())
    const { data } = await (await start(base, undefined, owner)).json()
    const resultPath = `${API}/investigations/${data.investigationId}`
    const evidencePath = data.evidence[0].href
    const missingId = 'inv-00000000-0000-4000-8000-000000000000'
    for (const path of [resultPath, evidencePath]) {
      const positive = await get(base, path, owner)
      expect(positive.status).toBe(200)
      expect(positive.headers.get('cache-control')).toBe('no-store')
      expect(await positive.text()).not.toContain('fixture-epoch')
      for (const denied of [headersFor(sessions.issue('fixture-b')), headersFor(sessions.issue())]) {
        const found = await get(base, path, denied)
        const missing = await get(base, path.replace(data.investigationId, missingId), denied)
        expect(found.status).toBe(404)
        expect(await found.text()).toBe(await missing.text())
        for (const header of ['cache-control', 'content-type', 'x-correlation-id', 'x-content-type-options', 'content-length']) {
          expect(found.headers.get(header)).toBe(missing.headers.get(header))
        }
      }
    }
    const b = headersFor(sessions.issue('fixture-b'))
    const own = await start(base, undefined, b)
    expect(own.status).toBe(201)
    expect((await own.json()).data.investigationId).not.toBe(data.investigationId)
  })

  it.each(['expired', 'revoked', 'rotated'])('denies an %s session and protects its old result', async (state) => {
    let now = Date.now()
    const sessions = newSessions(() => now)
    const { base } = await handlerServer(sessions)
    const owner = headersFor(sessions.issue())
    const { data } = await (await start(base, undefined, owner)).json()
    const resultPath = `${API}/investigations/${data.investigationId}`
    const paths = [resultPath, data.evidence[0].href]
    if (state === 'expired') now += 24 * 60 * 60_000
    if (state === 'revoked') sessions.store.revoke(owner.cookie)
    if (state === 'rotated') {
      const rotated = headersFor(sessions.store.rotate(owner.cookie)!)
      for (const path of paths) expect((await get(base, path, rotated)).status).toBe(404)
    }
    for (const path of paths) expect((await get(base, path, owner)).status).toBe(403)
    expect((await start(base, undefined, owner)).status).toBe(403)
  })

  it.each([1, 2, 3])('suppresses the result when authorization is lost at checkpoint %s', async (checkpoint) => {
    const sessions = newSessions()
    const owner = headersFor(sessions.issue())
    let checks = 0
    const { base, service } = await handlerServer(sessions, { investigationAuthorizer: (input: Parameters<typeof sessions.authorize>[0]) => {
      if (++checks === checkpoint) sessions.store.revoke(owner.cookie)
      return sessions.authorize(input)
    } })
    const evaluate = vi.spyOn(service, 'evaluate')
    const commit = vi.spyOn(service, 'commit')
    expect((await start(base, undefined, owner)).status).toBe(403)
    expect(evaluate).toHaveBeenCalledTimes(checkpoint === 3 ? 1 : 0)
    expect(commit).not.toHaveBeenCalled()
  })
})

describe('fixture investigation start has no outside effects', () => {
  it('opens no network connection and resolves no name', async () => {
    const scenarioId = 'example-crashloop'
    const packs = await loadInvestigationPacks(PACKS_DIR)
    const service = createInvestigationService({ packs: packs! })
    const spies = [
      vi.spyOn(globalThis, 'fetch'),
      vi.spyOn(http, 'request'), vi.spyOn(http, 'get'),
      vi.spyOn(https, 'request'), vi.spyOn(https, 'get'),
      vi.spyOn(net, 'connect'), vi.spyOn(net, 'createConnection'), vi.spyOn(tls, 'connect'),
      vi.spyOn(dns, 'lookup'),
    ]
    const evaluated = await service.evaluate({
      scenarioId, correlationId: 'corr-offline', scope: 'authorized-fixture-scope', deadline: performance.now() + 5000,
      signal: new AbortController().signal,
    })
    const result = evaluated?.result
    expect(result?.outcome).toBe('completed')
    for (const spy of spies) expect(spy).not.toHaveBeenCalled()
  })

  it('rejects the wrong owner before reading or cloning the stored payload', async () => {
    const packs = await loadInvestigationPacks(PACKS_DIR)
    const service = createInvestigationService({ packs: packs! })
    const evaluated = service.evaluate({ scenarioId: 'example-crashloop', correlationId: 'owner-gate' })!
    const evidenceFind = vi.spyOn(evaluated.pack.evidence, 'find')
    const clone = vi.spyOn(globalThis, 'structuredClone')
    expect(service.commit(evaluated, 'owner-a', '2099-01-01T00:00:00Z')).toBe(true)
    expect(service.get(evaluated.result.investigationId, 'owner-b')).toBeNull()
    expect(service.evidence(evaluated.result.investigationId, 'ev-status', 'owner-b')).toBeNull()
    expect(evidenceFind).not.toHaveBeenCalled()
    expect(clone).not.toHaveBeenCalled()
    expect(service.evidence(evaluated.result.investigationId, 'ev-status', 'owner-a')?.id).toBe('ev-status')
    expect(evidenceFind).toHaveBeenCalledOnce()
  })

  it('keeps stored results bounded and returns copies', async () => {
    const packs = await loadInvestigationPacks(PACKS_DIR)
    const service = createInvestigationService({ packs: packs!, maxStored: 2 })
    const ids = [1, 2, 3].map(() => {
      const evaluated = service.evaluate({ scenarioId: 'example-crashloop', correlationId: 'c' })!
      expect(service.commit(evaluated, 'owner', '2099-01-01T00:00:00Z')).toBe(true)
      return evaluated.result.investigationId
    })
    expect(service.get(ids[0], 'owner')).toBeNull()
    const kept = service.get(ids[2], 'owner')!
    kept.outcome = 'aborted_error'
    expect(service.get(ids[2], 'owner')!.outcome).toBe('completed')
  })
})

describe('fixture investigation resource limits', () => {
  it('expires records by the five-minute TTL or earlier session expiry', async () => {
    let now = Date.parse('2026-11-28T15:00:00Z')
    const packs = await loadInvestigationPacks(PACKS_DIR)
    const service = createInvestigationService({ packs: packs!, now: () => new Date(now) })
    for (const expires of [60_000, 300_000]) {
      const evaluated = service.evaluate({ scenarioId: 'example-crashloop', correlationId: 'ttl' })!
      const id = evaluated.result.investigationId
      service.commit(evaluated, 'owner', new Date(now + (expires === 300_000 ? 600_000 : expires)).toISOString())
      now += expires - 1
      expect(service.get(id, 'owner')).not.toBeNull()
      now++
      expect(service.get(id, 'owner')).toBeNull()
      expect(service.evidence(id, 'ev-status', 'owner')).toBeNull()
    }
  })

  it('caps concurrent requests and frees a slot when a request ends', async () => {
    const packs = await loadInvestigationPacks(PACKS_DIR)
    const service = createInvestigationService({ packs: packs! })
    const releases = Array.from({ length: 4 }, () => service.begin())
    expect(releases.every((release) => release !== null)).toBe(true)
    expect(service.begin()).toBeNull()
    releases[0]?.()
    expect(service.begin()).not.toBeNull()
    expect(service.begin()).toBeNull()
  })

  it('discards a result when the browser disconnects before the final session check can finish', async () => {
    const packs = await loadInvestigationPacks(PACKS_DIR)
    const service = createInvestigationService({ packs: packs! })
    const commit = vi.spyOn(service, 'commit')
    let releaseFinal = () => {}
    let reachedFinal = () => {}
    let closed = () => {}
    const final = new Promise<void>((resolve) => { releaseFinal = resolve })
    const entered = new Promise<void>((resolve) => { reachedFinal = resolve })
    const connectionClosed = new Promise<void>((resolve) => { closed = resolve })
    const sessions = newSessions()
    let checks = 0
    const base = await listen(createServer((request, response) => {
      response.once('close', closed)
      void handleInvestigationHttp({
        request, response, service, pathname: request.url, correlationId: 'disconnect',
        authorizeContext: async (input: Parameters<typeof sessions.authorize>[0]) => {
          if (++checks === 3) { reachedFinal(); await final }
          return sessions.authorize(input)
        },
        expectedOrigin: origin, markAuthorized: () => {},
        send: () => { throw new Error('A disconnected request cannot send a result.') },
      }).catch(() => {})
    }))
    const client = http.request(`${base}${API}/investigations`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...headersFor(sessions.issue()) },
    })
    client.on('error', () => {})
    client.end('{"scenarioId":"example-crashloop"}')
    try {
      await entered
      client.destroy()
      await connectionClosed
    } finally {
      releaseFinal()
    }
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(commit).not.toHaveBeenCalled()
  })

  it('does not commit or disclose when a delayed final session check crosses the deadline', async () => {
    const packs = await loadInvestigationPacks(PACKS_DIR)
    const service = createInvestigationService({ packs: packs! })
    const commit = vi.spyOn(service, 'commit')
    let releaseFinal = () => {}
    const final = new Promise<void>((resolve) => { releaseFinal = resolve })
    const sessions = newSessions()
    let checks = 0
    const base = await listen(createServer((request, response) => {
      void handleInvestigationHttp({
        request, response, service, pathname: request.url, correlationId: 'timeout',
        authorizeContext: async (input: Parameters<typeof sessions.authorize>[0]) => {
          if (++checks === 3) await final
          return sessions.authorize(input)
        },
        expectedOrigin: origin, timeoutMs: 200,
        markAuthorized: () => {},
        send: (status: number, payload: unknown) => { response.writeHead(status); response.end(JSON.stringify(payload)) },
      }).catch((error: { status: number }) => { response.writeHead(error.status); response.end() })
    }))
    try {
      expect((await start(base, undefined, headersFor(sessions.issue()))).status).toBe(503)
      expect(checks).toBe(3)
    } finally {
      releaseFinal()
    }
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(commit).not.toHaveBeenCalled()
  })
})

const deferred = <T>() => {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((finish) => { resolve = finish })
  return { promise, resolve }
}
describe('isolated fixture entry point', () => {
  it.each([
    { NODE_ENV: 'production' }, { OK_CONSOLE_BFF_HOST: '0.0.0.0' },
    { OK_CONSOLE_ORIGIN: 'https://console.example' }, { OK_CONSOLE_ORIGIN: 'https://127.0.0.1:4444' },
    { OK_CONSOLE_DEPLOYMENT_POLICY: '' }, { OK_CONSOLE_OBSERVED_STATE_MODE: 'openkubes' },
    { OK_CONSOLE_SESSION_STORE_MODE: 'disabled' }, { OK_CONSOLE_DEV_PROTOTYPE_ENABLED: 'true' },
    { OK_CONSOLE_OIDC_ENABLED: 'true' }, { OK_CONSOLE_LOCAL_IDENTITY_ENABLED: 'true' },
    { OK_CONSOLE_LOCAL_ACCESS_MODE: 'breakglass' }, { OK_CONSOLE_DRY_RUN_URL: 'https://denied.invalid' },
    { OK_CONSOLE_DISPOSABLE_LOCAL_CLUSTER_ACKNOWLEDGED: 'true' },
  ])('rejects contradictory startup configuration %j before loading any dependency', async (overrides) => {
    const dependencies = vi.fn()
    await expect(createConsoleServer({
      fixtureInvestigations: true,
      env: {
        NODE_ENV: 'test', OK_CONSOLE_DEPLOYMENT_POLICY: 'fixture-read-only', OK_CONSOLE_ORIGIN: origin,
        OK_CONSOLE_OBSERVED_STATE_MODE: 'fixture', OK_CONSOLE_SESSION_STORE_MODE: 'postgres',
        OK_CONSOLE_INVESTIGATION_PACKS_DIR: PACKS_DIR, ...overrides,
      },
      brandingLoader: dependencies, investigationPackLoader: dependencies, sessionRuntimeFactory: dependencies,
      sourceFactory: dependencies, dryRunFactory: dependencies, serverFactory: dependencies,
    })).rejects.toThrow()
    expect(dependencies).not.toHaveBeenCalled()
  })

  it('cannot enable the standard entry point through environment variables', async () => {
    const serverFactory = vi.fn()
    await expect(createConsoleServer({
      env: { OK_CONSOLE_INVESTIGATION_PACKS_DIR: PACKS_DIR, OK_CONSOLE_DEPLOYMENT_POLICY: 'fixture-read-only' },
      serverFactory,
    })).rejects.toThrow('standard Console entry point')
    expect(serverFactory).not.toHaveBeenCalled()
  })

  it('ignores a header as authority and refuses a query-selected profile', async () => {
    const base = await consoleServer()
    expect((await get(base, `${API}/investigations/scenarios?profile=fixture`)).status).toBe(400)
    expect((await fetch(`${base}${API}/investigations/scenarios`, { headers: { 'X-OKAI-Profile': 'fixture' } })).status).toBe(403)
  })
})
