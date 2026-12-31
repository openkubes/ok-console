// Object Storage HTTP (OK-293, Preview add-on `object-storage`). Read-only; no write route exists.
//
//   GET /api/console/v0/object-storage    overview of the configured RustFS endpoint    platform.read + inventory.all
//
// Authorization boundary: object storage is shared platform infrastructure. Bucket names, sizes and quotas belong to
// every tenant of that store, so they are not assignment-scoped. Like investigations, the overview requires
// unrestricted inventory visibility (inventory.all) on top of platform.read, and it refuses a permission that comes only
// from Console access grants (UAM-1): assignment-scoped and Console-access-only sessions get 403 (fail closed).
import { findForbiddenFieldPaths } from '../contract.mjs'
import { UNRESTRICTED_INVENTORY } from '../security/assignments.mjs'
import { sessionEnded } from '../security/authorization.mjs'

export const OBJECT_STORAGE_PATH = '/api/console/v0/object-storage'
export const OBJECT_STORAGE_PERMISSION = 'platform.read'

const grantedOnlyByConsoleAccess = (decision, permission) =>
  Array.isArray(decision?.consoleAccessOnly) && decision.consoleAccessOnly.includes(permission)

/** True when the decision allows the platform-wide object storage overview. */
export const mayReadObjectStorage = (decision) => Boolean(decision?.allowed) &&
  Boolean(decision.identity?.permissions?.includes(OBJECT_STORAGE_PERMISSION)) &&
  Boolean(decision.identity?.permissions?.includes(UNRESTRICTED_INVENTORY)) &&
  !grantedOnlyByConsoleAccess(decision, OBJECT_STORAGE_PERMISSION) && !grantedOnlyByConsoleAccess(decision, UNRESTRICTED_INVENTORY)

export function createObjectStorageHandler({ authorizer, service }) {
  const reply = (response, status, payload, correlationId) => {
    const safe = findForbiddenFieldPaths(payload).length ? { error: { code: 'INTERNAL_ERROR', message: 'The Console blocked an unsafe response.' } } : payload
    response.writeHead(safe === payload ? status : 500, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff', 'X-Correlation-ID': correlationId })
    response.end(JSON.stringify(safe))
    return true
  }
  const refuse = (response, status, code, message, correlationId) => reply(response, status, { error: { code, message } }, correlationId)

  return async function handleObjectStorage({ request, response, correlationId }) {
    const { pathname } = new URL(request.url ?? '/', 'http://console.invalid')
    if (pathname !== OBJECT_STORAGE_PATH && !pathname.startsWith(`${OBJECT_STORAGE_PATH}/`)) return false
    if (pathname !== OBJECT_STORAGE_PATH) return refuse(response, 404, 'NOT_FOUND', 'Unknown Object Storage route.', correlationId)
    if (request.method !== 'GET') return refuse(response, 405, 'METHOD_NOT_ALLOWED', 'Use GET.', correlationId)
    let decision
    try { decision = typeof authorizer === 'function' ? await authorizer({ request, permission: OBJECT_STORAGE_PERMISSION }) : null }
    catch { decision = null }
    if (!decision?.allowed && sessionEnded(decision?.reason)) return refuse(response, 401, 'UNAUTHENTICATED', 'A valid Console session is required.', correlationId)
    if (!mayReadObjectStorage(decision)) {
      return refuse(response, 403, 'FORBIDDEN', 'Object storage is shared platform infrastructure: it is shown only to accounts with unrestricted platform visibility.', correlationId)
    }
    if (!service) return refuse(response, 503, 'NOT_CONFIGURED', 'No object storage endpoint is configured for this Console.', correlationId)
    try {
      return reply(response, 200, { data: await service.overview() }, correlationId)
    } catch {
      return refuse(response, 503, 'UNAVAILABLE', 'The object storage overview is temporarily unavailable.', correlationId)
    }
  }
}
