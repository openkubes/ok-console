import { useEffect, useState } from 'react'
import { ConsoleDataError } from '../../../data/bffAdapter'
import { DataTable, type Column } from '../../../ui/DataTable'
import { StateMessage } from '../../../ui/StateMessage'
import type { ObservedResourceInventory } from '../../resourceExplorer/model'
import { formatBytes, formatCpu, parseQuantity } from '../model'
import {
  METRIC_RANGES, METRIC_SIGNALS, normalizeMetricSeries, signalOf, type MetricGroup, type MetricQuery, type MetricRange, type MetricResource,
  type MetricSeries, type MetricsSource,
} from './contract'
import { LineChart, type ChartSeries } from './LineChart'

/** Without a source the view says so; it never shows sample curves outside fixture mode. */
export function NoMetricsSource() {
  return <div className="observability-metrics">
    <StateMessage kind="unavailable">No metrics source connected. This Console does not read CPU, memory or network utilization.</StateMessage>
    <p className="workload-scope-note">
      The Overview shows <strong>capacity</strong> and <strong>allocatable</strong> resources as each node reports them: what a node offers
      to workloads, not what they use. Utilization over time appears here once a metrics source is connected to the Console server.
    </p>
  </div>
}

type Read = { key: string, series?: MetricSeries, denied?: boolean, failed?: boolean }
// Each query (and each accepted snapshot) needs its own answer; a late answer for an earlier query is discarded.
function useMetricSeries(source: MetricsSource, query: MetricQuery, generation: number, onSessionEnded: () => void) {
  const key = `${generation}:${query.clusterId}:${query.signal}:${query.range}:${query.namespace ?? ''}`
  const [read, setRead] = useState<Read>()
  useEffect(() => {
    let active = true
    const controller = new AbortController()
    source.read(query, controller).then(answer => {
      if (active) setRead({ key, series: normalizeMetricSeries(answer, query) })
    }).catch((error: unknown) => {
      if (!active) return
      if (error instanceof ConsoleDataError && error.code === 'UNAUTHENTICATED') onSessionEnded()
      else setRead({ key, denied: error instanceof ConsoleDataError && error.code === 'FORBIDDEN', failed: !(error instanceof ConsoleDataError && error.code === 'FORBIDDEN') })
    })
    return () => { active = false; controller.abort() }
    // The key identifies the query completely.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, source, onSessionEnded])
  return read?.key === key ? read : undefined
}

const FORMAT: Record<MetricResource, (value: number) => string> = { cpu: formatCpu, memory: value => formatBytes(value) }
const SHOWN = 5
const color = (slot: number) => `var(--obs-series-${slot + 1})`

type Row = { name: string, color?: string, latest: number | null, average: number | null, peak: number | null, allocatable?: number | null }
const stats = (points: Array<number | null>) => {
  const values = points.filter((point): point is number => point !== null)
  return { latest: [...points].reverse().find(point => point !== null) ?? null, peak: values.length ? Math.max(...values) : null,
    average: values.length ? values.reduce((a, b) => a + b, 0) / values.length : null }
}

function Choice<T extends string>({ label, value, options, onChange }: { label: string, value: T, options: ReadonlyArray<[T, string]>, onChange: (value: T) => void }) {
  return <div className="obs-choice" role="group" aria-label={label}>
    <span>{label}</span>
    <div>{options.map(([option, text]) => <button key={option} type="button" aria-pressed={value === option} className={value === option ? 'active' : ''}
      onClick={() => onChange(option)}>{text}</button>)}</div>
  </div>
}

export function MetricsTab({ source, inventory, clusterId, clusterName, namespace, generation, onSessionEnded }: {
  source: MetricsSource, inventory: ObservedResourceInventory, clusterId: string, clusterName: string, namespace: string, generation: number, onSessionEnded: () => void,
}) {
  const [resource, setResource] = useState<MetricResource>('cpu')
  const [group, setGroup] = useState<MetricGroup>('node')
  const [range, setRange] = useState<MetricRange>('6h')
  const signal = signalOf(group, resource)
  const query: MetricQuery = { clusterId, signal, range, ...(group === 'namespace' && namespace ? { namespace } : {}) }
  const read = useMetricSeries(source, query, generation, onSessionEnded)
  const meta = METRIC_SIGNALS[signal]
  const format = FORMAT[resource]
  const title = `${meta.label} · ${METRIC_RANGES[range].label}`
  const series = read?.series
  let body
  if (!read) body = <StateMessage kind="loading">Loading {meta.label.toLowerCase()} for {clusterName}…</StateMessage>
  else if (read.denied) body = <StateMessage kind="denied">Hidden — you don&apos;t have access to the metrics of {clusterName}.</StateMessage>
  else if (read.failed || !series) body = <StateMessage kind="unavailable">The metrics of {clusterName} could not be loaded.</StateMessage>
  else if (series.status === 'withheld') body = <StateMessage kind="denied">{group === 'node'
    ? "Hidden — you don't have access. Node usage is cluster-wide and is not shown to accounts limited to specific namespaces. Group by namespace instead."
    : "Hidden — you don't have access to this signal."}</StateMessage>
  else if (series.status === 'unavailable') body = <StateMessage kind="unavailable">{meta.label} is not reported for {clusterName}.</StateMessage>
  else if (!series.series.length) body = <StateMessage kind="empty">No {meta.label.toLowerCase()} was measured{namespace && group === 'namespace' ? ` in namespace ${namespace}` : ''}.</StateMessage>
  else {
    // The largest series by peak are drawn by name; the rest are summed as Other. The table lists every series.
    const ranked = series.series.map(item => ({ ...item, ...stats(item.points) })).sort((a, b) => (b.peak ?? -1) - (a.peak ?? -1))
    const shown = ranked.length > SHOWN + 1 ? ranked.slice(0, SHOWN) : ranked
    const named = [...shown].sort((a, b) => a.name.localeCompare(b.name))
    const rest = ranked.slice(shown.length)
    const chart: ChartSeries[] = named.map((item, slot) => ({ name: item.name, label: item.name, color: color(slot), points: item.points }))
    if (rest.length) chart.push({ name: '__other', label: `Other (${rest.length})`, color: 'var(--ui-neutral)',
      points: rest[0].points.map((_, index) => rest.some(item => item.points[index] === null) ? null : rest.reduce((total, item) => total + item.points[index]!, 0)) })
    const colors = new Map(chart.map(item => [item.name, item.color]))
    const allocatable = new Map(group === 'node' && inventory.kinds.nodes.status === 'observed'
      ? inventory.kinds.nodes.items.map(node => [node.name, parseQuantity(node.allocatable[resource])]) : [])
    const rows: Row[] = ranked.map(item => ({ name: item.name, color: colors.get(item.name), latest: item.latest, average: item.average, peak: item.peak,
      ...(group === 'node' ? { allocatable: allocatable.get(item.name) ?? null } : {}) }))
    const value = (number: number | null | undefined) => number === null || number === undefined ? 'No data' : format(number)
    const columns: Column<Row>[] = [
      { id: 'name', header: group === 'node' ? 'Node' : 'Namespace', rowHeader: true, sortValue: row => row.name,
        cell: row => <span className="obs-series-name"><span className="obs-swatch" style={{ background: row.color ?? 'var(--ui-neutral)' }}/>{row.name}</span> },
      { id: 'latest', header: 'Latest', cellClassName: 'numeric', sortValue: row => row.latest ?? -1, cell: row => value(row.latest) },
      { id: 'average', header: 'Average', cellClassName: 'numeric', sortValue: row => row.average ?? -1, cell: row => value(row.average) },
      { id: 'peak', header: 'Peak', cellClassName: 'numeric', sortValue: row => row.peak ?? -1, cell: row => value(row.peak) },
      ...(group === 'node' ? [
        { id: 'allocatable', header: 'Allocatable (declared)', cellClassName: 'numeric', sortValue: (row: Row) => row.allocatable ?? -1, cell: (row: Row) => value(row.allocatable) },
        { id: 'share', header: 'Peak of allocatable', cellClassName: 'numeric', sortValue: (row: Row) => row.peak && row.allocatable ? row.peak / row.allocatable : -1,
          cell: (row: Row) => row.peak !== null && row.allocatable ? `${Math.round(row.peak / row.allocatable * 100)} %` : 'Unknown' },
      ] : []),
    ]
    body = <>
      <LineChart label={`${title} on ${clusterName}`} series={chart} start={series.start} stepSeconds={series.stepSeconds} format={format}
        unit={resource === 'memory' ? (Math.max(0, ...ranked.map(item => item.peak ?? 0)) >= 2 ** 30 ? 2 ** 30 : 2 ** 20) : 1}/>
      {series.truncated && <p className="data-warning" role="note">The source reached its bound: some series are not listed.</p>}
      <DataTable label={`${meta.label} on ${clusterName}`} rows={rows} rowKey={row => row.name} columns={columns}/>
      {group === 'node' && <p className="workload-scope-note">Usage is measured; allocatable is declared by each node. The ratio compares the measured peak with the declared allocatable.</p>}
    </>
  }
  return <div className="observability-metrics">
    {source.kind === 'synthetic' && <p className="data-warning" role="note">Synthetic metrics (fixture mode): generated for illustration, not measured on any cluster.</p>}
    <div className="workload-filters obs-controls">
      <Choice label="Resource" value={resource} onChange={setResource} options={[['cpu', 'CPU'], ['memory', 'Memory']]}/>
      <Choice label="Group by" value={group} onChange={setGroup} options={[['node', 'Nodes'], ['namespace', 'Namespaces']]}/>
      <Choice label="Range" value={range} onChange={setRange} options={(Object.keys(METRIC_RANGES) as MetricRange[]).map(key => [key, key])}/>
    </div>
    {group === 'node' && namespace && <p className="workload-scope-note" role="note">Nodes are cluster-scoped: the namespace filter does not apply.</p>}
    <section className="addon-section" aria-label={title}>
      <h2>{title}</h2>
      {body}
    </section>
  </div>
}
