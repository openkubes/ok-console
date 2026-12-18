import { randomUUID } from 'node:crypto'
import { readOperation } from './operations.mjs'

export const GATEWAY_TOKEN = /^okg_v1_[a-zA-Z0-9_-]{43}$/
const reason = { 401: 'Unauthorized', 403: 'Forbidden', 404: 'NotFound', 410: 'Expired', 429: 'TooManyRequests', 503: 'ServiceUnavailable' }
const send = (response, status, body, requestId) => {
  if (response.destroyed) return
  response.writeHead(status, {
    'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff',
    'X-Request-ID': requestId,
  })
  response.end(JSON.stringify(body ?? { apiVersion: 'v1', kind: 'Status', status: 'Failure', reason: reason[status], code: status }))
}

// The shared listener accepts only gateway tokens. It knows neither Console sessions nor Portal authentication.
export function createAccessGateway({ profile, authorize, audit, target, pathPrefix = '' }) {
  return async (request, response) => {
    const requestId = randomUUID()
    let grant
    let operation
    const event = (outcome, status, upstreamAuditId) =>
      audit({ requestId, grant, operation: operation?.kind, outcome, status, upstreamAuditId })
    try {
      const raw = request.url ?? ''
      // Traefik preserves the URI. Only the canonical listener accepts this exact prefix.
      const path = !pathPrefix || raw.startsWith(pathPrefix + '/') ? raw.slice(pathPrefix.length) : ''
      operation = path && raw.length <= 5000 ? readOperation(path, profile.namespace) : null
      const authorization = request.headers.authorization
      const token = typeof authorization === 'string' && authorization.startsWith('Bearer ') && authorization.slice(7)
      const hasUntrustedHeaders = Object.keys(request.headers).some(header =>
        header.startsWith('impersonate-') || ['origin', 'cookie', 'upgrade', 'transfer-encoding'].includes(header))
      if (request.method !== 'GET' || !operation || hasUntrustedHeaders ||
        (request.headers['content-length'] !== undefined && request.headers['content-length'] !== '0')) {
        await event('denied', 403)
        return send(response, 403, null, requestId)
      }
      if (!token || !GATEWAY_TOKEN.test(token) || (request.headersDistinct?.authorization?.length ?? 1) !== 1) {
        await event('denied', 401)
        return send(response, 401, null, requestId)
      }
      grant = await authorize(token)
      if (!grant || grant.revision !== profile.revision || grant.username !== profile.username) {
        await event('denied', 403)
        return send(response, 403, null, requestId)
      }
      await event('authorized', null)
      const { status, body, upstreamAuditId } = await target.read(operation)
      const confirmed = await authorize(token)
      if (confirmed?.grantId !== grant.grantId || confirmed?.revision !== profile.revision || confirmed?.username !== profile.username) {
        await event('denied', 403, upstreamAuditId)
        return send(response, 403, null, requestId)
      }
      await event('completed', status, upstreamAuditId)
      send(response, status, body, requestId)
    } catch {
      try { await event('unavailable', 503) } catch { /* A failed audit never returns data. */ }
      send(response, 503, null, requestId)
    }
  }
}
