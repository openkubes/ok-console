// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { normalizeResourceInventory, RESOURCE_INVENTORY_BOUNDS, RESOURCE_KINDS } from './resourceInventory.mjs'
import { resourceInventoryFixture } from '../src/addons/resourceExplorer/fixture'
import producerSample from './fixtures/resource-inventory-producer-417f8b2.json'

type Loose = Record<string, any> // eslint-disable-line @typescript-eslint/no-explicit-any
const fixture = () => structuredClone(resourceInventoryFixture()) as unknown as Loose
const reject = (value: unknown) => expect(() => normalizeResourceInventory(value)).toThrow('Invalid bounded resource inventory.')

describe('openkubes.resource-inventory/v1 normalizer', () => {
  it('round-trips the closed sample unchanged for all nineteen kinds', () => {
    const value = fixture()
    const normalized = normalizeResourceInventory(value)
    expect(normalized).toEqual(value)
    expect(Object.keys((normalized as Loose).kinds)).toEqual([...RESOURCE_KINDS])
    expect(RESOURCE_KINDS).toEqual(['nodes', 'namespaces', 'persistentvolumes', 'storageclasses', 'pods', 'deployments', 'replicasets',
      'statefulsets', 'daemonsets', 'services', 'jobs', 'cronjobs', 'persistentvolumeclaims', 'events', 'ingresses', 'networkpolicies',
      'horizontalpodautoscalers', 'poddisruptionbudgets', 'serviceaccounts'])
  })

  it.each(['scheduled', 'controller.sync:foo_bar-1', 'a'.repeat(64)])('preserves the full inventory for Producer reason %s', reason => {
    const value = fixture()
    value.kinds.events.items[0].reason = reason
    value.kinds.pods.items[0].containers[0].reason = reason
    value.kinds.deployments.items[0].conditions = [{ type: 'Available', status: 'True', reason }]
    expect(normalizeResourceInventory(value)).toEqual(value)
  })

  it.each(['a'.repeat(65), '1bad', 'bad/token', 'free text', 'token\n', ''])('rejects invalid event reason %j', reason => {
    const value = fixture()
    value.kinds.events.items[0].reason = reason
    reject(value)
  })

  it('accepts real Producer output (openkubes #644, kind lab) and keeps every reported row', () => {
    const sample = structuredClone(producerSample.resourceInventory) as Loose
    const normalized = normalizeResourceInventory(sample) as Loose
    for (const kind of RESOURCE_KINDS) {
      // The #644 Producer predates the seven additional kinds: they are unavailable, never empty.
      expect(normalized.kinds[kind].status, kind).toBe(sample.kinds[kind]?.status ?? 'unavailable')
      expect(normalized.kinds[kind].items.length, kind).toBe(sample.kinds[kind]?.items?.length ?? 0)
    }
    expect(normalized.kinds.pods.items.map((pod: Loose) => pod.ready)).toEqual(sample.kinds.pods.items.map((pod: Loose) => pod.ready))
    // The Producer omits empty ownerRefs on cluster-scoped kinds and events; the Console rebuilds them as [].
    expect(normalized.kinds.namespaces.items[0].ownerRefs).toEqual([])
    // A forbidden kind carries no items key (Producer RBAC without batch).
    sample.kinds.jobs = { status: 'forbidden', truncated: false }
    expect((normalizeResourceInventory(sample) as Loose).kinds.jobs).toEqual({ status: 'forbidden', truncated: false, items: [] })
  })

  it('drops every field outside the closed lists: spec, annotations, env, command, volumes, probes, managedFields, messages, IPs', () => {
    const value = fixture()
    Object.assign(value, { spec: { replicas: 3 }, token: 'x' })
    const pod = value.kinds.pods.items[0]
    Object.assign(pod, { annotations: { 'kubectl.kubernetes.io/last-applied-configuration': '{}' }, podIP: '10.244.1.7', hostIP: '192.0.2.4',
      managedFields: [{ manager: 'kubectl' }], spec: { volumes: [{ secret: { secretName: 'db' } }] }, resourceVersion: '7' })
    Object.assign(pod.containers[0], { env: [{ name: 'PASSWORD', value: 'hunter2' }], envFrom: [{ secretRef: { name: 'db' } }],
      command: ['sh', '-c', 'echo $PASSWORD'], args: ['--token=x'], volumeMounts: [{ mountPath: '/secrets' }], livenessProbe: { exec: {} } })
    Object.assign(value.kinds.events.items[0], { message: 'Back-off restarting failed container, password=hunter2' })
    Object.assign(value.kinds.services.items[0], { spec: { externalName: 'x' }, loadBalancerSourceRanges: ['0.0.0.0/0'] })
    const normalized = normalizeResourceInventory(value) as Loose
    expect(normalized).toEqual(fixture())
    const text = JSON.stringify(normalized)
    for (const forbidden of ['annotations', 'podIP', 'hostIP', 'managedFields', '"volumes"', 'env', 'command', 'args', 'Probe', 'message', 'hunter2', 'resourceVersion', 'spec']) {
      expect(text).not.toContain(forbidden)
    }
  })

  it('drops Secret, ConfigMap and every unknown kind; a missing kind is unavailable, never empty', () => {
    const value = fixture()
    value.kinds.secrets = { status: 'observed', truncated: false, items: [{ name: 'db', namespace: 'demo', uid: 'secret-uid', data: { password: 'aHVudGVyMg==' } }] }
    value.kinds.configmaps = { status: 'observed', truncated: false, items: [{ name: 'cfg', namespace: 'demo', uid: 'cm-uid' }] }
    delete value.kinds.cronjobs
    const normalized = normalizeResourceInventory(value) as Loose
    expect(normalized.kinds).not.toHaveProperty('secrets')
    expect(normalized.kinds).not.toHaveProperty('configmaps')
    expect(normalized.kinds.cronjobs).toEqual({ status: 'unavailable', truncated: false, items: [] })
  })

  it('keeps forbidden and unavailable kinds honest and rejects rows on a kind that was not observed', () => {
    const value = fixture()
    value.kinds.nodes = { status: 'forbidden', truncated: false, items: [] }
    value.kinds.events = { status: 'unavailable', truncated: false }
    const normalized = normalizeResourceInventory(value) as Loose
    expect(normalized.kinds.nodes).toEqual({ status: 'forbidden', truncated: false, items: [] })
    expect(normalized.kinds.events).toEqual({ status: 'unavailable', truncated: false, items: [] })
    const rows = fixture()
    rows.kinds.pods.status = 'forbidden'
    reject(rows)
    const withheld = fixture()
    withheld.kinds.nodes = { status: 'withheld', truncated: false, items: [] }
    reject(withheld)
    expect((normalizeResourceInventory(withheld, { released: true }) as Loose).kinds.nodes.status).toBe('withheld')
  })

  it('accepts an unavailable inventory as identity only', () => {
    expect(normalizeResourceInventory({ schema: 'openkubes.resource-inventory/v1', clusterId: 'cluster-a', status: 'unavailable', kinds: { pods: 'x' } }))
      .toEqual({ schema: 'openkubes.resource-inventory/v1', clusterId: 'cluster-a', status: 'unavailable' })
  })

  it('rejects oversize input at every bound instead of truncating it', () => {
    const many = (kind: string, count: number) => {
      const value = fixture()
      const template = value.kinds[kind].items[0]
      value.kinds[kind].items = Array.from({ length: count }, (_, index) => ({ ...structuredClone(template), name: `${template.name}-${index}`, uid: `${template.uid}-${index}` }))
      return value
    }
    expect(() => normalizeResourceInventory(many('pods', RESOURCE_INVENTORY_BOUNDS.items))).not.toThrow()
    reject(many('pods', RESOURCE_INVENTORY_BOUNDS.items + 1))
    expect(() => normalizeResourceInventory(many('nodes', RESOURCE_INVENTORY_BOUNDS.nodes))).not.toThrow()
    reject(many('nodes', RESOURCE_INVENTORY_BOUNDS.nodes + 1))
    reject(many('events', RESOURCE_INVENTORY_BOUNDS.events + 1))
    const cases: [string, (value: Loose) => void][] = [
      ['labels', value => { value.kinds.pods.items[0].labels = Object.fromEntries(Array.from({ length: 17 }, (_, index) => [`k${index}`, 'v'])) }],
      ['label key', value => { value.kinds.pods.items[0].labels = { ['k'.repeat(64)]: 'v' } }],
      ['label value', value => { value.kinds.pods.items[0].labels = { app: 'v'.repeat(64) } }],
      ['ownerRefs', value => { value.kinds.pods.items[0].ownerRefs = Array.from({ length: 5 }, (_, index) => ({ kind: 'ReplicaSet', name: `rs-${index}`, uid: `rs-${index}` })) }],
      ['containers', value => { value.kinds.pods.items[0].containers = Array.from({ length: 9 }, (_, index) => ({ ...value.kinds.pods.items[0].containers[0], name: `c${index}` })) }],
      ['ports', value => { value.kinds.services.items[0].ports = Array.from({ length: 17 }, (_, index) => ({ name: null, port: index + 1, protocol: 'TCP', targetPort: null })) }],
      ['conditions', value => { value.kinds.deployments.items[0].conditions = Array.from({ length: 9 }, (_, index) => ({ type: `Type${index}`, status: 'True', reason: null })) }],
      ['external', value => { value.kinds.services.items[0].external = ['192.0.2.1', '192.0.2.2', '192.0.2.3', '192.0.2.4', '192.0.2.5'] }],
      ['selector', value => { value.kinds.services.items[0].selector = Object.fromEntries(Array.from({ length: 17 }, (_, index) => [`k${index}`, 'v'])) }],
    ]
    for (const [name, mutate] of cases) {
      const value = fixture()
      mutate(value)
      expect(() => normalizeResourceInventory(value), name).toThrow()
    }
  })

  it('rejects malformed values, free text in closed fields, duplicates and credential shapes', () => {
    const cases: [string, (value: Loose) => void][] = [
      ['schema', value => { value.schema = 'openkubes.workload-inventory/v1' }],
      ['status', value => { value.status = 'partial' }],
      ['observedAt', value => { value.observedAt = 'yesterday' }],
      ['kind status', value => { value.kinds.pods.status = 'ok' }],
      ['truncated', value => { value.kinds.pods.truncated = 'yes' }],
      ['name', value => { value.kinds.pods.items[0].name = 'Not A Name' }],
      ['namespace', value => { value.kinds.pods.items[0].namespace = 'a.b' }],
      ['phase', value => { value.kinds.pods.items[0].phase = 'Exploded' }],
      ['reason free text', value => { value.kinds.pods.items[0].containers[0].reason = 'Back-off restarting failed container' }],
      ['event reason', value => { value.kinds.events.items[0].reason = 'password=hunter2' }],
      ['image', value => { value.kinds.pods.items[0].containers[0].image = 'registry.example/app:1 --token x' }],
      ['image userinfo', value => { value.kinds.pods.items[0].containers[0].image = 'https://user:secret@registry.example/app' }],
      ['duplicate', value => { value.kinds.pods.items.push(structuredClone(value.kinds.pods.items[0])) }],
      ['duplicate uid', value => { value.kinds.pods.items[1].uid = value.kinds.pods.items[0].uid }],
      ['port', value => { value.kinds.services.items[0].ports[0].port = 70000 }],
      ['clusterIP', value => { value.kinds.services.items[0].clusterIP = 'not-an-ip' }],
      ['node condition', value => { value.kinds.nodes.items[0].conditions.push({ type: 'Custom', status: 'True' }) }],
      ['quantity', value => { value.kinds.nodes.items[0].capacity.memory = '16 GB' }],
      ['schedule', value => { value.kinds.cronjobs.items[0].schedule = '$(curl evil)' }],
      ['access mode', value => { value.kinds.persistentvolumeclaims.items[0].accessModes = ['Everyone'] }],
      ['jwt label', value => { value.kinds.pods.items[0].labels = { token: 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.abc' } }],
      ['items not array', value => { value.kinds.pods.items = {} }],
    ]
    for (const [name, mutate] of cases) {
      const value = fixture()
      mutate(value)
      expect(() => normalizeResourceInventory(value), name).toThrow()
    }
  })
})
