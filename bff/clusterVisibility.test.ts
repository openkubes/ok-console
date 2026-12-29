// @vitest-environment node
// Console v1.2.7 visibility.all (A2, A6): the eligible set, overlap with listed items and the closed display shape.

import { describe, expect, it } from 'vitest'
import { eligibleClusterIds, localHostClusterId, visibilityBlock } from './clusterVisibility.mjs'

const now = '2026-12-29T18:00:00Z'
const ownership = { environmentId: 'ok-infra', tenantId: 'platform' }
const HOSTING = 'Bounded Kubernetes API projection'
type Record = { [key: string]: unknown }
const cluster = (id: string, name: string, extra: Record = {}) => ({ id, name, role: 'Workload cluster', readiness: 'Ready',
  kubernetesVersion: 'v1.34.1', evidenceId: `ev-${id}`, ownership, region: 'secret-region', provider: 'secret-provider', ...extra })
const observation = (id: string, extra: Record = {}) => ({ id: `ev-${id}`, clusterId: id, type: 'Observation', freshness: 'Current',
  observedAt: now, source: 'Outbound push', ownership, ...extra })

// The ok-infra shape: Local hosting record, three activated registrations, catalogue extras and the OK-162 pilot.
const primary = {
  sourceHealth: { freshness: 'Current' },
  clusters: [
    cluster('cluster-ok-infra', 'ok-infra', { role: 'Management plane' }),
    cluster('cluster-mgmt-catalogue', 'openkubes-management', { role: 'Management plane' }),
    cluster('cluster-operator-bundle', 'operator-bundle'),
  ],
  evidence: [observation('cluster-ok-infra', { source: HOSTING }), observation('cluster-mgmt-catalogue', { source: 'Catalogue' })],
}
const registrations = ['ok-ai', 'ok-mgmt', 'ok-shared'].map(name => cluster(`cluster-${name}`, name))
const tenantView = (extra: Record = {}) => ({
  ...primary,
  clusters: [...primary.clusters, ...registrations, cluster('cluster-test', 'test'), cluster('ok162-pilot', 'ok162-pilot')],
  evidence: [...primary.evidence, ...registrations.map(item => observation(item.id)), observation('cluster-test')],
  activatedClusterIds: registrations.map(item => item.id),
  ...extra,
})
const available = { status: 'available' }
const names = (block: ReturnType<typeof visibilityBlock>) => block!.clusters.map(row => row.name)

describe('visibility.all eligibility (A2)', () => {
  it('finds the Local Cluster only from the hosting observation of the pinned primary', () => {
    expect(localHostClusterId(primary)).toBe('cluster-ok-infra')
    const twoHosts = { ...primary, evidence: [...primary.evidence, observation('cluster-operator-bundle', { source: HOSTING })] }
    expect(localHostClusterId(twoHosts)).toBeNull()
    expect(localHostClusterId({ ...primary, evidence: [] })).toBeNull()
    // Evidence of a different cluster or type never qualifies.
    const foreign = { ...primary, evidence: [observation('cluster-ok-infra', { source: HOSTING, clusterId: 'cluster-other' })] }
    expect(localHostClusterId(foreign)).toBeNull()
    expect(localHostClusterId({ ...primary, evidence: [observation('cluster-ok-infra', { source: HOSTING, type: 'Transition' })] })).toBeNull()
  })

  it('reproduces the ok-infra target: Local plus activated registrations, without catalogue extras, test or the pilot', () => {
    const block = visibilityBlock(available, { tenant: tenantView(), primary, items: [], localPrimaryPinned: true })
    expect(names(block)).toEqual(['ok-ai', 'ok-infra', 'ok-mgmt', 'ok-shared'])
    expect([...eligibleClusterIds({ primary, projected: tenantView(), localPrimaryPinned: false })].sort())
      .toEqual(['cluster-ok-ai', 'cluster-ok-mgmt', 'cluster-ok-shared'])
  })

  it('handles zero, partial and full overlap with the listed items by internal ID, without duplicates', () => {
    const tenant = tenantView()
    const all = (items: Array<{ id: string; name: string }>) => visibilityBlock(available, { tenant, primary, items, localPrimaryPinned: true })
    expect(names(all([]))).toEqual(['ok-ai', 'ok-infra', 'ok-mgmt', 'ok-shared'])
    expect(names(all([tenant.clusters.find(item => item.name === 'ok-ai')!]))).toEqual(['ok-infra', 'ok-mgmt', 'ok-shared'])
    expect(names(all(tenant.clusters.filter(item => ['ok-ai', 'ok-infra', 'ok-mgmt', 'ok-shared'].includes(item.name))))).toEqual([])
    const block = all([])
    expect(new Set(names(block)).size).toBe(block!.clusters.length)
  })

  it('shows neither record of an ambiguous name, nor a row whose name the response already lists under another ID', () => {
    const duplicate = cluster('cluster-ok-ai-2', 'ok-ai')
    const tenant = tenantView({ clusters: [...tenantView().clusters, duplicate], activatedClusterIds: [...tenantView().activatedClusterIds as string[], duplicate.id] })
    expect(names(visibilityBlock(available, { tenant, primary, items: [], localPrimaryPinned: true }))).toEqual(['ok-infra', 'ok-mgmt', 'ok-shared'])
    const listed = [{ id: 'cluster-elsewhere', name: 'ok-mgmt' }]
    expect(names(visibilityBlock(available, { tenant: tenantView(), primary, items: listed, localPrimaryPinned: true }))).toEqual(['ok-ai', 'ok-infra', 'ok-shared'])
  })

  it('admits nothing without an activated list view or the Local pin, and never a pending or pilot record', () => {
    const block = visibilityBlock(available, { tenant: tenantView({ activatedClusterIds: undefined }), primary, items: [] })
    expect(block).toEqual({ status: 'available', clusters: [] })
    // The pending registration (test) and the pilot appear in the tenant view but are never in the activated list.
    const pending = visibilityBlock(available, { tenant: tenantView({ activatedClusterIds: [] }), primary, items: [], localPrimaryPinned: true })
    expect(names(pending)).toEqual(['ok-infra'])
  })

  it('drops records with an invalid name or role instead of inventing display values', () => {
    const odd = [cluster('cluster-bad-name', 'Bad_Name'), cluster('cluster-bad-role', 'role-x', { role: 'Gateway' })]
    const tenant = tenantView({ clusters: [...tenantView().clusters, ...odd], activatedClusterIds: odd.map(item => item.id) })
    expect(names(visibilityBlock(available, { tenant, primary, items: [] }))).toEqual([])
  })
})

describe('visibility.all display rows (A6)', () => {
  it('emits only the six closed fields and none of the source canaries', () => {
    const block = visibilityBlock(available, { tenant: tenantView(), primary, items: [], localPrimaryPinned: true })!
    for (const row of block.clusters) expect(Object.keys(row).sort()).toEqual(['freshness', 'kubernetesVersion', 'name', 'observedAt', 'readiness', 'role'])
    const text = JSON.stringify(block)
    for (const canary of ['cluster-ok-', 'ev-', 'secret-region', 'secret-provider', 'platform', 'Outbound push', HOSTING]) expect(text).not.toContain(canary)
    expect(Object.keys(block).sort()).toEqual(['clusters', 'status'])
  })

  it('shows readiness only from a current own observation; stale, missing or foreign evidence is never Ready', () => {
    const view = (evidence: Record[], sourceHealth = { freshness: 'Current' }) => tenantView({ evidence: [...primary.evidence, ...evidence], sourceHealth,
      activatedClusterIds: ['cluster-ok-ai'] })
    const row = (tenant: Record) => visibilityBlock(available, { tenant: tenant as never, primary, items: [] })!.clusters[0]
    expect(row(view([observation('cluster-ok-ai')]))).toEqual({ name: 'ok-ai', role: 'Workload cluster', readiness: 'Ready',
      kubernetesVersion: 'v1.34.1', freshness: 'Current', observedAt: now })
    expect(row(view([observation('cluster-ok-ai', { freshness: 'Stale' })]))).toMatchObject({ readiness: 'Unknown', freshness: 'Stale' })
    expect(row(view([observation('cluster-ok-ai')], { freshness: 'Stale' }))).toMatchObject({ readiness: 'Unknown', freshness: 'Stale' })
    expect(row(view([]))).toMatchObject({ readiness: 'Unknown', freshness: 'Unknown', observedAt: null })
    expect(row(view([observation('cluster-ok-ai', { clusterId: 'cluster-ok-mgmt' })]))).toMatchObject({ readiness: 'Unknown', freshness: 'Unknown' })
    expect(row(view([observation('cluster-ok-ai', { freshness: 'Current', observedAt: 'yesterday' })]))).toMatchObject({ observedAt: null })
  })

  it('reduces an unexpected version string to unknown', () => {
    const odd = cluster('cluster-ok-ai', 'ok-ai', { kubernetesVersion: 'v1.34.1; drop table' })
    const tenant = tenantView({ clusters: [odd], activatedClusterIds: [odd.id] })
    expect(visibilityBlock(available, { tenant, primary, items: [] })!.clusters[0].kubernetesVersion).toBe('unknown')
  })

  it('returns no block without a gate and an empty closed block when the gate is unavailable', () => {
    expect(visibilityBlock(undefined, { tenant: tenantView(), primary, items: [] })).toBeUndefined()
    expect(visibilityBlock({ status: 'unavailable', reason: 'signInRequired' }, { tenant: tenantView(), primary, items: [] }))
      .toEqual({ status: 'unavailable', reason: 'signInRequired', clusters: [] })
    expect(visibilityBlock({ status: 'unavailable', reason: 'anything' }, { tenant: tenantView(), primary, items: [] }))
      .toEqual({ status: 'unavailable', reason: 'notAuthorized', clusters: [] })
  })
})
