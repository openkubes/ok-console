// @vitest-environment node
import { describe, expect, it, vi } from 'vitest'
import { createKubernetesDecisions, reviewRequest, serviceAccountPrincipal } from './kubernetesDecisions.mjs'

const entry = (namespace: string | null, principal: unknown = { kind: 'ServiceAccount', name: 'dev-a', uid: 'uid-a' }) =>
  ({ method: 'Local', identityId: 'dev-1', clusterId: 'cluster-a', namespace, principal, environmentId: 'dev', tenantId: 'operators' })
const allow = (value: boolean) => ({ status: 201, json: { status: { allowed: value } } })

describe('R1 Kubernetes decisions (LocalSubjectAccessReview)', () => {
  it('reviews the exact ServiceAccount principal with verb list on the exact resource in the assigned namespace', () => {
    const principal = serviceAccountPrincipal({ name: 'dev-a', uid: 'uid-a' })
    expect(principal).toEqual({ user: 'system:serviceaccount:openkubes-access:dev-a', uid: 'uid-a',
      groups: ['system:serviceaccounts', 'system:serviceaccounts:openkubes-access', 'system:authenticated'] })
    expect(reviewRequest('ns-a', principal, { group: 'apps', resource: 'deployments' })).toEqual({
      method: 'POST', path: '/apis/authorization.k8s.io/v1/namespaces/ns-a/localsubjectaccessreviews',
      body: { apiVersion: 'authorization.k8s.io/v1', kind: 'LocalSubjectAccessReview',
        spec: { ...principal, resourceAttributes: { namespace: 'ns-a', verb: 'list', group: 'apps', resource: 'deployments' } } },
    })
  })

  it('allows only what Kubernetes allows; errors, non-201, denied and missing answers deny', async () => {
    const call = vi.fn(async (_cluster: string, review: { body: { spec: { resourceAttributes: { resource: string } } } }) => {
      const resource = review.body.spec.resourceAttributes.resource
      if (resource === 'pods') return allow(true)
      if (resource === 'deployments') return { status: 201, json: { status: { allowed: true, denied: true } } }
      if (resource === 'events') throw new Error('timeout')
      if (resource === 'replicasets') return { status: 403, json: {} }
      return allow(false)
    })
    const permitted = await createKubernetesDecisions({ call })([entry('ns-a')])
    expect(['pods', 'deployments', 'events', 'replicasets', 'virtualmachines'].map(key => permitted('cluster-a', 'ns-a', key))).toEqual([true, false, false, false, false])
    expect(permitted('cluster-a', 'ns-b', 'pods')).toBe(false)
    expect(permitted('cluster-b', 'ns-a', 'pods')).toBe(false)
  })

  it('never reviews Gateway users, namespace-less or malformed principals (they stay denied)', async () => {
    const call = vi.fn(async () => allow(true))
    const permitted = await createKubernetesDecisions({ call })([entry(null), entry('ns-a', { kind: 'User', name: 'ok-access:x' }), entry('ns-a', { kind: 'ServiceAccount', name: 'x' })])
    expect(call).not.toHaveBeenCalled()
    expect(permitted('cluster-a', 'ns-a', 'pods')).toBe(false)
  })

  it('caches a decision for at most the TTL and bounds the work per response', async () => {
    let time = 0
    const call = vi.fn(async () => allow(true))
    const decisions = createKubernetesDecisions({ call, ttlMs: 30_000, now: () => time })
    await decisions([entry('ns-a')])
    await decisions([entry('ns-a')])
    expect(call).toHaveBeenCalledTimes(5)
    time = 30_000
    await decisions([entry('ns-a')])
    expect(call).toHaveBeenCalledTimes(10)
    const bounded = createKubernetesDecisions({ call: vi.fn(async () => allow(true)), limit: 3 })
    const permitted = await bounded([entry('ns-a')])
    expect(['deployments', 'replicasets', 'pods', 'events', 'virtualmachines'].filter(key => permitted('cluster-a', 'ns-a', key))).toHaveLength(3)
  })
})
