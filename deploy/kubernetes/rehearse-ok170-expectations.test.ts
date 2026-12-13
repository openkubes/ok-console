// @vitest-environment node
import { it, expect, afterEach, vi } from 'vitest'
import { existsSync, mkdtempSync, readdirSync, rmSync, readFileSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { setImmediate } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import * as expectations from './rehearse-ok170/expectations.mjs'
import * as seed from './rehearse-ok170/seed.mjs'
import * as server from './rehearse-ok170/expectations-server.mjs'
import { expectationCases, treeBytes, assertPrivateTree, missingReadmissions, readmitSets } from './fixtures/ok170-rehearsal/expectation-cases.mjs'
import { serverFixture, conflictStderr, multiConflictStderr } from './fixtures/ok170-rehearsal/expectation-server-fixture.mjs'
import { stageRehearsalBuilder } from './fixtures/ok170-rehearsal/pin-cases.mjs'
const api = { ...expectations, ...server, ...seed }
const service = 'Service/observed-state-producer'
const consoleDeployment = 'Deployment/ok-console'
const producerDeployment = 'Deployment/observed-state-producer'
const deltaImage = (value: string) => [{ path: '/spec/template/spec/containers/0/image', value }]
const restoreSelector = [{ path: '/spec/selector/app', value: 'producer' }, { path: '/spec/selector/fault', deleted: true }]
const g3State = (f: ReturnType<typeof serverFixture>) => f.state.get(service)?.spec.selector.fault === 'unavailable'
const currentImage = (f: ReturnType<typeof serverFixture>, id: string) => f.state.get(id)?.spec.template.spec.containers[0].image
const scratch: string[] = []
const temp = () => { const dir = mkdtempSync(join(tmpdir(), 'ok170-server-')); scratch.push(dir); return dir }
afterEach(() => {
  vi.restoreAllMocks()
  for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true })
  return setImmediate()
})
for (const item of expectationCases) it(item.id, () => item.fn(api, { dir: temp() }))
it('the oracle binds every artifact it reads to its package and sha256 (b1)', () => {
  for (const recovery of ['rendered', 'blocked']) {
    const dir = temp(), f = serverFixture(api, dir); f.recovery = recovery
    const result = f.run(), bindings = result.expectations['package-bindings.json']
    const required = expectations.bindingPlan(recovery)
    expect(Object.keys(bindings).sort()).toEqual(Object.keys(required).sort())
    for (const [phase, packages] of Object.entries(required)) for (const [name, pkg] of Object.entries(packages)) expect(bindings[phase][name]?.package, `${phase} ${name}`).toBe(pkg)
    for (const [phase, packages] of Object.entries(required)) expect(Object.keys(bindings[phase]).sort(), phase).toEqual(Object.keys(packages).sort())
    for (const [, artifacts] of Object.entries(bindings)) for (const [name, entry] of Object.entries(artifacts as Record<string, { package: string, sha256: string }>)) {
      expect(entry.sha256).toBe(createHash('sha256').update(readFileSync(join(dir, 'rehearsal-packages', entry.package, name + '.json'))).digest('hex'))
    }
    expect(bindings.ph.HANDOVER_ARTIFACT.package).toBe('g0-post-h'); expect(bindings.pu.WITHDRAW.package).toBe('g0-pre-h')
    expect(readFileSync(join(f.output, 'expectations', 'package-bindings.json'), 'utf8')).toBe(expectations.expectationBytes(bindings))
  }
})
it('server defaults and changing controller revision survive fresh GETs; real applies change subsequent admissions', () => {
  const f = serverFixture(api, temp()), result = f.run()
  expect(result.inputs['pre-h'].deltas['Service/observed-state-producer']).toEqual([])
  expect(result.expectations.p0['WITHDRAW.rejection.json']).toBeUndefined()
  expect(result.expectations.pu).toEqual({ 'WITHDRAW.rejection.json': { paths: ['.spec.selector'], manager: 'ok-173-breakglass' } })
  expect(Object.keys(result.expectations.p0).sort()).toEqual(['C0_ROLLBACK.delta.json', 'C1_UPGRADE.delta.json', 'EMERGENCY_C_MANIFEST.delta.json', 'EMERGENCY_P_MANIFEST.delta.json', 'P0_MANIFEST.delta.json', 'P1_MANIFEST.delta.json', 'recovery/bootstrap-deployment.delta.json', 'recovery/post-recovery-deployment.delta.json', 'undo/HANDOVER_UNDO_ARTIFACT.delta.json'])
  // G0 undo dry-run (L187) at the pre-H state it restores: admitted, no change.
  expect(result.expectations.p0['undo/HANDOVER_UNDO_ARTIFACT.delta.json']).toEqual([])
  expect(result.expectations.p0b['WITHDRAW.delta.json']).toEqual([{ path: '/spec/selector/app', deleted: true }, { path: '/spec/selector/fault', value: 'unavailable' }])
  expect(result.expectations.g2r['SAME_EPOCH_RESTORE.delta.json']).toEqual([{ path: '/spec/template/spec/containers/0/image', value: 'c1' }])
  for (const phase of ['re', 'rb']) expect(result.expectations[phase]['WITHDRAW_RESTORE.delta.json']).toEqual([{ path: '/spec/selector/app', value: 'producer' }, { path: '/spec/selector/fault', deleted: true }])
  expect(result.expectations.rb['recovery/post-recovery-deployment.delta.json']).toEqual([{ path: '/spec/template/spec/containers/0/image', value: 'post-recovery' }])
  for (const step of Object.values(result.expectations)) if (step && typeof step === 'object') for (const delta of Object.values(step)) if (Array.isArray(delta)) expect(JSON.stringify(delta)).not.toMatch(/revisionHistoryLimit|sessionAffinity|deployment.kubernetes.io/)
  const workload = f.calls.findIndex((c) => c.args?.[0] === 'apply')
  const quota = f.calls.map((c, i) => c.args?.[1] === 'ResourceQuota/no-pods' ? i : -1).filter((i) => i >= 0)
  expect(quota).toHaveLength(2); expect(quota[1]).toBeLessThan(workload)
  expect(f.calls.some((c) => c.args?.[1] === 'configmap')).toBe(true)
  expect(f.calls.filter((c) => c.object?.kind === 'Namespace')).toHaveLength(1)
  expect(f.calls.find((c) => c.object?.kind === 'Namespace').object.metadata.labels).toEqual({ 'pod-security.kubernetes.io/enforce': 'restricted' })
  for (const [index, c] of f.calls.entries()) {
    if (!c.args || c.args[0] === 'check-target') continue
    expect(c.args).toContain('--request-timeout=15s')
    if (c.args[0] === 'apply') {
      expect(c.object.metadata.namespace).toBe('ok170-exp-one')
      expect(c.args).toContain('--force-conflicts=false')
      expect(['Service', 'Deployment', 'ConfigMap', 'Ingress']).toContain(c.object.kind)
    }
    if (c.args.includes('--dry-run=server')) {
      expect(f.calls[index - 1].args[0]).toBe('get')
      expect(f.calls[index - 1].args[1]).toBe(`${c.object.kind}/${c.object.metadata.name}`)
    }
  }
  expect(f.calls.some((c) => c.args?.[0] === 'patch' && c.args.includes('--field-manager=kubectl-rollout') && c.object.at(-1).op === 'remove')).toBe(true)
  expect(f.calls.find((c) => c.args?.[0] === 'delete').object.preconditions.uid).toBe('scratch-one')
  expect(f.calls.at(-1).log).toBe('cleanup namespace ok170-exp-one gone')
  expect(JSON.parse(readFileSync(f.output + '.created-objects.json', 'utf8'))[0].uid).toBe('scratch-one')
})

it('writes all eight scratch-derived verifier inputs at five checkpoints accepted by the unmodified builder', () => {
  const plain = ['ConfigMap/observed-state-producer-ownership', 'ConfigMap/ok-console-postgres-migrations', 'Service/ok-console']
  const ingress = 'Ingress/ok-console'
  const ids = [
    ...plain, ingress, 'Deployment/ok-console', 'Deployment/observed-state-producer',
    'ConfigMap/observed-state-producer-cluster-observations', 'Service/observed-state-producer',
  ].sort()
  const normal = serverFixture(api, temp()).run()
  expect(normal.inputs['pre-h'].deltas[ingress]).toEqual([])
  console.log(`fake server pre-h ${ingress} default delta=${JSON.stringify(normal.inputs['pre-h'].deltas[ingress])}`)

  const dir = temp(), f = serverFixture(api, dir)
  f.scratchIngressStatus = true
  f.verifierDrift = new Set([...plain, ingress])
  const run = f.options.run
  f.options.run = (config, args, input) => {
    const result = run(config, args, input)
    if (args[0] === 'get' && args[1] === ingress && currentImage(f, consoleDeployment) === 'c1') {
      const current = JSON.parse(result.stdout)
      current.metadata.managedFields.push({ manager: 'checkpoint-status', operation: 'Update', subresource: 'status' })
      return { ...result, stdout: JSON.stringify(current) }
    }
    return result
  }
  f.run()
  const deployDir = fileURLToPath(new URL('./', import.meta.url))
  const fixtureDir = join(deployDir, 'fixtures/ok170-rehearsal')
  const scripts = stageRehearsalBuilder(join(dir, 'checkout'))
  const checkpoints = [
    { dir: 'pre-h', checkpoint: 'g0', ownership: 'pre-h', console: [], producer: [], service: [] },
    { dir: 'post-h', checkpoint: 'g0', ownership: 'post-h', console: [], producer: [], service: [] },
    { dir: 'post-upgrade', checkpoint: 'post-upgrade', ownership: 'post-h', console: deltaImage('c0'), producer: deltaImage('p0'), service: [] },
    { dir: 'rollback', checkpoint: 'rollback', ownership: 'post-h', console: [], producer: [], service: restoreSelector },
    { dir: 'forward', checkpoint: 'forward', ownership: 'post-h', console: deltaImage('c0'), producer: deltaImage('p0'), service: restoreSelector },
  ]
  const inputRoot = join(f.output, 'inputs')
  expect(readdirSync(inputRoot).sort()).toEqual(['SHA256SUMS', ...checkpoints.map((row) => row.dir)].sort())
  for (const row of checkpoints) {
    const input = join(inputRoot, row.dir)
    const read = (name: string) => JSON.parse(readFileSync(join(input, name + '.json'), 'utf8'))
    const deltas = read('deltas'), allowlist = read('allowlist')
    expect(Object.keys(deltas).sort()).toEqual(ids)
    expect(Object.keys(allowlist).sort()).toEqual(ids)
    expect(deltas[consoleDeployment]).toEqual(row.console)
    expect(deltas[producerDeployment]).toEqual(row.producer)
    expect(deltas[service]).toEqual(row.service)
    if (row.ownership === 'post-h') expect(allowlist[service]).toEqual([{ manager: 'ok-172-live', operation: 'Apply', required: true }])
    for (const id of f.verifierDrift) expect(deltas[id]).toEqual([{ path: '/metadata/labels/fixture-drift', value: id }])
    expect(allowlist[ingress]).toContainEqual({ manager: 'scratch-status', operation: 'Update', subresource: 'status', required: true })
    expect(allowlist[ingress].filter((entry: { manager: string }) => entry.manager === 'checkpoint-status')).toEqual(row.dir === 'post-upgrade'
      ? [{ manager: 'checkpoint-status', operation: 'Update', subresource: 'status', required: true }]
      : [])
    const handover = ['release-selected', 'undo-selected', 'pre-h-allowlist', 'post-h-allowlist']
    const flags = ['deltas', 'allowlist', ...handover]
    expect(readdirSync(input).sort()).toEqual(flags.map((flag) => flag + '.json').sort())
    for (const flag of handover) expect(readFileSync(join(input, flag + '.json'))).toEqual(readFileSync(join(inputRoot, 'post-h', flag + '.json')))
    const out = join(dir, 'built-' + row.dir)
    const built = spawnSync(process.execPath, [
      join(scripts, 'build-ok170-g0-package.mjs'),
      '--release', join(fixtureDir, 'release.json'), '--identifiers', join(fixtureDir, 'identifiers.json'),
      '--out', out, '--overlay', 'ok-shared-live', '--checkpoint', row.checkpoint, '--ownership', row.ownership,
      ...flags.flatMap((flag) => ['--' + flag, join(input, flag + '.json')]),
    ], { encoding: 'utf8' })
    console.log(`builder ${row.dir} rc=${built.status} console_delta=${JSON.stringify(deltas[consoleDeployment])} producer_delta=${JSON.stringify(deltas[producerDeployment])} service_delta=${JSON.stringify(deltas[service])} service_owners=${JSON.stringify(allowlist[service])}`)
    expect(built.status, built.stderr).toBe(0)
    expect(JSON.parse(readFileSync(join(out, 'deltas.json'), 'utf8'))).toEqual(deltas)
    expect(JSON.parse(readFileSync(join(out, 'allowlist.json'), 'utf8'))).toEqual(allowlist)
  }
  const applies = f.calls.filter((c) => c.args?.[0] === 'apply')
  const idOf = (c: typeof applies[number]) => `${c.object.kind}/${c.object.metadata.name}`
  expect(applies.slice(0, ids.length).map(idOf).sort()).toEqual(ids)
  const plainApplies = applies.filter((c) => plain.includes(idOf(c)) && !c.args.includes('--dry-run=server'))
  expect(plainApplies.map(idOf).sort()).toEqual([...plain].sort())
  for (const c of plainApplies) expect(c.args).toContain('--field-manager=ok-172-live')
}, 20000)

it.each([
  ['post-upgrade', 'c1', 'p1', false],
  ['rollback', 'c0', 'p0', true],
  ['forward', 'forward', 'p1', true],
])('stops on a verifier conflict at %s', (_checkpoint, console, producer, withdrawn) => {
  const f = serverFixture(api, temp()), run = f.options.run
  f.options.run = (config, args, input) => {
    const object = input && JSON.parse(input)
    if (args.includes('--dry-run=server') && object?.metadata.name === 'ok-console-postgres-migrations'
      && currentImage(f, consoleDeployment) === console && currentImage(f, producerDeployment) === producer && g3State(f) === withdrawn) {
      return { status: 1, stdout: '', stderr: conflictStderr }
    }
    return run(config, args, input)
  }
  expect(f.run).toThrow('STOP expectations verifier conflict')
  expect(existsSync(f.output)).toBe(false)
})

it('stops on a new Service manager at rollback despite the expected selector change', () => {
  const f = serverFixture(api, temp()), run = f.options.run
  f.options.run = (config, args, input) => {
    const result = run(config, args, input)
    if (args[0] === 'get' && args[1] === service && g3State(f) && currentImage(f, consoleDeployment) === 'c0') {
      const current = JSON.parse(result.stdout)
      current.metadata.managedFields.push({ manager: 'foreign', operation: 'Update' })
      return { ...result, stdout: JSON.stringify(current) }
    }
    return result
  }
  expect(f.run).toThrow('STOP expectations post-h Service owners')
  expect(existsSync(f.output)).toBe(false)
})

it('same marker nonce with different scratch labels produces byte-identical expectation and verifier trees with complete hashes and private modes', () => {
  const a = serverFixture(api, temp()), b = serverFixture(api, temp()); b.options.scratchLabel = 'two'
  a.run(); b.run()
  expect(treeBytes(a.output)).toEqual(treeBytes(b.output))
  assertPrivateTree(a.output)
  expect(statSync(a.output).mode & 0o777).toBe(0o700)
  for (const root of ['inputs', 'expectations']) {
    const files = treeBytes(join(a.output, root)), lines = files.SHA256SUMS.trim().split('\n')
    expect(lines.length).toBe(Object.keys(files).length - 1)
    for (const line of lines) { const [hash, path] = line.split('  ./'); expect(createHash('sha256').update(files[path]).digest('hex')).toBe(hash) }
  }
})
it('blocked recovery omits RB and Recovery E extracts; target refusal creates nothing', () => {
  const f = serverFixture(api, temp()); f.recovery = 'blocked'
  expect(f.run().expectations.rb).toBeUndefined()
  const refused = serverFixture(api, temp()); refused.options.check = () => { throw new Error('target refused') }
  expect(refused.run).toThrow('target refused'); expect(refused.calls).toEqual([])
})
it('cleanup runs after a STOP and logs its own failure without masking the original', () => {
  const f = serverFixture(api, temp()); f.fault = 'rejection-cleanup'
  const run = f.options.run; f.options.run = (c, args, input) => args.includes('--dry-run=server') ? { status: 1, stderr: 'unavailable' } : run(c, args, input)
  expect(f.run).toThrow('STOP expectations unclassified rejection')
  expect(f.calls.at(-1).log).toBe('cleanup namespace ok170-exp-one: STOP expectations kubectl failed, stderr or empty stdout')
  expect(f.calls.at(-2).object.preconditions.uid).toBe('scratch-one')
  const cleanup = serverFixture(api, temp()); cleanup.fault = 'cleanup'
  expect(cleanup.run).toThrow('STOP expectations kubectl failed, stderr or empty stdout')
})
it('classifier mirrors real-format kubectl conflicts, Warning stripping and exact help text', () => {
  // Exercise the process stderr boundary, not an invented Error object.
  const dir = temp(), stub = join(dir, 'kubectl')
  writeFileSync(stub, '#!/bin/sh\ncat >&2 <<\'DIAGNOSTIC\'\n' + conflictStderr + 'DIAGNOSTIC\nexit 1\n', { mode: 0o700 })
  const r = spawnSync(stub, [], { encoding: 'utf8' })
  expect(r.status).toBe(1)
  expect(server.classifyRejection(r.stderr, {})).toEqual({ classification: 'conflict', paths: ['.spec.template.metadata.annotations.kubectl.kubernetes.io/restartedAt'], managers: ['kubectl-rollout'] })
  expect(server.classifyRejection(multiConflictStderr, {}).managers).toHaveLength(6)
  expect(server.classifyRejection(conflictStderr + 'Please review the fields above--bad help\n', {})).toBeNull()
  expect(server.classifyRejection(conflictStderr.replace('1 conflict', '2 conflicts'), {})).toBeNull()
  expect(server.classifyRejection(conflictStderr.replace('.spec.template.metadata.annotations.kubectl.kubernetes.io/restartedAt', 'invalid path ?'), {})).toBeNull()
  const gates = readFileSync(new URL('./ok170-gates.mjs', import.meta.url), 'utf8')
  const production = readFileSync(new URL('./rehearse-ok170/expectations-server.mjs', import.meta.url), 'utf8')
  const block = gates.slice(gates.indexOf('function fieldPath('), gates.indexOf('\nfunction ', gates.indexOf('function classifyRejection(') + 10))
  expect(production).toContain(block.replace('function classifyRejection(', 'export function classifyRejection('))
})
it('unchanged revisions are excluded and changed revisions remain visible', () => {
  const before = { metadata: { annotations: { 'deployment.kubernetes.io/revision': '7' } }, spec: {} }
  expect(server.admissionDelta(before, structuredClone(before))).toEqual([])
  const after = structuredClone(before); after.metadata.annotations['deployment.kubernetes.io/revision'] = '8'
  expect(server.admissionDelta(before, after)).toEqual([{ path: '/metadata/annotations/deployment.kubernetes.io~1revision', value: '8' }])
})
it('writer refuses symlink output and preserves unrelated parent files on a write failure', () => {
  const dir = temp(); writeFileSync(join(dir, 'keep'), 'sentinel'); symlinkSync(join(dir, 'missing'), join(dir, 'link'))
  expect(() => expectations.writeExpectations(join(dir, 'link/out'), { inputs: {} })).toThrow('symlink output')
  expect(() => expectations.writeExpectations(join(dir, 'out'), { inputs: {} })).toThrow('write failed')
  expect(readFileSync(join(dir, 'keep'), 'utf8')).toBe('sentinel')
})

it('single-manager rejection writes gate arguments rather than the old offline format', () => {
  const f = serverFixture(api, temp()); f.fault = 'single-conflict'
  const result = f.run()
  expect(result.expectations.p0['C1_UPGRADE.rejection.json']).toEqual({ paths: ['.spec.template.metadata.annotations.kubectl.kubernetes.io/restartedAt'], manager: 'kubectl-rollout' })
})

it('both entry points call the exported seed object sequence', () => {
  expect(typeof seed.seedObjectSequence).toBe('function')
  const spy = vi.spyOn(seed, 'seedObjectSequence')
  serverFixture(api, temp()).run()
  expect(spy).toHaveBeenCalledTimes(1)
  for (const fn of [seed.seed, server.serverExpectations]) {
    expect(fn.toString()).toContain('seedObjectSequence')
    expect(fn.toString()).not.toContain('ownershipPlans(')
    expect(fn.toString()).not.toContain('ownershipRound(')
  }
})

it.each(['blocked', 'rendered'])('re-admission coverage (red-team checkpoint-coverage port) has no missing pair: %s', (status) => {
  const plan = expectations.checkpointPlan(status)
  const rows = missingReadmissions(plan, status)
  for (const row of rows) console.log(`${status} state after ${row.state} (start of ${row.next}): missing post-state expectations: ${JSON.stringify(row.missing)}`)
  expect(rows.map((row) => row.missing)).toEqual(rows.map(() => []))
  expect(rows.map((row) => row.state)).toEqual(plan.slice(0, -1).map((step) => step.phase))
  expect(Object.fromEntries(plan.map((step) => [step.phase, step.readmit]))).toEqual(readmitSets[status])
  for (const step of plan) expect(step.readmit.filter((a) => !step.applies.includes(a)).every((a) => step.admits.includes(a))).toBe(true)
  // The rule is not vacuous: the B3 plan shape (no re-admission) leaves the four red-team gaps.
  const b3 = plan.map((step) => ({ ...step, admits: step.admits.filter((a) => !(step.readmit.includes(a) && !step.applies.includes(a))), readmit: [] }))
  const gaps = Object.fromEntries(missingReadmissions(b3, status).filter((row) => row.missing.length).map((row) => [row.state, row.missing]))
  expect(gaps).toEqual({ g1: ['SAME_EPOCH_RESTORE'], 'g3-withdraw': ['WITHDRAW'], 'g3-rollback': ['P0_MANIFEST', 'C0_ROLLBACK'], 'g3-restore': ['WITHDRAW_RESTORE'], ...(status === 'rendered' ? { re: ['WITHDRAW_RESTORE', 'EMERGENCY_P_MANIFEST', 'EMERGENCY_C_MANIFEST'] } : {}) })
})
it('blocked recovery writes post-apply re-admissions up to RE only, and the PU expectation', () => {
  const f = serverFixture(api, temp()); f.recovery = 'blocked'
  const result = f.run()
  const post = Object.entries(result.expectations).flatMap(([phase, files]) => phase.endsWith('.json') ? [] : Object.keys(files as object).filter((k) => k.startsWith('post-apply/') && !k.startsWith('post-apply/deployment/')).map((k) => `${phase}/${k}`)).sort()
  expect(post).toEqual(['g3-restore/post-apply/WITHDRAW_RESTORE.delta.json', 'g3-rollback/post-apply/C0_ROLLBACK.delta.json', 'g3-rollback/post-apply/P0_MANIFEST.delta.json', 'g3-withdraw/post-apply/WITHDRAW.delta.json'])
  for (const name of post) expect(JSON.parse(readFileSync(join(f.output, 'expectations', name), 'utf8'))).toEqual([])
  expect(JSON.parse(readFileSync(join(f.output, 'expectations/pu/WITHDRAW.rejection.json'), 'utf8'))).toEqual({ paths: ['.spec.selector'], manager: 'ok-173-breakglass' })
  expect(readdirSync(join(f.output, 'expectations/re/post-apply'))).toEqual(['deployment'])
})
