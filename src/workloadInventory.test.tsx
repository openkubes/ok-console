import { fireEvent, render, screen, within } from '@testing-library/react'
import { expect, it } from 'vitest'
import { KubernetesWorkloadInventory } from './workloadInventory'
import { normalizeWorkloadInventory } from '../bff/workloadInventory.mjs'

it('filters namespaces and shows scoped Pod states, restarts, Events and investigation context', () => {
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
  const inventory = normalizeWorkloadInventory({
    schema: 'openkubes.workload-inventory/v1', status: 'observed', clusterId: 'cluster-kind',
    observedAt: '2026-10-22T12:00:04Z',
    deployments: [failingApp, { ...failingApp, uid: 'deployment-b', namespace: 'team-b', readiness: 'Ready', replicaSets: [], pods: [] }],
  })
  if (inventory.status !== 'observed') throw new Error('test inventory was not projected')
  render(<KubernetesWorkloadInventory inventory={inventory} evidenceFor={item => <span>Evidence for {item.uid}</span>}/>)
  expect(screen.getByText('2 Deployments')).toBeVisible()
  fireEvent.change(screen.getByLabelText('Namespace'), { target: { value: 'team-a' } })
  expect(screen.queryByRole('heading', { name: 'team-b/app' })).toBeNull()
  expect(screen.getByText('Evidence for deployment-a')).toBeVisible()
  fireEvent.click(screen.getByRole('button', { name: 'View Pods (1)' }))
  expect(screen.getByText('Kubernetes events are unavailable for this resource.')).toBeVisible()
  expect(screen.getByText('Running')).toBeVisible()
  expect(screen.getByText('Unknown')).toBeVisible()
  fireEvent.click(screen.getByRole('button', { name: 'app-a' }))
  const pod = within(screen.getByRole('region', { name: 'Pod details' }))
  expect(pod.getByRole('cell', { name: 'CrashLoopBackOff' })).toBeVisible()
  expect(pod.getByRole('cell', { name: '6' })).toBeVisible()
  expect(pod.getByRole('cell', { name: 'BackOff' })).toBeVisible()
  fireEvent.click(pod.getByText('Ask OK AI about this Pod'))
  expect(pod.getByText('pod-a')).toBeVisible()
  expect(pod.getByText(/Live investigations are unavailable/)).toBeVisible()
  expect(pod.queryByRole('button', { name: /investigat/i })).toBeNull()
  fireEvent.change(screen.getByLabelText('Namespace'), { target: { value: 'team-b' } })
  expect(screen.queryByRole('region', { name: 'Pod details' })).toBeNull()
  expect(screen.getByRole('heading', { name: 'team-b/app' })).toBeVisible()
})
