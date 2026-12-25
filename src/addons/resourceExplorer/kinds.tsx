import { useState } from 'react'
import { DataTable, type Column } from '../../ui/DataTable'
import { Drawer } from '../../ui/Drawer'
import { StateMessage } from '../../ui/StateMessage'
import { Tabs } from '../../ui/Tabs'
import type { ResourceKind } from './kindDescriptors'
import type { WorkloadPod } from '../../../bff/workloadInventory.mjs'
import { readyContainers, restarts, type ObservedInventory } from './pods'

export const PodList = ({ pods, label }: { pods: WorkloadPod[], label: string }) => pods.length
  ? <DataTable label={label} rows={pods} rowKey={pod => pod.uid} columns={[
    { id: 'pod', header: 'Pod', rowHeader: true, sortValue: pod => pod.name, cell: pod => pod.name },
    { id: 'phase', header: 'Phase', cell: pod => pod.phase },
    { id: 'readiness', header: 'Readiness', cell: pod => <span className={`status status-${pod.readiness.toLowerCase()}`}>{pod.readiness}</span> },
    { id: 'ready', header: 'Ready', cell: pod => readyContainers(pod) },
    { id: 'restarts', header: 'Restarts', cell: pod => restarts(pod) },
  ]}/> : <StateMessage kind="empty">No Pods were released for this resource.</StateMessage>


// One list + drawer for a descriptor-backed kind: sortable DataTable, namespace-filtered rows, Overview + kind tabs.
export function KindList<T>({ kind, inventory, clusterName, namespace, item, onItem }: {
  kind: ResourceKind<T>, inventory: ObservedInventory, clusterName: string, namespace: string, item: string, onItem: (key: string) => void,
}) {
  const all = kind.rows(inventory)
  const rows = all.filter(row => !namespace || kind.namespace(row) === namespace)
  const selected = rows.find(row => kind.key(row) === item)
  const tabs = ['Overview', ...kind.tabs.map(tab => tab.name)]
  const [tabFor, setTabFor] = useState<{ key: string, tab: string }>()
  const tab = selected && tabFor?.key === kind.key(selected) ? tabFor.tab : 'Overview'
  const columns: Column<T>[] = [{ id: 'name', header: kind.singular, rowHeader: true, sortValue: kind.name, cell: row => <button type="button" className="text-button"
    aria-expanded={item === kind.key(row)} aria-haspopup="dialog" onClick={() => onItem(kind.key(row))}>{kind.name(row)}</button> }, ...kind.columns]
  return <>
    <span className="workload-count" aria-live="polite">{rows.length} of {all.length} {kind.label}</span>
    {kind.warning?.(inventory)}
    {!all.length ? <StateMessage kind="empty">{kind.empty?.(clusterName) ?? `No ${kind.label} were released for ${clusterName}.`}</StateMessage>
      : <DataTable label={`${kind.label} on ${clusterName}`} rows={rows} rowKey={kind.key} columns={columns}
        empty={`No ${kind.label} in ${namespace || 'this view'}.`}/>}
    {selected && <Drawer id={`${kind.id}-detail`} eyebrow={kind.singular} title={kind.name(selected)} closeLabel={`Close ${kind.name(selected)}`} onClose={() => { setTabFor(undefined); onItem('') }}>
      <section className="workload-inventory-detail" aria-label={`${kind.name(selected)} details`}>
        <Tabs id={`${kind.id}-detail-tabs`} label={`${kind.name(selected)} detail`} tabs={tabs} value={tab} onChange={next => setTabFor({ key: kind.key(selected), tab: next })}>
          {tab === 'Overview' ? <>
            <p className="workload-scope-note">Read-only summary released by the Console server. It is not the Kubernetes object: {kind.scopeNote ?? 'labels, specification and status details are not released.'}</p>
            <div className="workload-detail-table" role="region" tabIndex={0} aria-label={`${kind.name(selected)} released fields`}>
              <table><caption className="sr-only">Released fields</caption>
                <tbody>{kind.fields(selected, inventory).map(([field, value]) => <tr key={field}><th scope="row">{field}</th><td>{value}</td></tr>)}</tbody></table>
            </div>
          </> : kind.tabs.find(item => item.name === tab)?.render(selected, inventory)}
        </Tabs>
      </section>
    </Drawer>}
  </>
}
