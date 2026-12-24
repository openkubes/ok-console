import { describe, expect, it } from 'vitest'
import { normalizeWorkloadInventory, type WorkloadDeployment, type WorkloadPod } from '../../../bff/workloadInventory.mjs'
import { MAX_DEPLOYMENTS, MAX_PODS_PER_DEPLOYMENT, podRows, reachesBound, readyContainers, restarts, type ObservedInventory } from './pods'

const pod = (name: string, containers: WorkloadPod['containers'] = []): WorkloadPod => ({
  name, uid: `${name}-uid`, resourceVersion: '1', replicaSet: 'app-rs', replicaSetUid: 'rs-uid',
  phase: 'Running', readiness: 'Ready', containers, events: null,
})
const deployment = (name: string, namespace: string, pods: WorkloadPod[]): WorkloadDeployment => ({
  name, uid: `${name}-${namespace}-uid`, resourceVersion: '1', namespace, readiness: 'Ready', desiredReplicas: pods.length,
  availableReplicas: pods.length, replicaSets: [{ name: 'app-rs', uid: 'rs-uid', resourceVersion: '1', readiness: 'Ready' }], pods, events: null,
})
const observed = (deployments: WorkloadDeployment[]): ObservedInventory => ({
  schema: 'openkubes.workload-inventory/v1', clusterId: 'cluster-a', status: 'observed', observedAt: '2026-12-24T10:00:00Z', deployments,
})
const uniquePods = (count: number, prefix: string) => Array.from({ length: count }, (_, index) => ({ ...pod(`${prefix}-${index}`), uid: `${prefix}-${index}-uid` }))

describe('Resource Explorer Pod rows', () => {
  it('uses the bounds the BFF normalizer enforces', () => {
    const deployments = (count: number) => Array.from({ length: count }, (_, index) => deployment(`app-${index}`, 'ns', []))
    expect(() => normalizeWorkloadInventory(observed(deployments(MAX_DEPLOYMENTS)))).not.toThrow()
    expect(() => normalizeWorkloadInventory(observed(deployments(MAX_DEPLOYMENTS + 1)))).toThrow()
    expect(() => normalizeWorkloadInventory(observed([deployment('app', 'ns', uniquePods(MAX_PODS_PER_DEPLOYMENT, 'p'))]))).not.toThrow()
    expect(() => normalizeWorkloadInventory(observed([deployment('app', 'ns', uniquePods(MAX_PODS_PER_DEPLOYMENT + 1, 'p'))]))).toThrow()
  })

  it('lists the Pods of every Deployment ordered by namespace and name', () => {
    const rows = podRows(observed([deployment('web', 'shop', [pod('web-b'), pod('web-a')]), deployment('api', 'core', [pod('api-a')])]))
    expect(rows.map(row => `${row.deployment.namespace}/${row.pod.name}`)).toEqual(['core/api-a', 'shop/web-a', 'shop/web-b'])
  })

  it('flags an inventory at its bound as possibly incomplete', () => {
    expect(reachesBound(observed([deployment('app', 'ns', [pod('a')])]))).toBe(false)
    expect(reachesBound(observed([deployment('app', 'ns', uniquePods(MAX_PODS_PER_DEPLOYMENT, 'p'))]))).toBe(true)
    expect(reachesBound(observed(Array.from({ length: MAX_DEPLOYMENTS }, (_, index) => deployment(`app-${index}`, 'ns', []))))).toBe(true)
  })

  it('keeps false and zero visible and reports any unknown container value as Unknown', () => {
    const container = (ready: boolean | null, restartCount: number | null) => ({ name: `c${String(ready)}${String(restartCount)}`, state: 'running' as const, reason: null, ready, restartCount })
    expect(readyContainers(pod('a', [container(false, 0)]))).toBe('0/1')
    expect(restarts(pod('a', [container(false, 0)]))).toBe('0')
    expect(readyContainers(pod('a', [container(true, 2), container(false, 3)]))).toBe('1/2')
    expect(restarts(pod('a', [container(true, 2), container(false, 3)]))).toBe('5')
    expect(readyContainers(pod('a', [container(true, 0), container(null, 0)]))).toBe('Unknown')
    expect(restarts(pod('a', [container(true, 0), container(true, null)]))).toBe('Unknown')
    expect(readyContainers(pod('a'))).toBe('0/0')
  })
})
