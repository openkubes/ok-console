// @vitest-environment node
import { describe, expect, it, vi } from 'vitest'
import { combineDecisions, createGatewayDecisions, DECISION_TTL_MS, GATEWAY_CONCURRENCY, createKubernetesDecisions, MAX_ASSIGNED_NAMESPACES_PER_REQUEST, MAX_DECISIONS_PER_REQUEST, NATIVE_CONCURRENCY, reviewRequest, serviceAccountPrincipal } from './kubernetesDecisions.mjs'
import { RESOURCES } from './assignments.mjs'

const KINDS = Object.keys(RESOURCES).length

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

  it('OK-270: an allowed answer that carries an evaluationError denies (stricter Resource Explorer gate)', async () => {
    const call = vi.fn(async (_cluster: string, review: { body: { spec: { resourceAttributes: { resource: string } } } }) =>
      review.body.spec.resourceAttributes.resource === 'pods'
        ? { status: 201, json: { status: { allowed: true, evaluationError: 'webhook authorizer unavailable' } } }
        : review.body.spec.resourceAttributes.resource === 'services'
          ? { status: 201, json: { status: { allowed: true, evaluationError: '' } } }
          : allow(true))
    const permitted = await createKubernetesDecisions({ call })([entry('ns-a')])
    expect(permitted('cluster-a', 'ns-a', 'pods')).toBe(false)
    expect(permitted('cluster-a', 'ns-a', 'services')).toBe(true)
    expect(permitted('cluster-a', 'ns-a', 'deployments')).toBe(true)
  })

  it('OK-270 decideOnce: one uncached review with the same principal binding, allowlisted attributes only', async () => {
    const call = vi.fn(async () => allow(true))
    const decisions = createKubernetesDecisions({ call })
    const account = { name: 'dev-a', uid: 'uid-a' }
    expect(await decisions.decideOnce('cluster-a', 'ns-a', account, { verb: 'get', group: 'apps', resource: 'deployments', name: 'web' })).toBe(true)
    expect(await decisions.decideOnce('cluster-a', 'ns-a', account, { verb: 'get', group: 'apps', resource: 'deployments', name: 'web' })).toBe(true)
    expect(call).toHaveBeenCalledTimes(2)
    expect(call.mock.calls[0]).toEqual(['cluster-a', { ...reviewRequest('ns-a', serviceAccountPrincipal(account), RESOURCES.deployments),
      body: { apiVersion: 'authorization.k8s.io/v1', kind: 'LocalSubjectAccessReview', spec: { ...serviceAccountPrincipal(account),
        resourceAttributes: { namespace: 'ns-a', verb: 'get', group: 'apps', resource: 'deployments', name: 'web' } } } }])
    call.mockClear()
    for (const [namespace, who, attributes] of [
      ['ns-a', account, { verb: 'create', group: 'apps', resource: 'deployments' }],
      ['ns-a', account, { verb: 'get', group: '', resource: 'secrets' }],
      ['ns-a', account, { verb: 'get', group: 'apps', resource: 'deployments', name: '../x' }],
      ['ns-a', account, { verb: 'get', group: 'apps', resource: 'deployments', subresource: 'scale' }],
      ['', account, { verb: 'list', group: 'apps', resource: 'deployments' }],
      ['ns-a', { name: 'dev-a' }, { verb: 'list', group: 'apps', resource: 'deployments' }],
    ] as const) expect(await decisions.decideOnce('cluster-a', namespace, who, attributes)).toBe(false)
    expect(call).not.toHaveBeenCalled()
  })

  it('OK-270 decideOnce: unready issuer, errors, evaluationError and saturation deny', async () => {
    const account = { name: 'dev-a', uid: 'uid-a' }
    const attrs = { verb: 'list', group: 'apps', resource: 'deployments' }
    expect(await createKubernetesDecisions({ call: async () => allow(true), ready: () => false }).decideOnce('cluster-a', 'ns-a', account, attrs)).toBe(false)
    expect(await createKubernetesDecisions({ call: async () => { throw new Error('timeout') } }).decideOnce('cluster-a', 'ns-a', account, attrs)).toBe(false)
    expect(await createKubernetesDecisions({ call: async () => ({ status: 201, json: { status: { allowed: true, evaluationError: 'x' } } }) })
      .decideOnce('cluster-a', 'ns-a', account, attrs)).toBe(false)
    let release = () => {}
    const gate = new Promise<void>(resolve => { release = resolve })
    const decisions = createKubernetesDecisions({ concurrency: 2, call: async () => { await gate; return allow(true) } })
    const pending = [decisions.decideOnce('cluster-a', 'ns-a', account, attrs), decisions.decideOnce('cluster-a', 'ns-a', account, attrs)]
    expect(await decisions.decideOnce('cluster-a', 'ns-a', account, attrs)).toBe(false)
    release()
    expect(await Promise.all(pending)).toEqual([true, true])
    expect(await decisions.decideOnce('cluster-a', 'ns-a', account, attrs)).toBe(true)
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
    expect(call).toHaveBeenCalledTimes(KINDS)
    time = 30_000
    await decisions([entry('ns-a')])
    expect(call).toHaveBeenCalledTimes(2 * KINDS)
    const bounded = createKubernetesDecisions({ call: vi.fn(async () => allow(true)), limit: 3 })
    const permitted = await bounded([entry('ns-a')])
    expect(Object.keys(RESOURCES).filter(key => permitted('cluster-a', 'ns-a', key))).toHaveLength(3)
  })

  it('OK-269 B: the ordinary freshness window is 10 s (changes made outside the Console)', () => {
    expect(DECISION_TTL_MS).toBe(10_000)
  })

  it('OK-269 B: an unready issuer denies even with a warm cache, and its cached decisions are dropped', async () => {
    let ready = true
    const call = vi.fn(async () => allow(true))
    const decisions = createKubernetesDecisions({ call, ready: () => ready })
    expect((await decisions([entry('ns-a')]))('cluster-a', 'ns-a', 'pods')).toBe(true)
    ready = false
    expect((await decisions([entry('ns-a')]))('cluster-a', 'ns-a', 'pods')).toBe(false)
    expect(call).toHaveBeenCalledTimes(KINDS)
    // Back to ready: nothing from before is reused; Kubernetes is asked again.
    ready = true
    expect((await decisions([entry('ns-a')]))('cluster-a', 'ns-a', 'pods')).toBe(true)
    expect(call).toHaveBeenCalledTimes(2 * KINDS)
    // A throwing readiness check counts as unready.
    const throwing = createKubernetesDecisions({ call, ready: () => { throw new Error('x') } })
    expect((await throwing([entry('ns-a')]))('cluster-a', 'ns-a', 'pods')).toBe(false)
  })

  it('OK-269 B: forget drops the cached decisions of exactly one withdrawn ServiceAccount on one cluster', async () => {
    const call = vi.fn(async () => allow(true))
    const decisions = createKubernetesDecisions({ call })
    const other = { kind: 'ServiceAccount', name: 'dev-b', uid: 'uid-b' }
    await decisions([entry('ns-a'), entry('ns-a', other)])
    expect(call).toHaveBeenCalledTimes(2 * KINDS)
    decisions.forget('cluster-a', 'dev-a')
    await decisions([entry('ns-a'), entry('ns-a', other)])
    expect(call).toHaveBeenCalledTimes(3 * KINDS)
    decisions.forget('cluster-b', 'dev-b')
    await decisions([entry('ns-a', other)])
    expect(call).toHaveBeenCalledTimes(3 * KINDS)
    decisions.forget('cluster-a')
    await decisions([entry('ns-a'), entry('ns-a', other)])
    expect(call).toHaveBeenCalledTimes(5 * KINDS)
  })

  it('OK-269 B: a replaced ServiceAccount (new UID) never reuses an earlier decision', async () => {
    const call = vi.fn(async () => allow(true))
    const decisions = createKubernetesDecisions({ call })
    await decisions([entry('ns-a')])
    await decisions([entry('ns-a', { kind: 'ServiceAccount', name: 'dev-a', uid: 'uid-a2' })])
    expect(call).toHaveBeenCalledTimes(2 * KINDS)
  })

  it('reviews every resource-inventory kind for up to 64 assigned namespaces, concurrency-limited, and stays bounded beyond', async () => {
    expect(Object.keys(RESOURCES)).toEqual(['pods', 'deployments', 'replicasets', 'statefulsets', 'daemonsets', 'services', 'jobs',
      'cronjobs', 'persistentvolumeclaims', 'events', 'ingresses', 'networkpolicies', 'horizontalpodautoscalers', 'poddisruptionbudgets',
      'serviceaccounts', 'virtualmachines'])
    expect(MAX_ASSIGNED_NAMESPACES_PER_REQUEST).toBe(64)
    expect(MAX_DECISIONS_PER_REQUEST).toBe(KINDS * MAX_ASSIGNED_NAMESPACES_PER_REQUEST)
    let inFlight = 0
    let peak = 0
    const call = vi.fn(async () => {
      inFlight += 1
      peak = Math.max(peak, inFlight)
      await new Promise(resolve => setTimeout(resolve, 0))
      inFlight -= 1
      return allow(true)
    })
    const namespaces = Array.from({ length: 70 }, (_, index) => `ns-${index}`)
    const permitted = await createKubernetesDecisions({ call })(namespaces.map(namespace => entry(namespace)))
    expect(call).toHaveBeenCalledTimes(MAX_DECISIONS_PER_REQUEST)
    expect(peak).toBeLessThanOrEqual(NATIVE_CONCURRENCY)
    expect(Object.keys(RESOURCES).every(key => permitted('cluster-a', 'ns-63', key))).toBe(true)
    expect(Object.keys(RESOURCES).some(key => permitted('cluster-a', 'ns-64', key))).toBe(false)
  })

  it('asks one review per distinct tuple when several assignments name the same namespace', async () => {
    const call = vi.fn(async () => allow(true))
    await createKubernetesDecisions({ call })([entry('ns-a'), entry('ns-a'), entry('ns-b')])
    expect(call).toHaveBeenCalledTimes(2 * KINDS)
  })
})

describe('R1 Kubernetes decisions (Local Gateway SelfSubjectAccessReview)', () => {
  const user = { kind: 'User', name: 'ok-access:dev' }
  it('asks the Gateway only for User principals with a namespace and caches the decision', async () => {
    let clock = 0
    const review = vi.fn(async (_entry: unknown, key: string) => key === 'pods')
    const permittedFor = createGatewayDecisions({ review, now: () => clock })
    const permitted = await permittedFor([entry('ns-a', user), entry(null, user), entry('ns-b')])
    expect(review).toHaveBeenCalledTimes(KINDS)
    expect(permitted('cluster-a', 'ns-a', 'pods')).toBe(true)
    expect(permitted('cluster-a', 'ns-a', 'deployments')).toBe(false)
    expect(permitted('cluster-a', 'ns-b', 'pods')).toBe(false)
    await permittedFor([entry('ns-a', user)])
    expect(review).toHaveBeenCalledTimes(KINDS)
    clock = 30_001
    await permittedFor([entry('ns-a', user)])
    expect(review).toHaveBeenCalledTimes(2 * KINDS)
  })

  it('OK-269 B: an inactive Gateway denies even with a warm cache', async () => {
    let ready = true
    const review = vi.fn(async () => true)
    const permittedFor = createGatewayDecisions({ review, ready: () => ready })
    expect((await permittedFor([entry('ns-a', user)]))('cluster-a', 'ns-a', 'pods')).toBe(true)
    ready = false
    expect((await permittedFor([entry('ns-a', user)]))('cluster-a', 'ns-a', 'pods')).toBe(false)
    ready = true
    await permittedFor([entry('ns-a', user)])
    expect(review).toHaveBeenCalledTimes(2 * KINDS)
  })

  it('denies on errors and non-true answers', async () => {
    const permitted = await createGatewayDecisions({ review: async (_entry: unknown, key: string) => {
      if (key === 'pods') throw new Error('worker unavailable')
      return key === 'events' ? 'yes' : false
    } })([entry('ns-a', user)])
    for (const key of ['pods', 'events', 'deployments']) expect(permitted('cluster-a', 'ns-a', key)).toBe(false)
  })

  it('combines sources: any allow allows, a failing source contributes nothing', async () => {
    const permitted = await combineDecisions(
      async () => (_c: string, _n: string, key: string) => key === 'pods',
      async () => { throw new Error('down') },
      async () => (_c: string, _n: string, key: string) => key === 'events',
    )([])
    expect(permitted('c', 'n', 'pods')).toBe(true)
    expect(permitted('c', 'n', 'events')).toBe(true)
    expect(permitted('c', 'n', 'deployments')).toBe(false)
  })

  it('never has more than GATEWAY_CONCURRENCY reviews in flight, so the worker never refuses one as overload', async () => {
    let inFlight = 0, peak = 0
    const review = vi.fn(async () => { inFlight++; peak = Math.max(peak, inFlight); await new Promise(r => setTimeout(r, 2)); inFlight--; return true })
    const permitted = await createGatewayDecisions({ review })([entry('ns-a', user)])
    expect(peak).toBeLessThanOrEqual(GATEWAY_CONCURRENCY)
    expect(review.mock.calls.length).toBeGreaterThan(GATEWAY_CONCURRENCY)
    expect(permitted('cluster-a', 'ns-a', 'events')).toBe(true)
  })
})
