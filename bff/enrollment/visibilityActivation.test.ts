// @vitest-environment node
// Console v1.2.7 visibility.all (A3): the enrollment list view names only activated registrations as eligible.

import { describe, expect, it, vi } from 'vitest'
import { createEnrollmentProjection } from './project.mjs'

const endpoint = new URL('https://localhost:8443/api/console-observed-state/v0alpha2')
const uid = '86710122-dc59-44a8-a9f9-5b94956bdc4e'
const intent = '26398037-ace5-4731-a1d4-43c06ff90af4'
const scope = { environmentId: 'lab', tenantIds: ['team'] }
const ownership = { environmentId: 'lab', tenantId: 'team' }
const route = { id: 'target', clusterName: 'target', endpoint, tenantId: 'team', environmentId: 'lab' }
const row = { intent_id: intent, route_id: 'target', created_at: new Date(), expires_at: new Date(Date.now() + 600_000),
  subject_id: 'operator', authorization_revision: 'rev-1', authentication_method: 'OIDC', tenant_id: 'team', environment_id: 'lab', cluster_uid: uid,
  activated_at: new Date() }
const primary = { environment: { id: 'lab' }, clusters: [], placements: [], evidence: [], sourceHealth: { freshness: 'Current' } }
const observation = (freshness = 'Current', observedAt = new Date().toISOString()) => ({
  ...primary, observedAt,
  clusters: [{ id: 'cluster-target', name: 'target', role: 'Workload cluster', profile: 'Kubernetes observation',
    evidenceId: 'ev-target-hosting-state', readiness: 'Ready', ownership }],
  evidence: [{ id: 'ev-target-hosting-state', clusterId: 'cluster-target', observedAt, freshness, ownership }],
})
const pullSource = (value: unknown) => () => ({ readSnapshot: async () => value })
const outbound = { url: new URL('https://receiver.example.test'), namespace: 'observations' }
const outboundRow = (fields: Record<string, unknown>) => ({ ...row, route_id: 'edge', outbound_cluster_name: 'target', connection_method: 'Outbound', ...fields })

describe('visibility.all eligibility in the enrollment list view', () => {
  it('names a Pull row activated by its first current observation, and nothing when activation fails', async () => {
    const pending = { ...row, activated_at: null }
    const activate = vi.fn().mockResolvedValueOnce(true).mockResolvedValueOnce(false)
    const store = { eligible: async () => [pending], activate }
    const project = createEnrollmentProjection({ store, routes: new Map([[route.id, route]]), createSource: pullSource(observation()) })
    const first = await project({ primary, scope, resource: '/clusters' })
    expect(first.activatedClusterIds).toEqual(['cluster-target'])
    const failed = await project({ primary, scope, resource: '/clusters' })
    expect(failed).toBe(primary)
    expect(failed.activatedClusterIds).toBeUndefined()
  })

  it('keeps an activated Pull row with a stale observation eligible, with Unknown readiness', async () => {
    const store = { eligible: async () => [row], activate: vi.fn() }
    const project = createEnrollmentProjection({ store, routes: new Map([[route.id, route]]), createSource: pullSource(observation('Stale')) })
    const result = await project({ primary, scope, resource: '/clusters' })
    expect(result.activatedClusterIds).toEqual(['cluster-target'])
    expect(result.clusters).toMatchObject([{ id: 'cluster-target', readiness: 'Unknown' }])
    expect(store.activate).not.toHaveBeenCalled()
  })

  it('never names a pending Pull row when activation is disabled', async () => {
    const store = { eligible: async () => [{ ...row, activated_at: null }], activate: vi.fn() }
    const project = createEnrollmentProjection({ store, routes: new Map([[route.id, route]]), createSource: pullSource(observation()), activatePull: false })
    expect(await project({ primary, scope, resource: '/clusters' })).toBe(primary)
    expect(store.activate).not.toHaveBeenCalled()
  })

  it('names an activated Outbound row before and after its first push, and never an inconsistent pending row', async () => {
    const routes = new Map()
    const noPush = createEnrollmentProjection({ store: { eligible: async () => [outboundRow({ outbound_snapshot: null })] }, routes, outbound })
    expect((await noPush({ primary, scope, resource: '/clusters' })).activatedClusterIds).toEqual(['cluster-target'])
    const pushed = createEnrollmentProjection({ store: { eligible: async () => [outboundRow({ outbound_snapshot: observation() })] }, routes, outbound })
    expect((await pushed({ primary, scope, resource: '/clusters' })).activatedClusterIds).toEqual(['cluster-target'])
    // A pending row presented only through a current snapshot (not a supported write) stays out of the eligible set.
    const pending = createEnrollmentProjection({ store: { eligible: async () => [outboundRow({ activated_at: null, outbound_snapshot: observation() })] }, routes, outbound })
    const result = await pending({ primary, scope, resource: '/clusters' })
    expect(result.clusters.map((item: { id: string }) => item.id)).toEqual(['cluster-target'])
    expect(result.activatedClusterIds).toEqual([])
  })

  it('names nothing for a foreign-tenant row or a route of another environment', async () => {
    const foreign = { ...row, tenant_id: 'other' }
    const project = createEnrollmentProjection({ store: { eligible: async () => [foreign], activate: vi.fn() },
      routes: new Map([[route.id, route]]), createSource: pullSource(observation()) })
    expect(await project({ primary, scope, resource: '/clusters' })).toBe(primary)
    const otherEnvironment = createEnrollmentProjection({ store: { eligible: async () => [row], activate: vi.fn() },
      routes: new Map([[route.id, { ...route, environmentId: 'elsewhere' }]]), createSource: pullSource(observation()) })
    expect(await otherEnvironment({ primary, scope, resource: '/clusters' })).toBe(primary)
  })
})
