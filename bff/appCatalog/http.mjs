// App Catalog HTTP (M1, read-only towards clusters: this handler has no Kubernetes access at all).
//
//   GET    /api/console/v0/catalog                         catalog of all sources        platform.read
//   GET    /api/console/v0/catalog/apps/<source>/<app>?ref=  one app at an exact commit    platform.read
//   GET    /api/console/v0/catalog/sources                 sources (Super Admin)         catalog.sources.manage
//   POST   /api/console/v0/catalog/sources                 add (tested first)            catalog.sources.manage + CSRF
//   PUT    /api/console/v0/catalog/sources/<id>            change (tested first)         catalog.sources.manage + CSRF
//   DELETE /api/console/v0/catalog/sources/<id>?revision=  remove                        catalog.sources.manage + CSRF
//   POST   /api/console/v0/catalog/sources/<id>/refresh    resolve the default ref now   catalog.sources.manage + CSRF
//   …      /api/console/v0/catalog/deployments…           App Catalog M2 lifecycle (lifecycle/http.mjs), when configured
import { randomUUID, X509Certificate } from 'node:crypto'
import { ConsoleBffError, findForbiddenFieldPaths } from '../contract.mjs'
import { sessionEnded } from '../security/authorization.mjs'
import { validateCsrf } from '../security/session.mjs'
import { GitError, REF } from '../gitConnector/connector.mjs'
import { parseSourceUrl } from '../gitConnector/smartHttp.mjs'
import { SOURCES_PERMISSION, SourceStoreError } from './sourcesStore.mjs'
import { LifecycleError } from './lifecycle/service.mjs'

const PREFIX = '/api/console/v0/catalog'
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const SOURCE_NAME = /^[a-z0-9]([-a-z0-9]{0,38}[a-z0-9])?$/
const APP_NAME = /^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?$/
const USERNAME = /^[A-Za-z0-9._@+-]{1,100}$/
const FIELDS = ['name', 'url', 'defaultRef', 'username', 'credential', 'ca']

// Scheme, host and port: a stored credential belongs to exactly one origin.
export const sameOrigin = (a, b) => new URL(a).origin === new URL(b).origin

class CatalogHttpError extends Error {
  constructor(status, code, message, details) {
    super(message)
    this.status = status
    this.code = code
    this.details = details
  }
}
const fail = (status, code, message, details) => { throw new CatalogHttpError(status, code, message, details) }

function sourceInput(body, { allowHttp, partial }) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) fail(400, 'VALIDATION_FAILED', 'Send a JSON object.')
  const allowed = partial ? [...FIELDS, 'revision'] : FIELDS
  const unknown = Object.keys(body).filter(key => !allowed.includes(key))
  if (unknown.length) fail(400, 'VALIDATION_FAILED', `Unknown fields: ${unknown.join(', ')}.`)
  const problems = []
  if (typeof body.name !== 'string' || !SOURCE_NAME.test(body.name)) problems.push({ field: 'name', reason: 'Use 1–40 lowercase letters, digits and "-".' })
  let url
  try { url = parseSourceUrl(String(body.url ?? ''), { allowHttp }) } catch (error) { problems.push({ field: 'url', reason: error.message }) }
  if (typeof body.defaultRef !== 'string' || !REF.test(body.defaultRef)) problems.push({ field: 'defaultRef', reason: 'Enter a tag, branch or commit.' })
  const username = body.username === undefined || body.username === '' ? 'git' : body.username
  if (typeof username !== 'string' || !USERNAME.test(username)) problems.push({ field: 'username', reason: 'Use up to 100 letters, digits and . _ @ + -.' })
  let credential
  if (body.credential === null) credential = null
  else if (body.credential !== undefined && body.credential !== '') {
    if (typeof body.credential !== 'string' || body.credential.length > 4096 || /[\r\n\0]/.test(body.credential)) problems.push({ field: 'credential', reason: 'The credential must be one line of at most 4096 characters.' })
    else credential = body.credential
  }
  let ca
  if (body.ca === null || body.ca === '') ca = null
  else if (body.ca !== undefined) {
    try {
      if (typeof body.ca !== 'string' || body.ca.length > 65536 || !body.ca.includes('-----BEGIN CERTIFICATE-----')) throw new Error()
      new X509Certificate(body.ca)
      ca = body.ca
    } catch { problems.push({ field: 'ca', reason: 'Paste a PEM certificate bundle (public CA certificates only).' }) }
  }
  if (partial && (typeof body.revision !== 'string' || !UUID.test(body.revision))) problems.push({ field: 'revision', reason: 'Reload the source before changing it.' })
  if (problems.length) fail(400, 'VALIDATION_FAILED', 'Check the highlighted fields.', problems)
  return { name: body.name, url, defaultRef: body.defaultRef, username, credential, ca, revision: body.revision }
}

export function createAppCatalogHandler({ service, store, authorize, expectedOrigin, allowHttp = false, lifecycle = null }) {
  const reply = (response, status, payload, correlationId) => {
    // The same response guard as every Console projection: no credential-like key may leave the BFF.
    const safe = findForbiddenFieldPaths(payload).length
      ? { error: { code: 'INTERNAL_ERROR', message: 'The Console blocked an unsafe response.' } } : payload
    response.writeHead(safe === payload ? status : 500, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff', 'X-Correlation-ID': correlationId })
    response.end(JSON.stringify(safe))
    return true
  }

  async function verify(request, permission, { write = false } = {}) {
    const { decision, context } = await authorize(request, permission)
    if (!decision?.allowed) {
      if (sessionEnded(decision?.reason)) fail(401, 'UNAUTHENTICATED', 'A valid Console session is required.')
      // WP03: a Local Super Admin (local.policy.admin) whose session was opened without the required authenticator code
      // holds no catalog.sources.manage; tell them so instead of "only a Super Admin". A second decision on the same
      // session, nothing granted: the denial stands either way.
      if (permission === SOURCES_PERMISSION && await localSuperAdmin(request)) fail(403, 'MFA_REQUIRED', 'Sign in again with your authenticator code to manage catalog sources.')
      fail(403, 'FORBIDDEN', permission === SOURCES_PERMISSION ? 'Only a Super Admin can manage catalog sources.' : 'This identity cannot read the App Catalog.')
    }
    if (write && !validateCsrf({ method: request.method, origin: request.headers.origin, expectedOrigin, token: request.headers['x-csrf-token'], context })) {
      fail(403, 'FORBIDDEN', 'The request did not come from this Console.')
    }
    if (write && request.headers['content-type']?.split(';')[0] !== 'application/json' && request.method !== 'DELETE') fail(415, 'VALIDATION_FAILED', 'Send JSON.')
    return context
  }
  const localSuperAdmin = async (request) => {
    try {
      const { decision, context } = await authorize(request, 'local.policy.admin')
      return Boolean(decision?.allowed) && context?.subject?.method === 'Local'
    } catch { return false }
  }
  const canManage = async (request) => {
    try { return Boolean((await authorize(request, SOURCES_PERMISSION)).decision?.allowed) } catch { return false }
  }

  // Tests a source configuration before it is saved; the test never stays in the cache.
  async function tested(input, signal) {
    const probe = { id: `test-${randomUUID()}`, url: input.url, username: input.username, credential: input.credential ?? null, ca: input.ca ?? null, defaultRef: input.defaultRef }
    try { return await service.test(probe, { signal }) }
    catch (error) {
      if (error instanceof GitError) fail(422, `SOURCE_${error.code}`, error.message)
      throw error
    } finally { service.forget(probe.id) }
  }

  return async function handleAppCatalog({ request, response, readJson, correlationId }) {
    const url = new URL(request.url ?? '/', 'http://console.invalid')
    if (url.pathname !== PREFIX && !url.pathname.startsWith(`${PREFIX}/`)) return false
    const segments = url.pathname.slice(PREFIX.length).split('/').filter(Boolean)
    const abort = new AbortController()
    const closed = () => abort.abort()
    response.once('close', closed)
    const signal = AbortSignal.any([abort.signal, AbortSignal.timeout(45_000)])
    try {
      const method = request.method
      if (segments.length === 0) {
        if (method !== 'GET') fail(405, 'METHOD_NOT_ALLOWED', 'Use GET.')
        await verify(request, 'platform.read')
        const data = await service.catalog({ signal })
        return reply(response, 200, { data: { ...data, canManageSources: await canManage(request) } }, correlationId)
      }
      if (segments[0] === 'apps' && segments.length === 3) {
        if (method !== 'GET') fail(405, 'METHOD_NOT_ALLOWED', 'Use GET.')
        await verify(request, 'platform.read')
        const [, sourceId, name] = segments
        const ref = url.searchParams.get('ref') ?? undefined
        if (!UUID.test(sourceId) || !APP_NAME.test(name) || (ref !== undefined && !REF.test(ref))) fail(400, 'VALIDATION_FAILED', 'Unknown app or revision.')
        try {
          const detail = await service.detail(sourceId, name, ref, { signal })
          if (!detail) fail(404, 'NOT_FOUND', 'This app does not exist at the selected revision.')
          return reply(response, 200, { data: detail }, correlationId)
        } catch (error) {
          if (error instanceof GitError) fail(['REF_NOT_FOUND', 'REF_INVALID', 'REF_NOT_LISTED'].includes(error.code) ? 404 : error.code === 'BUSY' ? 503 : 502, `SOURCE_${error.code}`, error.message)
          throw error
        }
      }
      if (segments[0] === 'sources') {
        if (segments.length === 1 && method === 'GET') {
          await verify(request, SOURCES_PERMISSION)
          return reply(response, 200, { data: { sources: await store.list() } }, correlationId)
        }
        if (segments.length === 1 && method === 'POST') {
          const actor = await verify(request, SOURCES_PERMISSION, { write: true })
          const input = sourceInput(await readJson(request, 96 * 1024), { allowHttp, partial: false })
          const test = await tested(input, signal)
          signal.throwIfAborted()
          const source = await store.add(actor, correlationId, input)
          return reply(response, 201, { data: { source, test } }, correlationId)
        }
        const id = segments[1]
        if (!UUID.test(id ?? '')) fail(404, 'NOT_FOUND', 'Unknown source.')
        if (segments.length === 2 && method === 'PUT') {
          const actor = await verify(request, SOURCES_PERMISSION, { write: true })
          const input = sourceInput(await readJson(request, 96 * 1024), { allowHttp, partial: true })
          const current = await store.get(id)
          if (!current) fail(404, 'NOT_FOUND', 'Unknown source.')
          // A stored credential never follows the source to another origin: not to the test request, not into storage.
          if (input.credential === undefined && current.credentialConfigured && !sameOrigin(current.url, input.url)) {
            fail(400, 'VALIDATION_FAILED', 'Check the highlighted fields.', [{ field: 'credential', reason: 'Enter the token again for the new host, or remove it.' }])
          }
          const effective = { ...input, credential: input.credential === undefined ? current.credential : input.credential,
            ca: input.ca === undefined ? current.ca : input.ca }
          const test = await tested(effective, signal)
          signal.throwIfAborted()
          const source = await store.update(actor, correlationId, id, input.revision, input)
          service.forget(id)
          return reply(response, 200, { data: { source, test } }, correlationId)
        }
        if (segments.length === 2 && method === 'DELETE') {
          const actor = await verify(request, SOURCES_PERMISSION, { write: true })
          const revision = url.searchParams.get('revision') ?? ''
          if (!UUID.test(revision)) fail(400, 'VALIDATION_FAILED', 'Reload the source before removing it.')
          const source = await store.remove(actor, correlationId, id, revision)
          service.forget(id)
          return reply(response, 200, { data: { removed: source.id } }, correlationId)
        }
        if (segments.length === 3 && segments[2] === 'refresh' && method === 'POST') {
          await verify(request, SOURCES_PERMISSION, { write: true })
          const source = await store.get(id)
          if (!source) fail(404, 'NOT_FOUND', 'Unknown source.')
          const state = await service.refresh(source, { force: true, signal })
          return reply(response, 200, { data: { commit: state.resolved?.commit ?? null, problem: state.problem } }, correlationId)
        }
        fail(405, 'METHOD_NOT_ALLOWED', 'This operation is not supported.')
      }
      if (segments[0] === 'deployments') {
        // Without native personal access the catalog stays read-only (M1): no lifecycle routes exist.
        if (!lifecycle) fail(404, 'NOT_FOUND', 'Deployments are not available in this installation.')
        await lifecycle({ segments, method, request, verify, readJson, correlationId,
          reply: (status, payload) => reply(response, status, payload, correlationId) })
        return true
      }
      fail(404, 'NOT_FOUND', 'Unknown App Catalog route.')
    } catch (error) {
      if (response.destroyed) return true
      if (error instanceof CatalogHttpError || error instanceof LifecycleError) {
        return reply(response, error.status, { error: { code: error.code, message: error.message, ...(error.details ? { details: error.details } : {}) } }, correlationId)
      }
      if (error instanceof SourceStoreError) {
        const messages = { SOURCE_NAME_TAKEN: 'A source with this name exists.', SOURCE_CHANGED: 'The source changed. Reload and try again.',
          SOURCE_NOT_FOUND: 'Unknown source.', CREDENTIAL_REQUIRED: 'Enter the token again for the new host, or remove it.', SESSION_ENDED: 'Sign in again.', CREDENTIAL_UNREADABLE: 'The stored credential cannot be read. Set it again.' }
        return reply(response, error.status, { error: { code: error.code, message: messages[error.code] ?? 'The change was refused.' } }, correlationId)
      }
      // readJson refuses oversized or malformed bodies with its own status.
      if (error instanceof ConsoleBffError && error.status < 500) return reply(response, error.status, { error: { code: error.code, message: 'Send a valid JSON body of at most 96 KiB.' } }, correlationId)
      if (error?.status === 403 || error?.status === 401) return reply(response, error.status, { error: { code: error.status === 401 ? 'SESSION_ENDED' : 'FORBIDDEN', message: 'Refused.' } }, correlationId)
      return reply(response, 503, { error: { code: 'SOURCE_UNAVAILABLE', message: 'The App Catalog is temporarily unavailable.' } }, correlationId)
    } finally { response.off('close', closed) }
  }
}
