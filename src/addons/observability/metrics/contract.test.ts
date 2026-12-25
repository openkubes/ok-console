import { describe, expect, it } from 'vitest'
import { resourceInventoryFixture } from '../../resourceExplorer/fixture'
import { METRIC_SERIES_SCHEMA, MetricContractError, normalizeMetricSeries, pointCount, type MetricQuery } from './contract'
import { syntheticMetricsSource } from './synthetic'

const query: MetricQuery = { clusterId: 'cluster-a', signal: 'namespace.cpu.usage', range: '1h' }
const answer = (override: Record<string, unknown> = {}) => ({
  schema: METRIC_SERIES_SCHEMA, clusterId: 'cluster-a', signal: 'namespace.cpu.usage', status: 'observed', range: '1h', stepSeconds: 120,
  start: '2026-12-25T09:00:00Z', truncated: false, series: [{ name: 'shop', points: Array(pointCount('1h')).fill(0.5) }], ...override,
})

describe('openkubes.metric-series/v1', () => {
  it('accepts exactly the answer to the query and drops unknown fields', () => {
    const series = normalizeMetricSeries({ ...answer(), promql: 'sum(rate(x[5m]))', extra: true }, query)
    expect(series).toEqual({ schema: METRIC_SERIES_SCHEMA, clusterId: 'cluster-a', signal: 'namespace.cpu.usage', status: 'observed', range: '1h',
      start: '2026-12-25T09:00:00Z', stepSeconds: 120, truncated: false, series: [{ name: 'shop', points: Array(31).fill(0.5) }] })
    expect(normalizeMetricSeries({ schema: METRIC_SERIES_SCHEMA, clusterId: 'cluster-a', signal: 'namespace.cpu.usage', status: 'withheld' }, query))
      .toEqual({ schema: METRIC_SERIES_SCHEMA, clusterId: 'cluster-a', signal: 'namespace.cpu.usage', status: 'withheld' })
  })

  it.each([
    ['another cluster', { clusterId: 'cluster-b' }],
    ['another signal', { signal: 'node.cpu.usage' }],
    ['an unknown status', { status: 'partial' }],
    ['another step', { stepSeconds: 60 }],
    ['a non-UTC start', { start: '2026-12-25T09:00:00+01:00' }],
    ['a short series', { series: [{ name: 'shop', points: [1, 2] }] }],
    ['a negative value', { series: [{ name: 'shop', points: [-1, ...Array(30).fill(0)] }] }],
    ['a non-finite value', { series: [{ name: 'shop', points: [Number.NaN, ...Array(30).fill(0)] }] }],
    ['a duplicate name', { series: [{ name: 'shop', points: Array(31).fill(0) }, { name: 'shop', points: Array(31).fill(0) }] }],
    ['an invalid name', { series: [{ name: 'Shop!', points: Array(31).fill(0) }] }],
    ['too many series', { series: Array.from({ length: 17 }, (_, index) => ({ name: `ns-${index}`, points: Array(31).fill(0) })) }],
  ])('rejects %s', (_, override) => {
    expect(() => normalizeMetricSeries(answer(override), query)).toThrow(MetricContractError)
  })

  it('rejects namespaces outside a namespace-scoped query', () => {
    expect(() => normalizeMetricSeries(answer({ series: [{ name: 'demo', points: Array(31).fill(0) }] }), { ...query, namespace: 'shop' })).toThrow(MetricContractError)
  })
})

describe('synthetic metrics source (fixture mode and tests only)', () => {
  const inventory = resourceInventoryFixture('cluster-a', '2026-12-25T10:00:00Z')
  it('answers in the contract shape, deterministically, named after the released inventory', async () => {
    const source = syntheticMetricsSource(inventory)
    expect(source.kind).toBe('synthetic')
    const nodes = normalizeMetricSeries(await source.read({ ...query, signal: 'node.memory.usage', range: '6h' }), { ...query, signal: 'node.memory.usage', range: '6h' })
    expect(nodes.status === 'observed' && nodes.series.map(item => item.name)).toEqual(['control-plane-1', 'worker-1', 'worker-2'])
    expect(nodes.status === 'observed' && nodes.start).toBe('2026-12-25T04:00:00Z')
    expect(await source.read({ ...query, signal: 'node.memory.usage', range: '6h' })).toEqual(await source.read({ ...query, signal: 'node.memory.usage', range: '6h' }))
    const scoped = await source.read({ ...query, namespace: 'shop' })
    expect(scoped.status === 'observed' && scoped.series.map(item => item.name)).toEqual(['shop'])
  })

  it('withholds node signals when Nodes are not released', async () => {
    const restricted = structuredClone(inventory)
    restricted.kinds.nodes = { status: 'withheld', truncated: false, items: [] }
    expect(await syntheticMetricsSource(restricted).read({ ...query, signal: 'node.cpu.usage' })).toMatchObject({ status: 'withheld' })
  })
})
