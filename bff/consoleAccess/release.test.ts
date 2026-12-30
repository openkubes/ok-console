// UAM-1 M1 (ADR-Platform-052): the R1 release filter with Console access grants. A grant is decided by the Console alone:
// no Kubernetes decision is needed, nothing outside the grant is released, and an empty grant list releases nothing.
import { describe, expect, it } from 'vitest'
import { consoleGrantScope, restrictSnapshot, UNRESTRICTED_INVENTORY, WITHHELD } from '../security/assignments.mjs'
import { CLUSTER_KINDS, NAMESPACED_KINDS } from '../resourceInventory.mjs'
import { resourceInventoryFixture } from '../../src/addons/resourceExplorer/fixture'

type Inventory = ReturnType<typeof resourceInventoryFixture>
const scope = { environmentId: 'dev', tenantIds: ['operators'] }
const own = { environmentId: 'dev', tenantId: 'operators' }
const federated = (permissions = ['platform.read', 'clusters.read', 'evidence.read']) => ({ id: 'oidc-user-1', identitySource: 'OIDC', permissions })
const cluster = (id: string) => ({ id, name: id, role: 'Workload cluster', provider: 'kind', profile: 'p', region: 'r', contractVersion: 'v', revision: 'nodes:1',
  kubernetesVersion: 'v1.34.0', readiness: 'Ready', compatibility: 'Compatible', evidenceId: `ev-${id}`, capabilities: [{ id: 'c' }], lifecycle: [{ label: 'Nodes', detail: 'Ready: 3' }] })
const deployment = (namespace: string) => ({ name: `d-${namespace}`, namespace, replicaSets: [{ uid: 'rs' }], pods: [{ uid: 'p' }], events: [{ uid: 'e' }] })
const snapshot = (inventory: Inventory = resourceInventoryFixture('cluster-a')) => ({
  clusters: [cluster('cluster-a'), cluster('cluster-b'), cluster('cluster-x')], enrolledClusterIds: ['cluster-a', 'cluster-b', 'cluster-x'],
  placements: [{ id: 'p' }], evidence: [], clusterApiLifecycle: { x: 1 }, metrics: { capabilities: { total: 5, ready: 5 } },
  workloadInventory: { clusterId: inventory.clusterId, status: 'observed', deployments: [deployment('demo'), deployment('shop')] },
  virtualMachineInventory: { schema: 's', clusterId: inventory.clusterId, status: 'observed', observedAt: 't', truncated: true,
    virtualMachines: [{ name: 'v1', namespace: 'demo' }, { name: 'v2', namespace: 'shop' }] },
  resourceInventory: inventory,
})
const all = (clusterId: string) => ({ clusterId, namespaceScope: 'All', namespaces: [], level: 'Viewer' })
const selected = (clusterId: string, namespaces: string[]) => ({ clusterId, namespaceScope: 'Selected', namespaces, level: 'Viewer' })
const ids = (value: { clusters: Array<{ id: string }> }) => value.clusters.map(item => item.id)

describe('Console access grants in the release filter', () => {
  it('all namespaces: releases that cluster exactly as inventory.all would, cluster-scoped kinds and the full cluster record included', () => {
    const value = snapshot()
    const result = restrictSnapshot(value, federated(), scope, [], () => false, [all('cluster-a')])
    expect(ids(result)).toEqual(['cluster-a'])
    expect(result.clusters[0]).toEqual(cluster('cluster-a'))
    expect(result.resourceInventory).toBe(value.resourceInventory)
    for (const kind of CLUSTER_KINDS) expect(result.resourceInventory.kinds[kind]).toBe(value.resourceInventory.kinds[kind])
    expect(result.workloadInventory).toBe(value.workloadInventory)
    expect(result.virtualMachineInventory).toBe(value.virtualMachineInventory)
    // Still never: cross-cluster totals, placements, Cluster API lifecycle.
    expect(result).toMatchObject({ placements: [], metrics: { capabilities: { total: null, ready: null } }, clusterApiLifecycle: undefined })
  })

  it('selected namespaces: every observed kind in those namespaces, nothing else, cluster-scoped kinds withheld, record minimal', () => {
    const result = restrictSnapshot(snapshot(), federated(), scope, [], () => false, [selected('cluster-a', ['demo'])])
    const inventory = result.resourceInventory as Inventory
    expect(ids(result)).toEqual(['cluster-a'])
    expect(result.clusters[0]).toMatchObject({ provider: WITHHELD, capabilities: [], lifecycle: [] })
    expect(inventory.kinds.namespaces.items.map(item => item.name)).toEqual(['demo'])
    for (const kind of NAMESPACED_KINDS) {
      const entry = inventory.kinds[kind]
      if (entry.status !== 'observed') continue
      expect(entry.items.every(item => 'namespace' in item && item.namespace === 'demo')).toBe(true)
    }
    for (const kind of CLUSTER_KINDS.filter(kind => kind !== 'namespaces')) expect(inventory.kinds[kind]).toMatchObject({ status: 'withheld', items: [] })
    expect(result.workloadInventory.deployments.map((item: { namespace: string }) => item.namespace)).toEqual(['demo'])
    expect(result.workloadInventory.deployments[0]).toEqual(deployment('demo'))
    expect(result.virtualMachineInventory.virtualMachines).toEqual([{ name: 'v1', namespace: 'demo' }])
  })

  it('releases only granted clusters; an inventory of another cluster is dropped', () => {
    const value = snapshot(resourceInventoryFixture('cluster-x'))
    const result = restrictSnapshot(value, federated(), scope, [], () => true, [all('cluster-a'), selected('cluster-b', ['demo'])])
    expect(ids(result)).toEqual(['cluster-a', 'cluster-b'])
    expect(result.resourceInventory).toBeUndefined()
    expect(result.workloadInventory).toBeUndefined()
    expect(result.virtualMachineInventory).toBeUndefined()
  })

  it('without grants (or after a revoke) releases nothing, as in v1.2.7', () => {
    for (const grants of [[], undefined, null]) {
      const result = restrictSnapshot(snapshot(), federated(), scope, [], () => true, grants as never)
      expect(result.clusters).toEqual([])
      expect(result.resourceInventory).toBeUndefined()
    }
  })

  it('ignores malformed grants and unknown levels (fail closed)', () => {
    const bad = [{ clusterId: 'cluster-a', namespaceScope: 'All', namespaces: [], level: 'Editor' }, { clusterId: 'cluster-a', namespaceScope: 'Any', level: 'Viewer' },
      { namespaceScope: 'All', level: 'Viewer' }, { clusterId: 'cluster-a', namespaceScope: 'Selected', namespaces: 'demo', level: 'Viewer' }, null, 'x']
    expect(consoleGrantScope(bad).size).toBe(0)
    expect(restrictSnapshot(snapshot(), federated(), scope, [], () => true, bad as never).clusters).toEqual([])
  })

  it('merges with native (SAR-verified) assignments: either source releases a namespace', () => {
    const entries = [{ method: 'OIDC', identityId: 'oidc-user-1', clusterId: 'cluster-a', namespace: 'shop', ...own }]
    const result = restrictSnapshot(snapshot(), federated(), scope, entries, (_c: string, n: string) => n === 'shop', [selected('cluster-a', ['demo'])])
    expect(result.workloadInventory.deployments.map((item: { namespace: string }) => item.namespace).sort()).toEqual(['demo', 'shop'])
    expect((result.resourceInventory as Inventory).kinds.namespaces.items.map(item => item.name).sort()).toEqual(['demo', 'shop'])
  })

  it('inventory.all sessions are unchanged by grants', () => {
    const value = snapshot()
    expect(restrictSnapshot(value, federated([UNRESTRICTED_INVENTORY]), scope, [], () => false, [selected('cluster-a', ['demo'])])).toBe(value)
  })
})

describe('All-clusters Console access grants (UAM-1 M2)', () => {
  it('selected namespaces on all clusters: every cluster of the snapshot, including one activated after the grant, with those namespaces only', () => {
    const value = snapshot()
    const later = { ...value, clusters: [...value.clusters, cluster('cluster-new')], enrolledClusterIds: [...value.enrolledClusterIds, 'cluster-new'] }
    const result = restrictSnapshot(later, federated(), scope, [], () => false, [selected('*', ['demo'])])
    expect(ids(result)).toEqual(['cluster-a', 'cluster-b', 'cluster-x', 'cluster-new'])
    expect(result.clusters.every((item: { provider: string }) => item.provider === WITHHELD)).toBe(true)
    const inventory = result.resourceInventory as Inventory
    expect(inventory.kinds.namespaces.items.map(item => item.name)).toEqual(['demo'])
    for (const kind of CLUSTER_KINDS.filter(kind => kind !== 'namespaces')) expect(inventory.kinds[kind]).toMatchObject({ status: 'withheld', items: [] })
    expect(result.workloadInventory.deployments.map((item: { namespace: string }) => item.namespace)).toEqual(['demo'])
    expect(result).toMatchObject({ placements: [], metrics: { capabilities: { total: null, ready: null } } })
  })

  it('all namespaces on all clusters: exactly a grant with all namespaces on every cluster, never what only inventory.all releases', () => {
    const value = { ...snapshot(), evidence: [
      { id: 'ev-cluster-a', clusterId: 'cluster-a', type: 'Observation', classification: 'Current', detail: 'private' },
      { id: 'decision-1', clusterId: 'cluster-a', type: 'AccessDecision', classification: 'Immutable' }] }
    const everywhere = restrictSnapshot(value, federated(), scope, [], () => false, [all('*')])
    const eachCluster = restrictSnapshot(value, federated(), scope, [], () => false, ['cluster-a', 'cluster-b', 'cluster-x'].map(all))
    expect(everywhere).toEqual(eachCluster)
    expect(everywhere).not.toBe(value)
    expect(ids(everywhere)).toEqual(['cluster-a', 'cluster-b', 'cluster-x'])
    expect(everywhere.clusters).toEqual(value.clusters)
    expect(everywhere.resourceInventory).toBe(value.resourceInventory)
    // Never: cross-cluster totals, placements, the Cluster API lifecycle, or evidence beyond each cluster's observation.
    expect(everywhere).toMatchObject({ placements: [], metrics: { capabilities: { total: null, ready: null } }, clusterApiLifecycle: undefined })
    expect(everywhere.evidence.map((item: { id: string }) => item.id)).toEqual(['ev-cluster-a'])
    // The permission itself is never derived: the identity is unchanged.
    expect(federated().permissions).not.toContain(UNRESTRICTED_INVENTORY)
  })

  it('combines with cluster grants: the most permissive scope per cluster and namespace', () => {
    const value = snapshot()
    const result = restrictSnapshot(value, federated(), scope, [], () => false, [selected('*', ['shop']), all('cluster-a'), selected('cluster-b', ['demo'])])
    expect(ids(result)).toEqual(['cluster-a', 'cluster-b', 'cluster-x'])
    expect(result.clusters[0]).toEqual(cluster('cluster-a'))
    expect(result.resourceInventory).toBe(value.resourceInventory)
    const onB = restrictSnapshot(snapshot(resourceInventoryFixture('cluster-b')), federated(), scope, [], () => false,
      [selected('*', ['shop']), selected('cluster-b', ['demo'])])
    expect((onB.resourceInventory as Inventory).kinds.namespaces.items.map(item => item.name).sort()).toEqual(['demo', 'shop'])
  })

  it('a cluster named "*" in the snapshot is never released by an All-clusters grant', () => {
    const value = { ...snapshot(), clusters: [cluster('*')], enrolledClusterIds: ['*'] }
    expect(ids(restrictSnapshot(value, federated(), scope, [], () => false, [selected('*', ['demo'])]))).toEqual([])
  })
})
