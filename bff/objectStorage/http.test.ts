// @vitest-environment node
// Authorization boundary of the Object Storage overview: platform.read AND inventory.all, never a Console-access-only
// grant, 401 for an ended session, and the response guard. Plus the runtime's configuration checks.
import { describe, expect, it, vi } from 'vitest'
import { createObjectStorageHandler, OBJECT_STORAGE_PATH } from './http.mjs'
import { createObjectStorageRuntime, objectStorageConfiguration, readReaderCredentials } from './runtime.mjs'

type Decision = { allowed: boolean, reason?: string, identity?: { permissions: string[] }, consoleAccessOnly?: string[] }
const OVERVIEW = { schema: 'openkubes.object-storage/v1alpha1', health: { status: 'Ready' } }

function call(handler: ReturnType<typeof createObjectStorageHandler>, { method = 'GET', url = OBJECT_STORAGE_PATH } = {}) {
  const result = { status: 0, headers: {} as Record<string, string>, body: '' as string }
  const response = {
    writeHead: (status: number, headers: Record<string, string>) => { result.status = status; result.headers = headers },
    end: (body: string) => { result.body = body },
  }
  return handler({ request: { method, url, headers: {} } as never, response: response as never, correlationId: 'corr-1' })
    .then(handled => ({ handled, ...result, json: result.body ? JSON.parse(result.body) : null }))
}
const handlerFor = (decision: Decision | null, service: { overview: () => Promise<unknown> } | null = { overview: async () => OVERVIEW }) =>
  createObjectStorageHandler({ authorizer: vi.fn(async () => decision), service })

const ADMIN = { allowed: true, identity: { permissions: ['platform.read', 'clusters.read', 'evidence.read', 'inventory.all', 'platform.settings.manage'] } }

describe('object storage route', () => {
  it('serves the overview to an account with platform.read and unrestricted inventory', async () => {
    const authorizer = vi.fn(async () => ADMIN)
    const result = await call(createObjectStorageHandler({ authorizer, service: { overview: async () => OVERVIEW } }))
    expect(result).toMatchObject({ handled: true, status: 200, json: { data: OVERVIEW } })
    expect(result.headers).toMatchObject({ 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'X-Correlation-ID': 'corr-1' })
    expect(authorizer).toHaveBeenCalledWith(expect.objectContaining({ permission: 'platform.read' }))
  })

  it.each([
    ['an assignment-scoped reader (no inventory.all)', { allowed: true, identity: { permissions: ['platform.read', 'clusters.read', 'evidence.read'] } }],
    ['a reader whose inventory.all comes only from Console access', { ...ADMIN, consoleAccessOnly: ['inventory.all'] }],
    ['a reader whose platform.read comes only from Console access', { ...ADMIN, consoleAccessOnly: ['platform.read'] }],
    ['a denied decision', { allowed: false, reason: 'PERMISSION_DENIED', identity: { permissions: [] } }],
    ['no authorizer decision', null],
  ])('refuses %s with 403 and never asks the object storage', async (_, decision) => {
    const overview = vi.fn(async () => OVERVIEW)
    const result = await call(handlerFor(decision as Decision | null, { overview }))
    expect(result).toMatchObject({ status: 403, json: { error: { code: 'FORBIDDEN' } } })
    expect(overview).not.toHaveBeenCalled()
  })

  it('answers 401 when the session ended', async () => {
    const result = await call(handlerFor({ allowed: false, reason: 'SESSION_EXPIRED' }))
    expect(result).toMatchObject({ status: 401, json: { error: { code: 'UNAUTHENTICATED' } } })
  })

  it('denies when the authorizer fails', async () => {
    const handler = createObjectStorageHandler({ authorizer: vi.fn(async () => { throw new Error('store down') }), service: { overview: async () => OVERVIEW } })
    expect(await call(handler)).toMatchObject({ status: 403 })
  })

  it('is read-only and owns only its path', async () => {
    expect(await call(handlerFor(ADMIN), { method: 'POST' })).toMatchObject({ status: 405 })
    expect(await call(handlerFor(ADMIN), { method: 'DELETE' })).toMatchObject({ status: 405 })
    expect(await call(handlerFor(ADMIN), { url: `${OBJECT_STORAGE_PATH}/buckets` })).toMatchObject({ status: 404 })
    expect(await call(handlerFor(ADMIN), { url: '/api/console/v0/object-storage-other' })).toMatchObject({ handled: false })
  })

  it('reports NOT_CONFIGURED without an endpoint and UNAVAILABLE when the overview fails, without details', async () => {
    expect(await call(handlerFor(ADMIN, null))).toMatchObject({ status: 503, json: { error: { code: 'NOT_CONFIGURED' } } })
    const failing = await call(handlerFor(ADMIN, { overview: async () => { throw new Error('ECONNREFUSED 10.43.0.9:9000') } }))
    expect(failing).toMatchObject({ status: 503, json: { error: { code: 'UNAVAILABLE' } } })
    expect(failing.body).not.toContain('10.43.0.9')
  })

  it('blocks a response that would carry a secret-like field', async () => {
    const result = await call(handlerFor(ADMIN, { overview: async () => ({ nested: { secret: 'x' } }) }))
    expect(result.status).toBe(500)
    expect(result.body).not.toContain('"x"')
  })
})

describe('object storage runtime configuration', () => {
  const PEM = '-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n'
  const files: Record<string, string> = { '/etc/ca/ca.crt': PEM, '/etc/reader/ACCESS_KEY_ID': 'console-reader\n', '/etc/reader/ACCESS_SECRET_KEY': 'reader-secret-value\n' }
  const read = ((path: string) => { if (!(path in files)) throw new Error('ENOENT'); return files[path] }) as never
  const env = { OK_CONSOLE_OBJECT_STORAGE_ENDPOINT: 'https://rustfs-svc.object-storage.svc:9000', OK_CONSOLE_OBJECT_STORAGE_CA_FILE: '/etc/ca/ca.crt',
    OK_CONSOLE_OBJECT_STORAGE_CREDENTIALS_DIR: '/etc/reader' }

  it('is off without an endpoint and accepts a plain https origin with a CA and credentials directory', () => {
    expect(objectStorageConfiguration({}, read)).toBeNull()
    expect(objectStorageConfiguration(env, read)).toEqual({ endpoint: 'https://rustfs-svc.object-storage.svc:9000', ca: PEM, credentialsDir: '/etc/reader', serverName: null })
  })

  it.each([
    [{ OK_CONSOLE_OBJECT_STORAGE_ENDPOINT: 'http://rustfs-svc.object-storage.svc:9000' }, /https/],
    [{ OK_CONSOLE_OBJECT_STORAGE_ENDPOINT: 'https://user:pass@rustfs-svc:9000' }, /plain https origin/],
    [{ OK_CONSOLE_OBJECT_STORAGE_ENDPOINT: 'https://rustfs-svc:9000/bucket' }, /plain https origin/],
    [{ OK_CONSOLE_OBJECT_STORAGE_CA_FILE: '' }, /absolute paths/],
    [{ OK_CONSOLE_OBJECT_STORAGE_CA_FILE: '/etc/ca/missing.crt' }, /cannot be read/],
    [{ OK_CONSOLE_OBJECT_STORAGE_TLS_SERVER_NAME: 'Bad Name' }, /server name/],
  ])('refuses startup with an unsafe configuration %#', (override, message) => {
    expect(() => objectStorageConfiguration({ ...env, ...override }, read)).toThrow(message)
  })

  it('reads the reader credentials from files and reports their absence without contents', () => {
    expect(readReaderCredentials('/etc/reader', read)).toEqual({ accessKeyId: 'console-reader', secretAccessKey: 'reader-secret-value' })
    expect(() => readReaderCredentials('/etc/missing', read)).toThrow(expect.objectContaining({ reason: 'CREDENTIALS_UNAVAILABLE' }))
  })

  it('composes a handler that answers NOT_CONFIGURED when no endpoint is set', async () => {
    const handler = createObjectStorageRuntime({ env: {}, authorizer: async () => ADMIN, read })
    expect(await call(handler)).toMatchObject({ status: 503, json: { error: { code: 'NOT_CONFIGURED' } } })
  })
})
