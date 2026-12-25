import { useState, type ReactNode } from 'react'
import type { PodItem, ResourceItems, ServiceItem } from '../../../bff/resourceInventory.mjs'
import { DataTable } from '../../ui/DataTable'
import { Drawer } from '../../ui/Drawer'
import { StateMessage } from '../../ui/StateMessage'
import { Tabs } from '../../ui/Tabs'
import { formatObservedAt } from '../../formatObservedAt'
import { fieldsFor } from './kindViews'
import { StatusBadge } from './StatusBadge'
import { eventsAbout, kindMeta, relationships, shown, statusOf, type AnyItem, type Link, type ObservedResourceInventory, type ResourceKindKey } from './model'

const FieldTable = ({ label, rows }: { label: string, rows: [string, ReactNode][] }) =>
  <div className="workload-detail-table" role="region" tabIndex={0} aria-label={label}>
    <table><caption className="sr-only">{label}</caption>
      <tbody>{rows.map(([field, value]) => <tr key={field}><th scope="row">{field}</th><td>{value}</td></tr>)}</tbody></table>
  </div>

function Related({ inventory, kind, item, onNavigate }: { inventory: ObservedResourceInventory, kind: ResourceKindKey, item: AnyItem, onNavigate: (link: Link) => void }) {
  const references = relationships(inventory, kind, item)
  const events = eventsAbout(inventory, kind, item)
  return <>
    <h3 className="resource-detail-heading">Relationships</h3>
    {references.length ? <ul className="resource-relations" aria-label={`${item.name} relationships`}>
      {references.map((reference, index) => <li key={`${reference.label}-${reference.kubernetesKind}-${reference.name}-${index}`}>
        <span className="resource-relation-label">{reference.label}</span>
        <span className="resource-relation-kind">{reference.kubernetesKind}</span>
        {reference.link ? <button type="button" className="text-button" onClick={() => onNavigate(reference.link!)}>{reference.name}</button>
          : reference.name === null ? <span className="addon-muted" title="Not released to you">Hidden</span>
            : <span>{reference.name} <small>(not in the inventory)</small></span>}
      </li>)}
    </ul> : <p className="workload-scope-note">No related resources found.</p>}
    {kind !== 'events' && <>
      <h3 className="resource-detail-heading">Events</h3>
      {inventory.kinds.events.status !== 'observed' ? <p className="workload-scope-note">{inventory.kinds.events.status === 'withheld' ? 'Events are hidden — you don\'t have access.' : 'Events are not reported by this cluster.'}</p>
        : events.length ? <DataTable label={`Events about ${item.name}`} rows={events} rowKey={event => event.uid} columns={[
          { id: 'type', header: 'Type', cell: event => <StatusBadge status={statusOf('events', event)}/> },
          { id: 'reason', header: 'Reason', cell: event => shown(event.reason) },
          { id: 'count', header: 'Count', numeric: true, cell: event => shown(event.count) },
          { id: 'lastSeen', header: 'Last seen', cell: event => event.lastSeen ? formatObservedAt(event.lastSeen) : 'Unknown' },
        ]}/> : <p className="workload-scope-note">No events about this {kindMeta(kind).singular} were observed.</p>}
    </>}
  </>
}

function KindTab({ kind, item }: { kind: ResourceKindKey, item: AnyItem }) {
  if (kind === 'pods') {
    const pod = item as PodItem
    return pod.containers.length ? <DataTable label={`${pod.name} containers`} rows={pod.containers} rowKey={container => container.name} columns={[
      { id: 'name', header: 'Container', rowHeader: true, cell: container => container.name },
      { id: 'image', header: 'Image', cell: container => container.image ? <code className="resource-break">{container.image}</code> : 'Unknown' },
      { id: 'state', header: 'State', cell: container => container.state },
      { id: 'reason', header: 'Reason', cell: container => shown(container.reason) },
      { id: 'ready', header: 'Ready', cell: container => shown(container.ready) },
      { id: 'restarts', header: 'Restarts', numeric: true, cell: container => shown(container.restarts) },
    ]}/> : <StateMessage kind="empty">Container status is unavailable.</StateMessage>
  }
  if (kind === 'services') {
    const service = item as ServiceItem
    return service.ports.length ? <DataTable label={`${service.name} ports`} rows={service.ports} rowKey={port => `${port.port}/${port.protocol}`} columns={[
      { id: 'name', header: 'Name', cell: port => shown(port.name) },
      { id: 'port', header: 'Port', numeric: true, cell: port => port.port },
      { id: 'protocol', header: 'Protocol', cell: port => port.protocol },
      { id: 'target', header: 'Target port', cell: port => shown(port.targetPort) },
    ]}/> : <StateMessage kind="empty">This Service exposes no ports.</StateMessage>
  }
  const conditions = (item as ResourceItems['nodes'] | ResourceItems['deployments']).conditions
  return conditions.length ? <DataTable label={`${item.name} conditions`} rows={conditions as Array<{ type: string, status: string, reason?: string | null }>} rowKey={condition => condition.type} columns={[
    { id: 'type', header: 'Condition', rowHeader: true, cell: condition => condition.type },
    { id: 'status', header: 'Status', cell: condition => condition.status },
    ...(kind === 'deployments' ? [{ id: 'reason', header: 'Reason', cell: (condition: { reason?: string | null }) => shown(condition.reason) }] : []),
  ]}/> : <StateMessage kind="empty">No conditions were reported.</StateMessage>
}

const KIND_TABS: Partial<Record<ResourceKindKey, string>> = { pods: 'Containers', services: 'Ports', nodes: 'Conditions', deployments: 'Conditions' }

/** The detail drawer: released fields only, kind-specific details, relationships with navigation, labels. */
export function ResourceDetail({ inventory, kind, item, onNavigate, onClose }: {
  inventory: ObservedResourceInventory, kind: ResourceKindKey, item: AnyItem, onNavigate: (link: Link) => void, onClose: () => void,
}) {
  const meta = kindMeta(kind)
  const tabs = ['Overview', ...(KIND_TABS[kind] ? [KIND_TABS[kind]!] : []), 'Related', 'Labels']
  const [tab, setTab] = useState('Overview')
  const labels = Object.entries(item.labels)
  return <Drawer id="resource-detail" eyebrow={meta.singular} title={item.name} closeLabel={`Close ${item.name}`} onClose={onClose}>
    <section className="workload-inventory-detail" aria-label={`${item.name} details`}>
      <Tabs id="resource-detail-tabs" label={`${item.name} detail`} tabs={tabs} value={tabs.includes(tab) ? tab : 'Overview'} onChange={setTab}>
        {tab === 'Overview' ? <>
          <FieldTable label={`${item.name} fields`} rows={fieldsFor(kind, item, inventory.observedAt)}/>
          <p className="workload-scope-note resource-detail-note">A read-only summary, not the full Kubernetes object: specification, annotations,
            environment, commands, volumes, probes, messages and Pod addresses are never shown.</p>
        </> : tab === 'Related' ? <Related inventory={inventory} kind={kind} item={item} onNavigate={onNavigate}/>
          : tab === 'Labels' ? (labels.length ? <FieldTable label={`${item.name} labels`} rows={labels.map(([key, value]) => [key, value || '""'])}/>
            : <StateMessage kind="empty">No labels shown for this {meta.singular}.</StateMessage>)
            : <KindTab kind={kind} item={item}/>}
      </Tabs>
    </section>
  </Drawer>
}
