// @vitest-environment node
// Hidden-target rule at the response boundary (Codex review 2026-12-25, inventory expansion finding 1 and 2): a row
// released to a namespace-limited session names another object only where the session may list that object's kind in
// that namespace; partial NetworkPolicy visibility is reported per namespace. Asserted on the serialized response.
import { readFile } from 'node:fs/promises'
import Ajv2020 from 'ajv/dist/2020.js'
import addFormats from 'ajv-formats'
import { describe, expect, it } from 'vitest'
import { normalizeResourceInventory } from '../resourceInventory.mjs'
import { resourceInventoryFixture } from '../../src/addons/resourceExplorer/fixture'
import { withoutHiddenTargets, type ObservedResourceInventory } from '../../src/addons/resourceExplorer/model'
import { policyCoverage } from '../../src/addons/securityPosture/model'
import { RESOURCES, restrictSnapshot } from './assignments.mjs'
import { createKubernetesDecisions } from './kubernetesDecisions.mjs'

type Loose = Record<string, any> // eslint-disable-line @typescript-eslint/no-explicit-any
const scope = { environmentId: 'dev', tenantIds: ['operators'] }
const SA = { kind: 'ServiceAccount', name: 'ok-dev-0123456789ab', uid: '00000000-0000-4000-8000-000000000777' }
const CLUSTER = 'cluster-ok-shared'

// What Kubernetes allows the Developer's ServiceAccount to list, per namespace (a LocalSubjectAccessReview fake).
async function wire(allowed: Record<string, string[]>, change: (raw: Loose) => void = () => {}) {
  const raw = structuredClone(resourceInventoryFixture(CLUSTER)) as Loose
  change(raw)
  const inventory = normalizeResourceInventory(raw)
  const call = async (_cluster: string, review: { body: { spec: { resourceAttributes: { namespace: string, resource: string } } } }) => {
    const { namespace, resource } = review.body.spec.resourceAttributes
    return { status: 201, json: { status: { allowed: (allowed[namespace] ?? []).includes(resource) } } }
  }
  const entries = Object.keys(allowed).map(namespace => ({ method: 'Local', identityId: 'dev-1', clusterId: CLUSTER, namespace, principal: SA,
    environmentId: 'dev', tenantId: 'operators' }))
  const permitted = await createKubernetesDecisions({ call })(entries)
  const snapshot = { clusters: [{ id: CLUSTER, name: 'ok-shared', role: 'Workload cluster', evidenceId: 'ev', capabilities: [], lifecycle: [] }],
    placements: [], evidence: [], metrics: {}, resourceInventory: inventory }
  const result = restrictSnapshot(snapshot, { id: 'dev-1', identitySource: 'Local', permissions: ['clusters.read'] }, scope, entries, permitted)
  const text = JSON.stringify(result.resourceInventory)
  return { text, value: JSON.parse(text) as Loose }
}
const item = (value: Loose, kind: string, name: string) => value.kinds[kind].items.find((row: Loose) => row.name === name)

describe('hidden-target rule at the response boundary (R1)', () => {
  const developer = {
    demo: ['pods', 'events', 'ingresses', 'horizontalpodautoscalers', 'statefulsets', 'persistentvolumeclaims', 'networkpolicies'],
    shop: ['pods', 'events', 'ingresses'],
  }

  it('never serializes the name of an object the session may not list, and keeps the referencing rows', async () => {
    const { text, value } = await wire(developer)
    // Owners: ReplicaSets and DaemonSets are not listable → hidden, kind kept; the listable StatefulSet stays named.
    expect(item(value, 'pods', 'web-7c9d5-abcde').ownerRefs).toEqual([{ kind: 'ReplicaSet', name: null, uid: null }])
    expect(item(value, 'pods', 'node-agent-x7k2p').ownerRefs).toEqual([{ kind: 'DaemonSet', name: null, uid: null }])
    expect(item(value, 'pods', 'db-0').ownerRefs).toEqual([{ kind: 'StatefulSet', name: 'db', uid: 'db-uid' }])
    // Nodes and StorageClasses are cluster-scoped: never named to a namespace-limited session.
    expect(item(value, 'pods', 'web-7c9d5-abcde')).toMatchObject({ nodeName: null, hiddenReferences: ['nodeName', 'ownerRefs'] })
    expect(item(value, 'persistentvolumeclaims', 'data-db-0')).toMatchObject({ storageClass: null, hiddenReferences: ['storageClass'] })
    // Services are not listable in demo or shop: Ingress backends and the governing Service are hidden.
    expect(item(value, 'ingresses', 'web')).toMatchObject({ services: [null], hiddenReferences: ['services'] })
    expect(item(value, 'statefulsets', 'db')).toMatchObject({ serviceName: null, hiddenReferences: ['serviceName'] })
    // Deployments are not listable: the scale target and the Event about the Deployment keep their kind only.
    expect(item(value, 'horizontalpodautoscalers', 'web').target).toEqual({ kind: 'Deployment', name: null })
    const about = (reason: string) => value.kinds.events.items.find((row: Loose) => row.reason === reason).object
    expect(about('ScalingReplicaSet')).toEqual({ kind: 'Deployment', name: null, namespace: 'demo' })
    // An Event about a listable Pod keeps its name.
    expect(about('BackOff')).toEqual({ kind: 'Pod', name: 'api-5f6b8-kq2xz', namespace: 'shop' })
    for (const hidden of ['"web-7c9d5"', '"api-5f6b8"', '"worker-1"', '"worker-2"', '"longhorn"', '"web-uid"', '"web-7c9d5-uid"', '"api-5f6b8-uid"', '"node-agent-uid"',
      'batch', 'reindex-pv8qd', 'nightly-report']) expect(text).not.toContain(hidden)
  })

  it('reports per kind the namespaces where it was released, so partial visibility is never read as absence', async () => {
    const { value } = await wire(developer)
    expect(value.kinds.pods.releasedNamespaces).toEqual(['demo', 'shop'])
    expect(value.kinds.networkpolicies.releasedNamespaces).toEqual(['demo'])
    expect(value.kinds.ingresses.releasedNamespaces).toEqual(['demo', 'shop'])
    expect(value.kinds.services).toEqual({ status: 'withheld', truncated: false, items: [] })
    expect(value.kinds.namespaces.items.map((row: Loose) => row.name)).toEqual(['demo', 'shop'])
  })

  it('keeps a truncated NetworkPolicy list incomplete through R1 to Security Posture, never confirmed absence', async () => {
    // Codex re-review: R1 cleared every truncation hint, so a cut-off policy list reached Posture as complete and a
    // namespace without a listed policy read as "None".
    const both = { demo: ['networkpolicies'], shop: ['networkpolicies'] }
    const coverage = (value: Loose) => policyCoverage(withoutHiddenTargets(value as ObservedResourceInventory) as ObservedResourceInventory, '')
    const shopOf = (value: Loose) => coverage(value).rows.find(row => row.link.name === 'shop')
    const { value } = await wire(both, raw => { raw.kinds.networkpolicies.truncated = true })
    expect(value.kinds.networkpolicies).toMatchObject({ status: 'observed', truncated: true, releasedNamespaces: ['demo', 'shop'] })
    expect(shopOf(value)).toMatchObject({ policies: null, atLeast: false })
    expect(coverage(value).rows.find(row => row.link.name === 'demo')).toMatchObject({ policies: 2, atLeast: true })
    expect(coverage(value)).toMatchObject({ truncated: true, uncovered: 0, unknown: 1 })
    // The same session with a complete list: only then is shop's absence of policies confirmed.
    const complete = await wire(both)
    expect(complete.value.kinds.networkpolicies.truncated).toBe(false)
    expect(shopOf(complete.value)).toMatchObject({ policies: 0 })
    expect(coverage(complete.value)).toMatchObject({ uncovered: 1, unknown: 0 })
    // Other kinds still drop the cluster-wide hint, which describes namespaces outside the assignment.
    const pods = await wire({ demo: ['pods'] }, raw => { raw.kinds.pods.truncated = true })
    expect(pods.value.kinds.pods.truncated).toBe(false)
  })

  it('never names the namespace of a withheld Event target outside the session scope', async () => {
    // An Event released in demo about a Pod in payments, a namespace the session is not assigned.
    const { text, value } = await wire(developer, raw => {
      const template = raw.kinds.events.items.find((row: Loose) => row.reason === 'ScalingReplicaSet')
      raw.kinds.events.items.push({ ...template, name: 'ledger-0.17a', uid: 'ledger-event-uid', reason: 'Killing',
        object: { kind: 'Pod', name: 'ledger-0', namespace: 'payments-restricted' } })
    })
    const event = value.kinds.events.items.find((row: Loose) => row.uid === 'ledger-event-uid')
    expect(event).toMatchObject({ namespace: 'demo', object: { kind: 'Pod', name: null, namespace: null }, hiddenReferences: ['object'] })
    expect(text).not.toContain('payments-restricted')
    expect(text).not.toContain('"ledger-0"')
    // A hidden target in the Event's own released namespace keeps that namespace, which the session already sees.
    const scaling = value.kinds.events.items.find((row: Loose) => row.reason === 'ScalingReplicaSet')
    expect(scaling.object).toEqual({ kind: 'Deployment', name: null, namespace: 'demo' })
  })

  it('is valid against the presentation contract and the browser validator, which keep every redaction', async () => {
    const { value } = await wire(developer)
    const schema = JSON.parse(await readFile(new URL('../../contracts/presentation/v0alpha1/schema.json', import.meta.url), 'utf8'))
    const ajv = new Ajv2020({ strict: true, strictTypes: false })
    addFormats(ajv)
    ajv.addSchema(schema)
    const validate = ajv.getSchema(`${schema.$id}#/$defs/resourceInventory`)!
    expect(validate(value), JSON.stringify(validate.errors)).toBe(true)
    expect(normalizeResourceInventory(value, { released: true })).toEqual(value)
    // The Producer-facing normalizer stays strict: a hidden name is never accepted from a Producer.
    expect(() => normalizeResourceInventory(value)).toThrow('Invalid bounded resource inventory.')
  })

  it('leaves a session that may list every referenced kind untouched', async () => {
    const all = Object.keys(RESOURCES)
    const { value } = await wire({ demo: all, shop: all })
    expect(item(value, 'pods', 'web-7c9d5-abcde').ownerRefs[0].name).toBe('web-7c9d5')
    expect(item(value, 'ingresses', 'web').services).toEqual(['web'])
    expect(item(value, 'horizontalpodautoscalers', 'web').target.name).toBe('web')
    expect(item(value, 'statefulsets', 'db')).not.toHaveProperty('hiddenReferences')
    // Nodes and StorageClasses stay hidden for every namespace-limited session.
    expect(item(value, 'pods', 'web-7c9d5-abcde').nodeName).toBeNull()
  })
})
