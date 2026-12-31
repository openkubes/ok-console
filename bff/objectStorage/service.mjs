// Object Storage overview (OK-293, Preview): one read-only view of a RustFS 1.1.0 endpoint.
//
// Sources (shapes taken from the RustFS 1.1.0 source and verified against a running RustFS 1.1.0, build
// 2026-12-18T21:25:00+08:00@6fcef9a75, in the OK-293 functional qualification on a disposable cluster):
//   GET /health/ready                       unsigned            readiness
//   GET /rustfs/admin/v3/info               admin:ServerInfo    version, uptime, drives, bucket and object counts
//   GET /rustfs/admin/v3/datausageinfo      admin:DataUsageInfo per-bucket size and objects (scanner snapshot)
//   GET /rustfs/admin/v3/get-bucket-quota?bucket=<bucket>
//                                           s3:GetBucketQuota   configured quota per bucket
//
// The quota route is the compatible one on purpose: it returns the configuration only ({quota, size, rate, requests,
// quotatype}, quota 0 = none, durable reservations already resolved). The native /v3/quota/<bucket> also needs
// authoritative usage and answers 503 until the scanner has run, and its `size` is usage, not the limit.
//
// Every section carries its own status, so "unavailable" is never shown as zero: a missing, malformed or unrecognized
// response is Unavailable (INVALID_RESPONSE), never an empty list or "no quota". Only allowlisted fields leave this
// module: the raw admin payloads (which include endpoints, environment variables and memory statistics) never do.
// One absolute deadline bounds the whole overview, all quota batches included.
import { ObjectStorageRequestError } from './client.mjs'

export const OVERVIEW_SCHEMA = 'openkubes.object-storage/v1alpha1'
export const MAX_BUCKETS = 100
const CACHE_MS = 30_000
// Absolute bound for one overview: health, info, usage and every quota batch. Requests still open are aborted and
// batches not yet started are not sent; their sections and quotas report TIMEOUT.
export const OVERVIEW_DEADLINE_MS = 8_000
const QUOTA_CONCURRENCY = 4
// S3 bucket names (lowercase DNS-like); anything else is dropped rather than shown.
const BUCKET = /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/

const count = (value) => (Number.isSafeInteger(value) && value >= 0 ? value : null)
const reasonOf = (error) => (error instanceof ObjectStorageRequestError ? error.reason : error?.reason ?? 'UNAVAILABLE')
const unavailable = (error) => ({ status: 'unavailable', reason: reasonOf(error) })
const INVALID = { status: 'unavailable', reason: 'INVALID_RESPONSE' }
const isObject = (value) => typeof value === 'object' && value !== null && !Array.isArray(value)
const timedOut = () => new ObjectStorageRequestError('TIMEOUT', 'The object storage overview reached its deadline.')

// The readiness route answers 200 (ready) or 503 (not ready); any other status is not a readiness answer.
export const healthOf = (status) => (status === 200 ? { status: 'Ready' } : status === 503 ? { status: 'NotReady' }
  : { status: 'Unavailable', reason: 'HTTP' })

// RustFS serializes SystemTime as {secs_since_epoch, nanos_since_epoch} or as an RFC 3339 string, depending on the field.
const timestamp = (value) => {
  if (typeof value === 'string' && !Number.isNaN(Date.parse(value))) return new Date(value).toISOString()
  if (value && typeof value === 'object' && Number.isSafeInteger(value.secs_since_epoch)) return new Date(value.secs_since_epoch * 1000).toISOString()
  return null
}

// /rustfs/admin/v3/info answers {info: InfoMessage, admin_discovery, bitrotSelftest} (RustFS 1.1.0
// encode_server_info_response); only the MinIO-compatible path answers the bare InfoMessage. Accept both.
export const infoMessage = (payload) =>
  (payload && typeof payload.info === 'object' && payload.info !== null && !Array.isArray(payload.info) ? payload.info : payload)

export function serverSection(info) {
  const servers = Array.isArray(info?.servers) ? info.servers : null
  if (!servers?.length) return { status: 'unavailable', reason: 'NOT_REPORTED' }
  const drives = servers.flatMap(server => (Array.isArray(server?.drives) ? server.drives : []))
  const online = drives.filter(drive => drive?.state === 'ok').length
  const versions = [...new Set(servers.map(server => (typeof server?.version === 'string' ? server.version : null)).filter(Boolean))]
  return {
    status: 'observed',
    version: versions.length === 1 ? versions[0] : versions.length ? versions.join(', ') : null,
    uptimeSeconds: count(Math.min(...servers.map(server => server?.uptime).filter(Number.isSafeInteger))),
    servers: { total: servers.length, online: servers.filter(server => server?.state === 'online').length },
    drives: { total: drives.length, online, offline: drives.length - online },
  }
}

export function capacitySection(info) {
  const drives = (Array.isArray(info?.servers) ? info.servers : []).flatMap(server => (Array.isArray(server?.drives) ? server.drives : []))
  const sum = (key) => drives.reduce((total, drive) => (total === null || count(drive?.[key]) === null ? null : total + drive[key]), 0)
  const totalBytes = drives.length ? sum('totalspace') : null
  if (totalBytes === null || totalBytes === 0) return { status: 'unavailable', reason: 'NOT_REPORTED' }
  return { status: 'observed', totalBytes, usedBytes: sum('usedspace'), freeBytes: sum('availspace') }
}

// A DataUsageInfo body must carry its per-bucket map; without it the body is not recognized.
const recognizedUsage = (usage) => isObject(usage) && isObject(usage.buckets_usage)

export function usageSection(info, usage) {
  if (!recognizedUsage(usage)) return INVALID
  return {
    status: 'observed',
    lastUpdate: timestamp(usage.last_update ?? usage.lastUpdate),
    complete: usage.usage_snapshot_complete === true,
    bucketCount: count(info?.buckets?.count) ?? count(usage.buckets_count),
    objects: count(usage.objects_total_count),
    bytes: count(usage.objects_total_size),
  }
}

/**
 * Bucket entries of a recognized DataUsageInfo body, or null when the body is not recognized. Entries whose name is not
 * a bucket name are not shown and are counted in `unrecognized`; a malformed entry keeps its name and reports
 * size and objects as unknown (null), never as zero.
 */
export function bucketItems(usage) {
  if (!recognizedUsage(usage)) return null
  const entries = Object.entries(usage.buckets_usage)
  const items = entries.filter(([name]) => BUCKET.test(name)).sort(([a], [b]) => a.localeCompare(b))
    .map(([name, value]) => (isObject(value)
      ? { name, sizeBytes: count(value.size), objects: count(value.objects_count) }
      : { name, sizeBytes: null, objects: null }))
  return { items, unrecognized: entries.length - items.length }
}

export function quotaOf(payload) {
  // Only `quota` is the limit. Never fall back to `size`: on the native route it is current usage. A missing or
  // malformed limit is Unavailable; only a well-formed 0 means "no quota".
  if (!isObject(payload)) return INVALID
  const bytes = count(payload.quota)
  if (bytes === null) return INVALID
  if (bytes === 0) return { status: 'none' }
  const type = typeof payload.quotatype === 'string' && payload.quotatype ? payload.quotatype.toLowerCase() : null
  return { status: 'observed', bytes, type: type === 'hard' ? 'Hard' : null }
}

// Settles with the request, or rejects with TIMEOUT when the deadline passes, even if a request ignores the signal.
function bounded(promise, signal) {
  if (signal.aborted) return Promise.reject(timedOut())
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(timedOut())
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort))
  })
}

async function inBatches(items, size, work, signal) {
  const results = []
  for (let index = 0; index < items.length; index += size) {
    const batch = items.slice(index, index + size)
    // After the deadline no further batch is sent.
    results.push(...(signal.aborted ? batch.map(() => unavailable(timedOut())) : await Promise.all(batch.map(work))))
  }
  return results
}

export function createObjectStorageService({ client, now = () => new Date(), cacheMs = CACHE_MS, deadlineMs = OVERVIEW_DEADLINE_MS }) {
  let cached = null
  let pending = null

  async function build() {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), deadlineMs)
    try { return await collect(controller.signal) } finally { clearTimeout(timer) }
  }

  async function collect(signal) {
    const settle = (promise) => bounded(promise, signal).then(value => ({ value }), error => ({ error }))
    const [health, info, usage] = await Promise.all([
      settle(client.get('/health/ready', { signed: false, signal })),
      settle(client.getJson('/rustfs/admin/v3/info', { signal })),
      settle(client.getJson('/rustfs/admin/v3/datausageinfo', { signal })),
    ])
    const healthSection = health.error ? { status: 'Unavailable', reason: reasonOf(health.error) } : healthOf(health.value.status)
    const found = usage.error ? null : bucketItems(usage.value)
    const all = found?.items ?? []
    const listed = all.slice(0, MAX_BUCKETS)
    const quotas = await inBatches(listed, QUOTA_CONCURRENCY, item =>
      bounded(client.getJson(`/rustfs/admin/v3/get-bucket-quota?bucket=${encodeURIComponent(item.name)}`, { signal }), signal)
        .then(quotaOf, error => unavailable(error)), signal)
    return {
      schema: OVERVIEW_SCHEMA,
      provider: 'RustFS',
      observedAt: now().toISOString(),
      health: healthSection,
      server: info.error ? unavailable(info.error) : serverSection(infoMessage(info.value)),
      capacity: info.error ? unavailable(info.error) : capacitySection(infoMessage(info.value)),
      usage: usage.error ? unavailable(usage.error) : usageSection(info.error ? null : infoMessage(info.value), usage.value),
      buckets: usage.error ? unavailable(usage.error) : !found ? INVALID : {
        status: 'observed', truncated: all.length > listed.length, unrecognized: found.unrecognized,
        items: listed.map((item, index) => ({ ...item, quota: quotas[index] })),
      },
    }
  }

  return {
    async overview() {
      if (cached && now().getTime() - cached.at < cacheMs) return cached.value
      pending ??= build().then(value => { cached = { at: now().getTime(), value }; return value }).finally(() => { pending = null })
      return pending
    },
  }
}
