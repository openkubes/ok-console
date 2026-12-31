// The Object Storage overview as the BFF serves it (bff/objectStorage/service.mjs). Every section has its own status:
// "unavailable" is never shown as zero.
export type Unavailable = { status: 'unavailable', reason: string }
export type Quota = { status: 'observed', bytes: number, type: string | null } | { status: 'none' } | Unavailable
export type Bucket = { name: string, sizeBytes: number | null, objects: number | null, quota: Quota }
export type Overview = {
  schema: string
  provider: string
  observedAt: string
  health: { status: 'Ready' | 'NotReady' } | { status: 'Unavailable', reason: string }
  server: { status: 'observed', version: string | null, uptimeSeconds: number | null, servers: { total: number, online: number },
    drives: { total: number, online: number, offline: number } } | Unavailable
  capacity: { status: 'observed', totalBytes: number, usedBytes: number | null, freeBytes: number | null } | Unavailable
  usage: { status: 'observed', lastUpdate: string | null, complete: boolean, bucketCount: number | null, objects: number | null, bytes: number | null } | Unavailable
  buckets: { status: 'observed', truncated: boolean, unrecognized: number, items: Bucket[] } | Unavailable
}

const trim = (value: number) => (value >= 100 ? value.toFixed(0) : value >= 10 ? value.toFixed(1) : value.toFixed(2)).replace(/(\.\d*?)0+$/, '$1').replace(/\.$/, '')
const UNITS = ['B', 'KiB', 'MiB', 'GiB', 'TiB', 'PiB'] as const

/** Binary units; null is "Unavailable", never 0. */
export function formatBytes(value: number | null | undefined) {
  if (value === null || value === undefined) return 'Unavailable'
  let unit = 0
  let scaled = value
  while (scaled >= 1024 && unit < UNITS.length - 1) { scaled /= 1024; unit += 1 }
  return unit === 0 ? `${value} B` : `${trim(scaled)} ${UNITS[unit]}`
}

export const formatCount = (value: number | null | undefined) => (value === null || value === undefined ? 'Unavailable' : value.toLocaleString('en-US'))

export function formatUptime(seconds: number | null) {
  if (seconds === null) return 'Unavailable'
  const days = Math.floor(seconds / 86400)
  const hours = Math.floor((seconds % 86400) / 3600)
  return days ? `${days}d ${hours}h` : hours ? `${hours}h ${Math.floor((seconds % 3600) / 60)}m` : `${Math.floor(seconds / 60)}m`
}

/** RustFS 1.1.0 reports its version as a build stamp, `<RFC 3339 build time>@<commit>` (for example
 * 2026-12-18T21:25:00+08:00@6fcef9a75), too long for a tile figure. Show the build date as the figure and the commit as
 * detail; the full string stays available as a tooltip. Servers on different builds (the BFF joins their versions with
 * ", ") show "Mixed builds" and each build. Any other form is shown as reported (the figure wraps, never clips). */
const STAMP = /^(\d{4}-\d{2}-\d{2})T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})@([0-9a-f]{7,40})$/
export function versionLabel(version: string | null): { figure: string, detail: string | null, full: string | null } {
  if (!version) return { figure: 'Unavailable', detail: null, full: null }
  const stamps = version.split(', ').map(part => STAMP.exec(part))
  if (stamps.some(stamp => !stamp)) return { figure: version, detail: null, full: version }
  if (stamps.length === 1) return { figure: stamps[0]![1], detail: `Build ${stamps[0]![2]}`, full: version }
  return { figure: 'Mixed builds', detail: `Builds ${stamps.map(stamp => `${stamp![2]} (${stamp![1]})`).join(', ')}`, full: version }
}

/** Share of a whole in percent, or null when either side is unknown. */
export const share = (part: number | null, whole: number | null) => (part === null || whole === null || whole === 0 ? null : Math.min(100, (part / whole) * 100))

const REASONS: Record<string, string> = {
  DENIED: 'The reader identity is not allowed this request (check its RustFS policy).',
  UNAUTHENTICATED: 'The reader credentials were refused by the object storage.',
  CREDENTIALS_UNAVAILABLE: 'The reader credentials are not mounted or invalid.',
  TLS: 'The object storage certificate could not be verified.',
  TIMEOUT: 'The object storage did not answer in time.',
  UNREACHABLE: 'The object storage endpoint is unreachable from the Console.',
  INVALID_RESPONSE: 'The object storage answered with an unexpected response.',
  NOT_REPORTED: 'Not reported by the object storage.',
}
export const reasonText = (reason: string) => REASONS[reason] ?? 'Not available from the object storage.'
