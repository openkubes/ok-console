// @vitest-environment node
import { describe, expect, it, vi } from 'vitest'
import { ObjectStorageRequestError } from './client.mjs'
import { bucketItems, capacitySection, createObjectStorageService, healthOf, infoMessage, MAX_BUCKETS, quotaOf, serverSection, usageSection } from './service.mjs'

// Shapes of RustFS 1.1.0 (crates/madmin info_commands.rs, crates/data-usage data_usage.rs, ecstore bucket/quota),
// reduced to what the overview reads plus fields that must never leave the BFF.
const INFO = {
  mode: 'online', deploymentID: 'd-1', region: 'us-east-1', buckets: { count: 2 }, objects: { count: 5 },
  servers: [{ state: 'online', endpoint: 'rustfs-0.rustfs-headless:9000', scheme: 'https', uptime: 7200, version: '1.1.0', commitID: 'abc',
    network: { 'rustfs-0': 'online' }, rustfs_env_vars: { RUSTFS_SECRET_KEY: 'must-not-leak' }, mem_stats: { alloc: 1 },
    drives: [{ endpoint: '/data/rustfs0', path: '/data/rustfs0', state: 'ok', totalspace: 1000, usedspace: 250, availspace: 750, uuid: 'u-1' }] }],
}
const USAGE = {
  last_update: { secs_since_epoch: 1798660800, nanos_since_epoch: 0 }, objects_total_count: 5, objects_total_size: 2048, buckets_count: 2,
  usage_snapshot_complete: true,
  buckets_usage: { 'example-backups': { size: 2000, objects_count: 4 }, 'z-archive': { size: 48, objects_count: 1 }, 'Bad_Name': { size: 1, objects_count: 1 } },
}

const fakeClient = (overrides: Record<string, unknown> = {}) => ({
  get: vi.fn(async () => ({ status: 200, body: '' })),
  getJson: vi.fn(async (path: string) => {
    if (path in overrides) {
      const value = overrides[path]
      if (value instanceof Error) throw value
      return value
    }
    // The native path wraps InfoMessage (RustFS 1.1.0 ServerInfoResponse).
    if (path === '/rustfs/admin/v3/info') return { info: INFO, admin_discovery: { extensions_catalog: 'x' }, bitrotSelftest: 'passed' }
    if (path === '/rustfs/admin/v3/datausageinfo') return USAGE
    // Compatible route, RustFS 1.1.0 CompatibleBucketQuotaResponse: size mirrors quota, quotatype empty without a quota.
    if (path === '/rustfs/admin/v3/get-bucket-quota?bucket=example-backups') return { quota: 10_000, size: 10_000, rate: 0, requests: 0, quotatype: 'hard' }
    if (path === '/rustfs/admin/v3/get-bucket-quota?bucket=z-archive') return { quota: 0, size: 0, rate: 0, requests: 0 }
    throw new Error(`unexpected ${path}`)
  }),
})
const NOW = new Date('2026-12-30T20:00:00Z')

describe('object storage overview', () => {
  it('normalizes RustFS health, server, capacity, usage and buckets into allowlisted fields', async () => {
    const overview = await createObjectStorageService({ client: fakeClient(), now: () => NOW }).overview()
    expect(overview).toEqual({
      schema: 'openkubes.object-storage/v1alpha1', provider: 'RustFS', observedAt: '2026-12-30T20:00:00.000Z',
      health: { status: 'Ready' },
      server: { status: 'observed', version: '1.1.0', uptimeSeconds: 7200, servers: { total: 1, online: 1 }, drives: { total: 1, online: 1, offline: 0 } },
      capacity: { status: 'observed', totalBytes: 1000, usedBytes: 250, freeBytes: 750 },
      usage: { status: 'observed', lastUpdate: '2026-12-30T20:00:00.000Z', complete: true, bucketCount: 2, objects: 5, bytes: 2048 },
      // Bad_Name is not a bucket name: not shown, but counted.
      buckets: { status: 'observed', truncated: false, unrecognized: 1, items: [
        { name: 'example-backups', sizeBytes: 2000, objects: 4, quota: { status: 'observed', bytes: 10_000, type: 'Hard' } },
        { name: 'z-archive', sizeBytes: 48, objects: 1, quota: { status: 'none' } },
      ] },
    })
    const serialized = JSON.stringify(overview)
    for (const leaked of ['must-not-leak', 'rustfs_env_vars', 'endpoint', 'deploymentID', 'mem_stats', 'Bad_Name', 'uuid']) expect(serialized).not.toContain(leaked)
  })

  it('keeps each unavailable section distinct from zero and reports why', async () => {
    const denied = new ObjectStorageRequestError('DENIED', 'denied', 403)
    const client = fakeClient({ '/rustfs/admin/v3/info': denied, '/rustfs/admin/v3/datausageinfo': new ObjectStorageRequestError('TIMEOUT', 'slow') })
    client.get.mockRejectedValueOnce(new ObjectStorageRequestError('UNREACHABLE', 'down'))
    const overview = await createObjectStorageService({ client, now: () => NOW }).overview()
    expect(overview.health).toEqual({ status: 'Unavailable', reason: 'UNREACHABLE' })
    expect(overview.server).toEqual({ status: 'unavailable', reason: 'DENIED' })
    expect(overview.capacity).toEqual({ status: 'unavailable', reason: 'DENIED' })
    expect(overview.usage).toEqual({ status: 'unavailable', reason: 'TIMEOUT' })
    expect(overview.buckets).toEqual({ status: 'unavailable', reason: 'TIMEOUT' })
  })

  it('reports a per-bucket quota failure without hiding the bucket', async () => {
    const client = fakeClient({ '/rustfs/admin/v3/get-bucket-quota?bucket=example-backups': new ObjectStorageRequestError('DENIED', 'denied', 403) })
    const overview = await createObjectStorageService({ client, now: () => NOW }).overview()
    expect(overview.buckets.status === 'observed' && overview.buckets.items[0]).toEqual(
      { name: 'example-backups', sizeBytes: 2000, objects: 4, quota: { status: 'unavailable', reason: 'DENIED' } })
  })

  it('treats a not-ready endpoint as NotReady, not as unavailable', async () => {
    const client = fakeClient()
    client.get.mockResolvedValueOnce({ status: 503, body: '' })
    expect((await createObjectStorageService({ client, now: () => NOW }).overview()).health).toEqual({ status: 'NotReady' })
  })

  it('bounds the bucket list and the quota requests', async () => {
    const many = Object.fromEntries(Array.from({ length: MAX_BUCKETS + 5 }, (_, index) => [`bucket-${String(index).padStart(3, '0')}`, { size: 1, objects_count: 1 }]))
    const client = fakeClient({ '/rustfs/admin/v3/datausageinfo': { ...USAGE, buckets_usage: many } })
    client.getJson.mockImplementation(async (path: string) => (path === '/rustfs/admin/v3/info' ? INFO
      : path === '/rustfs/admin/v3/datausageinfo' ? { ...USAGE, buckets_usage: many } : { quota: 0 }))
    const overview = await createObjectStorageService({ client, now: () => NOW }).overview()
    expect(overview.buckets.status === 'observed' && overview.buckets.items.length).toBe(MAX_BUCKETS)
    expect(overview.buckets.status === 'observed' && overview.buckets.truncated).toBe(true)
    expect(client.getJson.mock.calls.filter(([path]) => String(path).includes('/get-bucket-quota?')).length).toBe(MAX_BUCKETS)
  })

  // Finding 4 (Codex T5): missing, malformed or unrecognized responses are Unavailable, never empty or "no quota".
  it.each([
    ['a missing quota body', null], ['a non-object quota body', 'quota: 10'], ['an array', [10]], ['no quota field', { size: 10 }],
    ['a string quota', { quota: '10' }], ['a negative quota', { quota: -1 }], ['a fractional quota', { quota: 1.5 }],
  ])('reports %s as an unavailable quota, not as "no quota"', (_, payload) => {
    expect(quotaOf(payload)).toEqual({ status: 'unavailable', reason: 'INVALID_RESPONSE' })
  })

  it.each([
    ['a non-object body', 'not json'], ['an empty object', {}], ['an array', []],
    ['a missing bucket map', { objects_total_count: 5 }], ['a bucket map that is an array', { buckets_usage: [] }],
  ])('reports %s from datausageinfo as unavailable usage and buckets, not as an empty list', async (_, body) => {
    const client = fakeClient({ '/rustfs/admin/v3/datausageinfo': body })
    const overview = await createObjectStorageService({ client, now: () => NOW }).overview()
    expect(overview.usage).toEqual({ status: 'unavailable', reason: 'INVALID_RESPONSE' })
    expect(overview.buckets).toEqual({ status: 'unavailable', reason: 'INVALID_RESPONSE' })
    expect(client.getJson.mock.calls.filter(([path]) => String(path).includes('get-bucket-quota')).length).toBe(0)
  })

  it('keeps valid empty and zero values: no buckets is an empty list, an empty bucket is 0', () => {
    expect(bucketItems({ buckets_usage: {} })).toEqual({ items: [], unrecognized: 0 })
    expect(bucketItems({ buckets_usage: { 'empty-bucket': { size: 0, objects_count: 0 } } }))
      .toEqual({ items: [{ name: 'empty-bucket', sizeBytes: 0, objects: 0 }], unrecognized: 0 })
    expect(usageSection(null, { buckets_usage: {}, objects_total_count: 0, objects_total_size: 0, buckets_count: 0 }))
      .toMatchObject({ status: 'observed', bucketCount: 0, objects: 0, bytes: 0 })
  })

  it('shows a malformed bucket entry with unknown size and objects, never 0', () => {
    expect(bucketItems({ buckets_usage: { 'odd-bucket': 'x', 'half-bucket': { size: '12' } } })).toEqual({
      items: [{ name: 'half-bucket', sizeBytes: null, objects: null }, { name: 'odd-bucket', sizeBytes: null, objects: null }], unrecognized: 0 })
  })

  it('reads only 200 and 503 as readiness answers', () => {
    expect(healthOf(200)).toEqual({ status: 'Ready' })
    expect(healthOf(503)).toEqual({ status: 'NotReady' })
    expect(healthOf(404)).toEqual({ status: 'Unavailable', reason: 'HTTP' })
  })

  // Finding 5 (Codex T5): one absolute deadline for the whole overview, all quota batches included.
  it('stops at the overview deadline: open requests report TIMEOUT and later quota batches are not sent', async () => {
    const many = Object.fromEntries(Array.from({ length: 10 }, (_, index) => [`bucket-${index}`, { size: 1, objects_count: 1 }]))
    const client = fakeClient()
    const signals: AbortSignal[] = []
    client.getJson.mockImplementation(async (path: string, options?: { signal?: AbortSignal }) => {
      if (options?.signal) signals.push(options.signal)
      if (path === '/rustfs/admin/v3/info') return { info: INFO }
      if (path === '/rustfs/admin/v3/datausageinfo') return { ...USAGE, buckets_usage: many }
      return new Promise(() => {})   // a quota request that never answers and ignores its signal
    })
    const started = Date.now()
    const overview = await createObjectStorageService({ client, now: () => NOW, deadlineMs: 50 }).overview()
    expect(Date.now() - started).toBeLessThan(2_000)
    const quotaCalls = client.getJson.mock.calls.filter(([path]) => String(path).includes('get-bucket-quota'))
    expect(quotaCalls.length).toBe(4)   // the first batch only
    expect(overview.buckets.status === 'observed' && overview.buckets.items.map(item => item.quota))
      .toEqual(Array.from({ length: 10 }, () => ({ status: 'unavailable', reason: 'TIMEOUT' })))
    expect(overview.server).toMatchObject({ status: 'observed' })
    expect(signals.length).toBeGreaterThan(0)
    expect(signals.every(signal => signal.aborted)).toBe(true)
  })

  it('bounds the first requests too: a hanging info request reports TIMEOUT', async () => {
    const client = fakeClient()
    client.getJson.mockImplementation(async (path: string) => (path === '/rustfs/admin/v3/info' ? new Promise(() => {}) : path === '/rustfs/admin/v3/datausageinfo'
      ? USAGE : { quota: 0 }))
    const overview = await createObjectStorageService({ client, now: () => NOW, deadlineMs: 50 }).overview()
    expect(overview.server).toEqual({ status: 'unavailable', reason: 'TIMEOUT' })
    expect(overview.capacity).toEqual({ status: 'unavailable', reason: 'TIMEOUT' })
    expect(overview.health).toEqual({ status: 'Ready' })
  })

  it('caches the overview briefly and shares one load between concurrent requests', async () => {
    let now = NOW.getTime()
    const client = fakeClient()
    const service = createObjectStorageService({ client, now: () => new Date(now), cacheMs: 30_000 })
    await Promise.all([service.overview(), service.overview()])
    now += 10_000
    await service.overview()
    expect(client.get).toHaveBeenCalledTimes(1)
    now += 30_000
    await service.overview()
    expect(client.get).toHaveBeenCalledTimes(2)
  })

  it('reads the server info envelope of the native path and the bare compatible body alike', () => {
    expect(infoMessage({ info: INFO, bitrotSelftest: 'passed' })).toBe(INFO)
    expect(infoMessage(INFO)).toBe(INFO)
    expect(serverSection(infoMessage({ info: INFO }))).toMatchObject({ status: 'observed', version: '1.1.0' })
  })

  it('reads sections defensively', () => {
    expect(serverSection({})).toEqual({ status: 'unavailable', reason: 'NOT_REPORTED' })
    expect(capacitySection({ servers: [{ drives: [{ totalspace: 0 }] }] })).toEqual({ status: 'unavailable', reason: 'NOT_REPORTED' })
    expect(capacitySection({ servers: [{ drives: [{ totalspace: 10, usedspace: -1, availspace: 5 }] }] }))
      .toEqual({ status: 'observed', totalBytes: 10, usedBytes: null, freeBytes: 5 })
    expect(quotaOf({ quota: 5, quotatype: 'hard' })).toEqual({ status: 'observed', bytes: 5, type: 'Hard' })
    expect(quotaOf({ quota: 0, size: 0, rate: 0, requests: 0 })).toEqual({ status: 'none' })
    // The native route's size is usage: it must never be read as a limit.
    expect(quotaOf({ bucket: 'b', quota: null, size: 123, quota_type: 'HARD' })).toEqual({ status: 'unavailable', reason: 'INVALID_RESPONSE' })
  })
})
