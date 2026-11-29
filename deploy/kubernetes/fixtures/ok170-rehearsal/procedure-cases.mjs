import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { fixture, modules } from './guards.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const checkout = resolve(here, '../../../..')
const docPath = 'docs/evidence/ok-170/maintenance-procedure.md'
const reviewed = readFileSync(join(checkout, docPath), 'utf8')
const source = resolve(here, '../../rehearse-ok170/procedure.mjs')
const cliSource = resolve(here, '../../rehearse-ok170-disposable.sh')
const identities = [
  ['Deployment', 'ok-console'], ['Deployment', 'observed-state-producer'],
  ['Service', 'observed-state-producer'], ['ConfigMap', 'observed-state-producer-cluster-observations'], ['Ingress', 'ok-console'],
]
const consoleId = 'Deployment/ok-console'
const producerId = 'Deployment/observed-state-producer'
const serviceId = 'Service/observed-state-producer'
const plan = (...ids) => ids.map((command) => ({ command }))
const marker = 'planted-private-rehearsal-value'

export function procedureFixture(api, dir) {
  const paths = { doc: join(dir, docPath), calls: join(dir, 'calls'), state: join(dir, 'state.json'), bash: join(dir, 'bash-count'), program: join(dir, 'bash-program') }
  const gate = join(dir, 'deploy/kubernetes/ok170-gates.mjs')
  const artifact = (name) => join(dir, `${marker} ${name}.json`)
  mkdirSync(dirname(paths.doc), { recursive: true })
  mkdirSync(dirname(gate), { recursive: true })
  writeFileSync(paths.doc, reviewed)
  const state = {
    objects: identities.map(([kind, name], index) => ({
      apiVersion: 'fixture/v1', kind,
      metadata: {
        name, namespace: 'openkubes-console', uid: 'object-' + index, resourceVersion: '10',
        ...(kind === 'Service' || kind === 'ConfigMap' ? {} : { generation: 1 }),
        managedFields: [{ manager: 'fixture-owner' }],
      },
      spec: { value: marker },
      status: { ready: true },
    })),
    reads: 0,
  }
  const write = (data) => writeFileSync(paths.state, JSON.stringify(data))
  const read = () => JSON.parse(readFileSync(paths.state, 'utf8'))
  const update = (fn) => { const data = read(); fn(data); write(data) }
  write(state)
  const putExecutable = (name, bytes) => writeFileSync(join(dir, name), bytes, { mode: 0o700 })
  putExecutable('bash', `#!/bin/sh
printf '%s\\n' shell >> "${paths.bash}"
tee "${paths.program}" | /bin/bash "$@"
`)
  // The state and argv log belong to the stub. The production process receives
  // them only through the same stdout and environment channels as real kubectl.
  putExecutable('kubectl', `#!/usr/bin/env node
const fs = require('node:fs')
const args = process.argv.slice(2)
const [contextFlag, context, nsFlag, namespace, op, ...flags] = args.filter((arg) => !arg.startsWith('--request-timeout='))
if (contextFlag !== '--context' || context !== 'ok-shared-admin@ok-shared' ||
    !['-n', '--namespace'].includes(nsFlag) || namespace !== 'openkubes-console' ||
    process.env.KUBECTL_KUBERC !== 'false') process.exit(92)
const log = ${JSON.stringify(paths.calls)}
const statePath = ${JSON.stringify(paths.state)}
fs.appendFileSync(log, JSON.stringify({ op, flags, args, env: Object.keys(process.env).sort() }) + '\\n')
const state = JSON.parse(fs.readFileSync(statePath, 'utf8'))
const save = () => fs.writeFileSync(statePath, JSON.stringify(state))
const emit = (value) => console.log(JSON.stringify(value))
if (op === 'version' && flags.includes('--client')) {
  emit({ clientVersion: { gitVersion: 'v1.34.1' } })
} else if (op === 'get' && flags[0] === 'deployment/ok-console') {
  state.reads++
  if (state.reads === state.bumpAt) {
    const obj = state.objects[state.bumpObject ?? 0]
    obj.metadata.resourceVersion = String(Number(obj.metadata.resourceVersion) + 1)
    if (state.bumpStatus) obj.status.ready = false
    if (state.bumpManaged) obj.metadata.managedFields.push({ manager: 'status-writer', operation: 'Apply', subresource: 'status' })
    if (state.bumpGeneration) obj.metadata.generation++
    if (state.bumpUid) obj.metadata.uid = 'duplicate-new-uid'
  }
  save()
  if (state.badReadAt === state.reads) console.log('invalid JSON')
  else emit({ kind: 'List', items: state.objects })
  if (state.readStatus || state.failReadAt === state.reads) process.exitCode = state.readStatus ?? 9
} else if (op === 'get' && ['service', 'Service/observed-state-producer'].includes(flags[0])) {
  emit(state.objects[2])
  if (state.commandStatus) process.exitCode = state.commandStatus
} else if (op === 'apply') {
  if (state.handoverMode) {
    const request = JSON.parse(fs.readFileSync(0, 'utf8'))
    const dry = flags.includes('--dry-run=server')
    const service = state.objects[2]
    // Both requests in the gate's --apply invocation use the snapshot RV.
    if (request.metadata.resourceVersion !== service.metadata.resourceVersion ||
        request.kind !== service.kind || request.apiVersion !== service.apiVersion ||
        request.metadata.name !== service.metadata.name || request.metadata.namespace !== service.metadata.namespace) process.exit(95)
    const entries = service.metadata.managedFields
    if (state.handoverMode === 'release') entries.pop()
    else entries.push({ ...entries[0], manager: 'ok-173-breakglass' })
    service.metadata.resourceVersion = String(Number(service.metadata.resourceVersion) + 1)
    if (!dry) save()
    emit(service)
  } else if (flags.includes('--dry-run=server')) {
    emit(state.objects[2])
    if (state.warning) console.error(${JSON.stringify(marker)})
  } else {
    const artifact = flags[flags.indexOf('-f') + 1]
    if (artifact === '-' && fs.readFileSync(0, 'utf8') !== 'fixture-request-body') process.exit(95)
    const manager = flags.find((flag) => flag.startsWith('--field-manager=')).split('=')[1]
    const index = manager === 'ok-173-breakglass' ? 2 :
      artifact.includes('console') ? 0 : artifact.includes('withdraw') ? 2 : 1
    const obj = state.objects[state.returnWrongObject ? (index + 2) % state.objects.length : index]
    const bump = () => { obj.metadata.resourceVersion = String(Number(obj.metadata.resourceVersion) + 1) }
    if (state.foreignLabel || state.foreignSpec) {
      bump()
      obj.metadata.managedFields.push({ manager: 'foreign-writer', operation: 'Update' })
      if (state.foreignLabel) obj.metadata.labels = { foreign: 'value' }
      if (state.foreignSpec) { obj.spec.value = 'foreign'; obj.metadata.generation++ }
    }
    if (!state.noop) {
      bump()
      if (obj.metadata.generation !== undefined) obj.metadata.generation += state.generationJump ?? 1
      obj.metadata.managedFields = obj.metadata.managedFields.filter((entry) => entry.manager !== manager)
      obj.metadata.managedFields.push({ manager, operation: 'Apply', time: obj.metadata.resourceVersion })
    }
    if (state.returnWrongUid) obj.metadata.uid = 'other-uid'
    save()
    if (state.applyDelay) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, state.applyDelay)
    if (state.applyDelay) fs.writeFileSync(statePath + '.returned', 'apply returned')
    if (flags.includes('-o')) emit(obj)
    else console.log(${JSON.stringify(marker)})
    if (state.warning) console.error(${JSON.stringify(marker)})
    if (state.failAfterApply) process.exitCode = state.failAfterApply
  }
} else {
  process.exitCode = 93
}
`)
  writeFileSync(gate, `import { spawnSync } from 'node:child_process'
const [mode,, context,, ns, ...args] = process.argv.slice(2)
if (mode.startsWith('ownership-') && args.includes('--apply')) {
  const result = spawnSync('kubectl', ['--context', context, '--namespace', ns, '--request-timeout=10s',
    'apply', '--server-side', '--force-conflicts=false', '--field-manager=ok-173-breakglass', '-f', '-', '-o', 'json'], { input: 'fixture-request-body' })
  if (result.status !== 0) process.exit(94)
}
console.log(${JSON.stringify(marker)})
`)
  const outputDir = join(dir, 'evidence')
  mkdirSync(outputDir)
  const options = {
    reviewedCheckout: dir, gateSha256: createHash('sha256').update(readFileSync(gate)).digest('hex'),
    kubeconfig: artifact('kubeconfig'), outputDir, beforeApply: () => {},
  }
  const calls = () => existsSync(paths.calls) ? readFileSync(paths.calls, 'utf8').split('\n').filter(Boolean).map(JSON.parse) : []
  const phase = (id, name) => join(outputDir, 'phase-' + id, name)
  const makeRunner = (opts = {}) => {
    const runner = api.createProcedure({ ...options, ...opts })
    return Object.assign((...args) => withPath(() => runner(...args)), { rebaseline: runner.rebaseline })
  }
  // Keep the stub on the caller's normal PATH for the lifetime of the phase.
  async function withPath(run) {
    const prior = process.env.PATH
    process.env.PATH = dir + ':' + prior
    try { return await run() }
    finally { process.env.PATH = prior }
  }
  const runner = makeRunner()
  const snapshot = (id, snap = artifact(id)) => runner(id, plan('g0-service-snapshot'), { G0_SERVICE_SNAPSHOT: snap })
  return { paths, artifact, runner, makeRunner, snapshot, options, update, calls, phase, read }
}


const evidence = (f, id) => JSON.parse(readFileSync(f.phase(id, 'outputs/continuity.json'), 'utf8'))
const applies = (f) => f.calls().filter(({ op, flags }) => op === 'apply' && !flags.includes('--dry-run=server'))
const snapshots = (f) => f.calls().filter(({ op, flags }) => op === 'get' && flags[0] === 'service')
const withdraw = (f, runner = f.runner, check) =>
  runner('g3', [{ command: 'withdraw', check }], { WITHDRAW: f.artifact('withdraw') })
const producer = (f, runner = f.runner) =>
  runner('g1', plan('initial-producer'), { P1_MANIFEST: f.artifact('producer') })

const assertion = Symbol('guard assertion')
let selectedAssertion
function verify(label, check) {
  try { check() }
  catch (error) {
    if (error.code === 'ERR_ASSERTION') error[assertion] = label
    throw error
  }
}
async function outcome(run) {
  try { await run(); return null }
  catch (error) { return error }
}
const reason = (error, message) => assert.equal(error?.message, message)
const effect = (check) => verify(selectedAssertion, check)

export const procedureCases = []
const add = (id, proof, run, replacement = '', cli = false) =>
  procedureCases.push({ id: 'procedure-' + id, proof, run: (...args) => run(...args), replacement, cli })
const regression = (id, run) => add(id, null, run)

add('wrapper', 'The drifted fence cannot run a snapshot', async (api, dir) => {
  const f = procedureFixture(api, dir)
  // Keep kuberc effective so the selected assertion measures fence admission.
  writeFileSync(f.paths.doc, reviewed.replace('gate() {', 'gate() { # drift'))
  const error = await outcome(() => f.snapshot('p0'))
  effect(() => assert.equal(snapshots(f).length, 0))
  reason(error, 'STOP procedure wrapper-drift')
})

add('output-link', 'A symlink ancestor cannot redirect private phase evidence', async (api, dir) => {
  const f = procedureFixture(api, dir)
  const link = join(dir, 'parent-link')
  symlinkSync(f.options.outputDir, link)
  const runner = f.makeRunner({ outputDir: link })
  const error = await outcome(() => runner('p0', plan('g0-service-snapshot'), { G0_SERVICE_SNAPSHOT: f.artifact('snapshot') }))
  effect(() => assert.equal(existsSync(f.phase('p0', '')), false))
  reason(error, 'STOP p0 symlink output')
  symlinkSync(join(dir, 'absent'), f.phase('p0', ''))
  reason(await outcome(() => f.snapshot('p0')), 'STOP p0 symlink output')
})

add('output-exists', 'A pre-existing device cannot receive a private snapshot', async (api, dir) => {
  const f = procedureFixture(api, dir)
  const error = await outcome(() => f.snapshot('p0', '/dev/null'))
  effect(() => assert.equal(snapshots(f).length, 0))
  reason(error, 'STOP p0 output exists')
  mkdirSync(f.phase('p0', ''))
  reason(await outcome(() => f.snapshot('p0')), 'STOP p0 output exists')
})

add('output-exclusive', 'An existing commands.txt keeps its original bytes', async (api, dir) => {
  const f = procedureFixture(api, dir)
  const path = f.phase('p0', 'commands.txt')
  const check = () => writeFileSync(path, 'prior contents')
  const error = await outcome(() => f.runner('p0', [{ command: 'g0-service-snapshot', check }], { G0_SERVICE_SNAPSHOT: f.artifact('snapshot') }))
  effect(() => assert.equal(readFileSync(path, 'utf8'), 'prior contents'))
  reason(error, 'STOP p0 write failed')
}, "  const fd = openSync(path, 'w', 0o600)")

add('command-evidence', 'A supplied value or path produces no commands.txt', async (api, dir) => {
  for (const value of [marker, join(dir, 'private.json'), 'P1_MANIFEST=PRIVATE_VALUE']) {
    const error = await outcome(() => api.writeCommands(dir, [['P1_MANIFEST', value]], new Set(['P1_MANIFEST'])))
    effect(() => assert.equal(existsSync(join(dir, 'commands.txt')), false))
    reason(error, 'invalid commands.txt entry')
  }
})

add('steps', 'An empty plan cannot create phase evidence', async (api, dir) => {
  const f = procedureFixture(api, dir)
  const error = await outcome(() => f.runner('p0', []))
  effect(() => assert.equal(existsSync(f.phase('p0', '')), false))
  reason(error, 'STOP p0 steps required')
})

add('command', 'A coerced command identifier cannot execute its reviewed equivalent', async (api, dir) => {
  const f = procedureFixture(api, dir)
  const error = await outcome(() => f.runner('p0', plan({ toString: () => 'g0-service-snapshot' }), {
    G0_SERVICE_SNAPSHOT: f.artifact('snapshot'),
  }))
  effect(() => assert.equal(snapshots(f).length, 0))
  reason(error, 'STOP p0 unreviewed command')
  reason(await outcome(() => f.runner('p0', plan('unknown'))), 'STOP p0 unreviewed command')
  assert.equal(existsSync(f.phase('p0', '')), false)
})

add('env-missing', 'An empty apply variable cannot reach kubectl', async (api, dir) => {
  const f = procedureFixture(api, dir)
  for (const env of [{ P1_MANIFEST: '' }, {}, { P1_MANIFEST: null }]) {
    const error = await outcome(() => f.runner('g1', plan('initial-producer'), env))
    effect(() => assert.equal(applies(f).length, 0))
    reason(error, 'STOP g1 missing procedure environment')
  }
})

add('env-extra', 'An extra environment name cannot enter the shell or run kubectl', async (api, dir) => {
  const f = procedureFixture(api, dir)
  for (const name of ['OK170_RETURNED_VERSIONS', 'OTHER_ENV', 'PATH']) {
    const error = await outcome(() => f.runner('p0', plan('g0-service-snapshot'), {
      G0_SERVICE_SNAPSHOT: f.artifact('snapshot'), [name]: name === 'PATH' ? dir + ':' + process.env.PATH : marker,
    }))
    effect(() => assert.equal(snapshots(f).length, 0))
    reason(error, 'STOP p0 extra procedure environment')
    assert.equal(existsSync(f.paths.bash), false)
  }
})

add('version-identity', 'A foreign namespace cannot open a step', async (api, dir) => {
  const f = procedureFixture(api, dir)
  f.update(({ objects }) => { objects[0].metadata.namespace = 'foreign' })
  const error = await outcome(() => f.snapshot('p0'))
  effect(() => assert.equal(snapshots(f).length, 0))
  reason(error, 'STOP p0 invalid continuity response')
  f.update(({ objects }) => { objects[0].metadata.namespace = 'openkubes-console'; objects.push(objects[0]) })
  reason(await outcome(() => f.snapshot('p1')), 'STOP p1 invalid continuity response')
})

add('version-metadata', 'Invalid version metadata cannot open a step', async (api, dir) => {
  const f = procedureFixture(api, dir)
  const invalid = [
    { resourceVersion: null }, { resourceVersion: '' }, { resourceVersion: 10 },
    { uid: '' }, { generation: undefined }, { generation: -1 }, { generation: '1' },
  ]
  for (const [i, overlay] of invalid.entries()) {
    f.update((s) => Object.assign(s.objects[0].metadata, { generation: 1, resourceVersion: '10', uid: 'object-0' }, overlay))
    const error = await outcome(() => f.snapshot('p' + i))
    effect(() => assert.equal(snapshots(f).length, 0))
    reason(error, 'STOP p' + i + ' invalid continuity response')
  }
}, { back: 2 })

async function previousMovement(api, dir, samePhase) {
  const f = procedureFixture(api, dir)
  f.update((s) => Object.assign(s, { bumpAt: 4, bumpObject: 2, bumpStatus: true, bumpManaged: true }))
  let error
  if (samePhase) {
    error = await outcome(() => f.runner('g3', plan('withdraw', 'g0-service-snapshot'), {
      WITHDRAW: f.artifact('withdraw'), G0_SERVICE_SNAPSHOT: f.artifact('snapshot'),
    }))
  } else {
    await withdraw(f)
    error = await outcome(() => f.snapshot('next'))
  }
  effect(() => assert.equal(snapshots(f).length, 0))
  reason(error, 'STOP ' + (samePhase ? 'g3' : 'next') + ' continuity movement ' + serviceId)
}

add('open-baseline', 'The next step never runs after a status write to the prior apply object', (api, dir) => previousMovement(api, dir, true))
regression('phase-boundary-status', (api, dir) => previousMovement(api, dir, false))

add('movement', 'Status on an unrelated object cannot reach the step check', async (api, dir) => {
  const f = procedureFixture(api, dir)
  f.update((s) => Object.assign(s, { bumpAt: 2, bumpStatus: true, bumpManaged: true }))
  let checked = false
  const error = await outcome(() => withdraw(f, f.runner, () => { checked = true }))
  effect(() => assert.equal(checked, false))
  reason(error, 'STOP g3 continuity movement ' + consoleId)
})

add('foreign-owner', 'Foreign writes prevent the convergence check even if the apply succeeds', async (api, dir) => {
  for (const fault of ['foreignLabel', 'foreignSpec']) {
    const sub = join(dir, fault)
    mkdirSync(sub)
    const f = procedureFixture(api, sub)
    const spec = fault === 'foreignSpec'
    f.update((s) => Object.assign(s, { [fault]: true, noop: spec }))
    let checked = false
    const check = () => { checked = true }
    const error = await outcome(() => spec
      ? f.runner('g1', [{ command: 'initial-producer', check }], { P1_MANIFEST: f.artifact('producer') })
      : withdraw(f, f.runner, check))
    effect(() => assert.equal(checked, false))
    assert.equal(applies(f).length, 1)
    reason(error, spec ? 'STOP g1 foreign apply movement ' + producerId : 'STOP g3 foreign apply movement ' + serviceId)
    const { before, returned, after } = evidence(f, spec ? 'g1' : 'g3')[0]
    const object = spec ? producerId : serviceId
    assert.equal(before[object].resourceVersion, '10')
    assert.equal(returned[object].resourceVersion, spec ? '11' : '12')
    assert.deepEqual(after[object], returned[object])
  }
})

add('attribution', 'A resourceVersion-only write stops before a later command can run', async (api, dir) => {
  const f = procedureFixture(api, dir)
  f.update((s) => Object.assign(s, { bumpAt: 3, bumpObject: 2 }))
  const error = await outcome(() => f.runner('g3', plan('withdraw', 'g0-service-snapshot'), {
    WITHDRAW: f.artifact('withdraw'), G0_SERVICE_SNAPSHOT: f.artifact('snapshot'),
  }))
  effect(() => assert.equal(snapshots(f).length, 0))
  reason(error, 'STOP g3 unattributed apply movement ' + serviceId)
}, { back: 3 })

add('same-version', 'An unchanged checkpoint lets the next read-only command run', async (api, dir) => {
  const f = procedureFixture(api, dir)
  await outcome(() => f.snapshot('p0'))
  await outcome(() => f.snapshot('p1'))
  effect(() => assert.equal(snapshots(f).length, 2))
})

add('status-writer', 'An Apply manager on the status subresource is attributed inside the step', async (api, dir) => {
  const f = procedureFixture(api, dir)
  f.update((s) => Object.assign(s, { noop: true, bumpAt: 2, bumpObject: 1, bumpStatus: true, bumpManaged: true }))
  let checked = false
  const error = await outcome(() => f.runner('g1', [{ command: 'initial-producer', check: () => { checked = true } }], {
    P1_MANIFEST: f.artifact('producer'),
  }))
  effect(() => assert.equal(checked, true))
  assert.equal(error, null)
  assert.equal(evidence(f, 'g1')[0].duringApply[producerId].resourceVersion, '11')
}, '  return entry')

add('controller-writer', 'A foreign status Update does not inherit the controller revision exception', async (api, dir) => {
  const f = procedureFixture(api, dir)
  const check = () => f.update(({ objects }) => {
    const producer = objects[1]
    producer.metadata.resourceVersion = '12'
    producer.metadata.annotations = { 'deployment.kubernetes.io/revision': '2' }
    producer.metadata.managedFields.push({
      manager: 'foreign-writer', operation: 'Update', subresource: 'status',
      fieldsV1: { 'f:metadata': { 'f:annotations': { 'f:deployment.kubernetes.io/revision': {} } } },
    })
  })
  const error = await outcome(() => f.runner('g1', [
    { command: 'initial-producer', check }, { command: 'initial-console' },
  ], { P1_MANIFEST: f.artifact('producer'), C1_UPGRADE: f.artifact('console') }))
  effect(() => assert.equal(applies(f).length, 1))
  reason(error, 'STOP g1 foreign apply movement ' + producerId)
}, { back: 2, text: "  return kind === 'Deployment' && entry.subresource === 'status' && entry.operation === 'Update' && Object.hasOwn(entry.fieldsV1?.['f:metadata']?.['f:annotations'] ?? {}, 'f:' + revisionKey)" })

regression('unscheduled-configmap', async (api, dir) => {
  const f = procedureFixture(api, dir)
  f.update((s) => Object.assign(s, { bumpAt: 2, bumpObject: 3, bumpStatus: true, bumpManaged: true }))
  const error = await outcome(() => f.runner('g1', plan('initial-console'), { C1_UPGRADE: f.artifact('console') }))
  reason(error, 'STOP g1 continuity movement ConfigMap/observed-state-producer-cluster-observations')
})

regression('closing-foreign-value', async (api, dir) => {
  const f = procedureFixture(api, dir)
  const error = await outcome(() => withdraw(f, f.runner, () => f.update(({ objects }) => {
    objects[2].metadata.resourceVersion = '12'
    objects[2].metadata.labels = { foreign: 'value' }
    objects[2].status.ready = false
  })))
  reason(error, 'STOP g3 unattributed apply movement ' + serviceId)
})

regression('kubectl-stderr', async (api, dir) => {
  const f = procedureFixture(api, dir)
  f.update((s) => { s.warning = true })
  await f.runner('p0', plan('g0-undo-dry-run'), {
    HANDOVER_UNDO_ARTIFACT: f.artifact('undo'), UNDO_DRY_RUN: f.artifact('dry-run'),
  })
  assert.deepEqual(f.calls().find(({ op }) => op === 'apply').args, [
    '--context', 'ok-shared-admin@ok-shared', '-n', 'openkubes-console', 'apply',
    '--server-side', '--dry-run=server', '--field-manager=ok-173-breakglass',
    '-f', f.artifact('undo'), '--show-managed-fields', '-o', 'json',
  ])
  await withdraw(f)
  const ledger = readFileSync(f.phase('g3', 'exit-codes.json'), 'utf8')
  assert.deepEqual(JSON.parse(ledger), [{ command: 'withdraw', status: 0 }])
  assert.ok(!ledger.includes(marker))
})

add('read-status', 'A valid body from a failed read cannot open a step', async (api, dir) => {
  const f = procedureFixture(api, dir)
  f.update((s) => { s.failReadAt = 1 })
  const error = await outcome(() => f.snapshot('p0'))
  effect(() => assert.equal(snapshots(f).length, 0))
  reason(error, 'STOP p0 continuity read failed')
})

add('read-format', 'Malformed read output gets the continuity-format diagnostic', async (api, dir) => {
  const f = procedureFixture(api, dir)
  f.update((s) => { s.badReadAt = 1 })
  const error = await outcome(() => f.snapshot('p0'))
  assert.equal(snapshots(f).length, 0)
  effect(() => reason(error, 'STOP p0 invalid continuity response'))
}, '  found = versions(JSON.parse(stdout))')

add('read-complete', 'A partial list cannot open a step', async (api, dir) => {
  const f = procedureFixture(api, dir)
  f.update((s) => { s.objects.pop() })
  const error = await outcome(() => f.snapshot('p0'))
  effect(() => assert.equal(snapshots(f).length, 0))
  reason(error, 'STOP p0 incomplete continuity response')
})

regression('post-apply-read-failure', async (api, dir) => {
  const f = procedureFixture(api, dir)
  f.update((s) => { s.failReadAt = 2 })
  let checked = false
  const error = await outcome(() => withdraw(f, f.runner, () => { checked = true }))
  assert.equal(checked, false)
  reason(error, 'STOP g3 continuity read failed')
  assert.equal(evidence(f, 'g3')[0].after[serviceId].resourceVersion, '11')
  assert.equal(f.read().reads, 4)
})

regression('apply-identity', async (api, dir) => {
  const f = procedureFixture(api, dir)
  f.update((s) => { s.returnWrongUid = true })
  reason(await outcome(() => producer(f)), 'STOP g1 continuity movement ' + producerId)
})

add('apply-generation', 'An apply generation jump stops before the convergence check', async (api, dir) => {
  const f = procedureFixture(api, dir)
  f.update((s) => { s.generationJump = 2 })
  let checked = false
  const error = await outcome(() => f.runner('g1', [{ command: 'initial-producer', check: () => { checked = true } }], {
    P1_MANIFEST: f.artifact('producer'),
  }))
  effect(() => assert.equal(checked, false))
  reason(error, 'STOP g1 unexplained apply generation ' + producerId)
})

add('abort-read', 'A failed apply gets exactly one additional read and recovery can start from it', async (api, dir) => {
  const f = procedureFixture(api, dir)
  f.update((s) => { s.failAfterApply = 17 })
  const error = await outcome(() => producer(f))
  effect(() => assert.equal(f.read().reads, 4))
  reason(error, 'STOP g1 command failed initial-producer')
  assert.deepEqual(evidence(f, 'g1').at(-1), error.abortBaseline)
  assert.equal(error.abortBaseline.versions[producerId].resourceVersion, '11')
  f.update((s) => { s.failAfterApply = 0 })
  await f.runner('recovery', plan('emergency-producer'), { EMERGENCY_P_MANIFEST: f.artifact('producer') })
  assert.equal(applies(f).length, 2)
}, '        if (false) {')

add('abort-record', 'The STOP carries the fresh abort baseline and its reason', async (api, dir) => {
  const f = procedureFixture(api, dir)
  f.update((s) => { s.failAfterApply = 17 })
  const error = await outcome(() => producer(f))
  reason(error, 'STOP g1 command failed initial-producer')
  effect(() => assert.equal(error.abortBaseline?.reason, 'STOP g1 command failed initial-producer'))
  assert.equal(error.abortBaseline.rebaseline, true)
}, '          failure.abortBaseline = undefined')

add('phase-id', 'An invalid phase identifier cannot produce a snapshot', async (api, dir) => {
  const f = procedureFixture(api, dir)
  const error = await outcome(() => f.snapshot('P0'))
  effect(() => assert.equal(snapshots(f).length, 0))
  reason(error, 'STOP procedure invalid phase id')
})

add('phase-active', 'An active phase keeps the second request from opening a shell', async (api, dir) => {
  const f = procedureFixture(api, dir)
  let resume
  const ready = new Promise((accept) => { resume = accept })
  const first = f.runner('p0', [{ command: 'g0-service-snapshot', check: () => ready }], {
    G0_SERVICE_SNAPSHOT: f.artifact('first'),
  })
  const second = await outcome(() => f.snapshot('concurrent'))
  resume()
  await first
  effect(() => assert.equal(existsSync(f.phase('concurrent', '')), false))
  reason(second, 'STOP procedure phase active')
})

add('phase-reuse', 'A claimed phase cannot run again after its output directory is removed', async (api, dir) => {
  const f = procedureFixture(api, dir)
  await f.snapshot('p0')
  rmSync(f.phase('p0', ''), { recursive: true })
  const error = await outcome(() => f.snapshot('p0', f.artifact('new-snapshot')))
  effect(() => assert.equal(snapshots(f).length, 1))
  reason(error, 'STOP p0 phase id reused')
})

add('ph2', 'PH2 cannot execute until an actual undo has run', async (api, dir) => {
  const f = procedureFixture(api, dir)
  await f.snapshot('p0')
  await f.snapshot('pu')
  const error = await outcome(() => f.snapshot('ph2'))
  effect(() => assert.equal(snapshots(f).length, 2))
  reason(error, 'STOP ph2 fresh post-pu baseline required')
})

add('kubeconfig', 'No runner is constructed without an absolute single kubeconfig', (api, dir) => {
  const f = procedureFixture(api, dir)
  effect(() => assert.throws(() => api.createProcedure({ ...f.options, kubeconfig: undefined }), /absolute single kubeconfig path required/))
})

add('target', 'Missing target attestation leaves the apply unexecuted', async (api, dir) => {
  const f = procedureFixture(api, dir)
  const error = await outcome(() => producer(f, f.makeRunner({ beforeApply: undefined })))
  effect(() => assert.equal(applies(f).length, 0))
  reason(error, 'STOP g1 target check required')
})

add('target-after-change', 'A failed target recheck prevents the second apply', async (api, dir) => {
  const f = procedureFixture(api, dir)
  const beforeApply = () => { throw new Error(marker) }
  const refused = await outcome(() => producer(f, f.makeRunner({ beforeApply })))
  effect(() => assert.equal(applies(f).length, 0))
  reason(refused, 'STOP target phase recheck failed')
  assert.equal(refused.code, undefined)

  let rechecks = 0
  const runner = f.makeRunner({ beforeApply: () => { if (++rechecks === 2) beforeApply() } })
  const error = await outcome(() => runner('apply', plan('initial-producer', 'initial-console'), {
    P1_MANIFEST: f.artifact('producer'), C1_UPGRADE: f.artifact('console'),
  }))
  effect(() => assert.equal(applies(f).length, 1))
  reason(error, 'STOP apply target recheck failed')
  assert.equal(error.code, 'OK170_PHASE_STOP')
})

add('target-stop-code', 'A target refusal after a change carries the phase STOP exit class', async (api, dir) => {
  const f = procedureFixture(api, dir)
  let rechecks = 0
  const runner = f.makeRunner({ beforeApply: () => { if (++rechecks === 2) throw new Error(marker) } })
  const error = await outcome(() => runner('apply', plan('initial-producer', 'initial-console'), {
    P1_MANIFEST: f.artifact('producer'), C1_UPGRADE: f.artifact('console'),
  }))
  assert.equal(applies(f).length, 1)
  effect(() => assert.equal(error?.code, 'OK170_PHASE_STOP'))
  reason(error, 'STOP apply target recheck failed')
})

add('private-path', 'A new relative snapshot path stays unwritten', async (api, dir) => {
  const f = procedureFixture(api, dir)
  const target = join(dir, 'x.json')
  const error = await outcome(() => f.snapshot('p0', relative(process.cwd(), target)))
  effect(() => assert.equal(existsSync(target), false))
  reason(error, 'STOP p0 private output must be absolute')
})

add('private-evidence', 'Raw snapshot bytes stay outside evidence', async (api, dir) => {
  const f = procedureFixture(api, dir)
  const raw = join(f.options.outputDir, 'raw-snapshot.json')
  const error = await outcome(() => f.snapshot('p0', raw))
  effect(() => assert.equal(existsSync(raw), false))
  reason(error, 'STOP p0 private output inside evidence')
})

add('command-status', 'A nonzero apply blocks the next command and retains the actual exit status', async (api, dir) => {
  const f = procedureFixture(api, dir)
  f.update((s) => { s.failAfterApply = 17 })
  const error = await outcome(() => f.runner('g3', plan('withdraw', 'g0-service-snapshot'), {
    WITHDRAW: f.artifact('withdraw'), G0_SERVICE_SNAPSHOT: f.artifact('snapshot'),
  }))
  effect(() => assert.equal(snapshots(f).length, 0))
  reason(error, 'STOP g3 command failed withdraw')
  assert.deepEqual(JSON.parse(readFileSync(f.phase('g3', 'exit-codes.json'), 'utf8')), [{ command: 'withdraw', status: 17 }])
})

add('step-check', 'A failed convergence check blocks the next apply', async (api, dir) => {
  const f = procedureFixture(api, dir)
  const error = await outcome(() => f.runner('g3', [
    { command: 'withdraw', check: () => { throw new Error(marker) } }, { command: 'restore' },
  ], { WITHDRAW: f.artifact('withdraw'), WITHDRAW_RESTORE: f.artifact('withdraw-restore') }))
  effect(() => assert.equal(applies(f).length, 1))
  reason(error, 'STOP g3 step check failed withdraw')
})

async function offsetClock(run) {
  const now = performance.now.bind(performance)
  let offset = 0
  Object.defineProperty(performance, 'now', { configurable: true, value: () => now() + offset })
  try { await run((ms) => { offset = ms }) }
  finally { delete performance.now }
}

add('time-bound', 'An overdue apply returns and is closed before STOP prevents the next command', async (api, dir) => {
  const f = procedureFixture(api, dir)
  f.update((s) => { s.applyDelay = 1_500 })
  await offsetClock(async (advance) => {
    const runner = f.makeRunner({ beforeApply: () => advance(28_750) })
    const error = await outcome(() => runner('g3', plan('withdraw', 'g0-service-snapshot'), {
      WITHDRAW: f.artifact('withdraw'), G0_SERVICE_SNAPSHOT: f.artifact('snapshot'),
    }))
    assert.equal(applies(f).length, 1)
    effect(() => assert.equal(snapshots(f).length, 0))
    assert.equal(readFileSync(f.paths.state + '.returned', 'utf8'), 'apply returned')
    reason(error, 'STOP g3 time bound exceeded')
    assert.equal(evidence(f, 'g3')[0].after[serviceId].resourceVersion, '11')
    assert.equal(error.abortBaseline.rebaseline, true)
  })
})

add('start-bound', 'An expired handover phase cannot start a command under a different ID', async (api, dir) => {
  const f = procedureFixture(api, dir)
  await offsetClock(async (advance) => {
    const runner = f.makeRunner({ beforeApply: () => { advance(600_001) } })
    const error = await outcome(() => runner('custom', plan('release'), {
      PRE_H_SNAPSHOT: f.artifact('snap'), RELEASE_SELECTED: f.artifact('selected'), HANDOVER_ARTIFACT: f.artifact('handover'),
    }, { kind: 'handover' }))
    effect(() => assert.equal(applies(f).length, 0))
    reason(error, 'STOP custom time bound exceeded before command')
    assert.equal(JSON.parse(readFileSync(f.phase('custom', 'timings.json'), 'utf8')).boundSeconds, 600)
  })
})

add('phase-kind', 'A handover check-only plan has a ten-minute bound under a custom ID', async (api, dir) => {
  const f = procedureFixture(api, dir)
  await offsetClock(async (advance) => {
    const error = await outcome(() => f.runner('custom', [
      { command: 'g0-service-snapshot', check: () => advance(600_001) },
      { command: 'pre-h-inventory' },
    ], { G0_SERVICE_SNAPSHOT: f.artifact('snapshot'), PRE_H_ALLOWLIST: f.artifact('allowlist') }, { kind: 'handover' }))
    const exits = JSON.parse(readFileSync(f.phase('custom', 'exit-codes.json'), 'utf8'))
    effect(() => assert.equal(exits.length, 1))
    reason(error, 'STOP custom time bound exceeded')
  })
}, '    const timings = { boundSeconds: null, steps: [] }')

add('check-timeout', 'A check that never settles is cancelled at its convergence bound', async (api, dir) => {
  const f = procedureFixture(api, dir)
  const now = performance.now.bind(performance)
  // Start with enough budget for the shell, then shorten the clock only once
  // the apply has begun so the check timer has a short remaining allowance.
  Object.defineProperty(performance, 'now', { configurable: true, value: () => now() + (applies(f).length ? 29_200 : 0) })
  let release, cancelled = false, started = false, watchdog
  try {
    const work = outcome(() => withdraw(f, f.runner, (_stdout, signal) => new Promise((resume) => {
      started = true
      release = resume
      signal.addEventListener('abort', () => { cancelled = true }, { once: true })
    })))
    const error = await Promise.race([work, new Promise((resume) => { watchdog = setTimeout(resume, 1_600) })])
    try { effect(() => assert.equal(cancelled, true)) }
    finally { release?.(); await work }
    assert.equal(started, true)
    reason(error, 'STOP g3 phase check timed out')
    assert.equal(evidence(f, 'g3')[0].after[serviceId].resourceVersion, '11')
  } finally {
    clearTimeout(watchdog)
    delete performance.now
  }
})

add('rebaseline', 'Rebaseline before a reviewed wrapper is available gives the explicit refusal', async (api, dir) => {
  const f = procedureFixture(api, dir)
  const error = await outcome(() => f.runner.rebaseline('invalid'))
  effect(() => reason(error, 'STOP procedure rebaseline unavailable'))
  await f.snapshot('p0')
  const record = await f.runner.rebaseline('abort handoff')
  assert.equal(record.reason, 'abort handoff')
  assert.equal(record.rebaseline, true)
  assert.equal(f.read().reads, 3)
})

export async function positiveProcedure(api, dir) {
  const f = procedureFixture(api, dir)
  const targetChecks = []
  const runner = f.makeRunner({ beforeApply: () => targetChecks.push(f.calls().length) })
  const bumpOnApply = (value) => {
    assert.equal(value, marker + '\n')
    f.update((s) => {
      s.objects[1].metadata.resourceVersion = '12'
      const producer = s.objects[1]
      producer.status.updatedReplicas = 1
      producer.metadata.annotations = { 'deployment.kubernetes.io/revision': '2' }
      producer.metadata.managedFields.push({
        manager: 'kube-controller-manager', operation: 'Update', subresource: 'status', time: '2026-11-28T00:00:00Z',
        fieldsV1: { 'f:status': {}, 'f:metadata': { 'f:annotations': { '.': {}, 'f:deployment.kubernetes.io/revision': {} } } },
      })
    })
  }
  const rows = await runner('g1', [
    { command: 'initial-producer', check: bumpOnApply }, { command: 'initial-console' },
  ], { P1_MANIFEST: f.artifact('producer'), C1_UPGRADE: f.artifact('console') })
  assert.equal(rows[0].before[producerId].resourceVersion, '10')
  assert.deepEqual(rows[0].returned[producerId], { generation: 2, resourceVersion: '11' })
  assert.equal(rows[0].attributed[producerId].resourceVersion, '12')
  assert.equal(rows[1].before[producerId].resourceVersion, '12')
  assert.equal(rows[1].returned[consoleId].resourceVersion, '11')
  assert.equal(rows[1].before[serviceId].generation, null)
  assert.equal(Object.keys(rows[0].after).length, 5)
  assert.deepEqual(targetChecks, [0, 4])
  assert.equal(readFileSync(f.paths.bash, 'utf8'), 'shell\n')
  const program = readFileSync(f.paths.program, 'utf8')
  assert.ok(program.includes('export ARTIFACT="$C1_UPGRADE"'))
  assert.ok(program.includes('k apply --server-side --field-manager=ok-172-live -f "$P1_MANIFEST"'))
  assert.ok(program.includes('k apply --server-side --field-manager="$PROCEDURE_MANAGER" -f "$ARTIFACT"'))
  assert.ok(!program.includes(dir) && !program.includes(marker))
  const ledger = f.calls()
  const snapshots = ledger.filter(({ op }) => op === 'get')
  assert.equal(snapshots.length, 6)
  for (const { flags } of snapshots) {
    assert.deepEqual(flags, [...identities.map(([kind, name]) => kind.toLowerCase() + '/' + name), '--show-managed-fields', '-o', 'json'])
  }
  const applies = ledger.filter(({ op }) => op === 'apply')
  assert.deepEqual(applies.map(({ flags }) => flags), ['producer', 'console'].map((name) => [
    '--server-side', '--field-manager=ok-172-live', '-f', f.artifact(name),
  ]))
  assert.equal(readFileSync(f.phase('g1', 'commands.txt'), 'utf8'), 'P1_MANIFEST\nC1_UPGRADE\n')
  for (const name of ['commands.txt', 'exit-codes.json', 'timings.json', 'outputs/continuity.json']) {
    assert.equal(statSync(f.phase('g1', name)).mode & 0o777, 0o600)
    const bytes = readFileSync(f.phase('g1', name), 'utf8')
    assert.ok(!bytes.includes(marker) && !bytes.includes(dir))
  }
  assert.equal(statSync(f.phase('g1', '')).mode & 0o777, 0o700)
  const timings = JSON.parse(readFileSync(f.phase('g1', 'timings.json'), 'utf8'))
  assert.deepEqual(timings.steps.map(({ boundSeconds, line }) => [boundSeconds, line]), [[180, 256], [300, 256]])
  assert.ok(timings.steps.every(({ elapsedMs }) => elapsedMs > 0))
}

export async function repeatHandover(api, dir) {
  const f = procedureFixture(api, dir)
  const release = (n) => f.runner('ph' + n, plan('pre-h-snapshot', 'release'), {
    PRE_H_SNAPSHOT: f.artifact('pre-h-' + n), RELEASE_SELECTED: f.artifact('selected'), HANDOVER_ARTIFACT: f.artifact('handover'),
  })
  await f.snapshot('p0')
  const ph1 = await release(1)
  const pu = await f.runner('pu', plan('undo-snapshot', 'adopt'), {
    UNDO_SNAPSHOT: f.artifact('undo'), UNDO_SELECTED: f.artifact('undo-selected'), HANDOVER_UNDO_ARTIFACT: f.artifact('undo-artifact'),
  })
  const ph2 = await release(2)
  assert.equal(ph1[0].before[serviceId].resourceVersion, '10')
  assert.equal(ph1[1].returned[serviceId].resourceVersion, '11')
  assert.equal(pu[1].after[serviceId].resourceVersion, '12')
  assert.equal(ph2[0].before[serviceId].resourceVersion, '12')
  assert.equal(ph2[1].returned[serviceId].resourceVersion, '13')
  assert.equal(statSync(f.artifact('pre-h-2')).mode & 0o777, 0o600)
}


regression('all-apply-argv', async (api, dir) => {
  const f = procedureFixture(api, dir)
  // The argument expectations are transcribed from the procedure rows and the
  // hash-bound gate's request, independent of COMMANDS and shellCommand().
  const artifacts = {
    'initial-producer': 'P1_MANIFEST',
    'initial-console': 'C1_UPGRADE',
    'same-epoch-control': 'SAME_EPOCH_CONTROL',
    'same-epoch-restore': 'SAME_EPOCH_RESTORE',
    withdraw: 'WITHDRAW',
    'rollback-producer': 'P0_MANIFEST',
    'rollback-console': 'C0_ROLLBACK',
    'forward-producer': 'P1_MANIFEST',
    'forward-console': 'C1_FORWARD',
    restore: 'WITHDRAW_RESTORE',
    'emergency-producer': 'EMERGENCY_P_MANIFEST',
    'emergency-console': 'EMERGENCY_C_MANIFEST',
  }
  for (const [id, variable] of Object.entries(artifacts)) {
    const name = id.startsWith('same-epoch') ? id + '-console' : id === 'restore' ? 'withdraw-restore' : id
    const artifact = f.artifact(name)
    await f.runner(id, plan(id), { [variable]: artifact })
    assert.deepEqual(applies(f).at(-1).args, [
      '--context', 'ok-shared-admin@ok-shared', '-n', 'openkubes-console', 'apply',
      '--server-side', '--field-manager=ok-172-live', '-f', artifact,
    ])
  }
  const gate = join(dir, 'deploy/kubernetes/ok170-gates.mjs')
  writeFileSync(gate, readFileSync(join(checkout, 'deploy/kubernetes/ok170-gates.mjs')))
  const runner = f.makeRunner({ gateSha256: createHash('sha256').update(readFileSync(gate)).digest('hex') })
  f.update((state) => {
    const entry = {
      manager: 'ok-172-live', operation: 'Apply', apiVersion: 'v1', fieldsType: 'FieldsV1',
      fieldsV1: { 'f:spec': { 'f:value': {} } },
    }
    state.objects[2].apiVersion = 'v1'
    state.objects[2].metadata.managedFields = [entry, { ...entry, manager: 'ok-173-breakglass' }]
  })
  for (const id of ['release', 'adopt']) {
    const snapshot = f.artifact(id + '-snapshot')
    const selected = f.artifact(id + '-selected')
    const artifact = f.artifact(id + '-artifact')
    const env = id === 'release'
      ? { PRE_H_SNAPSHOT: snapshot, RELEASE_SELECTED: selected, HANDOVER_ARTIFACT: artifact }
      : { UNDO_SNAPSHOT: snapshot, UNDO_SELECTED: selected, HANDOVER_UNDO_ARTIFACT: artifact }
    f.update((state) => { state.handoverMode = id })
    const service = f.read().objects[2]
    writeFileSync(snapshot, JSON.stringify(service))
    writeFileSync(selected, JSON.stringify({
      [serviceId]: { manager: id === 'release' ? 'ok-172-live' : 'ok-173-breakglass', paths: [['f:spec', 'f:value']] },
    }))
    writeFileSync(artifact, JSON.stringify({
      apiVersion: 'v1', kind: service.kind, metadata: { name: service.metadata.name, namespace: service.metadata.namespace },
    }))
    await runner(id, plan(id), env)
    const calls = f.calls().filter(({ op }) => op === 'apply').slice(-2)
    const normal = ['HOME', 'PATH', 'PWD', 'SHLVL', '_', 'KUBECONFIG', 'KUBECTL_KUBERC', 'REVIEWED_CHECKOUT', 'GATE_SHA256', ...Object.keys(env)]
    for (const [i, { args, env: observedEnv }] of calls.entries()) {
      assert.deepEqual(args, [
        '--context', 'ok-shared-admin@ok-shared', '--namespace', 'openkubes-console', '--request-timeout=10s',
        'apply', '--server-side', '--force-conflicts=false', '--field-manager=ok-173-breakglass',
        ...(i === 0 ? ['--dry-run=server'] : []), '--show-managed-fields', '-f', '-', '-o', 'json',
      ])
      assert.deepEqual(observedEnv.filter((name) => !normal.includes(name)), [])
    }
  }
})

regression('unbounded-check', async (api, dir) => {
  const f = procedureFixture(api, dir)
  await offsetClock(async (advance) => {
    const rows = await f.runner('p0', [{ command: 'g0-service-snapshot', check: () => { advance(61_000) } }], {
      G0_SERVICE_SNAPSHOT: f.artifact('snapshot'),
    })
    assert.equal(rows[0].after[serviceId].resourceVersion, '10')
  })
})

async function cliCase(api, dir, cli = cliSource) {
  const f = procedureFixture(api, dir)
  const cliFixture = fixture(await modules())
  const script = join(dir, 'rehearse-ok170-disposable.sh')
  const adapterDir = join(dir, 'rehearse-ok170')
  const adapter = join(adapterDir, 'seed.mjs')
  const invoke = (...args) => spawnSync('/bin/bash', [script, ...args], {
    encoding: 'utf8', env: { HOME: dir, PATH: dir + ':' + process.env.PATH },
  })
  try {
    mkdirSync(adapterDir)
    writeFileSync(script, readFileSync(cli))
    for (const name of ['config.mjs', 'target.mjs', 'seed.mjs']) {
      symlinkSync(join(dirname(source), name), join(adapterDir, name))
    }
    assert.equal(invoke('seed').status, 2)
    const invalid = cliFixture.put('invalid.json', {})
    const config = invoke('seed', invalid, 'unused')
    assert.equal(config.status, 2)
    assert.equal(config.stderr.trim(), 'STOP config keys')
    const actualSeed = invoke('seed', cliFixture.configPath, 'unused')
    assert.equal(actualSeed.status, 2)
    assert.equal(actualSeed.stderr.trim(), 'STOP seed pull secret unsupported')
    const target = invoke('check-target', cliFixture.configPath, '--post-setup')
    assert.equal(target.status, 2)
    assert.equal(target.stderr.trim(), 'STOP target marker nonce required (CLI)')

    // The production CLI has no phase subcommand yet. Use its existing async
    // dispatch to call the actual procedure module with a fixture plan.
    rmSync(adapter)
    writeFileSync(adapter, [
      "import { readFileSync } from 'node:fs'",
      'import { createProcedure } from ' + JSON.stringify(api.url),
      'export async function seed(config, input) {',
      '  const {id, steps, env, targetFails, wrappers, options} = JSON.parse(readFileSync(input))',
      '  const beforeApply = () => { if (targetFails) throw new Error("fixture refusal") }',
      '  const runner = createProcedure({...options, reviewedCheckout: wrappers ?? config.reviewedCheckout, kubeconfig: config.kubeconfig, beforeApply})',
      '  await runner(id, steps, env)',
      '}',
    ].join('\n'))
    const options = { ...f.options }
    delete options.beforeApply
    const configPath = cliFixture.put('phase-config.json', { ...cliFixture.config, reviewedCheckout: dir })
    const input = join(dir, 'cli-plan.json')
    const run = (scenario) => {
      writeFileSync(input, JSON.stringify({
        id: 'g1', steps: plan('initial-producer'), env: { P1_MANIFEST: f.artifact('producer') }, options, ...scenario,
      }))
      return invoke('seed', configPath, input)
    }
    mkdirSync(f.phase('occupied', ''))
    for (const [scenario, expected] of [
      [{ env: {} }, 'STOP g1 missing procedure environment'],
      [{ env: { P1_MANIFEST: f.artifact('producer'), OK170_NODE: marker } }, 'STOP g1 extra procedure environment'],
      [{ env: { P1_MANIFEST: f.artifact('producer'), OTHER_ENV: marker } }, 'STOP g1 extra procedure environment'],
      [{ steps: plan('other') }, 'STOP g1 unreviewed command'],
      [{ id: 'INVALID' }, 'STOP procedure invalid phase id'],
      [{ id: 'occupied' }, 'STOP occupied output exists'],
      [{ wrappers: join(dir, 'missing') }, 'STOP procedure wrapper-drift'],
      [{ id: 'target', targetFails: true }, 'STOP target phase recheck failed'],
    ]) {
      const result = run(scenario)
      assert.equal(result.status, 2, result.stderr)
      assert.equal(result.stderr.trim(), expected)
      assert.equal(applies(f).length, 0)
    }
    f.update((state) => { state.failAfterApply = 17 })
    const changed = run({})
    assert.equal(applies(f).length, 1)
    effect(() => assert.equal(changed.status, 1, changed.stderr))
    assert.equal(changed.stderr.trim(), 'STOP g1 command failed initial-producer')
  } finally {
    rmSync(cliFixture.dir, { recursive: true, force: true })
  }
}
add('cli-stop', 'The real shell CLI exits 1 after an apply actually ran', cliCase, '  process.exitCode = 2', true)

async function mutations() {
  const results = ['| Guard site | Selected test | Specific assertion | Outcome |', '|---|---|---|---|']
  let failed = false
  const rows = procedureCases.filter(({ proof }) => proof)
  for (const path of [source, cliSource]) {
    const sites = [...readFileSync(path, 'utf8').matchAll(/\/\/ guard: (procedure-\S+)/g)].map((match) => match[1])
    assert.deepEqual(sites.sort(), rows.filter(({ cli }) => cli === (path === cliSource)).map(({ id }) => id).sort())
  }
  for (const row of rows) {
    const dir = mkdtempSync(join(tmpdir(), 'ok170-procedure-mutation-'))
    try {
      const original = row.cli ? cliSource : source
      const lines = readFileSync(original, 'utf8').split('\n')
      const index = lines.findIndex((line) => line.endsWith('// guard: ' + row.id))
      assert.ok(index >= 0, row.id)
      const back = row.replacement?.back ?? 0
      const replacement = typeof row.replacement === 'string' ? row.replacement : row.replacement?.text ?? ''
      lines.splice(index - back, back + 1, replacement)
      const mutant = join(dir, row.cli ? 'mutant.sh' : 'procedure.mjs')
      writeFileSync(mutant, lines.join('\n'))
      if (!row.cli) symlinkSync(resolve(dirname(source), 'config.mjs'), join(dir, 'config.mjs'))
      const url = pathToFileURL(row.cli ? source : mutant).href
      let result = 'SURVIVED'
      selectedAssertion = row.proof
      try {
        const api = { ...await import(url), url }
        await row.run(api, dir, row.cli ? mutant : undefined)
      } catch (error) {
        result = error[assertion] === row.proof ? 'Caught' : 'Unrelated failure'
        console.error(row.id + ' [' + result + ']: ' + error.message)
      } finally { selectedAssertion = undefined }
      if (result !== 'Caught') failed = true
      results.push('| ' + original.split('/').at(-1) + ':' + (index + 1 - back) + ' | ' + row.id + ' | ' + row.proof + ' | ' + result + ' |')
    } finally { rmSync(dir, { recursive: true, force: true }) }
  }
  console.log(results.join('\n'))
  if (failed) process.exitCode = 1
}

if (process.argv[1] === fileURLToPath(import.meta.url) && process.argv[2] === '--mutations') await mutations()
