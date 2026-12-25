// @vitest-environment node
// ADR-046 amendment (final access model): acceptance of R1 visibility for the two product roles.
//   Developer: every authorized row of all namespaced kinds the presets grant across the assigned namespaces, verified per (namespace,
//   kind) by Kubernetes (here: a LocalSubjectAccessReview fake that evaluates the real preset rules); Viewer and Editor
//   see the same; nothing from other or protected namespaces; the Namespaces kind lists exactly the assigned ones.
//   Super Admin (inventory.all): the full inventory, protected namespaces and Nodes included; the protected list and the
//   Developer scoping never apply.
import { describe, expect, it } from 'vitest'
import { RESOURCES, restrictSnapshot, UNRESTRICTED_INVENTORY } from './assignments.mjs'
import { createKubernetesDecisions } from './kubernetesDecisions.mjs'
import { NAMESPACED_KINDS } from '../resourceInventory.mjs'
import { EDITOR_RULES, PRESET_ROLES, VIEWER_RULES } from '../accessAssignments/accessSetup.mjs'

const scope = { environmentId: 'dev', tenantIds: ['operators'] }
const own = { environmentId: 'dev', tenantId: 'operators' }
const NAMESPACES = ['ns-a', 'ns-b', 'ns-c', 'kube-system', 'openkubes-system', 'argocd']
const SA = { kind: 'ServiceAccount', name: 'ok-dev-0123456789ab', uid: '00000000-0000-4000-8000-000000000777' }

type Rule = { apiGroups: string[], resources: string[], verbs: string[] }
const allows = (rules: readonly Rule[], group: string, resource: string, verb: string) =>
  rules.some(rule => rule.apiGroups.includes(group) && rule.resources.includes(resource) && rule.verbs.includes(verb))

function inventory() {
  const items = (kind: string) => NAMESPACES.map(namespace => ({ name: `${kind}-${namespace}`, namespace, uid: `${kind}-${namespace}-uid` }))
  return {
    schema: 'openkubes.resource-inventory/v1', clusterId: 'cluster-a', status: 'observed', observedAt: '2026-12-26T10:00:00Z',
    kinds: {
      nodes: { status: 'observed', truncated: false, items: [{ name: 'worker-1', uid: 'worker-1-uid' }] },
      persistentvolumes: { status: 'observed', truncated: false, items: [{ name: 'pv-worker-1', uid: 'pv-uid', claim: { namespace: 'ns-c', name: 'data' } }] },
      storageclasses: { status: 'observed', truncated: false, items: [{ name: 'sc-worker-1', uid: 'sc-uid' }] },
      namespaces: { status: 'observed', truncated: false, items: NAMESPACES.map(name => ({ name, uid: `${name}-uid` })) },
      ...Object.fromEntries(NAMESPACED_KINDS.map(kind => [kind, { status: 'observed', truncated: false, items: items(kind) }])),
    },
  }
}
const snapshot = () => ({
  clusters: [{ id: 'cluster-a', name: 'a', role: 'Workload cluster', evidenceId: 'ev-a', capabilities: [], lifecycle: [] }],
  placements: [], evidence: [], metrics: {}, resourceInventory: inventory(),
  virtualMachineInventory: { schema: 's', clusterId: 'cluster-a', status: 'observed', observedAt: 't',
    virtualMachines: NAMESPACES.map(namespace => ({ name: `vm-${namespace}`, namespace })) },
})

// The cluster as Kubernetes RBAC sees it: RoleBindings of the Developer's ServiceAccount per namespace.
async function released(levels: Record<string, 'Viewer' | 'Editor'>) {
  const rolesByNamespace = Object.fromEntries(Object.entries(levels).map(([namespace, level]) => [namespace, level === 'Editor' ? EDITOR_RULES : VIEWER_RULES]))
  const call = async (_cluster: string, review: { body: { spec: { user: string, resourceAttributes: { namespace: string, group: string, resource: string, verb: string } } } }) => {
    const { user, resourceAttributes: { namespace, group, resource, verb } } = review.body.spec
    const rules = user === `system:serviceaccount:openkubes-access:${SA.name}` ? rolesByNamespace[namespace] : undefined
    return { status: 201, json: { status: { allowed: Boolean(rules && allows(rules, group, resource, verb)) } } }
  }
  // Entries as the assignment service yields them: one per bound namespace (never a protected one).
  const entries = Object.keys(levels).map(namespace => ({ method: 'Local', identityId: 'dev-1', clusterId: 'cluster-a', namespace, principal: SA, ...own }))
  const permitted = await createKubernetesDecisions({ call })(entries)
  return restrictSnapshot(snapshot(), { id: 'dev-1', identitySource: 'Local', permissions: ['platform.read', 'clusters.read'] }, scope, entries, permitted)
}
const names = (items: { namespace?: string, name: string }[]) => items.map(item => item.namespace ?? item.name)
// Inventory kinds the Viewer and Editor presets do not grant (yet): widening the presets is a separate Kubernetes-access
// decision, so Developers see these kinds as withheld. Pinned here so a preset change is a deliberate, reviewed change.
const NOT_IN_PRESETS = ['networkpolicies', 'poddisruptionbudgets', 'serviceaccounts']

describe('final access model: Developer visibility (R1, server-side)', () => {
  it('shows every authorized row of every granted kind in ns-a (Viewer) and ns-b (Editor), nothing from ns-c or protected namespaces', async () => {
    const result = await released({ 'ns-a': 'Viewer', 'ns-b': 'Editor' })
    const kinds = result.resourceInventory!.kinds as Record<string, { status: string, items: { namespace?: string, name: string }[] }>
    expect(Object.keys(RESOURCES)).toHaveLength(16)
    for (const kind of NAMESPACED_KINDS) {
      if (NOT_IN_PRESETS.includes(kind)) { expect({ kind, entry: kinds[kind] }).toEqual({ kind, entry: { status: 'withheld', truncated: false, items: [] } }); continue }
      expect({ kind, status: kinds[kind].status }).toEqual({ kind, status: 'observed' })
      expect({ kind, namespaces: names(kinds[kind].items) }).toEqual({ kind, namespaces: ['ns-a', 'ns-b'] })
    }
    expect(names(result.virtualMachineInventory!.virtualMachines)).toEqual(['ns-a', 'ns-b'])
    // The Namespaces kind lists exactly the authorized namespaces; Nodes, PersistentVolumes and StorageClasses are withheld (cluster-scoped).
    expect(kinds.namespaces.items.map(item => item.name)).toEqual(['ns-a', 'ns-b'])
    for (const kind of ['nodes', 'persistentvolumes', 'storageclasses']) expect(kinds[kind]).toEqual({ status: 'withheld', truncated: false, items: [] })
    const text = JSON.stringify(result)
    for (const hidden of ['ns-c', 'kube-system', 'openkubes-system', 'argocd', 'worker-1', 'pv-worker-1', 'sc-worker-1']) expect(text).not.toContain(hidden)
  })

  it('gives Viewer and Editor the same visibility for the same namespace', async () => {
    const first = await released({ 'ns-a': 'Viewer', 'ns-b': 'Editor' })
    const swapped = await released({ 'ns-a': 'Editor', 'ns-b': 'Viewer' })
    const allViewer = await released({ 'ns-a': 'Viewer', 'ns-b': 'Viewer' })
    expect(swapped.resourceInventory).toEqual(first.resourceInventory)
    expect(allViewer.resourceInventory).toEqual(first.resourceInventory)
    expect(swapped.virtualMachineInventory).toEqual(first.virtualMachineInventory)
  })

  it('releases nothing namespaced where Kubernetes does not allow list (no binding), even when assigned', async () => {
    const entries = [{ method: 'Local', identityId: 'dev-1', clusterId: 'cluster-a', namespace: 'ns-a', principal: SA, ...own }]
    const permitted = await createKubernetesDecisions({ call: async () => ({ status: 201, json: { status: { allowed: false } } }) })(entries)
    const result = restrictSnapshot(snapshot(), { id: 'dev-1', identitySource: 'Local', permissions: ['clusters.read'] }, scope, entries, permitted)
    const kinds = result.resourceInventory!.kinds as Record<string, { status: string }>
    for (const kind of NAMESPACED_KINDS) expect(kinds[kind].status).toBe('withheld')
  })
})

describe('final access model: Super Admin visibility', () => {
  it('returns the full inventory for inventory.all: protected namespaces, every kind and Nodes', async () => {
    const value = snapshot()
    const result = restrictSnapshot(value, { id: 'root', identitySource: 'Local', permissions: ['clusters.read', UNRESTRICTED_INVENTORY] }, scope, [])
    expect(result).toBe(value)
    const kinds = result.resourceInventory.kinds as Record<string, { items: { namespace?: string, name: string }[] }>
    expect(kinds.namespaces.items.map(item => item.name)).toEqual(NAMESPACES)
    expect(kinds.nodes.items.map(item => item.name)).toEqual(['worker-1'])
    for (const kind of NAMESPACED_KINDS) expect(names(kinds[kind].items)).toEqual(NAMESPACES)
    expect(names(result.virtualMachineInventory.virtualMachines)).toEqual(NAMESPACES)
  })

  it('the presets are the only roles the Developer path can bind; the Super Admin path is the owner binding, not a preset', () => {
    expect(Object.values(PRESET_ROLES)).toEqual(['openkubes-access-viewer', 'openkubes-access-editor'])
  })
})
