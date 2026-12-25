import { describe, expect, it, vi } from 'vitest'
import { createAccessGateway } from './http.mjs'
import { readOperation, REVIEW_RESOURCES, reviewBody, upstreamPath } from './operations.mjs'
import { RESOURCES } from '../bff/security/assignments.mjs'

const namespace = 'approved'
const pods = '/api/v1/namespaces/approved/pods'
const token = 'okg_v1_' + 'A'.repeat(43)
const profile = { namespace, revision: 'pinned-revision', username: 'ok-access:fixed' }

describe('Kubernetes access operation policy', () => {
  it('builds R1 SelfSubjectAccessReviews only for the reviewed resources in the profile namespace', () => {
    expect(REVIEW_RESOURCES).toEqual(RESOURCES)
    expect(upstreamPath({ kind: 'review', resource: 'deployments' }, namespace)).toBe('/apis/authorization.k8s.io/v1/selfsubjectaccessreviews')
    expect(reviewBody({ kind: 'review', resource: 'deployments', namespace: 'other' }, namespace)).toEqual({
      apiVersion: 'authorization.k8s.io/v1', kind: 'SelfSubjectAccessReview',
      spec: { resourceAttributes: { namespace, verb: 'list', group: 'apps', resource: 'deployments' } } })
    for (const resource of ['secrets', 'constructor', '__proto__', '', undefined]) {
      expect(upstreamPath({ kind: 'review', resource }, namespace)).toBeNull()
      expect(reviewBody({ kind: 'review', resource }, namespace)).toBeNull()
    }
    expect(reviewBody({ kind: 'listPods', limit: 1, cursor: null }, namespace)).toBeNull()
  })

  it.each([
    ['/api?timeout=32s', '/api'],
    [pods, pods + '?limit=100'],
    [pods + '?limit=500&timeout=8s&continue=YWJj', pods + '?limit=500&continue=YWJj'],
    [pods + '/named-pod', pods + '/named-pod'],
  ])('reconstructs the bounded upstream API operation for %s', (raw, expected) => {
    expect(upstreamPath(readOperation(raw, namespace), namespace)).toBe(expected)
  })

  it.each([
    '/api/v1/namespaces/other/pods', '/api/v1/namespaces/approved/secrets', pods + '/pod/log',
    pods + '/pod/exec', pods + '?watch=true', pods + '?limit=501', pods + '?limit=1&limit=2',
    pods + '?resourceVersion=1', '/api?timeout=0s', pods + '?continue=x%2fy', pods + '/pods/extra',
    '/apis/authorization.k8s.io/v1/selfsubjectaccessreviews',
  ])('rejects unsupported access to %s', raw => expect(readOperation(raw, namespace)).toBeNull())
})

type Grant = { revision: string; username: string; grantId: string }
type UpstreamResponse = { status: number; body: { kind: string; items: unknown[] }; upstreamAuditId?: string }

const setup = (outcome: Grant = { revision: profile.revision, username: profile.username, grantId: 'bound' }, pathPrefix = '') => {
  const authorize = vi.fn(async (): Promise<Grant | null> => outcome)
  const audit = vi.fn(async () => {})
  const target = { read: vi.fn(async (): Promise<UpstreamResponse> => ({ status: 200, body: { kind: 'PodList', items: [] } })) }
  const handler = createAccessGateway({ profile, authorize, audit, target, pathPrefix })
  const response = { writeHead: vi.fn(), end: vi.fn(), destroyed: false }
  const request = { url: pods, method: 'GET', headers: { authorization: `Bearer ${token}` } as Record<string, string> }
  return { authorize, audit, target, handler, request, response }
}
describe('Kubernetes access credential and audit boundary', () => {
  it('routes only the literal canonical prefix and never accepts a Console cookie', async () => {
    const prefix = '/ok258-kubernetes'
    const { handler, request, response, authorize, target } = setup(undefined, prefix)
    for (const url of [pods, prefix + 'suffix' + pods, '/ok258%2dkubernetes' + pods]) {
      await handler({ ...request, url }, response)
      expect(response.writeHead).toHaveBeenLastCalledWith(403, expect.anything())
    }
    await handler({ ...request, url: prefix + pods, headers: { ...request.headers, cookie: 'console=session' } }, response)
    expect(authorize).not.toHaveBeenCalled()
    expect(target.read).not.toHaveBeenCalled()
    await handler({ ...request, url: prefix + pods }, response)
    expect(response.writeHead).toHaveBeenLastCalledWith(200, expect.anything())
  })

  it('audits before forwarding and rechecks authorization before sending the response', async () => {
    const { handler, request, response, authorize, audit, target } = setup()
    await handler(request, response)
    expect(authorize).toHaveBeenCalledTimes(2)
    expect(audit.mock.invocationCallOrder[0]).toBeLessThan(target.read.mock.invocationCallOrder[0])
    expect(audit.mock.invocationCallOrder[1]).toBeLessThan(response.writeHead.mock.invocationCallOrder[0])
    expect(response.writeHead).toHaveBeenCalledWith(200, expect.anything())
  })

  it.each(['impersonate-user', 'impersonate-group', 'impersonate-extra-tenant', 'cookie', 'origin', 'upgrade'])(
    'rejects client-controlled credential or transport header %s', async header => {
      const { handler, request, response, authorize, target } = setup()
      request.headers[header] = 'unexpected'
      await handler(request, response)
      expect(response.writeHead).toHaveBeenCalledWith(403, expect.anything())
      expect(authorize).not.toHaveBeenCalled()
      expect(target.read).not.toHaveBeenCalled()
    },
  )

  it('denies a token scoped to a different profile or identity', async () => {
    const { handler, request, response, target } = setup({ revision: 'previous', username: 'other', grantId: 'old' })
    await handler(request, response)
    expect(response.writeHead).toHaveBeenCalledWith(403, expect.anything())
    expect(target.read).not.toHaveBeenCalled()
  })

  it.each([
    ['revoked', null],
    ['replaced', { revision: profile.revision, username: profile.username, grantId: 'replacement' }],
  ] as const)('withholds the upstream body when the grant is %s during a read', async (_case, confirmation) => {
    const { handler, request, response, authorize, audit, target } = setup()
    const upstreamAuditId = 'c3b2613e-3863-41bd-babb-cc672898b53d'
    authorize.mockResolvedValueOnce({ revision: profile.revision, username: profile.username, grantId: 'bound' })
      .mockResolvedValueOnce(confirmation)
    target.read.mockResolvedValueOnce({ status: 200, body: { kind: 'PodList', items: [] }, upstreamAuditId })
    await handler(request, response)
    expect(target.read).toHaveBeenCalledOnce()
    expect(response.writeHead).toHaveBeenCalledWith(403, expect.anything())
    expect(response.end.mock.calls.flat().join('')).not.toContain('PodList')
    expect(audit).toHaveBeenLastCalledWith(expect.objectContaining({ outcome: 'denied', status: 403, upstreamAuditId }))
  })

  it('returns no upstream data when authorization expires during a read', async () => {
    const { handler, request, response, authorize } = setup()
    authorize.mockResolvedValueOnce({ revision: profile.revision, username: profile.username, grantId: 'bound' })
      .mockRejectedValueOnce(new Error('session store unavailable'))
    await handler(request, response)
    expect(response.writeHead).toHaveBeenCalledWith(503, expect.anything())
    expect(response.end.mock.calls.flat().join('')).not.toContain('PodList')
  })

  it('fails closed when the durable audit write fails', async () => {
    const { handler, request, response, target, audit } = setup()
    audit.mockRejectedValue(new Error('audit not writable'))
    await handler(request, response)
    expect(response.writeHead).toHaveBeenCalledWith(503, expect.anything())
    expect(target.read).not.toHaveBeenCalled()
  })
})
