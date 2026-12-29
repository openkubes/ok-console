import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync, readdirSync } from 'node:fs'
import { test } from 'node:test'
import Ajv2020 from 'ajv/dist/2020.js'
import addFormats from 'ajv-formats'

const read = (file) => readFileSync(new URL(file, import.meta.url))
const json = (file) => JSON.parse(read(file))
const pin = json('baseline.json')
const schema = json('schema.json')
const ajv = addFormats(new Ajv2020({ allErrors: true, strictTypes: false }))
const validate = ajv.compile(schema)
const vmInventoryExample = 'examples/virtual-machine-inventory.json'
const examples = readdirSync(new URL('examples/', import.meta.url))
  .filter((name) => name.endsWith('.json')).sort().map((name) => `examples/${name}`)

const accepts = (payload) => assert.equal(validate(payload), true, JSON.stringify(validate.errors))
const rejects = (payload, keyword, path) => {
  assert.equal(validate(payload), false)
  assert.ok(validate.errors?.some((error) => error.keyword === keyword && error.instancePath === path), JSON.stringify(validate.errors))
}

test('matches the pinned upstream Presentation schema, examples and suite', () => {
  assert.equal(pin.repository, 'https://github.com/openkubes/ok-console')
  assert.match(pin.revision, /^[0-9a-f]{40}$/)
  const files = ['schema.json', 'conformance.mjs', ...examples].sort()
  assert.deepEqual(Object.keys(pin.sha256).sort(), files)
  for (const file of files) {
    assert.equal(createHash('sha256').update(read(file)).digest('hex'), pin.sha256[file], file)
  }
})

for (const example of examples.filter((file) => file !== vmInventoryExample)) {
  test(`accepts ${example}`, () => accepts(json(example)))
}

test(`accepts ${vmInventoryExample} as a PlatformOverview projection`, () => {
  const validateInventory = ajv.compile({
    $ref: `${schema.$id}#/$defs/platformOverviewData/properties/virtualMachineInventory`,
  })
  assert.equal(validateInventory(json(vmInventoryExample)), true, JSON.stringify(validateInventory.errors))
})

test('accepts an explicitly truncated observed VM inventory only', () => {
  const validateInventory = ajv.compile({
    $ref: `${schema.$id}#/$defs/platformOverviewData/properties/virtualMachineInventory`,
  })
  const observed = json(vmInventoryExample)
  assert.equal(validateInventory({ ...observed, truncated: true }), true, JSON.stringify(validateInventory.errors))
  assert.equal(validateInventory({ ...observed, truncated: false }), false)
  assert.equal(validateInventory({ ...observed, truncated: true, stale: true }), true, JSON.stringify(validateInventory.errors))
  const { schema: id, clusterId } = observed
  assert.equal(validateInventory({ schema: id, clusterId, status: 'unavailable' }), true, JSON.stringify(validateInventory.errors))
  assert.equal(validateInventory({ schema: id, clusterId, status: 'unavailable', truncated: true }), false)
  assert.equal(validateInventory({ schema: id, clusterId, status: 'unavailable', stale: true }), false)
})

test('rejects unknown API and metadata versions', () => {
  const example = json('examples/cluster-list.json')
  rejects({ ...example, apiVersion: 'console.openkubes.io/v99' }, 'const', '/apiVersion')
  rejects({ ...example, meta: { ...example.meta, contractVersion: 'console.openkubes.io/v99' } }, 'const', '/meta/contractVersion')
})

test('rejects an unknown freshness and missing correlation ID', () => {
  const example = json('examples/cluster-list.json')
  rejects({ ...example, meta: { ...example.meta, freshness: 'Expired' } }, 'enum', '/meta/freshness')
  delete example.meta.correlationId
  rejects(example, 'required', '/meta')
})

for (const [field, value] of Object.entries({
  workloadStatus: { replicaSets: [], pods: [] },
  nodeInventory: [],
  kubeconfig: 'synthetic-forbidden-value',
})) {
  test(`rejects ${field} in the shared EvidenceReference`, () => {
    const example = json('examples/evidence-reference.json')
    const payload = { ...example, data: { ...example.data, [field]: value } }
    rejects(payload, 'additionalProperties', '/data')
    assert.ok(validate.errors.some((error) => error.params.additionalProperty === field))
  })
}

test('accepts the optional configured metric declaration and keeps every category required', () => {
  const example = json('examples/platform-overview.json')
  accepts({ ...example, data: { ...example.data, configuredMetrics: [] } })
  accepts({ ...example, data: { ...example.data, configuredMetrics: ['capabilities', 'openFindings'] } })
  assert.equal(validate({ ...example, data: { ...example.data, configuredMetrics: ['capabilities', 'capabilities'] } }), false)
  assert.equal(validate({ ...example, data: { ...example.data, configuredMetrics: ['nodes'] } }), false)
  const { openFindings, ...withoutFindings } = example.data
  assert.ok(openFindings)
  rejects({ ...example, data: withoutFindings }, 'required', '/data')
})

test('accepts the optional display-only visibility block on ClusterList and keeps it closed', () => {
  const example = json('examples/cluster-list.json')
  const row = { name: 'ok-ai', role: 'Workload cluster', readiness: 'Unknown', kubernetesVersion: 'v1.34.1', freshness: 'Stale', observedAt: '2026-12-29T18:00:00Z' }
  const withBlock = (visibility) => ({ ...example, data: { ...example.data, visibility } })
  accepts(withBlock({ status: 'available', clusters: [row, { ...row, name: 'ok-mgmt', observedAt: null, freshness: 'Unknown' }] }))
  accepts(withBlock({ status: 'available', clusters: [] }))
  accepts(withBlock({ status: 'unavailable', reason: 'signInRequired', clusters: [] }))
  accepts(withBlock({ status: 'unavailable', reason: 'notAuthorized', clusters: [] }))
  assert.equal(validate(withBlock({ status: 'unavailable', clusters: [] })), false)
  assert.equal(validate(withBlock({ status: 'unavailable', reason: 'notAuthorized', clusters: [row] })), false)
  assert.equal(validate(withBlock({ status: 'available', reason: 'notAuthorized', clusters: [] })), false)
  assert.equal(validate(withBlock({ status: 'available', clusters: [], revision: 1 })), false)
  for (const field of ['id', 'evidenceId', 'clusterUid', 'tenantId', 'route', 'connectionMethod', 'issuer', 'drillDownRef']) {
    assert.equal(validate(withBlock({ status: 'available', clusters: [{ ...row, [field]: 'canary' }] })), false, field)
  }
  assert.equal(validate(withBlock({ status: 'available', clusters: [{ ...row, readiness: 'Healthy' }] })), false)
})
