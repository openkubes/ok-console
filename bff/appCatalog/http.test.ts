// @vitest-environment node
import { createServer, type Server } from 'node:http'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createGitConnector } from '../gitConnector/connector.mjs'
import { createSmartHttpTransport } from '../gitConnector/smartHttp.mjs'
import { createRepository, startGitServer } from '../gitConnector/testGitServer.mjs'
import { digestSessionValue } from '../security/session.mjs'
import { createAppCatalogHandler } from './http.mjs'
import { createCatalogService } from './service.mjs'
import { createMemorySourceStore } from './sourcesStore.mjs'

const ORIGIN = 'https://console.example.test'
const CSRF = 'csrf-token-for-tests'
const appYaml = (name: string) => `apiVersion: catalog.openkubes.io/v0alpha1
kind: App
metadata:
  name: ${name}
  title: ${name}
spec:
  chart:
    external:
      repository: https://charts.example.test
      name: ${name}
      version: 1.0.0
      digest: sha256:${'a'.repeat(64)}
  values: [values.yaml]
  install:
    releaseName: ${name}
    namespace: selectable
    scope: Namespaced
`
const readJson = async (request: NodeJS.ReadableStream) => {
  const chunks: Buffer[] = []
  for await (const chunk of request) chunks.push(chunk as Buffer)
  return JSON.parse(Buffer.concat(chunks).toString('utf8'))
}

let git: Awaited<ReturnType<typeof startGitServer>>
let server: Server
let base: string
let commits: string[]
const store = createMemorySourceStore()
const connector = createGitConnector({ transport: createSmartHttpTransport({ allowHttp: true, allowLoopback: true }) })

beforeAll(async () => {
  git = await startGitServer({ auth: { username: 'reader', credential: 'read-value' } })
  commits = createRepository(git.root, 'apps', [
    { files: { 'apps/demo/openkubes-app.yaml': appYaml('demo'), 'apps/demo/values.yaml': 'replicas: 1\n', 'apps/demo/README.md': '# Demo\n' }, tag: 'v1' },
    { files: { 'apps/demo/values.yaml': 'replicas: 2\n' } },
  ])
  // Roles by test header: reader (platform.read) or admin (also catalog.sources.manage). Admin sessions carry a CSRF digest.
  const authorize = async (request: { headers: Record<string, string | undefined> }, permission: string) => {
    const role = request.headers['x-test-role']
    if (!role) return { decision: { allowed: false, reason: 'INVALID_CONTEXT' }, context: null }
    const allowed = permission === 'platform.read' || role === 'admin'
    return { decision: { allowed, reason: allowed ? undefined : 'PERMISSION_DENIED' },
      context: { csrfDigest: digestSessionValue(CSRF), sessionId: 'session:test', subject: { method: 'OIDC', providerId: 'idp', subjectId: role } } }
  }
  const handler = createAppCatalogHandler({ store, service: createCatalogService({ store, connector }), authorize, expectedOrigin: ORIGIN, allowHttp: true })
  server = createServer(async (request, response) => {
    if (!await handler({ request, response, readJson, correlationId: 'corr-test' })) response.writeHead(404).end()
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}/api/console/v0/catalog`
})
afterAll(async () => {
  await new Promise(resolve => server?.close(resolve))
  await git?.close()
})

const call = (path: string, { role = 'reader', method = 'GET', body, csrf = true }: { role?: string | null, method?: string, body?: unknown, csrf?: boolean } = {}) =>
  fetch(`${base}${path}`, { method, headers: { ...(role ? { 'x-test-role': role } : {}), ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
    ...(method !== 'GET' && csrf ? { origin: ORIGIN, 'x-csrf-token': CSRF } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) })

describe('App Catalog HTTP', () => {
  it('starts empty, refuses anonymous readers and hides Sources from non-admins', async () => {
    expect((await call('', { role: null })).status).toBe(401)
    const empty = await (await call('')).json()
    expect(empty.data).toMatchObject({ sources: [], apps: [], canManageSources: false })
    expect((await call('/sources')).status).toBe(403)
  })

  it('adds a source only after a successful test, as an admin with CSRF', async () => {
    const input = { name: 'platform', url: git.url('apps'), defaultRef: 'main', username: 'reader' }
    expect((await call('/sources', { method: 'POST', body: { ...input, credential: 'read-value' } })).status).toBe(403)
    expect((await call('/sources', { role: 'admin', method: 'POST', body: { ...input, credential: 'read-value' }, csrf: false })).status).toBe(403)
    const refused = await call('/sources', { role: 'admin', method: 'POST', body: { ...input, credential: 'wrong' } })
    expect(refused.status).toBe(422)
    expect((await refused.json()).error.code).toBe('SOURCE_AUTH_FAILED')
    const invalid = await call('/sources', { role: 'admin', method: 'POST', body: { ...input, name: 'Bad Name', url: 'ftp://x', extra: 1 } })
    expect(invalid.status).toBe(400)
    const added = await call('/sources', { role: 'admin', method: 'POST', body: { ...input, credential: 'read-value' } })
    expect(added.status).toBe(201)
    const { data } = await added.json()
    expect(data.test).toMatchObject({ commit: commits[1], appCount: 1, invalidCount: 0 })
    expect(data.source).toMatchObject({ name: 'platform', credentialConfigured: true, caConfigured: false, defaultRef: 'main' })
    expect(JSON.stringify(data)).not.toContain('read-value')
    expect(store.audit.at(-1)).toMatchObject({ action: 'add', credentialChanged: true })
    expect((await call('/sources', { role: 'admin', method: 'POST', body: { ...input, credential: 'read-value' } })).status).toBe(409)
  })

  it('lists the catalog at the resolved default ref for any reader, never the credential', async () => {
    const response = await call('')
    const text = await response.text()
    expect(text).not.toContain('read-value')
    const { data } = JSON.parse(text)
    expect(data.sources[0]).toMatchObject({ name: 'platform', commit: commits[1], refKind: 'branch', appCount: 1, problem: null })
    expect(data.apps[0]).toMatchObject({ name: 'demo', valid: true, sourceName: 'platform', commit: commits[1] })
    const admin = await (await call('', { role: 'admin' })).json()
    expect(admin.data.canManageSources).toBe(true)
  })

  it('shows an app at a chosen revision, resolved to its commit, with read-only files', async () => {
    const { data: catalog } = await (await call('')).json()
    const sourceId = catalog.sources[0].id
    const pinned = await (await call(`/apps/${sourceId}/demo?ref=v1`)).json()
    expect(pinned.data.resolved).toMatchObject({ ref: 'v1', commit: commits[0], kind: 'tag' })
    expect(pinned.data.app.files.find((file: { path: string }) => file.path === 'apps/demo/values.yaml').content).toBe('replicas: 1\n')
    expect(pinned.data.refs.tags).toEqual([{ name: 'v1', commit: commits[0] }])
    const latest = await (await call(`/apps/${sourceId}/demo`)).json()
    expect(latest.data.resolved.commit).toBe(commits[1])
    expect(latest.data.app.readme).toBe('# Demo\n')
    expect((await call(`/apps/${sourceId}/demo?ref=nope`)).status).toBe(404)
    expect((await call(`/apps/${sourceId}/missing`)).status).toBe(404)
    expect((await call(`/apps/${sourceId}/demo?ref=..%2Fx`)).status).toBe(400)
  })

  it('changes and removes a source only with its current revision', async () => {
    const { data: { sources: [source] } } = await (await call('/sources', { role: 'admin' })).json()
    const body = { revision: source.revision, name: 'platform', url: source.url, defaultRef: 'v1', username: 'reader' }
    const changed = await call(`/sources/${source.id}`, { role: 'admin', method: 'PUT', body })
    expect(changed.status).toBe(200)
    const { data } = await changed.json()
    expect(data.source).toMatchObject({ defaultRef: 'v1', credentialConfigured: true })
    expect(data.test.commit).toBe(commits[0])
    expect(store.audit.at(-1)).toMatchObject({ action: 'change', credentialChanged: false })
    expect((await call(`/sources/${source.id}`, { role: 'admin', method: 'PUT', body })).status).toBe(409)
    const { data: catalog } = await (await call('')).json()
    expect(catalog.sources[0].commit).toBe(commits[0])
    expect((await call(`/sources/${source.id}?revision=${source.revision}`, { role: 'admin', method: 'DELETE' })).status).toBe(409)
    const removed = await call(`/sources/${source.id}?revision=${data.source.revision}`, { role: 'admin', method: 'DELETE' })
    expect(removed.status).toBe(200)
    expect((await (await call('')).json()).data.sources).toEqual([])
  })
})
