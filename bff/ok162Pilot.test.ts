// @vitest-environment node
import { describe, expect, it, vi } from 'vitest'
import fixtures from './openKubesObservedState.fixtures.json'
import { normalizeOpenKubesObservedState } from './adapters/openKubesObservedState.mjs'
import { projectOk162Pilot } from './ok162Pilot.mjs'

const now = () => new Date('2026-10-22T12:01:00Z')
const ownership = { environmentId: 'ok-shared', tenantId: 'platform' }
const snapshot = () => {
  const envelope = structuredClone(fixtures.snapshots['hosting-cluster'])
  envelope.data.environment.id = 'ok-shared'
  for (const item of [...envelope.data.clusters, ...envelope.data.evidence, ...envelope.data.metrics, ...envelope.data.placements]) {
    item.ownership = ownership
  }
  return normalizeOpenKubesObservedState(envelope, { now })
}

const sources = () => {
  const primary = snapshot()
  const secondary = snapshot()
  const hosting = secondary.clusters[1]
  const hostingEvidence = secondary.evidence.find(item => item.id === hosting.evidenceId)!
  Object.assign(hosting, { id: 'cluster-ok-ai', name: 'ok-ai', evidenceId: 'ev-ok-ai-hosting-state' })
  Object.assign(hostingEvidence, { id: hosting.evidenceId, clusterId: hosting.id })
  primary.clusters.push({ ...hosting, readiness: 'Unknown', evidenceId: 'ev-ok-ai-external-observation' })
  primary.evidence.push({ ...hostingEvidence, id: 'ev-ok-ai-external-observation', freshness: 'Stale' })
  return { primary, secondary, hosting, hostingEvidence, source: { readSnapshot: vi.fn().mockResolvedValue(secondary) } }
}

describe('OK-162 read-only secondary observation', () => {
  it('only replaces the authorised catalog row and its hosting Evidence', async () => {
    const { primary, source } = sources()
    const result = await projectOk162Pilot({ primary, source, resource: '/clusters', selectInventory: false })
    expect(result.clusters.slice(0, 2)).toEqual(primary.clusters.slice(0, 2))
    expect(result.clusters[2]).toMatchObject({ name: 'ok-ai', readiness: 'Ready', evidenceId: 'ev-ok-ai-external-observation' })
    expect(result.evidence.at(-1)).toMatchObject({ clusterId: 'cluster-ok-ai', id: 'ev-ok-ai-external-observation', freshness: 'Current' })
    for (const key of ['environment', 'metrics', 'placements', 'sourceHealth'] as const) expect(result[key]).toBe(primary[key])
    expect(primary.clusters[2].readiness).toBe('Unknown')
  })

  it('keeps primary detail and Evidence off the secondary endpoint', async () => {
    const { primary, source } = sources()
    for (const resource of ['/overview', '/clusters/cluster-ok-shared', '/evidence/ev-ok-shared-hosting-state']) {
      expect(await projectOk162Pilot({ primary, source, resource, selectInventory: false })).toBe(primary)
    }
    expect(source.readSnapshot).not.toHaveBeenCalled()
  })

  it.each(['unavailable', 'wrong-tenant', 'wrong-evidence', 'collision', 'stale'] as const)(
    'isolates a %s secondary source', async (failure) => {
      const { primary, source, hosting, hostingEvidence } = sources()
      if (failure === 'unavailable') source.readSnapshot.mockRejectedValue(new Error('source unavailable'))
      if (failure === 'wrong-tenant') hosting.ownership = { ...ownership, tenantId: 'other' }
      if (failure === 'wrong-evidence') hostingEvidence.clusterId = 'cluster-ok-mgmt'
      if (failure === 'collision') primary.evidence.push({ ...primary.evidence[1], id: hostingEvidence.id })
      if (failure === 'stale') hostingEvidence.freshness = 'Stale'
      const result = await projectOk162Pilot({ primary, source, resource: '/clusters', selectInventory: false })
      expect(result.clusters).toHaveLength(3)
      expect(result.clusters[1]).toBe(primary.clusters[1])
      expect(result.sourceHealth).toBe(primary.sourceHealth)
      expect(result.clusters[2]).toMatchObject({ name: 'ok-ai', readiness: 'Unknown' })
      expect(result.evidence.find(item => item.clusterId === 'cluster-ok-ai')?.freshness)
        .toBe(failure === 'stale' ? 'Stale' : undefined)
    },
  )

  it('only requests the selected inventory for the authorised catalog tenant', async () => {
    const { primary, secondary, source } = sources()
    secondary.workloadInventory = { schema: 'openkubes.workload-inventory/v1', status: 'observed',
      clusterId: 'cluster-ok-ai', observedAt: now().toISOString(), deployments: [] }
    const result = await projectOk162Pilot({ primary, source, resource: '/overview', selectInventory: true })
    expect(result.workloadInventory).toBe(secondary.workloadInventory)
    expect(source.readSnapshot).toHaveBeenCalledWith({ includeWorkloadInventory: true })
    source.readSnapshot.mockClear()
    const outOfScope = { ...primary, clusters: primary.clusters.slice(0, 2) }
    const resultOutside = await projectOk162Pilot({ primary: outOfScope, source, resource: '/overview', selectInventory: true })
    expect(resultOutside.workloadInventory).toBeUndefined()
    expect(source.readSnapshot).not.toHaveBeenCalled()
    secondary.workloadInventory.clusterId = 'cluster-ok-mgmt'
    expect((await projectOk162Pilot({ primary, source, resource: '/overview', selectInventory: true })).workloadInventory)
      .toMatchObject({ clusterId: 'cluster-ok-ai', status: 'unavailable' })
  })
})
