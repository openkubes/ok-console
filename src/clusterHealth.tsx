import { useId, type ReactNode } from 'react'
import type { Readiness } from './domain/presentationContract'
import { formatObservedAt } from './formatObservedAt'
import { DataTable } from './ui/DataTable'
import {
  GAP_LABEL, GAP_NOTE, MAX_DEPLOYMENTS, MAX_PODS_PER_DEPLOYMENT, POD_PHASES, READINESS,
  type Gap, type Measured, type ReadinessCounts, type RecentEvent, type ResourceCount, type ResourceSummary, type RestartHotspot, type WorkloadHealthView,
} from './clusterHealthModel'
import './clusterHealth.css'

const plural = (count: number, noun: string) => `${count} ${noun}${count === 1 ? '' : 's'}`

/** A stat tile in the Platform Overview metric style; a missing figure shows its gap label instead of a number. */
function HealthTile({ label, value, note, tone, children }: { label: string; value: ReactNode; note: string; tone: string; children?: ReactNode }) {
  return <article className={`metric metric-${tone} health-tile`}>
    <div className="metric-top"><span>{label}</span><span className="metric-mark"/></div>
    <strong>{value}</strong>
    {children}
    <small>{note}</small>
  </article>
}

const gapTile = (label: string, gap: Gap, tone: string, note = GAP_NOTE[gap]) =>
  <HealthTile label={label} value={<span className="health-gap">{GAP_LABEL[gap]}</span>} note={note} tone={tone}/>

const DONUT_RADIUS = 46
const DONUT_STROKE = 14
const CIRCUMFERENCE = 2 * Math.PI * DONUT_RADIUS
const SEGMENT_GAP = 2.5

/**
 * Readiness as a status donut. Each state keeps its reserved status color and is always named with its count in the
 * legend, so identity never depends on color; the centre carries the headline ratio.
 */
// A Pod that is running but not ready is not "pending" in the phase sense; label it plainly next to the phase bars.
const POD_READINESS_LABELS: Partial<Record<Readiness, string>> = { Pending: 'Not ready' }

export function ReadinessDonut({ title, counts, noun, hideTitle = false, labels = {} }: { title: string; counts: ReadinessCounts; noun: string; hideTitle?: boolean; labels?: Partial<Record<Readiness, string>> }) {
  const titleId = useId()
  const label = (state: Readiness) => labels[state] ?? state
  const present = READINESS.filter(state => counts[state] > 0)
  const summary = `${title}: ${counts.Ready} of ${plural(counts.total, noun)} Ready${READINESS.filter(state => state !== 'Ready')
    .map(state => `, ${counts[state]} ${label(state)}`).join('')}.`
  let offset = 0
  return <figure className="readiness-donut" aria-labelledby={titleId}>
    <figcaption id={titleId} className={hideTitle ? 'sr-only' : 'readiness-donut-title'}>{title}</figcaption>
    <div className="readiness-donut-body">
      <svg viewBox="0 0 120 120" role="img" aria-label={summary} focusable="false">
        <circle className="readiness-donut-track" cx="60" cy="60" r={DONUT_RADIUS} strokeWidth={DONUT_STROKE}/>
        {counts.total > 0 && present.map((state) => {
          const length = (counts[state] / counts.total) * CIRCUMFERENCE
          const visible = present.length > 1 ? Math.max(length - SEGMENT_GAP, 0.5) : length
          const segment = <circle key={state} className={`readiness-donut-segment readiness-${state.toLowerCase()}`} cx="60" cy="60"
            r={DONUT_RADIUS} strokeWidth={DONUT_STROKE} strokeDasharray={`${visible} ${CIRCUMFERENCE - visible}`}
            strokeDashoffset={-offset} transform="rotate(-90 60 60)"><title>{`${label(state)}: ${counts[state]} of ${counts.total}`}</title></circle>
          offset += length
          return segment
        })}
        <text className="readiness-donut-value" x="60" y="58" textAnchor="middle">{counts.total ? `${counts.Ready}/${counts.total}` : '0'}</text>
        <text className="readiness-donut-caption" x="60" y="76" textAnchor="middle">{counts.total ? 'Ready' : `${noun}s`}</text>
      </svg>
      <ul className="readiness-legend" aria-label={`${title} by state`}>
        {READINESS.map(state => <li key={state} className={counts[state] ? '' : 'readiness-legend-empty'}>
          <span className={`readiness-swatch readiness-${state.toLowerCase()}`} aria-hidden="true"/>
          <span>{label(state)}</span><strong>{counts[state]}</strong>
        </li>)}
      </ul>
    </div>
  </figure>
}

/** Platform Overview: readiness of the clusters visible to this session. */
export function FleetReadiness({ readiness }: { readiness: Measured<ReadinessCounts> }) {
  return <section className="panel fleet-readiness" aria-label="Fleet readiness">
    {readiness.state === 'observed'
      ? readiness.value.total
        ? <><ReadinessDonut title="Cluster readiness" counts={readiness.value} noun="cluster"/>
          <p className="health-coverage">Readiness of the {plural(readiness.value.total, 'cluster')} you can access, from their latest observations.</p></>
        : <p className="health-coverage">No clusters are visible to you, so no readiness is shown.</p>
      : <div className="fleet-readiness-gap"><span className="readiness-donut-title">Cluster readiness</span>
        <strong className="health-gap">{GAP_LABEL[readiness.state]}</strong><small>Not available while cluster observations are incomplete.</small></div>}
  </section>
}

function PhaseList({ phases, total }: { phases: Record<string, number>; total: number }) {
  return <dl className="phase-list" aria-label="Pods by phase">
    {POD_PHASES.map(phase => <div key={phase}>
      <dt>{phase}</dt>
      <dd><span className="phase-bar" aria-hidden="true"><span style={{ inlineSize: `${total ? (phases[phase] / total) * 100 : 0}%` }}/></span>
        <strong>{phases[phase]}</strong></dd>
    </div>)}
  </dl>
}

const gapMessage = (gap: Gap, subject: string) => <p className="health-coverage"><strong>{GAP_LABEL[gap]}.</strong> {subject} {GAP_NOTE[gap].charAt(0).toLowerCase()}{GAP_NOTE[gap].slice(1)}</p>

function RestartHotspots({ restarts }: { restarts: Extract<WorkloadHealthView, { status: 'observed' }>['restarts'] }) {
  return <article className="panel health-panel health-hotspots" aria-labelledby="health-restarts-heading">
    <div className="panel-title"><div><span className="eyebrow">Containers</span><h3 id="health-restarts-heading">Restart hotspots</h3></div></div>
    {restarts.state !== 'observed' ? gapMessage(restarts.state, 'Container restart counts are')
      : !restarts.value.hotspots.length ? <p className="health-coverage">No restarts observed in {plural(restarts.value.containers, 'container')}.</p>
      : <DataTable<RestartHotspot> label="Restart hotspots" className="health-table" rows={restarts.value.hotspots} rowKey={row => row.key} columns={[
        { id: 'container', header: 'Container', rowHeader: true, cell: row => <><strong>{row.container}</strong><small className="health-cell-sub">{row.namespace}/{row.pod}</small></> },
        { id: 'restarts', header: 'Restarts', sortValue: row => row.restarts, cell: row => row.restarts, numeric: true },
        { id: 'state', header: 'State', cell: row => row.reason ? `${row.state} · ${row.reason}` : row.state },
      ]}/>}
    {restarts.state === 'observed' && restarts.value.withoutCount > 0 &&
      <p className="health-coverage">{plural(restarts.value.withoutCount, 'container')} without a reported restart count.</p>}
  </article>
}

/** Recent events, Warnings first. Event messages are not released, so none are shown. */
export function RecentEvents({ events }: { events: Extract<WorkloadHealthView, { status: 'observed' }>['events'] }) {
  return <article className="panel health-panel health-events" aria-labelledby="health-events-heading">
    <div className="panel-title"><div><span className="eyebrow">Kubernetes</span><h3 id="health-events-heading">Recent events</h3></div>
      {events.state === 'observed' && <span className="count-badge" aria-label={`${events.value.warnings} warnings`}>{events.value.warnings} {events.value.warnings === 1 ? 'warning' : 'warnings'}</span>}</div>
    {events.state !== 'observed' ? gapMessage(events.state, 'Kubernetes events are')
      : !events.value.total ? <p className="health-coverage">No events observed for the covered Deployments and Pods.</p>
      : <DataTable<RecentEvent> label="Recent Kubernetes events" className="health-table" rows={events.value.rows} rowKey={row => row.key} columns={[
        { id: 'type', header: 'Type', sortValue: row => row.type === 'Warning' ? 0 : 1,
          cell: row => row.type === 'Warning' ? <span className="status status-pending">Warning</span> : <span className="health-normal">Normal</span> },
        { id: 'reason', header: 'Reason', sortValue: row => row.reason ?? '', cell: row => row.reason ?? 'Unknown' },
        { id: 'count', header: 'Count', sortValue: row => row.count ?? -1, cell: row => row.count ?? 'Unknown', numeric: true },
        { id: 'object', header: 'Object', rowHeader: true, sortValue: row => `${row.namespace}/${row.objectName}`,
          cell: row => <><strong>{row.objectKind}</strong><small className="health-cell-sub">{row.namespace}/{row.objectName}</small></> },
        { id: 'observed', header: 'Observed', sortValue: row => row.observedAt ? Date.parse(row.observedAt) : 0,
          cell: row => row.observedAt ? formatObservedAt(row.observedAt) : 'Unknown' },
      ]}/>}
    {events.state === 'observed' && <p className="health-coverage">
      {events.value.total > events.value.rows.length ? `Showing ${events.value.rows.length} of ${events.value.total} events. ` : ''}
      {events.value.objectsWithoutEvents > 0 ? `Events not reported for ${plural(events.value.objectsWithoutEvents, 'object')}. ` : ''}
      Up to 20 events per object. Event messages are not shown.</p>}
  </article>
}

function CoverageNote({ health }: { health: Extract<WorkloadHealthView, { status: 'observed' }> }) {
  const namespaces = health.namespaces
  const bounds = [
    health.deploymentsBounded ? `at most ${MAX_DEPLOYMENTS} Deployments are listed, so more may exist` : '',
    health.pods.state === 'observed' && health.pods.value.bounded ? `at most ${MAX_PODS_PER_DEPLOYMENT} Pods per Deployment are listed` : '',
  ].filter(Boolean)
  return <p className="health-coverage" role="note">
    Workload figures cover the observed namespaces only{namespaces.length ? ` (${namespaces.join(', ')})` : ''}, not the whole cluster.
    {bounds.length ? ` Also, ${bounds.join('; ')}.` : ''} CPU and memory usage are not reported.
  </p>
}

const readinessTone = (readiness: Readiness) => readiness === 'Ready' ? 'green' : readiness === 'Failed' ? 'red' : readiness === 'Pending' ? 'orange' : 'blue'

/**
 * Cluster detail health: readiness from the cluster summary and counts from the cluster's released workload inventory.
 * `readinessBadge` and `readinessNote` come from the cluster view so readiness reads the same everywhere.
 */
export function ClusterHealth({ clusterName, readiness, readinessBadge, readinessNote, health, resources, workloadSummary }: {
  clusterName: string; readiness: Readiness; readinessBadge: ReactNode; readinessNote: string; health: WorkloadHealthView
  /** Cluster resource figures (ClusterResources), shown below the readiness tiles. */
  resources?: ReactNode
  workloadSummary?: boolean
}) {
  const readinessTile = <HealthTile label="Cluster readiness" value={readinessBadge} note={readinessNote} tone={readinessTone(readiness)}/>
  if (health.status !== 'observed') return <section className="cluster-health" aria-labelledby="cluster-health-heading">
    <div className="cluster-health-header"><h2 id="cluster-health-heading">Cluster health</h2></div>
    <div className="cluster-health-tiles">
      {readinessTile}
      {workloadSummary
        ? <HealthTile label="Workload inventory" value="Summary" tone="blue" note="See Cluster resources for reported Pods and Deployments."/>
        : gapTile('Workload inventory', health.status, 'blue', health.status === 'not-reported'
          ? `${clusterName} reports no workload inventory.` : GAP_NOTE[health.status])}
    </div>
    {resources}
  </section>
  const { deployments, pods, restarts, events } = health
  const restarting = restarts.state === 'observed' ? restarts.value.restarting : 0
  return <section className="cluster-health" aria-labelledby="cluster-health-heading">
    <div className="cluster-health-header"><h2 id="cluster-health-heading">Cluster health</h2>
      <small>Workload inventory observed {formatObservedAt(health.observedAt)}</small></div>
    <CoverageNote health={health}/>
    <div className="cluster-health-tiles">
      {readinessTile}
      {deployments.state !== 'observed' ? gapTile('Deployments available', deployments.state, 'green')
        : <HealthTile label="Deployments available" tone="green"
          value={<>{deployments.value.fullyAvailable}<span className="health-of"> of {deployments.value.total}</span></>}
          note={[deployments.value.replicas.state === 'observed'
            ? `${deployments.value.replicas.value.available} of ${deployments.value.replicas.value.desired} desired replicas available`
            : 'Replica counts not observed',
          deployments.value.withoutReplicaCounts ? `${deployments.value.withoutReplicaCounts} without replica counts` : ''].filter(Boolean).join(' · ')}/>}
      {pods.state !== 'observed' ? gapTile('Pods ready', pods.state, 'orange')
        : <HealthTile label="Pods ready" tone="orange" value={<>{pods.value.readiness.Ready}<span className="health-of"> of {pods.value.total}</span></>}
          note={[`${pods.value.phases.Running} running`, pods.value.phases.Pending ? `${pods.value.phases.Pending} pending` : '',
            pods.value.phases.Failed ? `${pods.value.phases.Failed} failed` : '',
            pods.value.deploymentsWithoutPods ? `Pods not reported for ${plural(pods.value.deploymentsWithoutPods, 'Deployment')}` : ''].filter(Boolean).join(' · ')}/>}
      {restarts.state !== 'observed' ? gapTile('Restarting containers', restarts.state, 'red')
        : <HealthTile label="Restarting containers" tone="red" value={<>{restarting}<span className="health-of"> of {restarts.value.containers}</span></>}
          note={restarting ? `Most restarts: ${restarts.value.hotspots[0].container} (${restarts.value.hotspots[0].restarts})` : 'No restarts observed'}/>}
    </div>
    {resources}
    <div className="cluster-health-charts">
      <article className="panel health-panel" aria-labelledby="health-pods-heading">
        <div className="panel-title"><div><span className="eyebrow">Pods</span><h3 id="health-pods-heading">Pod readiness</h3></div></div>
        {pods.state !== 'observed' ? gapMessage(pods.state, 'Pod readiness is')
          : pods.value.total ? <div className="pod-readiness"><ReadinessDonut title="Pod readiness" counts={pods.value.readiness} noun="Pod" hideTitle labels={POD_READINESS_LABELS}/>
            <PhaseList phases={pods.value.phases} total={pods.value.total}/></div>
          : <p className="health-coverage">No Pods observed in the covered Deployments.</p>}
      </article>
      <RestartHotspots restarts={restarts}/>
    </div>
    <RecentEvents events={events}/>
  </section>
}

const RESOURCE_TILES: Array<{ key: keyof ResourceSummary; label: string; noun: string; good?: string; tone: string }> = [
  { key: 'nodes', label: 'Nodes', noun: 'Node', good: 'ready', tone: 'blue' },
  { key: 'namespaces', label: 'Namespaces', noun: 'Namespace', tone: 'green' },
  { key: 'pods', label: 'Pods', noun: 'Pod', good: 'running and ready', tone: 'orange' },
  { key: 'deployments', label: 'Deployments', noun: 'Deployment', good: 'fully available', tone: 'blue' },
]
const RESOURCE_GAP_NOTE: Partial<Record<Gap, string>> = {
  'not-reported': 'Not reported by this cluster.',
  withheld: 'Hidden — you don\'t have access.',
}

function resourceTile({ key, label, noun, good, tone }: typeof RESOURCE_TILES[number], value: Measured<ResourceCount>) {
  if (value.state !== 'observed') return <HealthTile key={key} label={label} tone={tone} value={<span className="health-gap">{GAP_LABEL[value.state]}</span>}
    note={RESOURCE_GAP_NOTE[value.state] ?? GAP_NOTE[value.state]}/>
  const { total, good: count, truncated, scoped } = value.value
  const more = truncated ? '+' : ''
  // OK-280: a namespace-limited count is a neutral statement about what was listed, never a definitive total.
  return <HealthTile key={key} label={label} tone={tone}
    value={good && count !== null ? <>{count}<span className="health-of"> of {total}{more}</span></> : `${total}${more}`}
    note={[good && count !== null ? `${count} ${good}` : plural(total, noun), truncated ? 'list limit reached, more may exist'
      : scoped ? 'listed in the namespaces you can access; the list may be incomplete' : ''].filter(Boolean).join(' · ')}/>
}

/**
 * Cluster resources from the cluster's resource inventory: Nodes, Namespaces, Pods and Deployments. `state` explains a
 * missing inventory (loading, stale, hidden, not reported); every figure is counted, never estimated.
 */
export function ClusterResources({ summary, state, observedAt, sample = false, workloadsOnly = false }: {
  summary?: ResourceSummary; state?: Gap; observedAt?: string; sample?: boolean; workloadsOnly?: boolean
}) {
  const tiles = workloadsOnly ? RESOURCE_TILES.filter(tile => tile.key === 'pods' || tile.key === 'deployments') : RESOURCE_TILES
  return <section className="cluster-resources" aria-labelledby="cluster-resources-heading">
    <div className="cluster-health-header"><h3 id="cluster-resources-heading">{workloadsOnly ? 'Workload summary' : 'Cluster resources'}</h3>
      {summary && observedAt && <small>{sample ? 'Sample data · ' : ''}Observed {formatObservedAt(observedAt)}</small>}</div>
    <div className="cluster-health-tiles">
      {summary ? tiles.map(tile => resourceTile(tile, summary[tile.key]))
        : tiles.map(tile => resourceTile(tile, { state: state ?? 'not-reported' }))}
    </div>
  </section>
}
