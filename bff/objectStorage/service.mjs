// Object Storage overview (OK-293, Preview): one read-only view of a RustFS 1.1.0 endpoint.
//
// Sources (RustFS 1.1.0, verified on kind; see docs/object-storage-addon.md):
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
// Every section carries its own status, so "unavailable" is never shown as zero. Only allowlisted fields leave this
// module: the raw admin payloads (which include endpoints, environment variables and memory statistics) never do.
import { ObjectStorageRequestError } from './client.mjs'

export const OVERVIEW_SCHEMA = 'openkubes.object-storage/v1alpha1'
export const MAX_BUCKETS = 100
const CACHE_MS = 30_000
const QUOTA_CONCURRENCY = 4
// S3 bucket names (lowercase DNS-like); anything else is dropped rather than shown.
const BUCKET = /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/

const count = (value) => (Number.isSafeInteger(value) && value >= 0 ? value : null)
const reasonOf = (error) => (error instanceof ObjectStorageRequestError ? error.reason : error?.reason ?? 'UNAVAILABLE')
const unavailable = (error) => ({ status: 'unavailable', reason: reasonOf(error) })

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

export function usageSection(info, usage) {
  if (!usage || typeof usage !== 'object') return { status: 'unavailable', reason: 'NOT_REPORTED' }
  return {
    status: 'observed',
    lastUpdate: timestamp(usage.last_update ?? usage.lastUpdate),
    complete: usage.usage_snapshot_complete === true,
    bucketCount: count(info?.buckets?.count) ?? count(usage.buckets_count),
    objects: count(usage.objects_total_count),
    bytes: count(usage.objects_total_size),
  }
}

export function bucketItems(usage) {
  const entries = usage?.buckets_usage && typeof usage.buckets_usage === 'object' ? Object.entries(usage.buckets_usage) : []
  return entries.filter(([name]) => BUCKET.test(name)).sort(([a], [b]) => a.localeCompare(b))
    .map(([name, value]) => ({ name, sizeBytes: count(value?.size), objects: count(value?.objects_count) }))
}

export function quotaOf(payload) {
  // Only `quota` is the limit. Never fall back to `size`: on the native route it is current usage.
  const bytes = count(payload?.quota)
  const type = typeof payload?.quotatype === 'string' && payload.quotatype ? payload.quotatype.toLowerCase() : null
  return bytes === null || bytes === 0 ? { status: 'none' } : { status: 'observed', bytes, type: type === 'hard' ? 'Hard' : type }
}

async function inBatches(items, size, work) {
  const results = []
  for (let index = 0; index < items.length; index += size) results.push(...await Promise.all(items.slice(index, index + size).map(work)))
  return results
}

export function createObjectStorageService({ client, now = () => new Date(), cacheMs = CACHE_MS }) {
  let cached = null
  let pending = null

  async function build() {
    const settle = (promise) => promise.then(value => ({ value }), error => ({ error }))
    const [health, info, usage] = await Promise.all([
      settle(client.get('/health/ready', { signed: false })),
      settle(client.getJson('/rustfs/admin/v3/info')),
      settle(client.getJson('/rustfs/admin/v3/datausageinfo')),
    ])
    const healthSection = health.error ? { status: 'Unavailable', reason: reasonOf(health.error) }
      : { status: health.value.status === 200 ? 'Ready' : 'NotReady' }
    const all = usage.error ? [] : bucketItems(usage.value)
    const listed = all.slice(0, MAX_BUCKETS)
    const quotas = await inBatches(listed, QUOTA_CONCURRENCY, item =>
      client.getJson(`/rustfs/admin/v3/get-bucket-quota?bucket=${encodeURIComponent(item.name)}`).then(quotaOf, error => unavailable(error)))
    return {
      schema: OVERVIEW_SCHEMA,
      provider: 'RustFS',
      observedAt: now().toISOString(),
      health: healthSection,
      server: info.error ? unavailable(info.error) : serverSection(infoMessage(info.value)),
      capacity: info.error ? unavailable(info.error) : capacitySection(infoMessage(info.value)),
      usage: usage.error ? unavailable(usage.error) : usageSection(info.error ? null : infoMessage(info.value), usage.value),
      buckets: usage.error ? unavailable(usage.error) : {
        status: 'observed', truncated: all.length > listed.length,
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
