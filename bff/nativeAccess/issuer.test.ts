// @vitest-environment node
import { describe, expect, it, vi } from 'vitest'
import { checkIssuerToken, createIssuer, createIssuerRegistry, IssuerUnavailable, issuerKey } from './issuer.mjs'

const uid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`
const AUD = 'https://kubernetes.default.svc.cluster.local'
const T0 = 1_800_000_000

type Native = { clusterId: string, routeId: string, enrollmentId: string, serviceAccount: { name: string, uid: string },
  audience: string, seedFile: string, generation: string, enabled: boolean, tenantId?: string }
const profile = (n: number, overrides: Partial<Native> = {}) => ({
  clusterUid: uid(100 + n), apiServer: `https://cluster-${n}.invalid:6443`, apiCa: Buffer.from(`ca-${n}`).toString('base64'),
  nativeIssuer: { clusterId: `cluster-c${n}`, routeId: `route-${n}`, enrollmentId: uid(200 + n), tenantId: 'tenant',
    // Identical subject and audience on every cluster: isolation must come from the bound identity, not the name.
    serviceAccount: { name: 'console-issuer', uid: uid(300 + n) }, audience: AUD, seedFile: `/seed/${n}`,
    generation: String(n).repeat(64).slice(0, 64), enabled: true, ...overrides },
})
const jwt = (claims: Record<string, unknown>) => ['e30', Buffer.from(JSON.stringify(claims)).toString('base64url'), 'sig'].join('.')
const token = (p: ReturnType<typeof profile>, { iat = T0, life = 3600, sub, saUid, aud }: { iat?: number, life?: number, sub?: string, saUid?: string, aud?: unknown } = {}) => jwt({
  sub: sub ?? `system:serviceaccount:openkubes-system:${p.nativeIssuer.serviceAccount.name}`, aud: aud ?? [AUD], iat, nbf: iat, exp: iat + life,
  'kubernetes.io': { namespace: 'openkubes-system', serviceaccount: { name: p.nativeIssuer.serviceAccount.name, uid: saUid ?? p.nativeIssuer.serviceAccount.uid } },
})

type Custody = { load: (p: unknown) => Promise<string | undefined>, save: (p: unknown, t: string, c: { exp: number }) => Promise<boolean>, forget: (p: unknown) => Promise<void> }
const memoryCustody = (initial?: string) => {
  const store: { token?: string } = { token: initial }
  return { store, custody: {
    load: vi.fn(async () => store.token), save: vi.fn(async (_p: unknown, t: string) => { store.token = t; return true }),
    forget: vi.fn(async () => { store.token = undefined }) } satisfies Custody }
}

function harness(p: ReturnType<typeof profile>, seed: string, respond?: (target: { apiOrigin: string }, bearer: string) => Promise<unknown>, custody?: Custody) {
  let clock = T0 * 1000
  const timers: { fn: () => void, at: number }[] = []
  let current = seed
  const readSeed = vi.fn(async () => current)
  const request = vi.fn(async (target: { apiOrigin: string }, options: { bearer: string }) =>
    respond ? respond(target, options.bearer) : { status: 201, json: { status: { token: token(p, { iat: Math.floor(clock / 1000) }) } } })
  const issuer = createIssuer(p, {
    request, readSeed, now: () => clock,
    schedule: (fn: () => void, ms: number) => { const timer = { fn, at: clock + ms }; timers.push(timer); return timer },
    cancel: (timer: unknown) => { const i = timers.indexOf(timer as never); if (i >= 0) timers.splice(i, 1) },
    ...(custody ? { custody } : {}),
  })
  const advance = async (ms: number) => {
    clock += ms
    for (const timer of timers.filter(t => t.at <= clock)) { timers.splice(timers.indexOf(timer), 1); timer.fn() }
    await new Promise(resolve => setTimeout(resolve, 0))
  }
  return { issuer, request, advance, timers, readSeed, setSeed: (next: string) => { current = next }, now: () => clock }
}

describe('native issuer custody checks', () => {
  const p = profile(1)
  it('accepts the exact issuer subject, ServiceAccount UID and audience within one hour', () => {
    expect(checkIssuerToken(p.nativeIssuer, token(p), T0)).toMatchObject({ exp: T0 + 3600 })
  })
  it.each([
    ['another ServiceAccount', { sub: 'system:serviceaccount:openkubes-system:other' }],
    ['the same name on another cluster (UID)', { saUid: uid(999) }],
    ['a foreign audience', { aud: ['vault'] }],
    ['two audiences', { aud: [AUD, 'vault'] }],
    ['a lifetime above one hour', { life: 3601 }],
    ['an expired token', { iat: T0 - 7200 }],
  ])('rejects %s', (_, overrides) => {
    expect(() => checkIssuerToken(p.nativeIssuer, token(p, overrides), T0)).toThrow(IssuerUnavailable)
  })
  it('rejects a non-JWT seed', () => expect(() => checkIssuerToken(p.nativeIssuer, 'not-a-token', T0)).toThrow(IssuerUnavailable))
})

describe('native issuer lifecycle', () => {
  it('starts from a valid seed and renews when one third of the lifetime remains, without credential reads', async () => {
    const p = profile(1)
    const { issuer, request, advance } = harness(p, token(p) + '\n')
    expect(await issuer.start()).toBe(true)
    await advance(2399_000)
    expect(request).not.toHaveBeenCalled()
    await advance(1_000)
    expect(request).toHaveBeenCalledOnce()
    expect(request.mock.calls[0][1]).toMatchObject({ method: 'POST', path: '/api/v1/namespaces/openkubes-system/serviceaccounts/console-issuer/token',
      body: { spec: { audiences: [AUD], expirationSeconds: 3600 } } })
    // Still ready after the seed has expired: each renewed token is renewed again at two thirds of its lifetime.
    await advance(2000_000)
    await advance(1000_000)
    expect(request).toHaveBeenCalledTimes(2)
    await advance(1000_000)
    expect(issuer.ready()).toBe(true)
  })

  it('stays unready after a restart whose mounted seed has expired, and adopts a reseed without a restart (OK-269 Q3)', async () => {
    const p = profile(1)
    const { issuer, request, advance, timers, readSeed, setSeed, now } = harness(p, token(p, { iat: T0 - 4000 }))
    expect(await issuer.start()).toBe(false)
    await expect(issuer.call({ method: 'GET', path: '/api' })).rejects.toThrow(IssuerUnavailable)
    // Unready: only the mounted seed is read again, every 30 s; Kubernetes is never called with an expired token.
    await advance(30_000)
    await advance(30_000)
    expect(readSeed).toHaveBeenCalledTimes(3)
    expect(request).not.toHaveBeenCalled()
    expect(issuer.ready()).toBe(false)
    // A foreign seed is never adopted.
    setSeed(token(p, { iat: Math.floor(now() / 1000), saUid: uid(999) }))
    await advance(30_000)
    expect(issuer.ready()).toBe(false)
    // The cluster owner reseeds: adopted at the next check, renewal planned from it, and the seed is no longer read.
    setSeed(token(p, { iat: Math.floor(now() / 1000) }))
    await advance(30_000)
    expect(issuer.ready()).toBe(true)
    const reads = readSeed.mock.calls.length
    // Renewal is planned from the adopted seed's own iat (issued 30 s before it was adopted).
    expect(timers.map(timer => timer.at - now())).toEqual([2370_000])
    await advance(2370_000)
    expect(request).toHaveBeenCalledOnce()
    expect(readSeed).toHaveBeenCalledTimes(reads)
    expect(issuer.ready()).toBe(true)
  })

  it('stops watching the seed when stopped', async () => {
    const p = profile(1)
    const { issuer, advance, timers, readSeed } = harness(p, token(p, { iat: T0 - 4000 }))
    await issuer.start()
    issuer.stop()
    expect(timers).toEqual([])
    await advance(120_000)
    expect(readSeed).toHaveBeenCalledOnce()
  })

  it('rejects a renewed token bound to another identity and backs off while the current token is valid', async () => {
    const p = profile(1)
    let answer = token(p, { saUid: uid(999), iat: T0 })
    const { issuer, request, advance } = harness(p, token(p), async () => ({ status: 201, json: { status: { token: answer } } }))
    await issuer.start()
    await advance(2400_000)
    expect(request).toHaveBeenCalledTimes(1)
    expect(issuer.ready()).toBe(true)
    await advance(5_000)
    expect(request).toHaveBeenCalledTimes(2)
    answer = token(p, { iat: T0 + 2415 })
    await advance(10_000)
    expect(request).toHaveBeenCalledTimes(3)
    // The original seed expires at T0+3600; the accepted renewal keeps the issuer ready beyond it.
    await advance(1200_000)
    expect(issuer.ready()).toBe(true)
  })

  it('discards a late renewal answer after stop (disable while in flight)', async () => {
    const p = profile(1)
    let release: (value: unknown) => void = () => {}
    const { issuer, advance } = harness(p, token(p), () => new Promise(resolve => { release = resolve }))
    await issuer.start()
    await advance(2400_000)
    issuer.stop()
    release({ status: 201, json: { status: { token: token(p, { iat: T0 + 2400 }) } } })
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(issuer.ready()).toBe(false)
    await expect(issuer.call({ method: 'GET', path: '/api' })).rejects.toThrow(IssuerUnavailable)
  })

  // RC.49 Increment 4: transient Kubernetes API failures during renewal.
  it('retries a failed renewal with bounded backoff while its token is valid and recovers on success', async () => {
    const p = profile(1)
    const failures = [Object.assign(new Error('ECONNRESET'), { code: 'ECONNRESET' }), { status: 503, json: {} }, { status: 500, json: {} }]
    const { issuer, request, advance, timers } = harness(p, token(p), async () => {
      const next = failures.shift()
      if (next instanceof Error) throw next
      return next ?? { status: 201, json: { status: { token: token(p, { iat: T0 + 2435 }) } } }
    })
    await issuer.start()
    await advance(2400_000)
    // Exponential backoff from 5 s: 5 s, 10 s, 20 s; the issuer stays ready on its current token throughout.
    for (const [delay, calls] of [[5_000, 2], [10_000, 3], [20_000, 4]] as const) {
      expect(issuer.ready()).toBe(true)
      expect(timers.map(timer => timer.at - T0 * 1000)).toEqual([2400_000 + [0, 5_000, 15_000, 35_000][calls - 1]])
      await advance(delay)
      expect(request).toHaveBeenCalledTimes(calls)
    }
    // Recovered: the next renewal is planned from the new token (iat + 2/3 of an hour) and the failure count resets,
    // so a later failure backs off from 5 s again.
    expect(issuer.ready()).toBe(true)
    expect(timers.map(timer => timer.at)).toEqual([(T0 + 2435 + 2400) * 1000])
    failures.push({ status: 503, json: {} })
    await advance(2400_000)
    expect(request).toHaveBeenCalledTimes(5)
    expect(timers.map(timer => timer.at)).toEqual([(T0 + 2435 + 2400 + 5) * 1000])
    expect(issuer.ready()).toBe(true)
  })

  it('fails closed after its token expires without a successful renewal; afterwards it only watches its seed', async () => {
    const p = profile(1)
    const { issuer, request, advance, timers, setSeed, now } = harness(p, token(p), async () => ({ status: 503, json: {} }))
    await issuer.start()
    let elapsed = 0
    while (elapsed < 3700_000) { await advance(5_000); elapsed += 5_000 }
    // Bounded: 5 s doubling to the 300 s cap, never past the token's last usable moment.
    expect(request.mock.calls.length).toBeGreaterThan(3)
    expect(request.mock.calls.length).toBeLessThan(15)
    expect(issuer.ready()).toBe(false)
    expect(timers).toHaveLength(1)
    await expect(issuer.call({ method: 'GET', path: '/api' })).rejects.toThrow(IssuerUnavailable)
    const calls = request.mock.calls.length
    for (let i = 0; i < 120; i++) await advance(30_000)
    expect(request).toHaveBeenCalledTimes(calls)
    // A reseed brings it back without a restart.
    setSeed(token(p, { iat: Math.floor(now() / 1000) }))
    await advance(30_000)
    expect(issuer.ready()).toBe(true)
  })

  it('calls Kubernetes only with its own token and target', async () => {
    const p = profile(1)
    const seed = token(p)
    const { issuer, request } = harness(p, seed, async () => ({ status: 201, json: {} }))
    await issuer.start()
    await issuer.call({ method: 'DELETE', path: '/x' })
    expect(request.mock.calls[0][0]).toEqual({ apiOrigin: p.apiServer, apiCa: 'ca-1' })
    expect(request.mock.calls[0][1]).toMatchObject({ bearer: seed })
  })
})

describe('native issuer custody: restart and upgrade recovery (OK-269 Q3)', () => {
  it('a restart after the seed expired adopts the stored renewed token, renews it and stores the next one', async () => {
    const p = profile(1)
    // The Console renewed at T0-1000 (stored), then restarted at T0; the mounted seed expired long ago.
    const { store, custody } = memoryCustody(token(p, { iat: T0 - 1000 }))
    const { issuer, request, advance, timers, readSeed } = harness(p, token(p, { iat: T0 - 9000 }), undefined, custody)
    expect(await issuer.start()).toBe(true)
    expect(readSeed).toHaveBeenCalledOnce()
    // Renewal planned from the stored token's own lifetime (iat + 2400 s).
    expect(timers.map(timer => timer.at)).toEqual([(T0 - 1000 + 2400) * 1000])
    await advance(1400_000)
    expect(request).toHaveBeenCalledOnce()
    expect(request.mock.calls[0][1]).toMatchObject({ bearer: token(p, { iat: T0 - 1000 }) })
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(custody.save).toHaveBeenCalledOnce()
    expect(store.token).toBe(token(p, { iat: T0 + 1400 }))
  })

  it('adopts whichever of seed and stored token expires later; a foreign or expired stored token is ignored', async () => {
    const p = profile(1)
    const fresher = memoryCustody(token(p, { iat: T0 - 100 }))
    const a = harness(p, token(p, { iat: T0 - 2000 }), undefined, fresher.custody)
    await a.issuer.start()
    expect(a.timers.map(timer => timer.at)).toEqual([(T0 - 100 + 2400) * 1000])
    const foreign = memoryCustody(token(p, { iat: T0, saUid: uid(999) }))
    const b = harness(p, token(p, { iat: T0 - 2000 }), undefined, foreign.custody)
    await b.issuer.start()
    expect(b.timers.map(timer => timer.at)).toEqual([(T0 - 2000 + 2400) * 1000])
    const expired = memoryCustody(token(p, { iat: T0 - 5000 }))
    const c = harness(p, token(p, { iat: T0 - 9000 }), undefined, expired.custody)
    expect(await c.issuer.start()).toBe(false)
  })

  it('fails closed when custody is unavailable (database or key) and nothing valid is mounted', async () => {
    const p = profile(1)
    const broken = { load: vi.fn(async () => { throw new Error('key unavailable') }), save: vi.fn(async () => false), forget: vi.fn(async () => {}) }
    const { issuer, request } = harness(p, token(p, { iat: T0 - 9000 }), undefined, broken)
    expect(await issuer.start()).toBe(false)
    await expect(issuer.call({ method: 'GET', path: '/api' })).rejects.toThrow(IssuerUnavailable)
    expect(request).not.toHaveBeenCalled()
  })

  it('a failed save never affects readiness; an unready issuer also picks up a token another replica stored', async () => {
    const p = profile(1)
    const { store, custody } = memoryCustody()
    custody.save.mockImplementation(async () => false)
    const { issuer, advance, now } = harness(p, token(p, { iat: T0 - 9000 }), undefined, custody)
    expect(await issuer.start()).toBe(false)
    store.token = token(p, { iat: Math.floor(now() / 1000) })
    await advance(30_000)
    expect(issuer.ready()).toBe(true)
    await advance(2400_000)
    expect(issuer.ready()).toBe(true)
  })

  it('the registry forgets the stored token of a disabled or replaced issuer, not on shutdown', async () => {
    const forget = vi.fn(async () => {})
    const custody = { load: vi.fn(async () => undefined), save: vi.fn(async () => true), forget }
    const registry = createIssuerRegistry({ custody, create: (pr: unknown) => createIssuer(pr as never, { custody, readSeed: async () => 'x', schedule: () => undefined, cancel: () => {} }) })
    const p1 = profile(1)
    await registry.sync(new Map([['r1', p1]]))
    registry.stopAll()
    expect(forget).not.toHaveBeenCalled()
    await registry.sync(new Map([['r1', p1]]))
    await registry.sync(new Map())
    expect(forget).toHaveBeenCalledWith(p1)
  })
})

describe('native issuer registry: one isolated issuer per enabled cluster', () => {
  const tracked = () => {
    const created: { profile: ReturnType<typeof profile>, stop: ReturnType<typeof vi.fn>, start: ReturnType<typeof vi.fn> }[] = []
    const registry = createIssuerRegistry({ create: (p: ReturnType<typeof profile>) => {
      const issuer = { profile: p, start: vi.fn(async () => true), stop: vi.fn(), ready: () => true, call: vi.fn() }
      created.push(issuer)
      return issuer
    } })
    return { registry, created }
  }
  const map = (...profiles: ReturnType<typeof profile>[]) => new Map(profiles.map(p => [p.nativeIssuer.routeId, p]))

  it('creates one issuer per enabled cluster and none for disabled profiles', async () => {
    const { registry, created } = tracked()
    await registry.sync(map(profile(1), profile(2), profile(3, { enabled: false })))
    expect(registry.clusters().sort()).toEqual(['cluster-c1', 'cluster-c2'])
    expect(created.map(item => item.profile.nativeIssuer.clusterId).sort()).toEqual(['cluster-c1', 'cluster-c2'])
    expect(registry.get('cluster-c3')).toBeUndefined()
  })

  it('stops a disabled or replaced cluster while the other keeps its issuer', async () => {
    const { registry, created } = tracked()
    await registry.sync(map(profile(1), profile(2)))
    const [first, second] = [registry.get('cluster-c1'), registry.get('cluster-c2')]
    await registry.sync(map(profile(1, { generation: 'f'.repeat(64) }), profile(2)))
    expect((first as { stop: ReturnType<typeof vi.fn> }).stop).toHaveBeenCalledOnce()
    expect(registry.get('cluster-c1')).not.toBe(first)
    expect(registry.get('cluster-c2')).toBe(second)
    await registry.sync(map(profile(1, { generation: 'f'.repeat(64) }), profile(2, { enabled: false })))
    expect((second as { stop: ReturnType<typeof vi.fn> }).stop).toHaveBeenCalledOnce()
    expect(registry.clusters()).toEqual(['cluster-c1'])
    expect(created).toHaveLength(3)
  })

  it('binds each issuer to cluster UID, enrollment, issuer UID, generation and the pinned target', () => {
    expect(issuerKey(profile(1))).not.toBe(issuerKey(profile(2)))
    expect(issuerKey(profile(1))).toBe(issuerKey(profile(1)))
    // A changed API endpoint or CA (for example after a certificate change) is a different issuer, never the old state.
    expect(issuerKey(profile(1))).not.toBe(issuerKey({ ...profile(1), apiServer: 'https://cluster-1-new.invalid:6443' }))
    expect(issuerKey(profile(1))).not.toBe(issuerKey({ ...profile(1), apiCa: Buffer.from('ca-1-rotated').toString('base64') }))
    expect(issuerKey(profile(1))).not.toBe(issuerKey(profile(1, { enrollmentId: uid(9) })))
    expect(issuerKey(profile(1))).not.toBe(issuerKey(profile(1, { serviceAccount: { name: 'console-issuer', uid: uid(9) } })))
  })

  it('replaces the issuer when only its pinned target changes, and stops the old one first', async () => {
    const { registry, created } = tracked()
    await registry.sync(map(profile(1), profile(2)))
    const [first, second] = [registry.get('cluster-c1'), registry.get('cluster-c2')]
    const rotated = { ...profile(1), apiCa: Buffer.from('ca-1-rotated').toString('base64') }
    await registry.sync(map(rotated, profile(2)))
    expect((first as { stop: ReturnType<typeof vi.fn> }).stop).toHaveBeenCalledOnce()
    expect(registry.get('cluster-c1')?.profile).toBe(rotated)
    expect(registry.get('cluster-c2')).toBe(second)
    expect(created).toHaveLength(3)
  })

  it('an expired or foreign seed on one cluster leaves the other cluster ready', async () => {
    const [a, b] = [profile(1), profile(2)]
    const seeds = new Map([[a.nativeIssuer.seedFile, token(a, { iat: T0 - 4000 })], [b.nativeIssuer.seedFile, token(b)]])
    const registry = createIssuerRegistry({ create: (p: ReturnType<typeof profile>) => createIssuer(p, {
      readSeed: async (path: string) => seeds.get(path) ?? '', request: async () => ({ status: 200, json: {} }),
      now: () => T0 * 1000, schedule: () => undefined, cancel: () => {} }) })
    await registry.sync(map(a, b))
    expect([registry.get('cluster-c1')?.ready(), registry.get('cluster-c2')?.ready()]).toEqual([false, true])
    await expect(registry.get('cluster-c1')!.call({ method: 'GET', path: '/a' })).rejects.toThrow(IssuerUnavailable)
    await expect(registry.get('cluster-c2')!.call({ method: 'GET', path: '/b' })).resolves.toMatchObject({ status: 200 })
    registry.stopAll()
  })

  it('routes seeds and requests per cluster: identical subject and audience never cross', async () => {
    const [a, b] = [profile(1), profile(2)]
    const seen: string[] = []
    const make = (p: ReturnType<typeof profile>, other: ReturnType<typeof profile>) => createIssuer(p, {
      readSeed: async (path: string) => path === p.nativeIssuer.seedFile ? token(p) : token(other),
      request: async (target: { apiOrigin: string }) => { seen.push(target.apiOrigin); return { status: 200, json: {} } },
      now: () => T0 * 1000, schedule: () => undefined, cancel: () => {},
    })
    const [ia, ib] = [make(a, b), make(b, a)]
    await Promise.all([ia.start(), ib.start()])
    await ia.call({ method: 'GET', path: '/a' })
    await ib.call({ method: 'GET', path: '/b' })
    expect(seen).toEqual([a.apiServer, b.apiServer])
    // A seed belonging to cluster B is rejected by cluster A's issuer.
    const swapped = createIssuer(a, { readSeed: async () => token(b), now: () => T0 * 1000, schedule: () => undefined, cancel: () => {} })
    expect(await swapped.start()).toBe(false)
    ia.stop()
    await expect(ia.call({ method: 'GET', path: '/a' })).rejects.toThrow(IssuerUnavailable)
    await expect(ib.call({ method: 'GET', path: '/b' })).resolves.toMatchObject({ status: 200 })
  })
})

describe('issuer health for the readiness view (UAM-3a)', () => {
  const p = profile(7)
  it('is starting before start, ready with the expiry after a valid seed, and keeps a ready issuer ready after one 5xx', async () => {
    const h = harness(p, token(p), async () => ({ status: 500, json: {} }))
    expect(h.issuer.health()).toEqual({ ready: false, reason: 'starting' })
    await h.issuer.start()
    expect(h.issuer.health()).toEqual({ ready: true, expiresAt: new Date((T0 + 3600) * 1000).toISOString() })
    await h.advance(2400 * 1000)
    expect(h.issuer.health()).toMatchObject({ ready: true, reason: 'renewal-failed' })
  })
  it('reports missing, expired and invalid credentials without a token or claim value', async () => {
    const missing = harness(p, '')
    await missing.issuer.start()
    expect(missing.issuer.health()).toEqual({ ready: false, reason: 'credentials-missing' })
    // After an outage longer than the renewal window the stored token expired (found in lab qualification): expired.
    const outage = harness(p, '', undefined, { load: async () => undefined, expired: async () => true, save: async () => true, forget: async () => {} } as unknown as Custody)
    await outage.issuer.start()
    expect(outage.issuer.health()).toEqual({ ready: false, reason: 'credentials-expired' })
    const expired = harness(p, token(p, { iat: T0 - 7200 }))
    await expired.issuer.start()
    expect(expired.issuer.health()).toEqual({ ready: false, reason: 'credentials-expired' })
    const foreign = harness(p, token(p, { aud: ['https://other.example'] }))
    await foreign.issuer.start()
    const health = foreign.issuer.health()
    expect(health).toEqual({ ready: false, reason: 'credentials-invalid' })
    expect(JSON.stringify(health)).not.toContain('eyJ')
  })
  it('reports an expired held token with the network cause when renewal never reached the API server', async () => {
    const h = harness(p, token(p), async () => { throw Object.assign(new Error('connect'), { code: 'ECONNREFUSED' }) })
    await h.issuer.start()
    await h.advance(2400 * 1000)
    expect(h.issuer.health()).toMatchObject({ ready: true, reason: 'api-unreachable' })
    for (let i = 0; i < 20; i++) await h.advance(300 * 1000)
    expect(h.issuer.health()).toMatchObject({ ready: false, reason: 'credentials-expired', cause: 'api-unreachable' })
  })
  it('reports a 401 (ServiceAccount deleted or replaced by the owner) and an untrusted certificate', async () => {
    const rejected = harness(p, token(p), async () => ({ status: 401, json: {} }))
    await rejected.issuer.start()
    await rejected.advance(2400 * 1000)
    expect(rejected.issuer.health()).toMatchObject({ ready: true, reason: 'credentials-rejected' })
    const untrusted = harness(p, token(p), async () => { throw Object.assign(new Error('tls'), { code: 'UNABLE_TO_VERIFY_LEAF_SIGNATURE' }) })
    await untrusted.issuer.start()
    await untrusted.advance(2400 * 1000)
    expect(untrusted.issuer.health()).toMatchObject({ ready: true, reason: 'api-untrusted' })
  })
})
