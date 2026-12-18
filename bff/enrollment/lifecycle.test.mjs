// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { createEnrollmentProjection } from './project.mjs'
import { normalizeOpenKubesObservedState } from '../adapters/openKubesObservedState.mjs'
import fs from 'node:fs'

const ownership = { tenantId: 'team', environmentId: 'dev' }
const scope = { tenantIds: [ownership.tenantId], environmentId: ownership.environmentId }
const source = { id: 'authority', clusterName: 'authority', ...ownership, expectedClusterUid: '9626d47c-6e9a-47c1-8c22-f39baa2c281d' }
const target = { id: 'edge', clusterName: 'edge', ...ownership, expectedClusterUid: 'adae14ac-32b8-4dcf-aa27-b2408171cd27',
  stableEvidenceId: 'ev-edge-external-observation' }
const binding = { source, target, namespace: 'managed', name: 'edge', uid: '12cfc127-de7a-4a40-a3a6-d4a96aaea7bd' }
const evidenceId = 'ev-edge-cluster-api-lifecycle'
const observedAt = '2026-01-01T00:00:00Z'

function qualification({ available = 'True', freshness = 'Current', uid = binding.uid, sourceEnabled = true, readFails = false, foreign = false,
  targetUid = target.expectedClusterUid, duplicate = false, targetUnavailable = false } = {}) {
  const snapshot = { environment: { id: scope.environmentId }, sourceHealth: { freshness: 'Current' }, evidence: [], placements: [], clusters: [] }
  const healthEvidence = (name, id) => ({ id, clusterId: `cluster-${name}`, outcome: 'Ready', type: 'Observation',
    classification: 'Current', freshness: 'Current', ownership })
  const healthCluster = name => ({ id: `cluster-${name}`, name, role: 'Workload cluster', profile: 'Kubernetes observation',
    evidenceId: `ev-${name}-hosting-state`, readiness: 'Ready', ownership, capabilities: [], lifecycle: [] })
  const managed = { ...healthCluster('edge'), role: 'Management plane', compatibility: 'Read only', readiness: 'Unknown', evidenceId: target.stableEvidenceId }
  const primary = { ...snapshot, clusters: [healthCluster('authority'), managed],
    evidence: [healthEvidence('edge', managed.evidenceId), healthEvidence('authority', 'ev-authority-hosting-state')] }
  const probe = { namespace: binding.namespace, name: binding.name, uid, available, freshness, observedAt, generation: 1, resourceVersion: '24' }
  const row = route => ({ route_id: route.id, activated_at: observedAt, intent_id: route.id, environment_id: scope.environmentId,
    tenant_id: route.id === source.id && foreign ? 'foreign' : ownership.tenantId,
    cluster_uid: route.id === target.id ? targetUid : route.expectedClusterUid, connection_method: 'Pull' })
  const routes = new Map([[source.id, source], [target.id, target]])
  const store = { eligible: async () => [row(target), ...(sourceEnabled ? [row(source)] : [])], activate: async () => true }
  const project = createEnrollmentProjection({ store, routes, lifecycleBindings: new Map([[target.id, binding]]),
    createSource: route => ({ readSnapshot: async () => {
      if ((route.id === source.id && readFails) || (route.id === target.id && targetUnavailable)) throw new Error('test source unavailable')
      return { ...snapshot, clusters: [healthCluster(route.id)], evidence: [healthEvidence(route.id, `ev-${route.id}-hosting-state`)],
        clusterApiLifecycle: route.id === source.id ? (duplicate ? [probe, probe] : [probe]) : [],
        workloadInventory: { clusterId: `cluster-${route.id}`, status: 'observed' } }
    } }),
  })
  return (resource, inventoryClusterId) => project({ primary, scope, resource, inventoryClusterId })
}

describe('authoritative Cluster API lifecycle through the enrolled source', () => {
  it('updates list, detail and distinct Evidence while preserving the original Kubernetes reference and inventory', async () => {
    const project = qualification()
    for (const resource of ['/clusters', '/overview', '/clusters/cluster-edge']) {
      const result = await project(resource)
      expect(result.clusters.find(item => item.id === 'cluster-edge')).toMatchObject({
        readiness: 'Ready', lifecycleEvidenceId: evidenceId, evidenceId: target.stableEvidenceId,
        lifecycle: [{ label: 'Cluster API availability', state: 'Ready' }],
      })
      expect(result.evidence).toContainEqual(expect.objectContaining({ id: evidenceId, freshness: 'Current', clusterId: 'cluster-edge' }))
    }
    const proof = await project(`/evidence/${evidenceId}`)
    expect(proof.evidence).toEqual([expect.objectContaining({ id: evidenceId, outcome: 'Ready', contract: 'cluster.x-k8s.io/v1beta2' })])
    const health = await project(`/evidence/${target.stableEvidenceId}`)
    expect(health.evidence).toEqual([expect.objectContaining({ id: target.stableEvidenceId, outcome: 'Ready' })])
    expect((await project('/overview', 'cluster-edge')).workloadInventory.status).toBe('observed')
  })

  it.each([
    [{ available: 'False' }, 'Pending', true],
    [{ freshness: 'Stale' }, 'Unknown', true],
    [{ available: 'Unknown' }, 'Unknown', true],
    [{ uid: source.expectedClusterUid }, 'Unknown', false],
    [{ sourceEnabled: false }, 'Unknown', false],
    [{ readFails: true }, 'Unknown', false],
    [{ foreign: true }, 'Unknown', false],
    [{ targetUid: source.expectedClusterUid }, 'Unknown', false],
    [{ duplicate: true }, 'Unknown', false],
  ])('does not promote unsupported lifecycle evidence (%j)', async (variant, readiness, hasProof) => {
    const result = await qualification(variant)('/clusters')
    expect(result.clusters.find(item => item.id === 'cluster-edge').readiness).toBe(readiness)
    expect(result.evidence.find(item => item.id === target.stableEvidenceId).freshness).toBe('Current')
    expect(Boolean(result.evidence.find(item => item.id === evidenceId))).toBe(hasProof)
  })

  it('requires a current target identity before attaching lifecycle evidence', async () => {
    const result = await qualification({ targetUnavailable: true })('/clusters')
    expect(result.clusters.find(item => item.id === 'cluster-edge').readiness).toBe('Unknown')
    expect(result.evidence.some(item => item.id === evidenceId)).toBe(false)
  })

  it('validates age and ignores unrecognized values without invalidating the health snapshot', () => {
    const fixture = JSON.parse(fs.readFileSync(new URL('../openKubesObservedState.fixtures.json', import.meta.url)))
    const candidates = Object.values(fixture).flat(Infinity)
    const findEnvelope = node => {
      if (!node || typeof node !== 'object') return undefined
      if (node.apiVersion === 'observed.openkubes.io/v0alpha2' && node.kind === 'ConsoleObservedState') return node
      return Object.values(node).map(findEnvelope).find(Boolean)
    }
    const envelope = structuredClone(candidates.map(findEnvelope).find(Boolean))
    const now = new Date(envelope.metadata.observedAt)
    const sample = { namespace: 'managed', name: 'edge', uid: binding.uid, generation: 1, resourceVersion: '24', available: 'True' }
    envelope.data.clusterApiLifecycle = [
      { ...sample, observedAt: new Date(+now - 301_000).toISOString() },
      { ...sample, name: 'future', observedAt: new Date(+now + 61_000).toISOString() },
      { ...sample, name: 'invalid', observedAt: now.toISOString(), available: 'Ready' },
    ]
    const snapshot = normalizeOpenKubesObservedState(envelope, { now: () => now })
    expect(snapshot.clusters.length).toBeGreaterThan(0)
    expect(snapshot.clusterApiLifecycle).toEqual([expect.objectContaining({ name: 'edge', freshness: 'Stale' })])
  })
})
