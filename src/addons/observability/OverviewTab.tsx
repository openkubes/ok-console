import type { ReactNode } from 'react'
import { DataTable, type Column } from '../../ui/DataTable'
import { StateMessage } from '../../ui/StateMessage'
import type { ObservedResourceInventory } from '../resourceExplorer/model'
import { StatusBadge } from '../resourceExplorer/StatusBadge'
import {
  explorerHref, formatBytes, formatCores, formatCount, nodeResources, overview, POD_PHASES, type NodeResources, type PodPhase, type Resource, type Tally,
} from './model'

type Tone = 'ready' | 'pending' | 'failed' | 'unknown'
const MARK: Record<Tone, string> = { ready: '✓', pending: '!', failed: '✕', unknown: '–' }
const NOT_RELEASED: Record<string, string> = {
  withheld: 'Not released to this session', forbidden: 'The Producer may not list these', unavailable: 'Not reported by this cluster',
}
const figure = (value: number | null, atLeast = false) => value === null ? '—' : `${value}${atLeast ? '+' : ''}`

// A stat tile: a label, one figure and a status word with a mark, so state never relies on colour alone.
function Tile({ label, value, tone, verdict, children }: { label: string, value: string, tone: Tone, verdict: string, children?: ReactNode }) {
  return <article className={`observability-tile observability-tone-${tone}`} aria-label={label}>
    <header><h3>{label}</h3><span className={`status status-${tone}`}><span aria-hidden="true">{MARK[tone]}</span> {verdict}</span></header>
    <strong className="observability-figure">{value}</strong>
    {children && <p>{children}</p>}
  </article>
}
const unreleased = (tally: Tally) => tally.total === null ? NOT_RELEASED[tally.status] ?? 'Not released' : undefined

const PHASE_TONE: Record<PodPhase, string> = { Running: 'ready', Pending: 'pending', Failed: 'failed', Succeeded: 'done', Unknown: 'unknown' }
const PHASE_LABEL: Record<PodPhase, string> = { Running: 'Running', Pending: 'Pending', Failed: 'Failed', Succeeded: 'Completed', Unknown: 'Unknown' }

// One whole (the released Pods) split by phase: a thin segmented bar with a legend that carries every name and count.
function PhaseBar({ phases, total }: { phases: Record<PodPhase, number>, total: number }) {
  const parts = POD_PHASES.filter(phase => phases[phase] > 0)
  const summary = parts.map(phase => `${PHASE_LABEL[phase]} ${phases[phase]}`).join(', ')
  return <div className="observability-phases">
    <div className="observability-bar" role="img" aria-label={`Pods by phase: ${summary}`}>
      {parts.map(phase => <span key={phase} className={`observability-segment observability-segment-${PHASE_TONE[phase]}`}
        style={{ flexGrow: phases[phase] }} title={`${PHASE_LABEL[phase]}: ${phases[phase]} of ${total}`}/>)}
    </div>
    <ul className="observability-legend" aria-hidden="true">
      {parts.map(phase => <li key={phase}><span className={`observability-swatch observability-segment-${PHASE_TONE[phase]}`}/>{PHASE_LABEL[phase]} <strong>{phases[phase]}</strong></li>)}
    </ul>
  </div>
}

const RESOURCE_LABEL: Record<Resource, string> = { cpu: 'CPU', memory: 'Memory', pods: 'Pods' }
const FORMAT: Record<Resource, (value: number | null) => string> = { cpu: formatCores, memory: formatBytes, pods: formatCount }

function NodeResourcesSection({ inventory, clusterId, clusterName, namespace }: { inventory: ObservedResourceInventory, clusterId: string, clusterName: string, namespace: string }) {
  const resources = nodeResources(inventory)
  const columns: Column<NodeResources>[] = [
    { id: 'name', header: 'Node', rowHeader: true, sortValue: row => row.name, cell: row => <a className="text-button" href={explorerHref(clusterId, row.link)}>{row.name}</a> },
    ...(['cpu', 'memory', 'pods'] as const).map(resource => ({
      id: resource, header: `${RESOURCE_LABEL[resource]} allocatable / capacity`, cellClassName: 'numeric', sortValue: (row: NodeResources) => row.allocatable[resource] ?? -1,
      cell: (row: NodeResources) => `${FORMAT[resource](row.allocatable[resource])} / ${FORMAT[resource](row.capacity[resource])}`,
    })),
  ]
  return <section className="observability-section" aria-labelledby="observability-resources">
    <h2 id="observability-resources">Declared node resources</h2>
    <p className="observability-explainer" role="note"><strong>Capacity</strong> is a node's total; <strong>allocatable</strong> is what the scheduler may
      place on it after system reservations. Both are declared by the node. They are <strong>not utilization</strong>: actual usage needs a metrics source (see Metrics).</p>
    {namespace && <p className="workload-scope-note" role="note">Nodes are cluster-scoped: the namespace filter does not apply.</p>}
    {resources.status !== 'observed' ? <StateMessage kind={resources.status === 'withheld' ? 'denied' : 'unavailable'}>{resources.status === 'withheld'
      ? 'Nodes are cluster-scoped and are not released to sessions limited to assigned namespaces.'
      : 'Nodes were not reported for this cluster, so declared resources are not shown.'}</StateMessage>
      : !resources.rows.length ? <StateMessage kind="empty">No Nodes were observed on {clusterName}.</StateMessage> : <>
        {resources.truncated && <p className="data-warning" role="note">The inventory reached its bound for Nodes: totals cover the listed Nodes only.</p>}
        <dl className="observability-totals" aria-label="Declared totals of the listed Nodes">
          {(['cpu', 'memory', 'pods'] as const).map(resource => <div key={resource}>
            <dt>{RESOURCE_LABEL[resource]} allocatable</dt><dd>{FORMAT[resource](resources.allocatable[resource])}</dd>
            <dd className="observability-muted">of {FORMAT[resource](resources.capacity[resource])} capacity</dd>
          </div>)}
        </dl>
        <DataTable label={`Declared resources of Nodes on ${clusterName}`} rows={resources.rows} rowKey={row => row.link.uid} columns={columns}/>
      </>}
  </section>
}

export function OverviewTab({ inventory, clusterId, clusterName, namespace }: { inventory: ObservedResourceInventory, clusterId: string, clusterName: string, namespace: string }) {
  const summary = overview(inventory, namespace)
  const { nodes, pods, workloads, warnings } = summary
  const notRunning = pods.phases.Pending + pods.phases.Failed + pods.phases.Unknown
  return <div className="observability-overview">
    <section className="observability-tiles" aria-label="Health summary">
      <Tile label="Nodes ready" value={nodes.total === null ? '—' : `${nodes.ready}/${figure(nodes.total, nodes.atLeast)}`}
        tone={nodes.total === null ? 'unknown' : nodes.ready < nodes.total || nodes.pressure ? 'pending' : 'ready'}
        verdict={nodes.total === null ? 'No figure' : nodes.ready < nodes.total || nodes.pressure ? 'Attention' : 'Healthy'}>
        {unreleased(nodes) ?? `${nodes.cordoned} cordoned · ${nodes.pressure} under pressure`}
      </Tile>
      <Tile label="Pods running" value={pods.total === null ? '—' : `${pods.phases.Running}/${figure(pods.total, pods.atLeast)}`}
        tone={pods.total === null ? 'unknown' : pods.failing ? 'failed' : notRunning ? 'pending' : 'ready'}
        verdict={pods.total === null ? 'No figure' : pods.failing ? `${pods.failing} failing` : notRunning ? 'Attention' : 'Healthy'}>
        {unreleased(pods) ?? `${pods.phases.Pending} pending · ${pods.phases.Succeeded} completed · ${pods.phases.Failed} failed`}
      </Tile>
      <Tile label="Workloads available" value={workloads.total === null ? '—' : `${workloads.healthy}/${figure(workloads.total, workloads.atLeast)}`}
        tone={workloads.total === null ? 'unknown' : workloads.healthy < workloads.total ? 'pending' : 'ready'}
        verdict={workloads.total === null ? 'No figure' : workloads.healthy < workloads.total ? 'Attention' : 'Healthy'}>
        {workloads.total === null ? 'Not released to this session' : `Deployments, StatefulSets and DaemonSets${workloads.withheld ? ' (some kinds not released)' : ''}`}
      </Tile>
      <Tile label="Warning events" value={figure(warnings.total, warnings.atLeast)}
        tone={warnings.total === null ? 'unknown' : warnings.total ? 'pending' : 'ready'}
        verdict={warnings.total === null ? 'No figure' : warnings.total ? 'Attention' : 'None'}>
        {unreleased(warnings) ?? (warnings.occurrences === null ? 'Occurrences unknown' : `${warnings.occurrences} occurrences`)}
      </Tile>
    </section>
    <div className="observability-columns">
      <section className="observability-section" aria-labelledby="observability-attention">
        <h2 id="observability-attention">Needs attention</h2>
        {!summary.attention.length ? <StateMessage kind="empty">Nothing in the released inventory reports an unhealthy status.</StateMessage>
          : <ul className="observability-attention">{summary.attention.map(item => <li key={`${item.link.kind}:${item.link.uid}`}>
            <StatusBadge status={item.status}/>
            <span className="observability-kind">{item.kubernetesKind}</span>
            <a className="text-button" href={explorerHref(clusterId, item.link)}>{item.link.namespace ? `${item.link.namespace}/` : ''}{item.link.name}</a>
            {item.detail && <small>{item.detail}</small>}
          </li>)}</ul>}
      </section>
      <section className="observability-section" aria-labelledby="observability-pods">
        <h2 id="observability-pods">Pods by phase</h2>
        {pods.total === null ? <StateMessage kind="unavailable">Pods are not released to this session for {clusterName}.</StateMessage>
          : !pods.total ? <StateMessage kind="empty">No Pods were observed{namespace ? ` in namespace ${namespace}` : ''}.</StateMessage>
            : <PhaseBar phases={pods.phases} total={pods.total}/>}
        {summary.restarts.length > 0 && <>
          <h3 className="observability-subheading">Most restarted Pods</h3>
          <ol className="observability-restarts">{summary.restarts.map(item => <li key={item.link.uid}>
            <a className="text-button" href={explorerHref(clusterId, item.link)}>{item.link.namespace}/{item.link.name}</a>
            <span className="numeric">{item.restarts} restarts</span>
          </li>)}</ol>
        </>}
      </section>
    </div>
    <NodeResourcesSection inventory={inventory} clusterId={clusterId} clusterName={clusterName} namespace={namespace}/>
  </div>
}
