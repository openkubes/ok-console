import type { NodeItem } from '../../../../bff/resourceInventory.mjs'
import { namespacesOf, type ObservedResourceInventory } from '../../resourceExplorer/model'
import { parseQuantity } from '../model'
import { METRIC_RANGES, METRIC_SERIES_SCHEMA, METRIC_SIGNALS, pointCount, type MetricQuery, type MetricSeries, type MetricsSource } from './contract'

// Synthetic usage for fixture mode and tests only. Deterministic smooth curves named after the released inventory's
// nodes and namespaces, so the views read coherently. Never an observation: the source declares kind 'synthetic' and
// every chart says so. It answers in the exact contract shape, so the views exercise the same path a real source will.

const hash = (text: string) => [...text].reduce((value, char) => (value * 31 + char.charCodeAt(0)) >>> 0, 7)
const round = (value: number) => Number(value.toPrecision(4))

function curve(seed: number, base: number, count: number, startMs: number, stepSeconds: number) {
  const phase = (seed % 360) * Math.PI / 180
  return Array.from({ length: count }, (_, index) => {
    const hours = (startMs / 1000 + index * stepSeconds) / 3600
    const wave = 0.18 * Math.sin(hours * Math.PI / 12 + phase) + 0.07 * Math.sin(hours * 1.7 + phase * 2)
    const jitter = 0.012 * Math.sin(seed + index * 2.3)
    return round(Math.max(0, base * (1 + wave + jitter)))
  })
}

export function syntheticMetricsSource(inventory: ObservedResourceInventory): MetricsSource {
  return {
    kind: 'synthetic',
    async read(query: MetricQuery): Promise<MetricSeries> {
      const head = { schema: METRIC_SERIES_SCHEMA, clusterId: query.clusterId, signal: query.signal } as const
      const { group, resource } = METRIC_SIGNALS[query.signal]
      const { seconds, stepSeconds } = METRIC_RANGES[query.range]
      const end = Math.floor(Date.parse(inventory.observedAt) / 1000 / stepSeconds) * stepSeconds * 1000
      const startMs = end - seconds * 1000
      const count = pointCount(query.range)
      let bases: Array<[string, number]>
      if (group === 'node') {
        if (inventory.kinds.nodes.status !== 'observed') return { ...head, status: inventory.kinds.nodes.status === 'withheld' ? 'withheld' : 'unavailable' }
        // Around 25–65 % of each node's declared allocatable, so usage stays plausible next to it.
        bases = inventory.kinds.nodes.items.map((node: NodeItem) => [node.name,
          (parseQuantity(node.allocatable[resource]) ?? (resource === 'cpu' ? 4 : 8 * 2 ** 30)) * (0.25 + (hash(node.name) % 40) / 100)])
      } else {
        const names = namespacesOf(inventory).filter(name => !query.namespace || name === query.namespace)
        bases = names.map(name => [name, (resource === 'cpu' ? 0.2 : 512 * 2 ** 20) * (1 + (hash(name) % 9))])
      }
      return { ...head, status: 'observed', range: query.range, start: new Date(startMs).toISOString().replace(/\.\d{3}Z$/, 'Z'), stepSeconds,
        truncated: false, series: bases.map(([name, base]) => ({ name, points: curve(hash(`${query.signal}:${name}`), base, count, startMs, stepSeconds) })) }
    },
  }
}
