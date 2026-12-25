// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { assignedScope, gatewayAssignment, nativeAssignments, RESOURCES, restrictSnapshot, UNRESTRICTED_INVENTORY, WITHHELD } from './assignments.mjs'
import { NAMESPACED_KINDS } from '../resourceInventory.mjs'
import { resourceInventoryFixture } from '../../src/addons/resourceExplorer/fixture'

const scope = { environmentId: 'dev', tenantIds: ['operators'] }
const own = { environmentId: 'dev', tenantId: 'operators' }
const local = (id: string, permissions = ['platform.read', 'clusters.read']) => ({ id, identitySource: 'Local', permissions })
const native = (clusterName: string, accounts: unknown[], ownership = own) => ({ nativeIssuer: { clusterId: `cluster-${clusterName}`, clusterName, ...ownership, accounts } })
const account = (providerId: string, subjectId: string, name: string, namespace: string | null = `ns-${name}`) =>
  ({ providerId, subjectId, serviceAccount: { name, uid: `uid-${name}` }, ...(namespace ? { namespace } : {}) })

describe('R1 assignment resolution (existing native and Gateway mappings)', () => {
  it('keys assignments by Console identity, never by raw IdP subject, and drops unknown subjects', () => {
    const profiles = new Map([['a', native('a', [account('installation-local', 'dev-1', 'dev-one'), account('kc', 'raw-sub', 'oidc-dev'), account('kc', 'unknown-sub', 'nobody')])]])
    const entries = nativeAssignments(profiles, [{ providerId: 'kc', subjectId: 'raw-sub', identityId: 'oidc-identity' }])
    expect(entries.map(item => [item.method, item.identityId, item.namespace])).toEqual([['Local', 'dev-1', 'ns-dev-one'], ['OIDC', 'oidc-identity', 'ns-oidc-dev']])
    expect(JSON.stringify(entries)).not.toContain('raw-sub')
    expect(entries[0].principal).toEqual({ kind: 'ServiceAccount', name: 'dev-one', uid: 'uid-dev-one' })
  })

  it('assigns the Gateway operator its one cluster and namespace; non-Local issuers resolve to nothing', () => {
    const profile = { clusterId: 'cluster-g', namespace: 'demo', username: 'ok-access:dev-1', operator: { issuer: 'installation-local', subject: 'dev-1' }, ...own }
    expect(gatewayAssignment(profile)).toEqual([{ method: 'Local', identityId: 'dev-1', clusterId: 'cluster-g', namespace: 'demo', principal: { kind: 'User', name: 'ok-access:dev-1' }, ...own }])
    expect(gatewayAssignment({ ...profile, operator: { issuer: 'kc', subject: 'x' } })).toEqual([])
  })

  it('matches method and identity in the session scope only; malformed and foreign entries fail closed', () => {
    const entries = [
      { method: 'Local', identityId: 'dev-1', clusterId: 'cluster-a', namespace: 'ns-a', ...own },
      { method: 'Local', identityId: 'dev-1', clusterId: 'cluster-b', namespace: null, ...own },
      { method: 'OIDC', identityId: 'dev-1', clusterId: 'cluster-c', namespace: 'ns-c', ...own },
      { method: 'Local', identityId: 'dev-1', clusterId: 'cluster-d', namespace: 'ns-d', environmentId: 'dev', tenantId: 'tenant-b' },
      { method: 'Local', identityId: 'dev-1', clusterId: 'cluster-e', namespace: 'ns-e', environmentId: 'prod', tenantId: 'operators' },
      { method: 'Local', identityId: 'dev-1', clusterId: 42, namespace: 'ns-f', ...own },
    ]
    const assigned = assignedScope(entries, local('dev-1'), scope)
    expect([...assigned.keys()]).toEqual(['cluster-a', 'cluster-b'])
    expect([...assigned.get('cluster-b')!]).toEqual([])
    expect(assignedScope(entries, { id: 'dev-1', identitySource: 'BreakGlass', permissions: [] }, scope).size).toBe(0)
  })
})

describe('R1 release filter', () => {
  const cluster = (id: string) => ({ id, name: id, role: 'Workload cluster', provider: 'kind', profile: 'p', region: 'r', contractVersion: 'v', revision: 'nodes:1',
    kubernetesVersion: 'v1.34.0', readiness: 'Ready', compatibility: 'Compatible', evidenceId: `ev-${id}`, capabilities: [{ id: 'c' }], lifecycle: [{ label: 'Nodes', detail: 'Ready: 3' }] })
  const deployment = (namespace: string) => ({ name: `d-${namespace}`, namespace, replicaSets: [{ uid: 'rs' }], pods: [{ uid: 'p' }], events: [{ uid: 'e' }] })
  const snapshot = () => ({
    clusters: [cluster('cluster-a'), cluster('cluster-x')], enrolledClusterIds: ['cluster-a', 'cluster-x'],
    placements: [{ id: 'p' }], evidence: [{ id: 'ev-cluster-a' }], clusterApiLifecycle: { x: 1 },
    metrics: { capabilities: { total: 5, ready: 5 } },
    workloadInventory: { clusterId: 'cluster-a', status: 'observed', deployments: [deployment('ns-a'), deployment('other')] },
    virtualMachineInventory: { schema: 's', clusterId: 'cluster-a', status: 'observed', observedAt: 't', truncated: true, virtualMachines: [{ name: 'v1', namespace: 'ns-a' }, { name: 'v2', namespace: 'other' }] },
  })
  const entries = [{ method: 'Local', identityId: 'dev-1', clusterId: 'cluster-a', namespace: 'ns-a', ...own }]

  it('returns the snapshot unchanged for inventory.all', () => {
    const value = snapshot()
    expect(restrictSnapshot(value, local('op', ['clusters.read', UNRESTRICTED_INVENTORY]), scope, [])).toBe(value)
  })

  it('without Kubernetes decisions releases assigned clusters (minimal fields) and no namespaced rows', () => {
    const result = restrictSnapshot(snapshot(), local('dev-1'), scope, entries)
    expect(result.clusters.map((item: { id: string }) => item.id)).toEqual(['cluster-a'])
    expect(result.clusters[0]).toMatchObject({ name: 'cluster-a', readiness: 'Ready', kubernetesVersion: 'v1.34.0', provider: WITHHELD, region: WITHHELD, revision: WITHHELD, capabilities: [], lifecycle: [] })
    expect(result).toMatchObject({ enrolledClusterIds: ['cluster-a'], placements: [], evidence: [], metrics: { capabilities: { total: null, ready: null } }, clusterApiLifecycle: undefined })
    expect(result.workloadInventory.deployments).toEqual([])
    expect(result.virtualMachineInventory.virtualMachines).toEqual([])
    expect(result.virtualMachineInventory.truncated).toBeUndefined()
  })

  it('releases a row only where the namespace is assigned AND Kubernetes allows the resource; children need their own decision', () => {
    const allow = new Set(['cluster-a/ns-a/deployments', 'cluster-a/ns-a/virtualmachines', 'cluster-a/other/deployments', 'cluster-a/other/virtualmachines'])
    const result = restrictSnapshot(snapshot(), local('dev-1'), scope, entries, (c: string, n: string, r: string) => allow.has(`${c}/${n}/${r}`))
    expect(result.workloadInventory.deployments).toEqual([{ name: 'd-ns-a', namespace: 'ns-a', replicaSets: [], pods: [], events: null }])
    expect(result.virtualMachineInventory.virtualMachines).toEqual([{ name: 'v1', namespace: 'ns-a' }])
    const all = restrictSnapshot(snapshot(), local('dev-1'), scope, entries, () => true)
    expect(all.workloadInventory.deployments).toEqual([deployment('ns-a')])
  })

  it('keeps only the assigned cluster\'s own observation record, with descriptive fields withheld', () => {
    const value = { ...snapshot(), evidence: [
      { id: 'ev-cluster-a', type: 'Observation', outcome: 'Ready', clusterId: 'cluster-a', observedAt: 't', freshness: 'Current', classification: 'Current',
        ownership: own, title: 'Hosting state', contract: 'c', revision: 'nodes:1', source: 'producer', summary: 'Ready: 3 nodes' },
      { id: 'ev-cluster-x', type: 'Observation', outcome: 'Ready', clusterId: 'cluster-x', observedAt: 't', freshness: 'Current', classification: 'Current', ownership: own, title: 'x', contract: 'c', revision: 'r', source: 's', summary: 's' },
      { id: 'ev-cap', type: 'Observation', outcome: 'Ready', clusterId: 'cluster-a', observedAt: 't', freshness: 'Current', classification: 'Current', ownership: own, title: 'cap', contract: 'c', revision: 'r', source: 's', summary: 's' },
    ] }
    const result = restrictSnapshot(value, local('dev-1'), scope, entries)
    expect(result.evidence).toEqual([{ id: 'ev-cluster-a', type: 'Observation', outcome: 'Ready', clusterId: 'cluster-a', observedAt: 't', freshness: 'Current',
      classification: 'Current', ownership: own, redacted: true, title: WITHHELD, contract: WITHHELD, revision: WITHHELD, source: WITHHELD, summary: WITHHELD }])
  })

  it('releases nothing of an unassigned cluster, even if a decision would allow it', () => {
    const value = { ...snapshot(), workloadInventory: { clusterId: 'cluster-x', status: 'observed', deployments: [deployment('ns-a')] } }
    const result = restrictSnapshot(value, local('dev-1'), scope, entries, () => true)
    expect(result.workloadInventory).toBeUndefined()
    expect(restrictSnapshot(snapshot(), local('nobody'), scope, entries, () => true).clusters).toEqual([])
  })
})

describe('R1 over the default resource inventory (every kind)', () => {
  type Inventory = ReturnType<typeof resourceInventoryFixture>
  const cluster = (id: string) => ({ id, name: id, role: 'Workload cluster', evidenceId: `ev-${id}`, capabilities: [], lifecycle: [] })
  const snapshot = (inventory: Inventory = resourceInventoryFixture('cluster-a')) => ({
    clusters: [cluster('cluster-a'), cluster('cluster-x')], placements: [], evidence: [], metrics: {}, resourceInventory: inventory,
  })
  // dev-1 is assigned demo and batch on cluster-a; shop is not assigned.
  const entries = ['demo', 'batch'].map(namespace => ({ method: 'Local', identityId: 'dev-1', clusterId: 'cluster-a', namespace, ...own }))
  const released = (permitted: (cluster: string, namespace: string, key: string) => boolean, inventory?: Inventory) =>
    restrictSnapshot(snapshot(inventory), local('dev-1'), scope, entries, permitted).resourceInventory as Inventory
  const names = (inventory: Inventory, kind: keyof Inventory['kinds']) => inventory.kinds[kind].items.map(item => `${'namespace' in item ? item.namespace : ''}/${item.name}`)

  it('covers every namespaced kind of the contract with an exact group/resource', () => {
    expect(NAMESPACED_KINDS.every(kind => Object.hasOwn(RESOURCES, kind))).toBe(true)
    expect(RESOURCES.cronjobs).toEqual({ group: 'batch', resource: 'cronjobs' })
    expect(RESOURCES.persistentvolumeclaims).toEqual({ group: '', resource: 'persistentvolumeclaims' })
  })

  it('returns the inventory unchanged for inventory.all, nodes and unassigned namespaces included', () => {
    const value = snapshot()
    expect(restrictSnapshot(value, local('op', ['clusters.read', UNRESTRICTED_INVENTORY]), scope, []).resourceInventory).toBe(value.resourceInventory)
  })

  it.each(NAMESPACED_KINDS)('%s: shows assigned+allowed rows, hides unassigned and denied namespaces', (kind) => {
    const full = resourceInventoryFixture('cluster-a')
    // Kubernetes allows the kind in demo only, and also in shop (not assigned: must stay hidden).
    const inventory = released((clusterId, namespace, key) => clusterId === 'cluster-a' && key === kind && (namespace === 'demo' || namespace === 'shop'))
    const expected = full.kinds[kind].items.filter(item => item.namespace === 'demo').map(item => `demo/${item.name}`)
    expect(inventory.kinds[kind]).toMatchObject({ status: 'observed', truncated: false })
    expect(names(inventory, kind)).toEqual(expected)
    // Every other namespaced kind has no allowed namespace: withheld, never an empty "observed" list.
    for (const other of NAMESPACED_KINDS.filter(item => item !== kind)) expect(inventory.kinds[other]).toEqual({ status: 'withheld', truncated: false, items: [] })
  })

  it('withholds nodes, lists only assigned namespaces and clears cluster-wide truncation hints', () => {
    const full = resourceInventoryFixture('cluster-a')
    full.kinds.pods.truncated = true
    const inventory = released(() => true, full)
    expect(inventory.kinds.nodes).toEqual({ status: 'withheld', truncated: false, items: [] })
    expect(names(inventory, 'namespaces')).toEqual(['/demo', '/batch'])
    expect(inventory.kinds.pods.truncated).toBe(false)
    expect(names(inventory, 'pods').every(name => /^(demo|batch)\//.test(name))).toBe(true)
    expect(JSON.stringify(inventory)).not.toContain('"shop"')
    expect(JSON.stringify(inventory)).not.toContain('worker-2-uid')
  })

  it('keeps forbidden/unavailable kinds honest and releases nothing without decisions', () => {
    const full = resourceInventoryFixture('cluster-a')
    full.kinds.events = { status: 'forbidden', truncated: false, items: [] }
    full.kinds.nodes = { status: 'unavailable', truncated: false, items: [] }
    const inventory = released(() => false, full)
    expect(inventory.kinds.events.status).toBe('forbidden')
    expect(inventory.kinds.nodes.status).toBe('unavailable')
    for (const kind of NAMESPACED_KINDS.filter(item => item !== 'events')) expect(inventory.kinds[kind].status).toBe('withheld')
    expect(names(inventory, 'namespaces')).toEqual(['/demo', '/batch'])
  })

  it('releases nothing of an unassigned cluster and passes an unavailable inventory through', () => {
    const foreign = resourceInventoryFixture('cluster-x')
    expect(released(() => true, foreign)).toBeUndefined()
    const unavailable = { schema: 'openkubes.resource-inventory/v1', clusterId: 'cluster-a', status: 'unavailable' } as unknown as Inventory
    expect(released(() => true, unavailable)).toEqual(unavailable)
  })
})

describe('R1 coverage of routes outside the snapshot filter', () => {
  it('requires inventory.all for every OKAI investigation route until investigations are assignment-scoped', async () => {
    const { readFileSync } = await import('node:fs')
    const runtime = readFileSync('bff/security/runtime.mjs', 'utf8')
    expect(runtime).toMatch(/additionalPermissions: starting \? \['clusters\.read', UNRESTRICTED_INVENTORY\] : \[UNRESTRICTED_INVENTORY\]/)
  })
})
