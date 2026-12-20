import { fireEvent, render, screen, within } from '@testing-library/react'
import { expect, it } from 'vitest'
import { KubernetesWorkloadInventory } from './workloadInventory'
import { normalizeWorkloadInventory } from '../bff/workloadInventory.mjs'

const failingApp = {
  name: 'app', uid: 'deployment-a', resourceVersion: '19', namespace: 'team-a', readiness: 'Pending',
  desiredReplicas: 1, availableReplicas: 0, events: null,
  replicaSets: [{ name: 'app-rs', uid: 'replicaset-a', resourceVersion: '22', readiness: 'Pending' }],
  pods: [{
    name: 'app-a', uid: 'pod-a', resourceVersion: '23', replicaSet: 'app-rs', replicaSetUid: 'replicaset-a', phase: 'Running', readiness: 'Unknown',
    containers: [{ name: 'api', state: 'waiting', reason: 'CrashLoopBackOff', ready: false, restartCount: 6 }],
    events: [{ uid: 'event-a', type: 'Warning', reason: 'BackOff', observedAt: null, count: 3 }],
  }],
}

const observed = () => {
  const inventory = normalizeWorkloadInventory({
    schema: 'openkubes.workload-inventory/v1', status: 'observed', clusterId: 'cluster-kind',
    observedAt: '2026-10-22T12:00:04Z',
    deployments: [
      failingApp,
      { ...failingApp, uid: 'deployment-b', namespace: 'team-b', readiness: 'Ready', replicaSets: [], pods: [] },
      { ...failingApp, name: 'web', uid: 'deployment-c', namespace: 'team-b', readiness: 'Ready', replicaSets: [], pods: [] },
    ],
  })
  if (inventory.status !== 'observed') throw new Error('test inventory was not projected')
  return inventory
}

const renderInventory = () => render(<KubernetesWorkloadInventory inventory={observed()} clusterName="kind-a"
  evidenceFor={item => <span>Evidence for {item.uid}</span>}/>)
const rowToggle = (name: string, namespace: string) =>
  screen.getByRole('button', { name: new RegExp(`^${name} Deployment · ${namespace}`) })

it('lists workloads as compact rows with type, namespace, ready summary, status and evidence', () => {
  renderInventory()
  expect(screen.getByRole('heading', { name: 'Live Kubernetes inventory on kind-a' })).toBeVisible()
  const rows = within(screen.getByRole('list', { name: 'Workloads' })).getAllByRole('listitem')
  expect(rows).toHaveLength(3)
  const first = within(rows[0])
  expect(first.getByText('app', { selector: 'strong' })).toBeVisible()
  expect(first.getByText('Deployment · team-a')).toBeVisible()
  expect(first.getByText('0/1 available · 1 Pod')).toBeVisible()
  expect(first.getByText('Pending')).toHaveClass('status-pending')
  expect(first.getByText('Evidence for deployment-a')).toBeVisible()
  expect(rowToggle('app', 'team-a')).toHaveAttribute('aria-expanded', 'false')
  expect(screen.getByText('3 of 3')).toBeVisible()
})

it('filters by namespace and status, counts N of M, clears filters and shows the empty state', () => {
  renderInventory()
  // Deployments are the only observed type, so no Type filter is offered.
  expect(screen.queryByLabelText('Type')).toBeNull()
  const status = screen.getByLabelText('Status')
  expect(within(status).getAllByRole('option').map(option => option.textContent)).toEqual(['All', 'Ready', 'Pending'])
  expect(within(screen.getByLabelText('Namespace')).getAllByRole('option').map(option => option.textContent))
    .toEqual(['All', 'team-a', 'team-b'])
  expect(screen.queryByRole('button', { name: 'Clear filters' })).toBeNull()

  fireEvent.change(screen.getByLabelText('Namespace'), { target: { value: 'team-b' } })
  expect(screen.getByText('2 of 3')).toBeVisible()
  expect(screen.queryByRole('button', { name: /^app Deployment · team-a/ })).toBeNull()
  fireEvent.change(status, { target: { value: 'Pending' } })
  expect(screen.getByText('0 of 3')).toBeVisible()
  expect(screen.getByText('No workloads match')).toBeVisible()
  expect(screen.getAllByRole('button', { name: 'Clear filters' })).toHaveLength(2)

  fireEvent.click(within(screen.getByText('No workloads match').parentElement!).getByRole('button', { name: 'Clear filters' }))
  expect(screen.getByText('3 of 3')).toBeVisible()
  expect(screen.getByLabelText('Namespace')).toHaveValue('')
  expect(screen.getByLabelText('Status')).toHaveValue('')
  expect(screen.queryByRole('button', { name: 'Clear filters' })).toBeNull()

  fireEvent.change(status, { target: { value: 'Ready' } })
  expect(screen.getByText('2 of 3')).toBeVisible()
  fireEvent.click(screen.getByRole('button', { name: 'Clear filters' }))
  expect(screen.getByText('3 of 3')).toBeVisible()
})

it('expands a row inline to Pods, then a Pod to containers, restarts, Events and investigation context', () => {
  renderInventory()
  const toggle = rowToggle('app', 'team-a')
  fireEvent.click(toggle)
  expect(toggle).toHaveAttribute('aria-expanded', 'true')
  const detail = screen.getByRole('region', { name: 'Deployment details' })
  expect(toggle).toHaveAttribute('aria-controls', detail.id)
  expect(toggle.closest('li')).toContainElement(detail)
  expect(within(detail).getByRole('heading', { name: 'team-a/app Pods' })).toBeVisible()
  expect(within(detail).getByText('Kubernetes events are unavailable for this resource.')).toBeVisible()
  expect(within(detail).getByText('Running')).toBeVisible()
  expect(within(detail).getByText('Unknown')).toBeVisible()

  const podToggle = within(detail).getByRole('button', { name: 'app-a' })
  fireEvent.click(podToggle)
  expect(podToggle).toHaveAttribute('aria-expanded', 'true')
  const podRegion = screen.getByRole('region', { name: 'Pod details' })
  expect(podToggle).toHaveAttribute('aria-controls', podRegion.id)
  const pod = within(podRegion)
  expect(pod.getByRole('cell', { name: 'CrashLoopBackOff' })).toBeVisible()
  expect(pod.getByRole('cell', { name: '6' })).toBeVisible()
  expect(pod.getByRole('cell', { name: 'BackOff' })).toBeVisible()
  fireEvent.click(pod.getByText('Ask OK AI about this Pod'))
  expect(pod.getByText('pod-a')).toBeVisible()
  expect(pod.getByText(/Live investigations are unavailable/)).toBeVisible()
  expect(pod.queryByRole('button', { name: /investigat/i })).toBeNull()

  fireEvent.change(screen.getByLabelText('Namespace'), { target: { value: 'team-b' } })
  expect(screen.queryByRole('region', { name: 'Pod details' })).toBeNull()
  fireEvent.click(rowToggle('web', 'team-b'))
  expect(screen.getByText('No Pods with a verified owner chain were observed.')).toBeVisible()
  fireEvent.click(rowToggle('web', 'team-b'))
  expect(rowToggle('web', 'team-b')).toHaveAttribute('aria-expanded', 'false')
  expect(screen.queryByRole('region', { name: 'Deployment details' })).toBeNull()
})
