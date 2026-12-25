import { describe, expect, it } from 'vitest'
import { normalizeWorkloadInventory, type WorkloadInventory } from '../bff/workloadInventory.mjs'
// @ts-expect-error The BFF release filter is plain ESM without declarations; these tests exercise the real filter.
import { restrictSnapshot } from '../bff/security/assignments.mjs'
import {
  EVENT_LIMIT, HOTSPOT_LIMIT, countReadiness, fleetReadiness, orderEvents, resourceSummary, restrictedProjection, workloadHealth,
  type RecentEvent,
} from './clusterHealthModel'

type Observed = Extract<WorkloadInventory, { status: 'observed' }>

const pod = (name: string, rs: string, phase: string, readiness: string, restarts: (number | null)[], events: unknown[] | null = []) => ({
  name, uid: `${name}-uid`, resourceVersion: '3', replicaSet: rs, replicaSetUid: `${rs}-uid`, phase, readiness,
  containers: restarts.map((restartCount, index) => ({ name: `c${index}`, state: 'running', reason: null, ready: true, restartCount })),
  events,
})
const deployment = (name: string, namespace: string, desired: number | null, available: number | null, pods: unknown[], events: unknown[] | null = []) => ({
  name, uid: `${name}-uid`, resourceVersion: '2', namespace, readiness: available === desired ? 'Ready' : 'Pending',
  desiredReplicas: desired, availableReplicas: available,
  replicaSets: [{ name: `${name}-rs`, uid: `${name}-rs-uid`, resourceVersion: '1', readiness: 'Ready' }], pods, events,
})
const inventory = (deployments: unknown[]): Observed => normalizeWorkloadInventory({
  schema: 'openkubes.workload-inventory/v1', clusterId: 'cluster-a', status: 'observed', observedAt: '2026-12-25T10:00:00Z', deployments,
}) as Observed

const sample = () => inventory([
  deployment('api', 'team-a', 2, 2, [
    pod('api-1', 'api-rs', 'Running', 'Ready', [0, 3]),
    pod('api-2', 'api-rs', 'Running', 'Ready', [7], [{ uid: 'e1', type: 'Warning', reason: 'BackOff', count: 4, observedAt: '2026-12-25T09:00:00Z' }]),
  ], [{ uid: 'e2', type: 'Normal', reason: 'ScalingReplicaSet', count: 1, observedAt: '2026-12-25T09:30:00Z' }]),
  deployment('worker', 'team-b', 3, 1, [
    pod('worker-1', 'worker-rs', 'Pending', 'Pending', [null]),
    pod('worker-2', 'worker-rs', 'Failed', 'Failed', [1], null),
  ], null),
  deployment('batch', 'team-b', null, 0, []),
])

const health = (value: Observed, restricted = false) => {
  const result = workloadHealth({ inventory: value, live: value, loading: false, restricted })
  if (result.status !== 'observed') throw new Error(`unexpected ${result.status}`)
  return result
}

describe('workload health derivations', () => {
  it('counts Deployments, replicas, Pods by phase and readiness from the released inventory only', () => {
    const result = health(sample())
    expect(result.namespaces).toEqual(['team-a', 'team-b'])
    expect(result.deploymentsBounded).toBe(false)
    expect(result.deployments).toEqual({ state: 'observed', value: {
      total: 3, fullyAvailable: 1, replicas: { state: 'observed', value: { desired: 5, available: 3 } }, withoutReplicaCounts: 1,
    } })
    expect(result.pods).toEqual({ state: 'observed', value: {
      total: 4, readiness: { Ready: 2, Pending: 1, Failed: 1, Unknown: 0, total: 4 },
      phases: { Running: 2, Pending: 1, Succeeded: 0, Failed: 1, Unknown: 0 },
      // batch wants an unknown replica count and released no Pod, so its Pods are not counted.
      deploymentsWithoutPods: 1, bounded: false,
    } })
  })

  it('ranks restart hotspots by restarts and never counts a missing restart count as zero', () => {
    const result = health(sample())
    expect(result.restarts.state).toBe('observed')
    if (result.restarts.state !== 'observed') return
    expect(result.restarts.value.hotspots.map(item => [item.pod, item.container, item.restarts])).toEqual([
      ['api-2', 'c0', 7], ['api-1', 'c1', 3], ['worker-2', 'c0', 1],
    ])
    expect(result.restarts.value).toMatchObject({ restarting: 3, containers: 4, withoutCount: 1 })
  })

  it('limits hotspots but keeps the full restarting count', () => {
    const pods = Array.from({ length: 8 }, (_, index) => pod(`p${index}`, 'many-rs', 'Running', 'Ready', [index + 1]))
    const result = health(inventory([deployment('many', 'team-a', 8, 8, pods)]))
    if (result.restarts.state !== 'observed') throw new Error('restarts not observed')
    expect(result.restarts.value.hotspots).toHaveLength(HOTSPOT_LIMIT)
    expect(result.restarts.value.hotspots[0].restarts).toBe(8)
    expect(result.restarts.value.restarting).toBe(8)
  })

  it('reports restart counts as not observed when no container carries one', () => {
    const result = health(inventory([deployment('api', 'team-a', 1, 1, [pod('api-1', 'api-rs', 'Running', 'Ready', [null])])]))
    expect(result.restarts).toEqual({ state: 'not-observed' })
  })

  it('lists events Warnings first, newest first, with their objects and coverage', () => {
    const result = health(sample())
    expect(result.events.state).toBe('observed')
    if (result.events.state !== 'observed') return
    expect(result.events.value.rows.map(row => [row.type, row.reason, row.objectKind, row.objectName])).toEqual([
      ['Warning', 'BackOff', 'Pod', 'api-2'],
      ['Normal', 'ScalingReplicaSet', 'Deployment', 'api'],
    ])
    expect(result.events.value).toMatchObject({ total: 2, warnings: 1, objectsWithoutEvents: 2 })
    expect(Object.keys(result.events.value.rows[0]).sort()).toEqual(
      ['count', 'key', 'namespace', 'objectKind', 'objectName', 'observedAt', 'reason', 'type'])
  })

  it('orders events without an observation time last within their type', () => {
    const row = (key: string, type: RecentEvent['type'], observedAt: string | null): RecentEvent =>
      ({ key, type, observedAt, reason: null, count: null, objectKind: 'Pod', namespace: 'n', objectName: key })
    expect(orderEvents([row('a', 'Normal', '2026-12-25T10:00:00Z'), row('b', 'Warning', null), row('c', 'Warning', '2026-12-25T08:00:00Z')])
      .map(item => item.key)).toEqual(['c', 'b', 'a'])
  })

  it('caps the event panel and keeps the total', () => {
    const events = Array.from({ length: 20 }, (_, index) => ({ uid: `e${index}`, type: 'Normal', reason: 'Pulled', count: 1, observedAt: null }))
    const pods = [pod('a-1', 'a-rs', 'Running', 'Ready', [0], events), pod('a-2', 'a-rs', 'Running', 'Ready', [0], events)]
    const result = health(inventory([deployment('a', 'team-a', 2, 2, pods, events)]))
    if (result.events.state !== 'observed') throw new Error('events not observed')
    expect(result.events.value.rows).toHaveLength(EVENT_LIMIT)
    expect(result.events.value.total).toBe(60)
  })

  it('distinguishes an empty observation from absent, stale, unavailable and loading inventories', () => {
    const empty = health(inventory([]))
    expect(empty.deployments).toEqual({ state: 'observed', value: { total: 0, fullyAvailable: 0, replicas: { state: 'not-observed' }, withoutReplicaCounts: 0 } })
    expect(empty.events).toEqual({ state: 'not-observed' })
    const value = sample()
    expect(workloadHealth({ inventory: undefined, live: undefined, loading: false, restricted: false })).toEqual({ status: 'not-reported' })
    expect(workloadHealth({ inventory: value, live: undefined, loading: false, restricted: false })).toEqual({ status: 'stale' })
    expect(workloadHealth({ inventory: { schema: value.schema, clusterId: 'cluster-a', status: 'unavailable' }, live: undefined, loading: false, restricted: false }))
      .toEqual({ status: 'unavailable' })
    expect(workloadHealth({ inventory: undefined, live: undefined, loading: true, restricted: false })).toEqual({ status: 'loading' })
  })

  it('reports Pods as not observed, not zero, when Deployments want replicas but no Pod was released', () => {
    const result = health(inventory([deployment('api', 'team-a', 2, 2, [])]))
    expect(result.pods).toEqual({ state: 'not-observed' })
    expect(result.restarts).toEqual({ state: 'not-observed' })
  })

  it('marks Bounded inventories', () => {
    const many = Array.from({ length: 24 }, (_, index) => deployment(`d${index}`, 'team-a', 0, 0, []))
    expect(health(inventory(many)).deploymentsBounded).toBe(true)
  })
})

describe('R1 restricted sessions', () => {
  const identity = { id: 'dev-1', identitySource: 'Local', permissions: [] }
  const scope = { environmentId: 'env', tenantIds: ['tenant'] }
  const entry = (namespace: string) => ({ method: 'Local', identityId: 'dev-1', clusterId: 'cluster-a', namespace, environmentId: 'env', tenantId: 'tenant' })
  const restricted = (permitted: (cluster: string, namespace: string, resource: string) => boolean, entries = [entry('team-a')]) => {
    const snapshot = { clusters: [{ id: 'cluster-a', revision: 'r', contractVersion: 'v' }], evidence: [], metrics: {}, workloadInventory: sample() }
    return restrictSnapshot(snapshot, identity, scope, entries, permitted).workloadInventory as Observed
  }

  it('shows withheld Pods and events instead of zero when only Deployments are allowed', () => {
    const value = restricted((_, __, resource) => resource === 'deployments')
    expect(value.deployments.map(item => item.name)).toEqual(['api'])
    const result = health(value, true)
    expect(result.deployments.state).toBe('observed')
    expect(result.pods).toEqual({ state: 'withheld' })
    expect(result.restarts).toEqual({ state: 'withheld' })
    expect(result.events).toEqual({ state: 'withheld' })
  })

  it('counts what a fully permitted assignment releases', () => {
    const result = health(restricted(() => true), true)
    expect(result.namespaces).toEqual(['team-a'])
    expect(result.pods.state === 'observed' && result.pods.value.total).toBe(2)
    expect(result.events.state === 'observed' && result.events.value.warnings).toBe(1)
  })

  it('shows withheld Deployments when nothing in the assignment is released', () => {
    expect(health(restricted(() => false), true).deployments).toEqual({ state: 'withheld' })
  })

  it('recognises the minimal cluster projection', () => {
    expect(restrictedProjection({ revision: 'Withheld', contractVersion: 'Withheld' })).toBe(true)
    expect(restrictedProjection({ revision: 'r1', contractVersion: 'v1' })).toBe(false)
  })
})

describe('fleet readiness', () => {
  it('maps overview counts, falls back to visible clusters and is unavailable while not current', () => {
    expect(fleetReadiness({ total: 3, ready: 2, pending: 0, failed: 0, unknown: 1 }, [], true))
      .toEqual({ state: 'observed', value: { Ready: 2, Pending: 0, Failed: 0, Unknown: 1, total: 3 } })
    expect(fleetReadiness(undefined, ['Ready', 'Failed'], true)).toEqual({ state: 'observed', value: countReadiness(['Ready', 'Failed']) })
    expect(fleetReadiness({ total: 3, ready: 3, pending: 0, failed: 0, unknown: 0 }, [], false)).toEqual({ state: 'unavailable' })
  })
})

describe('resourceSummary', () => {
  const kind = <T>(items: T[], status: 'observed' | 'forbidden' | 'unavailable' | 'withheld' = 'observed', truncated = false) => ({ status, truncated, items })
  it('counts Nodes ready, Namespaces, Pods running and ready, and fully available Deployments', () => {
    const summary = resourceSummary({
      nodes: kind([{ ready: 'True', unschedulable: false }, { ready: 'False', unschedulable: false }, { ready: 'Unknown', unschedulable: false }]),
      namespaces: kind([{}, {}], 'observed', true),
      pods: kind([{ phase: 'Running', ready: 'True' }, { phase: 'Running', ready: 'False' }, { phase: 'Pending', ready: 'False' }]),
      deployments: kind([{ replicas: { desired: 2, available: 2 } }, { replicas: { desired: 2, available: 1 } }, { replicas: { desired: null, available: 1 } }]),
    })
    expect(summary).toEqual({
      nodes: { state: 'observed', value: { total: 3, good: 1, truncated: false } },
      namespaces: { state: 'observed', value: { total: 2, good: null, truncated: true } },
      pods: { state: 'observed', value: { total: 3, good: 1, truncated: false } },
      deployments: { state: 'observed', value: { total: 3, good: 1, truncated: false } },
    })
  })
  it('reports a hidden kind as withheld and a forbidden or unavailable kind as not reported, never as zero', () => {
    const summary = resourceSummary({ nodes: kind([], 'withheld'), namespaces: kind([], 'forbidden'), pods: kind([], 'unavailable'), deployments: kind([]) })
    expect(summary.nodes).toEqual({ state: 'withheld' })
    expect(summary.namespaces).toEqual({ state: 'not-reported' })
    expect(summary.pods).toEqual({ state: 'not-reported' })
    expect(summary.deployments).toEqual({ state: 'observed', value: { total: 0, good: 0, truncated: false } })
  })
})
