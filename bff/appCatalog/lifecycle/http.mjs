// App Catalog M2 HTTP (docs/architecture/app-catalog-m2.md §8, §10, §12). Mounted by the App Catalog handler under
// /api/console/v0/catalog/deployments; only with `app-catalog` enabled and native personal access configured.
//
//   GET  …/deployments                 deployments the reader may see (R1 list apps/deployments, or inventory.all)
//   GET  …/deployments/targets         the reader's own assigned clusters and namespaces (install drawer)
//   GET  …/deployments/rejected        rejected preflights: the actor's own, all for a Super Admin
//   GET  …/deployments/<id>/history    sanitized history of one deployment
//   POST …/deployments/preflight       { clusterId, namespace, action, sourceId, app, ref, environment, deploymentId }  CSRF
//   POST …/deployments/confirm         { planId, typedName }                                                         CSRF
//   POST …/deployments/<id>/recheck    explicit personal re-check                                                     CSRF
//
// No values input exists (F4): unknown body fields are refused. Responses carry no token, anchor, Secret object, lookup
// data, NOTES or raw Helm/API error.
import { LifecycleError } from './service.mjs'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const CLUSTER = /^cluster-[a-z0-9-]{1,63}$/
const NAME = /^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?$/
const REF = /^[A-Za-z0-9._\/-]{1,200}$/
const PREFLIGHT_FIELDS = ['clusterId', 'namespace', 'action', 'sourceId', 'app', 'ref', 'environment', 'deploymentId']

const bad = (message, details) => { throw new LifecycleError(400, 'VALIDATION_FAILED', message, details) }
function only(body, allowed) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) bad('Send a JSON object.')
  const unknown = Object.keys(body).filter(key => !allowed.includes(key))
  if (unknown.length) bad(`Unknown fields: ${unknown.join(', ')}. Values are taken from Git only.`)
}
const optional = (value, pattern) => value === undefined || value === null ? undefined
  : typeof value === 'string' && pattern.test(value) ? value : bad('Check the request fields.')

export function createLifecycleRoutes({ service, scopeFor, targetsFor, superAdmin }) {
  return async function lifecycleRoute({ segments, method, request, verify, reply, readJson, correlationId }) {
    if (segments[0] !== 'deployments') return false
    const rest = segments.slice(1)
    if (method === 'GET' && rest.length === 0) {
      const context = await verify(request, 'platform.read')
      return reply(200, { data: { deployments: await service.list({ scope: await scopeFor(context) }) } })
    }
    if (method === 'GET' && rest.length === 1 && rest[0] === 'targets') {
      const context = await verify(request, 'platform.read')
      return reply(200, { data: { targets: await targetsFor(context) } })
    }
    if (method === 'GET' && rest.length === 1 && rest[0] === 'rejected') {
      const context = await verify(request, 'platform.read')
      return reply(200, { data: { rejected: await service.rejected({ context, superAdmin: superAdmin(context) }) } })
    }
    if (method === 'GET' && rest.length === 2 && rest[1] === 'history') {
      if (!UUID.test(rest[0])) throw new LifecycleError(404, 'NOT_FOUND', 'Unknown deployment.')
      const context = await verify(request, 'platform.read')
      return reply(200, { data: await service.history({ scope: await scopeFor(context), deploymentId: rest[0] }) })
    }
    if (method === 'POST' && rest.length === 1 && rest[0] === 'preflight') {
      const context = await verify(request, 'platform.read', { write: true })
      const body = await readJson(request, 16 * 1024)
      only(body, PREFLIGHT_FIELDS)
      const input = {
        clusterId: optional(body.clusterId, CLUSTER), namespace: optional(body.namespace, NAME), action: body.action,
        sourceId: optional(body.sourceId, UUID), app: optional(body.app, NAME), ref: optional(body.ref, REF),
        environment: optional(body.environment, NAME), deploymentId: optional(body.deploymentId, UUID),
      }
      if (!['install', 'upgrade', 'uninstall'].includes(input.action)) bad('Choose install, upgrade or uninstall.')
      if (input.action === 'install' && (!input.clusterId || !input.namespace || !input.sourceId || !input.app)) bad('Choose a cluster, namespace and app.')
      if (input.action !== 'install' && !input.deploymentId) bad('Choose a deployment.')
      return reply(200, { data: await service.preflight({ incoming: request, context, ...input, correlationId }) })
    }
    if (method === 'POST' && rest.length === 1 && rest[0] === 'confirm') {
      const context = await verify(request, 'platform.read', { write: true })
      const body = await readJson(request, 4 * 1024)
      only(body, ['planId', 'typedName'])
      if (typeof body.planId !== 'string' || !/^[0-9a-f]{32}$/.test(body.planId)) bad('Preview again.')
      if (body.typedName !== undefined && (typeof body.typedName !== 'string' || body.typedName.length > 63)) bad('Type the release name.')
      return reply(200, { data: await service.confirm({ incoming: request, context, planId: body.planId, typedName: body.typedName, correlationId }) })
    }
    if (method === 'POST' && rest.length === 2 && rest[1] === 'recheck') {
      if (!UUID.test(rest[0])) throw new LifecycleError(404, 'NOT_FOUND', 'Unknown deployment.')
      const context = await verify(request, 'platform.read', { write: true })
      return reply(200, { data: await service.recheck({ incoming: request, context, deploymentId: rest[0], correlationId }) })
    }
    throw new LifecycleError(404, 'NOT_FOUND', 'Unknown deployment route.')
  }
}
