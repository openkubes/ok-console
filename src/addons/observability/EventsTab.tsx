import { useMemo, useState } from 'react'
import type { EventItem } from '../../../bff/resourceInventory.mjs'
import { formatObservedAt } from '../../formatObservedAt'
import { DataTable, type Column } from '../../ui/DataTable'
import { ScopeSelect } from '../../ui/ScopeSelect'
import { explorerHref } from '../shared/explorerHref'
import { StateMessage } from '../../ui/StateMessage'
import { age, statusOf, type ObservedResourceInventory } from '../resourceExplorer/model'
import { StatusBadge } from '../resourceExplorer/StatusBadge'
import { eventObject, reasons } from './model'

type Filter = { type: '' | 'Warning' | 'Normal', kind: string, reason: string }
const newestFirst = (a: EventItem, b: EventItem) => (b.lastSeen ?? '').localeCompare(a.lastSeen ?? '')

export function EventsTab({ inventory, clusterId, clusterName, namespace }: { inventory: ObservedResourceInventory, clusterId: string, clusterName: string, namespace: string }) {
  const [filter, setFilter] = useState<Filter>({ type: '', kind: '', reason: '' })
  const value = inventory.kinds.events
  const released = useMemo(() => value.items.filter(event => !namespace || event.namespace === namespace).sort(newestFirst), [value, namespace])
  // The involved object of each event, resolved once per inventory. Its name is shown, as a link, only when the object
  // itself is released to this session: an object that is withheld (or no longer listed) stays unnamed, even though the
  // released Event carries its name. The Event row itself is kept.
  const objects = useMemo(() => new Map(released.map(event => [event.uid, eventObject(inventory, event)?.link])), [inventory, released])
  if (value.status !== 'observed') return <StateMessage kind={value.status === 'withheld' ? 'denied' : 'unavailable'}>{value.status === 'withheld'
    ? 'Events are not released to this session: Kubernetes does not allow listing Events in any namespace assigned to you.'
    : 'Events were not reported for this cluster: the API is unavailable or the cluster\'s Producer does not report them.'}</StateMessage>
  if (!released.length) return <StateMessage kind="empty">No Events were observed on {clusterName}{namespace ? ` in namespace ${namespace}` : ' in the namespaces released to this session'}.</StateMessage>
  const rows = released.filter(event => (!filter.type || event.type === filter.type) && (!filter.kind || event.object.kind === filter.kind)
    && (!filter.reason || (event.reason ?? 'Unknown') === filter.reason))
  const summary = reasons(released).slice(0, 8)
  const kinds = [...new Set(released.map(event => event.object.kind))].sort()
  const allReasons = [...new Set(released.map(event => event.reason ?? 'Unknown'))].sort()
  const columns: Column<EventItem>[] = [
    { id: 'type', header: 'Type', sortValue: event => event.type, cell: event => <StatusBadge status={statusOf('events', event)}/> },
    { id: 'reason', header: 'Reason', rowHeader: true, sortValue: event => event.reason ?? '', cell: event => event.reason ?? 'Unknown' },
    { id: 'object', header: 'Object', sortValue: event => `${event.object.kind}/${objects.get(event.uid)?.name ?? ''}`, cell: event => {
      const link = objects.get(event.uid)
      return <span className="observability-object"><span className="addon-kind">{event.object.kind}</span>
        {link ? <a className="text-button" href={explorerHref(clusterId, link)}>{link.name}</a>
          : <span className="addon-muted" title="The object is not released to you, or is no longer listed">Name not shown</span>}</span>
    } },
    { id: 'namespace', header: 'Namespace', sortValue: event => event.namespace, cell: event => event.namespace },
    { id: 'count', header: 'Count', cellClassName: 'numeric', sortValue: event => event.count ?? -1, cell: event => event.count ?? 'Unknown' },
    { id: 'lastSeen', header: 'Last seen', sortValue: event => event.lastSeen ?? '', cell: event => event.lastSeen
      ? <time dateTime={event.lastSeen} title={formatObservedAt(event.lastSeen)}>{age(event.lastSeen, inventory.observedAt)} ago</time> : 'Unknown' },
  ]
  const narrowed = [filter.type && `type ${filter.type}`, filter.kind && `kind ${filter.kind}`, filter.reason && `reason ${filter.reason}`].filter(Boolean).join(', ')
  return <div className="observability-events">
    <section className="addon-section" aria-labelledby="observability-reasons">
      <h2 id="observability-reasons">Top reasons</h2>
      <div className="observability-reasons" role="group" aria-label="Filter by reason">
        {summary.map(item => <button key={item.reason} type="button" aria-pressed={filter.reason === item.reason}
          className={`observability-reason${item.warning ? ' warning' : ''}${filter.reason === item.reason ? ' active' : ''}`}
          onClick={() => setFilter({ ...filter, reason: filter.reason === item.reason ? '' : item.reason })}>
          <span aria-hidden="true">{item.warning ? '!' : '·'}</span>
          <span>{item.reason}</span>
          <span className="observability-reason-count">{item.occurrences ?? item.events}×<span className="sr-only">{item.warning ? ', warning' : ''}</span></span>
        </button>)}
      </div>
    </section>
    <div className="workload-filters" role="group" aria-label="Event filters">
      <ScopeSelect label="Type" value={filter.type} onChange={type => setFilter({ ...filter, type: type as Filter['type'] })}
        all={{ value: '', label: 'All types' }} options={[{ value: 'Warning', label: 'Warning' }, { value: 'Normal', label: 'Normal' }]}/>
      <ScopeSelect label="Object kind" value={filter.kind} onChange={kind => setFilter({ ...filter, kind })}
        all={{ value: '', label: 'All kinds' }} options={kinds.map(kind => ({ value: kind, label: kind }))}/>
      <ScopeSelect label="Reason" value={filter.reason} onChange={reason => setFilter({ ...filter, reason })}
        all={{ value: '', label: 'All reasons' }} options={allReasons.map(reason => ({ value: reason, label: reason }))}/>
      <span className="workload-count" aria-live="polite">{rows.length} of {released.length} Events</span>
    </div>
    {value.truncated && <p className="data-warning" role="note">The inventory reached its bound for Events: older Events are not listed.</p>}
    <DataTable label={`Events on ${clusterName}`} rows={rows} rowKey={event => event.uid} columns={columns} empty={`No Events match ${narrowed}.`}/>
    <p className="workload-scope-note">Events are Kubernetes' short-lived record of recent activity. Event messages are not released to the Console.</p>
  </div>
}
