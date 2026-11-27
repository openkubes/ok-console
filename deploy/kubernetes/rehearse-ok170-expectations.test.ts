// @vitest-environment node
import { describe, it, expect, afterEach } from 'vitest'
import { spawnSync, execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, readFileSync, writeFileSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createHash } from 'node:crypto'
import { setImmediate } from 'node:timers/promises'
import * as m from './rehearse-ok170/expectations.mjs'
import { runSsaOracle } from './rehearse-ok170/ssa-oracle.mjs'
import { expectationCases, expectationFixture, oracleFixture, assertPrivateTree, treeBytes } from './fixtures/ok170-rehearsal/expectation-cases.mjs'
import { parse } from './recovery-image.mjs'
const api = { ...m, runSsaOracle }
const scratch: string[] = []
const temp = () => { const dir = mkdtempSync(join(tmpdir(), 'ok170-m2-')); scratch.push(dir); return dir }
afterEach(async () => { for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true }); await setImmediate() })
describe('M2 invalid inputs and guard removal cases', () => {
  for (const item of expectationCases) it(item.id, () => item.fn(api, { dir: temp() }))
})
it('A6: restore is empty before withdrawal and exactly restores the selector after withdrawal', () => {
  const f = expectationFixture(), result = m.admissionExpectations(f.render, f.packages, 'rendered')
  expect(result.expectations['g3-withdraw']['WITHDRAW_RESTORE.delta.json']).toEqual([])
  expect(result.expectations['g3-rollback']['WITHDRAW_RESTORE.delta.json']).toEqual([
    { path: '/spec/selector/app', value: 'producer' },
    { path: '/spec/selector/openkubes.io~1ok170-fault', deleted: true },
  ])
  expect(result.checkpoints['g3-forward'][1].spec.template.spec.containers[0].image).toBe('c0-rollback')
  expect(result.checkpoints['g3-restore'][1].spec.template.spec.containers[0].image).toBe('c1-forward')
  expect(result.checkpoints.re[0].spec.selector).toEqual({ app: 'producer' })
  expect(result.checkpoints.rb[1].spec.template.spec.containers[0].image).toBe('emergency')
  expect(result.expectations.rb['recovery/bootstrap-deployment.delta.json']).toBeDefined()
})
it('blocked recovery never schedules RB or admits its extracts', () => {
  const f = expectationFixture(); delete f.packages['recovery/bootstrap-deployment']; delete f.packages['recovery/post-recovery-deployment']
  const result = m.admissionExpectations(f.render, f.packages, 'blocked')
  expect(result.checkpoints.rb).toBeUndefined()
  expect(result.expectations['unscheduled.json'].notAdmitted).toEqual(['recovery/bootstrap-deployment', 'recovery/post-recovery-deployment'])
  for (const phase of Object.keys(result.checkpoints)) expect(Object.keys(result.expectations[phase]).some((p) => p.startsWith('recovery/'))).toBe(false)
})
it('SSA preserves other owners, removes sole-owner omissions, merges named lists, detects conflicts', () => {
  const f = expectationFixture(), before = f.render[1], artifact = f.artifacts[1]
  before.spec.template.metadata = { annotations: { 'kubectl.kubernetes.io/restartedAt': 'seed-only', kept: 'other-owner' } }
  before.metadata.managedFields[0].fieldsV1['f:spec']['f:template']['f:metadata'] = { 'f:annotations': { 'f:kubectl.kubernetes.io/restartedAt': {} } }
  before.metadata.managedFields.push({ manager: 'other', apiVersion: 'apps/v1', operation: 'Apply', fieldsType: 'FieldsV1', fieldsV1: { 'f:spec': { 'f:template': { 'f:metadata': { 'f:annotations': { 'f:kept': {} } } } } } })
  const result = m.applyExpected(before, artifact)
  expect(result.object.spec.template.metadata.annotations).toEqual({ kept: 'other-owner' })
  expect(result.delta).toEqual([{ path: '/spec/template/metadata/annotations/kubectl.kubernetes.io~1restartedAt', deleted: true }])
  artifact.spec.template.spec.containers[0].image = 'changed'
  before.metadata.managedFields.push({ ...before.metadata.managedFields[0], manager: 'coowner' })
  expect(m.applyExpected(before, artifact).rejection).toBe('conflict')
})
it('selected paths preserve fieldsV1 dot membership and input objects remain untouched', () => {
  const f = expectationFixture(); f.render[0].metadata.managedFields[1].fieldsV1['f:spec']['f:selector']['.'] = {}
  const original = JSON.stringify(f)
  const inputs = m.verifierInputs(f.render, f.artifacts, 'pre-h')
  expect(inputs['release-selected']['Service/observed-state-producer'].paths).toEqual([['f:spec', 'f:selector', 'f:app'], ['f:spec', 'f:selector']].sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b), 'en')))
  m.admissionExpectations(f.render, f.packages, 'rendered')
  expect(JSON.stringify(f)).toBe(original)
})
it('same inputs give byte-identical files, complete SHA256SUMS and private modes independent of umask', () => {
  const f = expectationFixture(), dir = temp()
  const make = () => ({ inputs: Object.fromEntries(['pre-h', 'post-h'].map((p) => [p, m.verifierInputs(f.render, f.artifacts, p)])), ...m.admissionExpectations(f.render, f.packages, 'rendered') })
  const old = process.umask(0o777)
  try { m.writeExpectations(join(dir, 'a'), make()); m.writeExpectations(join(dir, 'b'), make()) } finally { process.umask(old) }
  expect(treeBytes(join(dir, 'a'))).toEqual(treeBytes(join(dir, 'b')))
  expect(statSync(join(dir, 'a')).mode & 0o777).toBe(0o700)
  assertPrivateTree(join(dir, 'a'))
  for (const root of ['inputs', 'expectations', 'checkpoints']) {
    const files = treeBytes(join(dir, 'a', root)), lines = files.SHA256SUMS.trim().split('\n')
    expect(lines).toHaveLength(Object.keys(files).length - 1)
    for (const line of lines) { const [hash, path] = line.split('  ./'); expect(createHash('sha256').update(files[path]).digest('hex')).toBe(hash) }
  }
})
it('write failure removes only newly-created output and preserves the parent', () => {
  const dir = temp(); writeFileSync(join(dir, 'keep'), 'sentinel')
  expect(() => m.writeExpectations(join(dir, 'out'), { inputs: {} })).toThrow('STOP expectations write failed')
  expect(readFileSync(join(dir, 'keep'), 'utf8')).toBe('sentinel')
  expect(() => statSync(join(dir, 'out'))).toThrow()
})
it('oracle stub verifies quota order, namespace rewrite, non-forced dry-runs, UID cleanup and saved hashes', () => {
  const f = { dir: temp() }, o = oracleFixture(api, f)
  o.run()
  expect(o.options.checks).toBe(1)
  expect(o.calls[0].object.kind).toBe('Namespace')
  expect(o.calls[1].object).toMatchObject({ kind: 'ResourceQuota', spec: { hard: { pods: '0' } } })
  for (const call of o.calls.filter((c) => c.args[0] === 'apply')) {
    expect(call.args).toContain('--force-conflicts=false')
    expect(call.object.metadata.namespace).toBe('ok170-ssa-oracle-offline-p0b')
  }
  expect(o.calls.at(-1).object.preconditions.uid).toBe('scratch-uid')
  expect(JSON.parse(readFileSync(o.options.recordPath, 'utf8'))[0].uid).toBe('scratch-uid')
  expect(readFileSync(join(o.options.output, 'oracle', 'SHA256SUMS'), 'utf8')).toContain('p0b/WITHDRAW.json')
})
it('unmodified builder validates generated verifier inputs against actual repository renders', () => {
  const deploy = fileURLToPath(new URL('./', import.meta.url)), root = fileURLToPath(new URL('../../', import.meta.url)), dir = temp()
  const rendered = parse('yaml', execFileSync('kubectl', ['kustomize', join(deploy, 'overlays/ok-shared-live')], { encoding: 'utf8' }), 'render')
    .filter((o) => ['Deployment', 'Service', 'ConfigMap', 'Ingress'].includes(o.kind))
  // Build fixture ownership independently from the producer, retaining actual repo values.
  function tree(value) {
    if (Array.isArray(value)) return {}
    if (!value || typeof value !== 'object') return {}
    return Object.fromEntries(Object.entries(value).map(([k, v]) => ['f:' + k, tree(v)]))
  }
  const seed = rendered.map((o) => ({ ...structuredClone(o), metadata: { ...o.metadata, managedFields: [{ manager: 'ok-172-live', apiVersion: o.apiVersion, operation: 'Apply', fieldsType: 'FieldsV1', fieldsV1: { 'f:spec': tree(o.spec), ...(o.data ? { 'f:data': tree(o.data) } : {}) } }] } }))
  const service = seed.find((o) => o.kind === 'Service' && o.metadata.name === 'observed-state-producer')
  service.metadata.managedFields.push({ ...service.metadata.managedFields[0], manager: 'ok-173-breakglass', fieldsV1: { 'f:spec': { 'f:selector': tree(service.spec.selector) } } })
  m.writeExpectations(join(dir, 'generated'), { inputs: Object.fromEntries(['pre-h', 'post-h'].map((p) => [p, m.verifierInputs(seed, rendered, p)])) })
  for (const phase of ['pre-h', 'post-h']) {
    const result = spawnSync(process.execPath, [join(deploy, 'build-ok170-g0-package.mjs'), '--release', join(deploy, 'fixtures/ok170-rehearsal/release.json'), '--identifiers', join(deploy, 'fixtures/ok170-rehearsal/identifiers.json'), '--out', join(dir, 'package-' + phase), '--ownership', phase,
      ...['deltas', 'allowlist', 'release-selected', 'undo-selected', 'pre-h-allowlist', 'post-h-allowlist'].flatMap((flag) => ['--' + flag, join(dir, 'generated/inputs', phase, flag + '.json')])], { cwd: root, encoding: 'utf8' })
    expect(result.status, result.stderr).toBe(0)
    expect(JSON.parse(readFileSync(join(dir, 'package-' + phase, 'manifest.json'), 'utf8')).verifierInputs.artifactsOnly).toBe(false)
    const names = [...m.unscheduledArtifacts, 'P1_MANIFEST', 'P0_MANIFEST', 'C1_UPGRADE', 'WITHDRAW', 'WITHDRAW_RESTORE', 'C0_ROLLBACK', 'C1_FORWARD', 'EMERGENCY_P_MANIFEST', 'EMERGENCY_C_MANIFEST', 'SAME_EPOCH_CONTROL', 'SAME_EPOCH_RESTORE']
    const packages = Object.fromEntries(names.map((n) => [n, JSON.parse(readFileSync(join(dir, 'package-' + phase, n + '.json'), 'utf8'))]))
    const expectations = m.admissionExpectations(seed, packages, 'blocked')
    expect(expectations.expectations['g3-withdraw']['WITHDRAW_RESTORE.delta.json']).toEqual([])
    console.log(`BUILDER ${phase} PASS unmodified validators; rendered artifacts PASS offline A7`)

  }
}, 60000)
