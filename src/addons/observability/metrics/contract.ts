// openkubes.metric-series/v1: the Console's own contract for measured resource usage, independent of any metrics backend.
//
// The browser asks for one named signal of one cluster over a fixed range; it never sends a query language. A server-side
// source (a future Console BFF read, subject to approval) answers by projecting a Prometheus-compatible range query
// (/api/v1/query_range) into this closed, bounded shape and applies the session's authorization first: namespace signals
// cover released namespaces only, node signals need cluster-scoped release. Any backend that serves the Prometheus API
// can sit behind it; nothing here names one. Reference queries: docs/architecture/metrics-contract.md.

export const METRIC_SERIES_SCHEMA = 'openkubes.metric-series/v1'

export type MetricResource = 'cpu' | 'memory'
export type MetricGroup = 'node' | 'namespace'
export type MetricUnit = 'cores' | 'bytes'

/** The closed signal catalog. Usage is measured; it is never derived from capacity or allocatable. */
export const METRIC_SIGNALS = {
  'node.cpu.usage': { resource: 'cpu', group: 'node', unit: 'cores', label: 'CPU usage by node' },
  'node.memory.usage': { resource: 'memory', group: 'node', unit: 'bytes', label: 'Memory usage by node' },
  'namespace.cpu.usage': { resource: 'cpu', group: 'namespace', unit: 'cores', label: 'CPU usage by namespace' },
  'namespace.memory.usage': { resource: 'memory', group: 'namespace', unit: 'bytes', label: 'Memory usage by namespace' },
} as const satisfies Record<string, { resource: MetricResource, group: MetricGroup, unit: MetricUnit, label: string }>
export type MetricSignal = keyof typeof METRIC_SIGNALS
export const signalOf = (group: MetricGroup, resource: MetricResource) => `${group}.${resource}.usage` as MetricSignal

/**
 * Fixed ranges and steps (at most 73 points per series), the node/cluster steps of the reviewed Kite v0.22.0 Prometheus
 * client. Windows end on a step boundary so earlier points stay stable across refreshes.
 */
export const METRIC_RANGES = {
  '1h': { seconds: 3_600, stepSeconds: 120, label: 'Last hour' },
  '6h': { seconds: 21_600, stepSeconds: 300, label: 'Last 6 hours' },
  '24h': { seconds: 86_400, stepSeconds: 1_800, label: 'Last 24 hours' },
} as const
export type MetricRange = keyof typeof METRIC_RANGES
export const pointCount = (range: MetricRange) => METRIC_RANGES[range].seconds / METRIC_RANGES[range].stepSeconds + 1

export const METRIC_BOUNDS = { series: 16 } as const

export type MetricQuery = { clusterId: string, signal: MetricSignal, range: MetricRange, /** Narrows namespace signals. */ namespace?: string }

/** One series: a node or namespace name, and one value per step from `start` (null where nothing was measured). */
export type MetricSeriesItem = { name: string, points: Array<number | null> }
type Head = { schema: typeof METRIC_SERIES_SCHEMA, clusterId: string, signal: MetricSignal }
export type MetricSeries = Head & (
  | { status: 'observed', range: MetricRange, start: string, stepSeconds: number, series: MetricSeriesItem[], truncated: boolean }
  /** The session is not released this signal (for example node signals for namespace-limited sessions). */
  | { status: 'withheld' }
  /** The source has no data for this signal on this cluster. */
  | { status: 'unavailable' }
)
export type ObservedMetricSeries = Extract<MetricSeries, { status: 'observed' }>

/** The read a metrics source offers. Sources are selected by the Console; add-ons never construct backend queries. */
export interface MetricsSource {
  /** Shown with every chart: 'synthetic' sources are illustrative and never an observation. */
  readonly kind: 'synthetic' | 'observed'
  read(query: MetricQuery, controller?: AbortController): Promise<MetricSeries>
}

export class MetricContractError extends Error {}
const invalid = (reason: string): never => { throw new MetricContractError(`Invalid ${METRIC_SERIES_SCHEMA}: ${reason}`) }
const record = (value: unknown) => value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : invalid('object expected')
const RFC3339 = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/
// Node and namespace names: DNS subdomain (nodes) covers DNS labels (namespaces).
const NAME = /^[a-z0-9](?:[-a-z0-9.]{0,251}[a-z0-9])?$/

/**
 * Accepts exactly the answer to `query`, or throws. Unknown fields are dropped, values must be finite and non-negative,
 * every series covers the whole range, names are unique and, for a namespace query, only that namespace is answered.
 */
export function normalizeMetricSeries(input: unknown, query: MetricQuery): MetricSeries {
  const value = record(input)
  if (value.schema !== METRIC_SERIES_SCHEMA) invalid('schema')
  if (value.clusterId !== query.clusterId) invalid('cluster')
  if (value.signal !== query.signal) invalid('signal')
  const head: Head = { schema: METRIC_SERIES_SCHEMA, clusterId: query.clusterId, signal: query.signal }
  if (value.status === 'withheld' || value.status === 'unavailable') return { ...head, status: value.status }
  if (value.status !== 'observed') invalid('status')
  if (value.range !== query.range) invalid('range')
  const { stepSeconds } = METRIC_RANGES[query.range]
  if (value.stepSeconds !== stepSeconds) invalid('step')
  if (typeof value.start !== 'string' || !RFC3339.test(value.start) || Number.isNaN(Date.parse(value.start))) invalid('start')
  if (typeof value.truncated !== 'boolean') invalid('truncated')
  if (!Array.isArray(value.series) || value.series.length > METRIC_BOUNDS.series) invalid('series')
  const points = pointCount(query.range)
  const names = new Set<string>()
  const series = (value.series as unknown[]).map(raw => {
    const item = record(raw)
    if (typeof item.name !== 'string' || !NAME.test(item.name) || names.has(item.name)) invalid('series name')
    const name = item.name as string
    if (METRIC_SIGNALS[query.signal].group === 'namespace' && query.namespace && name !== query.namespace) invalid('namespace scope')
    names.add(name)
    if (!Array.isArray(item.points) || item.points.length !== points) invalid('points')
    return { name, points: (item.points as unknown[]).map(point => point === null ? null
      : typeof point === 'number' && Number.isFinite(point) && point >= 0 ? point : invalid('point')) }
  })
  return { ...head, status: 'observed', range: query.range, start: value.start as string, stepSeconds, series, truncated: value.truncated as boolean }
}
