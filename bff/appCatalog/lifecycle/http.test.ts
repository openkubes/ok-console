// @vitest-environment node
// App Catalog M2 routes: CSRF on every write, no values input (F4), mapped errors only, read-only without lifecycle (F7).
import { createServer, type Server } from 'node:http'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { digestSessionValue } from '../../security/session.mjs'
import { createAppCatalogHandler } from '../http.mjs'
import { createLifecycleRoutes } from './http.mjs'
import { LifecycleError } from './service.mjs'

const ORIGIN = 'https://console.example.test'
const CSRF = 'csrf-token-for-tests'
const SOURCE = '00000000-0000-4000-8000-000000000001'
const readJson = async (request: NodeJS.ReadableStream) => {
  const chunks: Buffer[] = []
  for await (const chunk of request) chunks.push(chunk as Buffer)
  return JSON.parse(Buffer.concat(chunks).toString('utf8'))
}

const calls: { name: string, input: Record<string, unknown> }[] = []
const service = {
  list: async () => [{ id: 'd1' }],
  rejected: async ({ superAdmin }: { superAdmin: boolean }) => [{ superAdmin }],
  history: async ({ deploymentId }: { deploymentId: string }) => ({ deployment: { id: deploymentId }, events: [] }),
  preflight: async (input: Record<string, unknown>) => { calls.push({ name: 'preflight', input }); if (input.namespace === 'team-b') throw new LifecycleError(403, 'CATALOG_KUBERNETES_REFUSED', 'Kubernetes refused your access in this namespace.'); return { planId: 'p'.repeat(32) } },
  confirm: async (input: Record<string, unknown>) => { calls.push({ name: 'confirm', input }); return { state: 'Deployed' } },
  recheck: async (input: Record<string, unknown>) => { calls.push({ name: 'recheck', input }); return { state: 'Deployed' } },
}
const authorize = async (request: { headers: Record<string, string | undefined> }) => {
  const role = request.headers['x-test-role']
  if (!role) return { decision: { allowed: false, reason: 'INVALID_CONTEXT' }, context: null }
  return { decision: { allowed: true }, context: { csrfDigest: digestSessionValue(CSRF), sessionId: 'session:test', permissions: role === 'admin' ? ['inventory.all'] : [],
    subject: { method: 'Local', id: role, providerId: 'installation-local', subjectId: role } } }
}
const store = { list: async () => [], get: async () => null }
const catalogService = { catalog: async () => ({ sources: [], apps: [] }) }

let server: Server
let base: string
let readOnlyBase: string
beforeAll(async () => {
  const lifecycle = createLifecycleRoutes({ service: service as never, scopeFor: async () => () => true,
    targetsFor: async () => [{ clusterId: 'cluster-local', namespaces: ['team-a'] }], superAdmin: (context: { permissions: string[] }) => context.permissions.includes('inventory.all') })
  const handler = createAppCatalogHandler({ store: store as never, service: catalogService as never, authorize, expectedOrigin: ORIGIN, lifecycle })
  const readOnly = createAppCatalogHandler({ store: store as never, service: catalogService as never, authorize, expectedOrigin: ORIGIN })
  server = createServer(async (request, response) => {
    const target = request.url!.startsWith('/ro/') ? (request.url = request.url!.slice(3), readOnly) : handler
    if (!await target({ request, response, readJson, correlationId: 'corr-test' })) response.writeHead(404).end()
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as { port: number }).port
  base = `http://127.0.0.1:${port}/api/console/v0/catalog/deployments`
  readOnlyBase = `http://127.0.0.1:${port}/ro/api/console/v0/catalog/deployments`
})
afterAll(async () => { await new Promise(resolve => server?.close(resolve)) })

const call = (url: string, { role = 'editor', method = 'GET', body, csrf = true }: { role?: string | null, method?: string, body?: unknown, csrf?: boolean } = {}) =>
  fetch(url, { method, headers: { ...(role ? { 'x-test-role': role } : {}), ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
    ...(method !== 'GET' && csrf ? { origin: ORIGIN, 'x-csrf-token': CSRF } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) })
const install = { clusterId: 'cluster-local', namespace: 'team-a', action: 'install', sourceId: SOURCE, app: 'podinfo', ref: 'v1', environment: 'dev' }

describe('lifecycle routes', () => {
  it('lists deployments, targets, history and rejected preflights for a signed-in reader', async () => {
    expect((await (await call(base)).json()).data.deployments).toEqual([{ id: 'd1' }])
    expect((await (await call(`${base}/targets`)).json()).data.targets[0].namespaces).toEqual(['team-a'])
    expect((await (await call(`${base}/rejected`, { role: 'admin' })).json()).data.rejected).toEqual([{ superAdmin: true }])
    expect((await (await call(`${base}/${SOURCE}/history`)).json()).data.deployment.id).toBe(SOURCE)
    expect((await call(base, { role: null })).status).toBe(401)
  })
  it('requires CSRF on preflight, confirm and re-check', async () => {
    for (const [url, body] of [[`${base}/preflight`, install], [`${base}/confirm`, { planId: 'a'.repeat(32) }], [`${base}/${SOURCE}/recheck`, {}]] as const) {
      expect((await call(url, { method: 'POST', body, csrf: false })).status).toBe(403)
    }
  })
  it('F4: refuses any values or unknown field', async () => {
    for (const extra of [{ values: { replicas: 3 } }, { set: 'image=evil' }, { valuesYaml: 'a: 1' }]) {
      const response = await call(`${base}/preflight`, { method: 'POST', body: { ...install, ...extra } })
      expect(response.status).toBe(400)
      expect((await response.json()).error.message).toMatch(/Values are taken from Git only/)
    }
    expect(calls.filter(entry => entry.name === 'preflight')).toHaveLength(0)
  })
  it('validates inputs and passes them through; maps service errors to codes', async () => {
    expect((await call(`${base}/preflight`, { method: 'POST', body: { ...install, namespace: 'Team A' } })).status).toBe(400)
    expect((await call(`${base}/preflight`, { method: 'POST', body: { action: 'upgrade' } })).status).toBe(400)
    const ok = await call(`${base}/preflight`, { method: 'POST', body: install })
    expect((await ok.json()).data.planId).toHaveLength(32)
    const refused = await call(`${base}/preflight`, { method: 'POST', body: { ...install, namespace: 'team-b' } })
    expect(refused.status).toBe(403)
    expect((await refused.json()).error).toEqual({ code: 'CATALOG_KUBERNETES_REFUSED', message: 'Kubernetes refused your access in this namespace.' })
    expect((await call(`${base}/confirm`, { method: 'POST', body: { planId: 'not-a-plan' } })).status).toBe(400)
    expect((await call(`${base}/confirm`, { method: 'POST', body: { planId: 'a'.repeat(32), typedName: 'podinfo' } })).status).toBe(200)
    expect(calls.at(-1)).toMatchObject({ name: 'confirm', input: { planId: 'a'.repeat(32), typedName: 'podinfo' } })
  })
  it('F7: without native personal access the catalog has no lifecycle routes', async () => {
    expect((await call(readOnlyBase)).status).toBe(404)
    expect((await call(`${readOnlyBase}/preflight`, { method: 'POST', body: install })).status).toBe(404)
  })
})
