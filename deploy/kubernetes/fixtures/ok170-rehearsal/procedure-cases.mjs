import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { stop as commonStop } from '../../rehearse-ok170/common.mjs'
import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { fixture, modules } from './guards.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const checkout = resolve(here, '../../../..')
const docPath = 'docs/evidence/ok-170/maintenance-procedure.md'
const reviewed = readFileSync(join(checkout, docPath), 'utf8')
const source = resolve(here, '../../rehearse-ok170/procedure.mjs')
const observeSource = resolve(dirname(source), 'procedure-observe.mjs')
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
  const input = (name) => {
    const path = artifact(name)
    if (!existsSync(path)) writeFileSync(path, JSON.stringify({ metadata: {} }))
    return path
  }
  for (const name of ['producer', 'console', 'withdraw', 'withdraw-restore', 'handover', 'undo-artifact']) input(name)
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
const targetState = () => JSON.parse(fs.readFileSync(${JSON.stringify(paths.state)}, 'utf8')).target
const targetArgs = args.filter((arg) => !arg.startsWith('--request-timeout=')).slice(2)
if (args[0] === '--context' && args[1] === 'ok-shared-admin@ok-shared' && (targetArgs[0] === 'config' || targetArgs[0] === 'get')) {
  const target = targetState()
  if (target) {
    if (target.identityTrace) {
      const hadAttempt = fs.existsSync(target.identityTrace)
      fs.appendFileSync(target.identityTrace, JSON.stringify(args) + '\\n')
      if (!hadAttempt && target.firstError) {
        process.stderr.write(target.firstError)
        process.exit(1)
      }
    }
    if (targetArgs[0] === 'config') console.log(fs.readFileSync(process.env.KUBECONFIG, 'utf8'))
    else if (targetArgs[1] === 'namespace') console.log(target.uid)
    else if (targetArgs[1] === 'nodes') console.log(JSON.stringify({ items: [{ metadata: { name: 'fixture-1' } }] }))
    else if (targetArgs[1] === 'configmap') console.log(JSON.stringify({ data: { runNonce: target.nonce } }))
    else process.exit(92)
    process.exit(0)
  }
}
const [contextFlag, context, nsFlag, namespace, op, ...flags] = args.filter((arg) => !arg.startsWith('--request-timeout='))
if (contextFlag !== '--context' || context !== 'ok-shared-admin@ok-shared' ||
    !['-n', '--namespace'].includes(nsFlag) || namespace !== 'openkubes-console' ||
    process.env.KUBECTL_KUBERC !== 'false') process.exit(92)
const log = ${JSON.stringify(paths.calls)}
const statePath = ${JSON.stringify(paths.state)}
const state = JSON.parse(fs.readFileSync(statePath, 'utf8'))
const call = { op, flags, args, env: Object.keys(process.env).sort() }
const recordingHandover = op === 'apply' && state.phaseHandover && !flags.includes('--dry-run=server')
const record = (details) => fs.appendFileSync(log, JSON.stringify({ ...call, ...details }) + '\\n')
if (!recordingHandover) record()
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
    if (state.bumpManaged) obj.metadata.managedFields.push({
      manager: 'kube-controller-manager', operation: 'Update', subresource: 'status',
      fieldsV1: { 'f:status': { 'f:ready': {} } }, ...state.bumpEntry,
    })
    if (state.drift) {
      const live = state.objects[state.drift.index]
      Object.assign(live, state.drift.object)
    }
    if (state.bumpGeneration) obj.metadata.generation++
    if (state.bumpUid) obj.metadata.uid = 'duplicate-new-uid'
  }
  save()
  if (state.badReadAt === state.reads) console.log('invalid JSON')
  else emit({ kind: 'List', items: state.objects })
  if (state.readStatus || state.failReadAt === state.reads) process.exitCode = state.readStatus ?? 9
} else if (op === 'get' && flags[0] === 'deployment' && flags[1] === 'ok-console' && flags[2] === 'observed-state-producer') {
  console.log(state.q1)
} else if (op === 'get' && ['service', 'Service/observed-state-producer'].includes(flags[0])) {
  emit(state.objects[2])
  if (state.commandStatus) process.exitCode = state.commandStatus
} else if (op === 'apply') {
  if (state.handoverMode) {
    const path = flags[flags.indexOf('-f') + 1]
    const request = JSON.parse(fs.readFileSync(path === '-' ? 0 : path, 'utf8'))
    const dry = flags.includes('--dry-run=server')
    const service = state.objects[2]
    // Both requests in the gate's --apply invocation use the snapshot RV.
    if (request.metadata.resourceVersion !== service.metadata.resourceVersion ||
        request.kind !== service.kind || request.apiVersion !== service.apiVersion ||
        request.metadata.name !== service.metadata.name || request.metadata.namespace !== service.metadata.namespace) process.exit(95)
    if (path !== '-') {
      state.replayRequest = {
        request, path, mode: fs.statSync(path).mode & 0o777,
        directoryMode: fs.statSync(require('node:path').dirname(path)).mode & 0o777,
      }
      save()
    }
    const entries = service.metadata.managedFields
    if (state.handoverMode === 'release') {
      service.metadata.managedFields = entries.filter((entry) => entry.manager !== 'ok-173-breakglass')
    } else if (!entries.some((entry) => entry.manager === 'ok-173-breakglass')) {
      entries.push({ ...entries[0], manager: 'ok-173-breakglass' })
    }
    service.metadata.resourceVersion = String(Number(service.metadata.resourceVersion) + 1)
    if (!dry) {
      save()
      if (recordingHandover) record({ applied: service, artifact: state.phaseHandover.artifact })
    }
    if (state.phaseHandover?.lost && !dry) process.exitCode = 17
    else emit(service)
  } else if (flags.includes('--dry-run=server')) {
    const path = flags[flags.indexOf('-f') + 1]
    if (state.replayStatus) {
      if (state.replayError) console.error(state.replayError)
      if (state.replayDocument) emit(state.replayDocument)
      process.exitCode = state.replayStatus
    } else if (flags.includes('--field-manager=ok-172-live')) {
      const obj = state.replayDocument ?? state.wetResponse
      const request = JSON.parse(fs.readFileSync(path, 'utf8'))
      if (request.metadata.resourceVersion !== undefined && request.metadata.resourceVersion !== obj.metadata.resourceVersion) {
        console.error('Error from server (Conflict): the object has been modified')
        process.exitCode = 1
      } else emit(obj)
    } else emit(state.objects[2])
    if (state.warning) console.error(${JSON.stringify(marker)})
    if (state.replayWarning) console.error(state.replayWarning)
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
      obj.metadata.managedFields.push({ manager, operation: 'Apply', time: obj.metadata.resourceVersion, fieldsV1: state.appliedFields ?? { 'f:spec': { 'f:value': {} } } })
      if (state.appliedSpec) obj.spec = state.appliedSpec
    }
    if (state.returnWrongUid) obj.metadata.uid = 'other-uid'
    state.wetResponse = obj
    save()
    if (state.applyDelay) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, state.applyDelay)
    if (state.applyDelay) fs.writeFileSync(statePath + '.returned', 'apply returned')
    if (flags.includes('-o')) emit(obj)
    else if (!state.failAfterApply) console.log(${JSON.stringify(marker)})
    if (state.warning) console.error(${JSON.stringify(marker)})
    if (state.failAfterApply) process.exitCode = state.failAfterApply
  }
} else {
  process.exitCode = 93
}
`)
  writeFileSync(gate, `import { spawnSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
const path = ${JSON.stringify(paths.state)}
const [mode,, context,, ns, ...args] = process.argv.slice(2)
if (mode.startsWith('ownership-') && args.includes('--apply')) {
  const state = JSON.parse(readFileSync(path, 'utf8'))
  let body = 'fixture-request-body'
  if (state.phaseHandover) {
    state.handoverMode = mode.slice('ownership-'.length)
    state.phaseHandover.artifact = JSON.parse(readFileSync(args[args.indexOf('--artifact') + 1], 'utf8')).fixtureArtifact
    writeFileSync(path, JSON.stringify(state))
    body = JSON.stringify(state.objects[2])
  }
  const result = spawnSync('kubectl', ['--context', context, '--namespace', ns, '--request-timeout=10s',
    'apply', '--server-side', '--force-conflicts=false', '--field-manager=ok-173-breakglass', '-f', '-', '-o', 'json'], { input: body })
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
    return Object.assign((...args) => withPath(() => runner(...args)), { latchStop: runner.latchStop, rebaseline: (...args) => withPath(() => runner.rebaseline(...args)) })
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
  return { paths, artifact, input, runner, makeRunner, snapshot, options, update, calls, phase, read }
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
  reason(await outcome(() => f.makeRunner()('p0', plan('g0-service-snapshot'), { G0_SERVICE_SNAPSHOT: f.artifact('snapshot') })), 'STOP p0 output exists')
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
  reason(await outcome(() => f.makeRunner()('p0', plan('unknown'))), 'STOP p0 unreviewed command')
  assert.equal(existsSync(f.phase('p0', '')), false)
})

add('env-missing', 'An empty gate variable reports missing procedure environment before path validation', async (api, dir) => {
  const f = procedureFixture(api, dir)
  const gateError = await outcome(() => f.runner('p0', plan('pre-h-inventory'), { PRE_H_ALLOWLIST: ' ' }))
  effect(() => assert.equal(f.calls().length, 0))
  effect(() => reason(gateError, 'STOP p0 missing procedure environment'))
  for (const env of [{ P1_MANIFEST: '' }, {}, { P1_MANIFEST: null }]) {
    const error = await outcome(() => f.makeRunner()('g1', plan('initial-producer'), env))
    effect(() => assert.equal(applies(f).length, 0))
    reason(error, 'STOP g1 missing procedure environment')
  }
})

add('env-extra', 'An extra environment name cannot enter the shell or run kubectl', async (api, dir) => {
  const f = procedureFixture(api, dir)
  for (const name of ['OK170_RETURNED_VERSIONS', 'OTHER_ENV', 'PATH']) {
    const error = await outcome(() => f.makeRunner()('p0', plan('g0-service-snapshot'), {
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
  reason(await outcome(() => f.makeRunner()('p1', plan('g0-service-snapshot'), { G0_SERVICE_SNAPSHOT: f.artifact('second') })), 'STOP p1 invalid continuity response')
})

add('version-metadata', 'Invalid version metadata cannot open a step', async (api, dir) => {
  const f = procedureFixture(api, dir)
  const invalid = [
    { resourceVersion: null }, { resourceVersion: '' }, { resourceVersion: 10 },
    { uid: '' }, { generation: undefined }, { generation: -1 }, { generation: '1' },
  ]
  for (const [i, overlay] of invalid.entries()) {
    f.update((s) => Object.assign(s.objects[0].metadata, { generation: 1, resourceVersion: '10', uid: 'object-0' }, overlay))
    const error = await outcome(() => f.makeRunner()('p' + i, plan('g0-service-snapshot'), { G0_SERVICE_SNAPSHOT: f.artifact('snapshot') }))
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
})

add('same-version', 'An unchanged checkpoint lets the next read-only command run', async (api, dir) => {
  const f = procedureFixture(api, dir)
  await outcome(() => f.snapshot('p0'))
  await outcome(() => f.snapshot('p1'))
  effect(() => assert.equal(snapshots(f).length, 2))
})

add('status-writer', 'A Deployment controller status Update is attributed inside the step', async (api, dir) => {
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

const controller = (fieldsV1, overrides) => ({
  manager: 'kube-controller-manager', operation: 'Update', subresource: 'status',
  fieldsV1, time: '2026-11-28T00:00:00Z', ...overrides,
})
const revision = 'deployment.kubernetes.io/revision'
const revisionOwner = () => controller({ 'f:metadata': { 'f:annotations': { ['f:' + revision]: {} } } })

function afterProducer(f, check) {
  return f.runner('g1', [
    { command: 'initial-producer', check }, { command: 'initial-console' },
  ], { P1_MANIFEST: f.artifact('producer'), C1_UPGRADE: f.artifact('console') })
}

for (const [tag, index, override] of [
  ['status-manager', 1, { manager: 'status-writer' }],
  ['status-operation', 1, { operation: 'Apply' }],
  ['status-subresource', 1, { subresource: undefined }],
  ['status-kind', 2, {}],
]) {
  add(tag, 'Unapproved status ownership blocks the next apply: ' + tag, async (api, dir) => {
    const f = procedureFixture(api, dir)
    const check = () => f.update(({ objects }) => {
      const obj = objects[index]
      obj.metadata.resourceVersion = '12'
      obj.metadata.managedFields.push(controller({ 'f:status': { 'f:ready': {} } }, override))
    })
    const error = await outcome(() => index === 1 ? afterProducer(f, check) : f.runner('g3', [
      { command: 'withdraw', check }, { command: 'restore' },
    ], { WITHDRAW: f.artifact('withdraw'), WITHDRAW_RESTORE: f.artifact('withdraw-restore') }))
    effect(() => assert.equal(applies(f).length, 1))
    reason(error, 'STOP ' + (index === 1 ? 'g1 foreign apply movement ' + producerId : 'g3 foreign apply movement ' + serviceId))
  })
}

for (const [tag, fields, adjust] of [
  ['controller-writer', revisionOwner(), (obj) => { obj.metadata.annotations[revision] = '3' }],
  ['controller-revision-digest', revisionOwner(), (obj) => { obj.metadata.annotations[revision] = '3' }],
  ['controller-entries-digest', controller({ 'f:status': { 'f:ready': {} } }), (obj) => {
    obj.metadata.managedFields[0].time = '2026-11-28T00:00:01Z'
  }],
  ['status-time', controller({
    'f:status': { 'f:ready': {} }, 'f:metadata': { 'f:annotations': { 'f:other': {} } },
  }), (obj) => {
    obj.metadata.managedFields[0].time = '2026-11-28T00:00:01Z'
  }],
]) {
  add(tag, 'Allowed controller movement lets the second apply run: ' + tag, async (api, dir) => {
    const f = procedureFixture(api, dir)
    f.update(({ objects }) => {
      objects[1].metadata.annotations = { [revision]: '2', other: 'steady' }
      objects[1].metadata.managedFields.unshift(fields)
    })
    const error = await outcome(() => afterProducer(f, () => f.update(({ objects }) => {
      objects[1].metadata.resourceVersion = '12'
      adjust(objects[1])
    })))
    effect(() => assert.equal(applies(f).length, 2))
    assert.equal(error, null)
  }, tag === 'controller-writer' ? '  return false' : tag === 'status-time' ? '  const owner = entry' : '')
}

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
  reason(error, 'STOP g3 foreign status movement ' + serviceId)
})

regression('kubectl-stderr', async (api, dir) => {
  const f = procedureFixture(api, dir)
  f.update((s) => { s.warning = true })
  await f.runner('p0', plan('g0-undo-dry-run'), {
    HANDOVER_UNDO_ARTIFACT: f.input('undo'), UNDO_DRY_RUN: f.artifact('dry-run'),
  })
  assert.deepEqual(f.calls().find(({ op }) => op === 'apply').args, [
    '--context', 'ok-shared-admin@ok-shared', '-n', 'openkubes-console', 'apply',
    '--server-side', '--dry-run=server', '--field-manager=ok-173-breakglass',
    '-f', f.artifact('undo'), '--show-managed-fields', '-o', 'json',
  ])
  await withdraw(f)
  const ledger = readFileSync(f.phase('g3', 'exit-codes.json'), 'utf8')
  assert.deepEqual(JSON.parse(ledger), [{ command: 'withdraw', status: 0, stderrNonEmpty: true }])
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
  const recovery = (id) => f.runner(id, plan('emergency-producer'), { EMERGENCY_P_MANIFEST: f.artifact('producer') }, { kind: 'abort' })
  reason(await outcome(() => recovery('recovery')), 'STOP recovery continuity movement ' + producerId)
  assert.equal(applies(f).length, 1)
  await f.runner.rebaseline('operator confirmed abort baseline')
  await recovery('recovery-retry')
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
  await outcome(() => first)
  effect(() => assert.equal(existsSync(f.phase('concurrent', '')), false))
  reason(second, 'STOP procedure phase active')
}, '    if (false) {')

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
  const runner = f.makeRunner({ beforeApply: undefined })
  const error = await outcome(() => runner('g1', plan('g0-service-snapshot', 'initial-producer'), {
    G0_SERVICE_SNAPSHOT: f.artifact('snapshot'), P1_MANIFEST: f.artifact('producer'),
  }))
  effect(() => assert.equal(f.calls().length, 0))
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

regression('target-stop-code', async (api, dir) => {
  const f = procedureFixture(api, dir)
  let rechecks = 0
  const runner = f.makeRunner({ beforeApply: () => { if (++rechecks === 2) throw new Error(marker) } })
  const error = await outcome(() => runner('apply', plan('initial-producer', 'initial-console'), {
    P1_MANIFEST: f.artifact('producer'), C1_UPGRADE: f.artifact('console'),
  }))
  assert.equal(applies(f).length, 1)
  assert.equal(error?.code, 'OK170_PHASE_STOP')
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
  assert.deepEqual(JSON.parse(readFileSync(f.phase('g3', 'exit-codes.json'), 'utf8')), [{ command: 'withdraw', status: 17, stderrNonEmpty: false }])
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
      PRE_H_SNAPSHOT: f.input('snap'), RELEASE_SELECTED: f.input('selected'), HANDOVER_ARTIFACT: f.artifact('handover'),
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
    ], { G0_SERVICE_SNAPSHOT: f.artifact('snapshot'), PRE_H_ALLOWLIST: f.input('allowlist') }, { kind: 'handover' }))
    const exits = JSON.parse(readFileSync(f.phase('custom', 'exit-codes.json'), 'utf8'))
    effect(() => assert.equal(exits.length, 1))
    reason(error, 'STOP custom time bound exceeded')
  })
}, '      timings.boundSeconds = null')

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

add('rollout-budget', 'A rollout with less than sixteen seconds remaining never starts its kubectl read', async (api, dir) => {
  for (const spent of [15_000, 31_000]) {
    const work = join(dir, String(spent))
    mkdirSync(work)
    const f = procedureFixture(api, work)
    await offsetClock(async (advance) => {
      let checked = false
      const error = await outcome(() => f.runner('g3', [{
        command: 'withdraw', rollout: true, onAttempt: () => advance(spent),
        check: () => { checked = true },
      }], { WITHDRAW: f.artifact('withdraw') }))
      effect(() => assert.equal(error?.message, 'STOP g3 rollout budget exhausted'))
      assert.equal(checked, false)
      assert.equal(applies(f).length, 1)
      assert.equal(evidence(f, 'g3')[0].after[serviceId].resourceVersion, '11')
    })
  }
})

add('rebaseline', 'An unlatched rebaseline absorbs no foreign state and writes no evidence', async (api, dir) => {
  const f = procedureFixture(api, dir)
  await f.snapshot('p0')
  f.update(({ objects }) => { objects[1].metadata.resourceVersion = '11'; objects[1].spec.value = 'foreign' })
  const error = await outcome(() => f.runner.rebaseline('routine'))
  effect(() => assert.equal(f.read().reads, 2))
  reason(error, 'STOP procedure rebaseline unavailable')
  assert.equal(existsSync(join(f.options.outputDir, 'rebaseline-1.json')), false)
  reason(await outcome(() => f.snapshot('next')), 'STOP next continuity movement ' + producerId)
}, '    if (!trustedWrapper) refusal("procedure", "rebaseline unavailable", changeAttempted)')

async function failedApply(f) {
  f.update((s) => { s.failAfterApply = 17 })
  const error = await outcome(() => producer(f))
  reason(error, 'STOP g1 command failed initial-producer')
  f.update((s) => { s.failAfterApply = 0 })
  return error
}

async function assertLatched(api, dir) {
  const f = procedureFixture(api, dir)
  await failedApply(f)
  const after = f.read().reads
  const error = await outcome(() => f.snapshot('next'))
  effect(() => assert.equal(f.read().reads, after))
  reason(error, 'STOP procedure abort phase required')
  assert.equal(error.code, 'OK170_PHASE_STOP')
}
add('stop-latch', 'A normal phase after STOP executes zero commands', assertLatched)
regression('latch-pre-change-refusal', async (api, dir) => {
  const f = procedureFixture(api, dir)
  const runner = f.makeRunner({ beforeApply: () => {
    f.update(({ objects }) => {
      objects[2].metadata.resourceVersion = '11'
      objects[2].metadata.labels = { foreign: 'value' }
    })
    throw new Error(marker)
  } })
  const error = await outcome(() => runner('p1', plan('g0-service-snapshot', 'withdraw'), {
    G0_SERVICE_SNAPSHOT: f.artifact('snapshot'), WITHDRAW: f.artifact('withdraw'),
  }))
  reason(error, 'STOP target phase recheck failed')
  assert.equal(error.code, undefined)
  assert.equal(error.abortBaseline.versions[serviceId].resourceVersion, '11')
  assert.deepEqual(evidence(f, 'p1').at(-1), error.abortBaseline)
  const count = f.calls().length
  const next = await outcome(() => runner('next', plan('g0-service-snapshot'), { G0_SERVICE_SNAPSHOT: f.artifact('next') }))
  effect(() => assert.equal(f.calls().length, count))
  reason(next, 'STOP procedure abort phase required')
  assert.equal(next.code, undefined)
})

add('latch-stop', 'A message-less caller STOP latches and blocks every subsequent normal command', async (api, dir) => {
  const f = procedureFixture(api, dir)
  const error = new api.ProcedureStop('read', 'unused')
  error.message = ''
  const first = await outcome(() => f.runner('read', [{ command: 'g0-service-snapshot', check: () => { throw error } }], {
    G0_SERVICE_SNAPSHOT: f.artifact('snapshot'),
  }))
  assert.equal(first.message, error.message)
  assert.equal(first.code, undefined)
  const next = await outcome(() => f.snapshot('next'))
  effect(() => reason(next, 'STOP procedure abort phase required'))
})

const exitClass = (error) => error.code === 'OK170_PHASE_STOP' ? 1 : 2
const externalStop = (api, f, run) => outcome(() => api.observeProcedureStop('g1', f.runner.latchStop, run))

add('observe-stop', 'A caller STOP reaches the procedure hook and uses its returned error', async (api, dir) => {
  const f = procedureFixture(api, dir)
  const error = await externalStop(api, f, () => api.phaseStop('g1', 'caller check refused'))
  reason(error, 'STOP g1 caller check refused')
  effect(() => assert.equal(exitClass(error), 2))
  assert.equal(applies(f).length, 0)
}, '    throw failure')

add('observe-latch-result', 'A non-Error latch result yields a refusal and a nullish result retains the original STOP', async (api) => {
  for (const value of [undefined, null]) {
    const original = new api.ProcedureStop('g1', 'caller check refused')
    const error = await outcome(() => api.observeProcedureStop('g1', () => value, () => { throw original }))
    assert.equal(error, original)
  }
  for (const value of [1, false, 'STOP foreign', {}]) {
    const error = await outcome(() => api.observeProcedureStop('g1', () => value, () => api.phaseStop('g1', 'caller check refused')))
    effect(() => reason(error, 'STOP procedure invalid latch result'))
    assert.equal(exitClass(error), 2)
  }
})

add('external-exit-class', 'The external STOP exits 2 with zero applies and 1 after an apply', async (api, dir) => {
  for (const changed of [false, true]) {
    const subdir = join(dir, String(changed))
    mkdirSync(subdir)
    const f = procedureFixture(api, subdir)
    if (changed) await producer(f)
    const error = await externalStop(api, f, () => api.phaseStop('g1', 'caller check refused'))
    reason(error, 'STOP g1 caller check refused')
    assert.equal(applies(f).length, Number(changed))
    effect(() => assert.equal(exitClass(error), changed ? 1 : 2))
  }
})

add('external-latch', 'A STOP outside a phase blocks the next normal command', async (api, dir) => {
  const f = procedureFixture(api, dir)
  await externalStop(api, f, () => commonStop('checks', 'release role'))
  const refused = await outcome(() => f.snapshot('next'))
  effect(() => reason(refused, 'STOP procedure abort phase required'))
  assert.equal(f.calls().length, 0)
})

add('observe-keep-stop', 'An existing ProcedureStop keeps its identity after an apply', async (api, dir) => {
  const f = procedureFixture(api, dir)
  await producer(f)
  const original = new api.ProcedureStop('g1', 'caller check refused')
  const error = await externalStop(api, f, () => { throw original })
  effect(() => assert.equal(error, original))
}, '    if (false) failure = error')

add('observe-stop-text', 'A plain STOP carries only its STOP text into the latch', async (api, dir) => {
  const f = procedureFixture(api, dir)
  const error = await externalStop(api, f, () => commonStop('checks', 'release role'))
  effect(() => reason(error, 'STOP checks release role'))
  assert.equal(exitClass(error), 2)
})

add('observe-foreign', 'Filesystem failures are latched with a value-free STOP', async (api, dir) => {
  for (const code of ['ENOENT', 'ELOOP']) {
    const subdir = join(dir, code)
    mkdirSync(subdir)
    const f = procedureFixture(api, subdir)
    const path = join(subdir, marker)
    if (code === 'ELOOP') symlinkSync(path, path)
    const original = await outcome(() => readFileSync(path))
    assert.equal(original.code, code)
    const error = await externalStop(api, f, () => readFileSync(path))
    effect(() => reason(error, 'STOP g1 check failed'))
    assert.equal(exitClass(error), 2)
    reason(await outcome(() => f.snapshot('next')), 'STOP procedure abort phase required')
    assert.equal(applies(f).length, 0)
  }
}, '    let failure = error')

add('caller-check-stop', 'A foreign caller error is replaced by the phase STOP without leaking its message', async (api, dir) => {
  const f = procedureFixture(api, dir)
  const error = await outcome(() => f.runner('read', [{ command: 'g0-service-snapshot', check: () => { throw new Error(marker) } }], {
    G0_SERVICE_SNAPSHOT: f.artifact('snapshot'),
  }))
  effect(() => reason(error, 'STOP read step check failed g0-service-snapshot'))
  assert.equal(exitClass(error), 2)
  assert.equal(applies(f).length, 0)
  assert.ok(!JSON.stringify(evidence(f, 'read')).includes(marker))
})

regression('caller-check-stop-after-apply', async (api, dir) => {
  const f = procedureFixture(api, dir)
  const error = await outcome(() => f.runner('g1', [{ command: 'initial-producer', check: () => api.phaseStop('g1', 'caller check refused') }], {
    P1_MANIFEST: f.artifact('producer'),
  }))
  reason(error, 'STOP g1 caller check refused')
  assert.equal(exitClass(error), 1)
  assert.equal(applies(f).length, 1)
})

add('rebaseline-reason', 'An empty reason leaves the abort baseline and evidence untouched', async (api, dir) => {
  const f = procedureFixture(api, dir)
  await failedApply(f)
  const error = await outcome(() => f.runner.rebaseline('  '))
  effect(() => assert.equal(existsSync(join(f.options.outputDir, 'rebaseline-1.json')), false))
  reason(error, 'STOP procedure rebaseline reason required')
})

add('rebaseline-active', 'An active abort phase prevents rebaseline from writing evidence', async (api, dir) => {
  const f = procedureFixture(api, dir)
  await failedApply(f)
  await f.runner.rebaseline('operator confirmed')
  let resume, entered
  const hold = new Promise((accept) => { resume = accept })
  const checkStarted = new Promise((accept) => { entered = accept })
  const running = outcome(() => f.runner('abort', [{ command: 'undo-snapshot', check: () => {
    entered()
    return hold
  } }], { UNDO_SNAPSHOT: f.artifact('abort') }, { kind: 'abort' }))
  let error
  try {
    await Promise.race([checkStarted, running.then((failure) => { throw failure ?? new Error('abort check did not start') })])
    error = await outcome(() => f.runner.rebaseline('during abort'))
  } finally { resume() }
  assert.equal(await running, null)
  effect(() => assert.equal(existsSync(join(f.options.outputDir, 'rebaseline-2.json')), false))
  reason(error, 'STOP procedure phase active')
})

regression('rebaseline-evidence', async (api, dir) => {
  const f = procedureFixture(api, dir)
  const failed = await failedApply(f)
  f.update(({ objects }) => { objects[1].metadata.resourceVersion = '12' })
  const result = await f.runner.rebaseline('operator confirmed abort baseline')
  const path = join(f.options.outputDir, 'rebaseline-1.json')
  assert.equal(statSync(path).mode & 0o777, 0o600)
  assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')), result)
  assert.equal(result.stop, failed.message)
  assert.equal(result.before[producerId].resourceVersion, '10')
  assert.equal(result.after[producerId].resourceVersion, '12')
  reason(await outcome(() => f.snapshot('next')), 'STOP procedure abort phase required')
  const next = await f.runner('abort', plan('undo-snapshot'), {
    UNDO_SNAPSHOT: f.artifact('abort'),
  }, { kind: 'abort' })
  assert.equal(next[0].before[producerId].resourceVersion, '12')
})

const appliedEntry = (fieldsV1) => ({ manager: 'ok-172-live', operation: 'Apply', time: '10', fieldsV1 })

function driftFixture(f, reproduction) {
  const service = ['service-port', 'service-selector'].includes(reproduction)
  const index = service ? 2 : reproduction === 'deployment-label' ? 0 : 1
  const obj = f.read().objects[index]
  obj.metadata.labels = { app: 'producer' }
  obj.spec = service ? {
    value: marker, selector: { app: 'producer', tier: 'api' },
    ports: [{ port: 80, protocol: 'TCP' }, { port: 9090, protocol: 'TCP' }],
  } : { value: marker, template: { spec: { containers: [{ name: 'producer', env: [{ name: 'A', value: 'old' }] }] } } }
  const app = 'k:{"name":"producer"}', env = 'k:{"name":"A"}', port = 'k:{"port":9090,"protocol":"TCP"}'
  const fields = service ? {
    'f:selector': { '.': {}, 'f:app': {}, 'f:tier': {} },
    'f:ports': { [port]: { '.': {}, 'f:port': {}, 'f:protocol': {} } },
  } : {
    'f:template': { 'f:spec': { 'f:containers': { [app]: { '.': {}, 'f:env': { [env]: { '.': {}, 'f:name': {}, 'f:value': {} } } } } } },
  }
  obj.metadata.managedFields = [appliedEntry({
    'f:metadata': { 'f:labels': { 'f:app': {} } }, 'f:spec': { 'f:value': {}, ...fields },
  })]
  const next = structuredClone(obj)
  next.metadata.resourceVersion = '12'
  if (!service) next.metadata.generation = 2
  next.metadata.managedFields[0].time = '11'
  const nextFields = next.metadata.managedFields[0].fieldsV1
  let appliedSpec
  if (reproduction === 'service-port') {
    // The approved restore puts the selector back before the port disappears.
    obj.spec.selector.app = 'unavailable'
    appliedSpec = structuredClone(next.spec)
    next.spec.ports.pop()
    delete nextFields['f:spec']['f:ports']
  } else if (reproduction === 'service-selector') {
    delete next.spec.selector.tier
    delete nextFields['f:spec']['f:selector']['f:tier']
  } else if (reproduction === 'deployment-label') {
    obj.spec.template.spec.containers[0].image = 'original'
    next.spec.template.spec.containers[0].image = 'approved'
    appliedSpec = structuredClone(next.spec)
    delete next.metadata.labels.app
    delete nextFields['f:metadata']
  } else if (reproduction === 'deployment-env') {
    next.spec.template.spec.containers[0].env = []
    delete nextFields['f:spec']['f:template']['f:spec']['f:containers'][app]['f:env']
  } else {
    next.spec.template.spec.containers[0].env[0].value = 'drift'
  }
  f.update((state) => {
    state.objects[index] = obj
    state.noop = reproduction === 'deployment-env'
    state.appliedFields = obj.metadata.managedFields[0].fieldsV1
    state.appliedSpec = appliedSpec
    state.bumpAt = 2
    state.bumpObject = index
    state.drift = { index, object: next }
  })
}

async function assertDrift(api, dir, reproduction, fieldSet) {
  const f = procedureFixture(api, dir)
  driftFixture(f, reproduction)
  const service = reproduction.startsWith('service-')
  let checked = false
  const check = () => { checked = true }
  const run = {
    'service-port': () => f.runner('g3', [{ command: 'restore', check }], { WITHDRAW_RESTORE: f.artifact('withdraw-restore') }),
    'service-selector': () => withdraw(f, f.runner, check),
    'deployment-label': () => f.runner('g1', [{ command: 'initial-console', check }], { C1_UPGRADE: f.artifact('console') }),
  }[reproduction] ?? (() => afterProducer(f, check))
  const error = await outcome(run)
  if (fieldSet) effect(() => assert.equal(error?.message, 'STOP ' + (service ? 'g3' : 'g1') + ' applied configuration drift'))
  else effect(() => assert.equal(checked, false))
  reason(error, 'STOP ' + (service ? 'g3' : 'g1') + ' applied configuration drift')
  assert.equal(checked, false)
  assert.equal(applies(f).length, 1)
}
add('replay-fields', 'Different Apply field sets with equal replayed values block convergence', async (api, dir) => {
  const f = procedureFixture(api, dir)
  const fields = { 'f:spec': { 'f:value': {} } }
  const live = f.read().objects[1]
  live.metadata.resourceVersion = '12'
  live.metadata.generation++
  live.metadata.managedFields.push(appliedEntry({ 'f:spec': { 'f:value': {}, 'f:extra': {} } }))
  live.spec.extra = 'foreign ownership'
  f.update((state) => Object.assign(state, { appliedFields: fields, bumpAt: 2, bumpObject: 1, drift: { index: 1, object: live } }))
  let checked = false
  const error = await outcome(() => afterProducer(f, () => { checked = true }))
  effect(() => assert.equal(checked, false))
  reason(error, 'STOP g1 applied configuration drift')
})
regression('post-apply-removal-deployment-env', (api, dir) => assertDrift(api, dir, 'deployment-env', true))
add('replay-values', 'Same field ownership with a changed owned env value blocks convergence', (api, dir) =>
  assertDrift(api, dir, 'deployment-value', false))
for (const item of ['service-port', 'service-selector', 'deployment-label']) {
  regression('post-apply-removal-' + item, (api, dir) => assertDrift(api, dir, item, true))
}

add('replay-conflict', 'A 409 replay conflict is reported as applied configuration drift', async (api, dir) => {
  const f = procedureFixture(api, dir)
  f.update((state) => { state.replayStatus = 1; state.replayError = 'error: Operation cannot be fulfilled on deployments.apps "observed-state-producer": the object has been modified; please apply your changes to the latest version' })
  const error = await outcome(() => producer(f))
  effect(() => reason(error, 'STOP g1 applied configuration drift'))
  assert.equal(error.code, 'OK170_PHASE_STOP')
})

regression('replay-success-conflict-text', async (api, dir) => {
  const f = procedureFixture(api, dir)
  f.update((state) => { state.replayWarning = 'Error from server (Conflict): fixture warning' })
  await producer(f)
  assert.equal(evidence(f, 'g1')[0].appliedConfiguration.status, 0)
})

add('replay-status', 'A nonzero replay with a valid body blocks convergence', async (api, dir) => {
  const f = procedureFixture(api, dir)
  f.update((state) => {
    state.replayStatus = 1
    state.replayError = marker
    state.replayDocument = state.objects[1]
    state.noop = true
  })
  let checked = false
  const error = await outcome(() => afterProducer(f, () => { checked = true }))
  effect(() => assert.equal(checked, false))
  reason(error, 'STOP g1 applied configuration read failed')
})

add('replay-identity', 'A replay response without managedFields cannot authorize progression', async (api, dir) => {
  const f = procedureFixture(api, dir)
  f.update((state) => {
    state.noop = true
    state.replayDocument = structuredClone(state.objects[1])
    delete state.replayDocument.metadata.managedFields
  })
  let checked = false
  const error = await outcome(() => afterProducer(f, () => { checked = true }))
  effect(() => assert.equal(checked, false))
  reason(error, 'STOP g1 invalid applied configuration response')
})

for (const mode of ['uid', 'size']) {
  add('replay-' + mode, 'A replay with ' + (mode === 'uid' ? 'another UID' : 'an extra object') + ' blocks convergence', async (api, dir) => {
    const f = procedureFixture(api, dir)
    f.update((state) => {
      state.noop = true
      const obj = structuredClone(state.objects[1])
      if (mode === 'uid') obj.metadata.uid += '-other'
      state.replayDocument = mode === 'uid' ? obj : { kind: 'List', items: [obj, state.objects[2]] }
    })
    let checked = false
    const error = await outcome(() => afterProducer(f, () => { checked = true }))
    effect(() => assert.equal(checked, false))
    reason(error, 'STOP g1 invalid applied configuration response')
  }, mode === 'size' ? '      replay = found.get(id)' : '')
}

regression('replay-legacy-conflict', async (api, dir) => {
  const f = procedureFixture(api, dir)
  f.update((state) => { state.replayStatus = 1; state.replayError = 'Error from server (Conflict): the object has been modified' })
  reason(await outcome(() => producer(f)), 'STOP g1 applied configuration drift')
})

add('replay-timeout', 'Both replay managers use one request timeout on derived dry-runs', async (api, dir) => {
  const f = procedureFixture(api, dir)
  await producer(f)
  await f.runner('handover', plan('pre-h-snapshot', 'release'), {
    PRE_H_SNAPSHOT: f.artifact('snapshot'), RELEASE_SELECTED: f.input('selected'), HANDOVER_ARTIFACT: f.artifact('handover'),
  })
  const commands = f.calls().filter(({ flags }) => flags.includes('--dry-run=server'))
  assert.equal(commands.length, 2)
  for (const { args } of commands) effect(() => assert.deepEqual(args.filter((arg) => arg.startsWith('--request-timeout=')), ['--request-timeout=10s']))
}, "      `k ${APPLIED_CONFIGURATION_READ}${handover ? ' --force-conflicts=false' : ''} --field-manager=${manager} -f ${shellQuote(input)} --show-managed-fields -o json`,")

add('replay-versioned', 'An approved versioned artifact is replayed against the post-apply version', async (api, dir) => {
  const f = procedureFixture(api, dir)
  const path = f.artifact('producer')
  const artifact = { metadata: { resourceVersion: '10' }, spec: { value: marker } }
  writeFileSync(path, JSON.stringify(artifact))
  let checked = false
  await outcome(() => afterProducer(f, () => { checked = true }))
  effect(() => assert.equal(checked, true))
  assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')), artifact)
  const replay = f.calls().find(({ flags }) => flags.includes('--dry-run=server'))
  assert.notEqual(replay.flags[replay.flags.indexOf('-f') + 1], path)
  assert.equal(existsSync(replay.flags[replay.flags.indexOf('-f') + 1]), false)
}, '    if (false) {')

add('artifact-absolute', 'An existing relative regular file cannot be applied', async (api, dir) => {
  const f = procedureFixture(api, dir)
  const path = relative(process.cwd(), f.artifact('producer'))
  const error = await outcome(() => f.runner('g1', plan('initial-producer'), { P1_MANIFEST: path }))
  effect(() => assert.equal(f.calls().length, 0))
  reason(error, 'STOP g1 artifact must be absolute')
  for (const path of ['-', 'https://invalid.example/a']) {
    reason(await outcome(() => f.makeRunner()('g1', plan('initial-producer'), { P1_MANIFEST: path })), 'STOP g1 artifact must be absolute')
  }
})

add('artifact-file', 'A directory, symlink, device or absent manifest cannot be applied', async (api, dir) => {
  const f = procedureFixture(api, dir)
  const link = f.artifact('link')
  symlinkSync(f.artifact('producer'), link)
  for (const [i, path] of [dir, link, '/dev/stdin', f.artifact('missing')].entries()) {
    const error = await outcome(() => f.makeRunner()('input-' + i, plan('initial-producer'), { P1_MANIFEST: path }))
    effect(() => assert.equal(f.calls().length, 0))
    reason(error, 'STOP input-' + i + ' artifact must be a regular file')
    assert.equal(error.code, undefined)
  }
})

add('artifact-plan', 'An invalid later artifact blocks the first read-only step', async (api, dir) => {
  const f = procedureFixture(api, dir)
  const error = await outcome(() => f.runner('g1', plan('g0-service-snapshot', 'initial-producer'), {
    G0_SERVICE_SNAPSHOT: f.artifact('first'), P1_MANIFEST: dir,
  }))
  effect(() => assert.equal(f.calls().length, 0))
  reason(error, 'STOP g1 artifact must be a regular file')
})

add('artifact-phase', 'A regular artifact replaced after planning blocks the first command', async (api, dir) => {
  const f = procedureFixture(api, dir)
  const path = f.artifact('producer')
  const runner = f.makeRunner({ beforeApply: () => { rmSync(path); symlinkSync(f.artifact('console'), path) } })
  const error = await outcome(() => producer(f, runner))
  effect(() => assert.equal(applies(f).length, 0))
  assert.equal(f.calls().length, 0)
  reason(error, 'STOP g1 artifact must be a regular file')
})

add('unknown-kind', 'An unknown phase kind launches no commands', async (api, dir) => {
  const f = procedureFixture(api, dir)
  const error = await outcome(() => f.runner('other', plan('g0-service-snapshot'), {
    G0_SERVICE_SNAPSHOT: f.artifact('first'),
  }, { kind: 'unknown' }))
  effect(() => assert.equal(f.calls().length, 0))
  reason(error, 'STOP procedure unknown phase kind')
})

add('abort-read-change', 'A STOP after a change takes a fresh read even with no phase shell', async (api, dir) => {
  const f = procedureFixture(api, dir)
  let reject = false
  const runner = f.makeRunner({ beforeApply: () => { if (reject) throw new Error(marker) } })
  await producer(f, runner)
  reject = true
  const error = await outcome(() => withdraw(f, runner))
  effect(() => assert.equal(f.read().reads, 4))
  reason(error, 'STOP g3 target recheck failed')
  assert.equal(error.abortBaseline.rebaseline, true)
}, '        const hadChange = false')

add('abort-read-shell', 'A pre-change STOP with an open shell records a second read', async (api, dir) => {
  const f = procedureFixture(api, dir)
  f.update((state) => { state.failReadAt = 1 })
  const error = await outcome(() => f.snapshot('g0'))
  effect(() => assert.equal(f.read().reads, 2))
  reason(error, 'STOP g0 continuity read failed')
  assert.equal(error.abortBaseline.rebaseline, true)
}, '        const hasAbortReader = false')

add('apply-generation-null', 'A Service generation changing from null to zero blocks convergence', async (api, dir) => {
  const f = procedureFixture(api, dir)
  const obj = f.read().objects[2]
  obj.metadata.resourceVersion = '12'
  obj.metadata.generation = 0
  obj.metadata.managedFields.push(appliedEntry({ 'f:spec': { 'f:value': {} } }))
  f.update((state) => Object.assign(state, { bumpAt: 2, bumpObject: 2, drift: { index: 2, object: obj } }))
  let checked = false
  const error = await outcome(() => withdraw(f, f.runner, () => { checked = true }))
  effect(() => assert.equal(checked, false))
  reason(error, 'STOP g3 unexplained apply generation ' + serviceId)
})

add('apply-generation-backwards', 'A decreasing generation blocks convergence', async (api, dir) => {
  const f = procedureFixture(api, dir)
  f.update((state) => { state.generationJump = -1 })
  let checked = false
  const error = await outcome(() => afterProducer(f, () => { checked = true }))
  effect(() => assert.equal(checked, false))
  reason(error, 'STOP g1 unexplained apply generation ' + producerId)
})

add('attribution-closing-ownership', 'An ownership-only change after replay blocks the next apply', async (api, dir) => {
  const f = procedureFixture(api, dir)
  const error = await outcome(() => afterProducer(f, () => f.update(({ objects }) => {
    objects[1].metadata.resourceVersion = '12'
    objects[1].metadata.managedFields.at(-1).time = '12'
  })))
  effect(() => assert.equal(applies(f).length, 1))
  reason(error, 'STOP g1 unattributed apply movement ' + producerId)
})

add('status-unowned', 'A Service status change without a managed-fields entry blocks convergence', async (api, dir) => {
  const f = procedureFixture(api, dir)
  f.update((s) => Object.assign(s, { bumpAt: 2, bumpObject: 2, bumpStatus: true }))
  let checked = false
  const error = await outcome(() => withdraw(f, f.runner, () => { checked = true }))
  effect(() => assert.equal(checked, false))
  reason(error, 'STOP g3 foreign status movement ' + serviceId)
})

add('attribution-value', 'A value change with unchanged ownership and controller movement blocks progression', async (api, dir) => {
  const f = procedureFixture(api, dir)
  f.update(({ objects }) => { objects[1].metadata.managedFields.push(controller({ 'f:status': { 'f:ready': {} } })) })
  const error = await outcome(() => afterProducer(f, () => f.update(({ objects }) => {
    objects[1].metadata.resourceVersion = '12'
    objects[1].metadata.labels = { foreign: 'value' }
    objects[1].status.ready = false
  })))
  effect(() => assert.equal(applies(f).length, 1))
  reason(error, 'STOP g1 unattributed apply movement ' + producerId)
})

add('attribution-handover-value', 'H ownership transfer with a value change blocks convergence', async (api, dir) => {
  const f = procedureFixture(api, dir)
  const service = f.read().objects[2]
  service.metadata.resourceVersion = '12'
  service.metadata.labels = { foreign: 'value' }
  service.metadata.managedFields.push({ manager: 'ok-173-breakglass', operation: 'Apply', time: '11', fieldsV1: {} })
  f.update((state) => Object.assign(state, { bumpAt: 2, bumpObject: 2, drift: { index: 2, object: service } }))
  let checked = false
  const error = await outcome(() => f.runner('ph1', [{ command: 'release', check: () => { checked = true } }], {
    PRE_H_SNAPSHOT: f.input('snapshot'), RELEASE_SELECTED: f.input('selected'), HANDOVER_ARTIFACT: f.artifact('handover'),
  }))
  effect(() => assert.equal(checked, false))
  reason(error, 'STOP ph1 unattributed apply movement ' + serviceId)
})

regression('evidence-write-after-stop', async (api, dir) => {
  const f = procedureFixture(api, dir)
  const error = await outcome(() => afterProducer(f, () => {
    writeFileSync(f.phase('g1', 'commands.txt'), 'reserved')
    throw new Error(marker)
  }))
  reason(error, 'STOP g1 evidence write failed after STOP g1 step check failed initial-producer')
  reason(error.cause, 'STOP g1 step check failed initial-producer')
  assert.equal(error.abortBaseline.rebaseline, true)
  assert.equal(readFileSync(f.phase('g1', 'commands.txt'), 'utf8'), 'reserved')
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
  assert.deepEqual(targetChecks, [0, 5])
  assert.equal(readFileSync(f.paths.bash, 'utf8'), 'shell\n')
  const program = readFileSync(f.paths.program, 'utf8')
  assert.ok(program.includes('export ARTIFACT="$C1_UPGRADE"'))
  assert.ok(program.includes('k apply --server-side --field-manager=ok-172-live -f "$P1_MANIFEST"'))
  assert.ok(program.includes('k apply --server-side --field-manager="$PROCEDURE_MANAGER" -f "$ARTIFACT"'))
  assert.ok(!program.split('\n').filter((line) => !line.includes('--dry-run=server')).some((line) => line.includes(dir) || line.includes(marker)))
  const ledger = f.calls()
  const snapshots = ledger.filter(({ op }) => op === 'get')
  assert.equal(snapshots.length, 6)
  for (const { flags } of snapshots) {
    assert.deepEqual(flags, [...identities.map(([kind, name]) => kind.toLowerCase() + '/' + name), '--show-managed-fields', '-o', 'json'])
  }
  const applies = ledger.filter(({ op, flags }) => op === 'apply' && !flags.includes('--dry-run=server'))
  assert.deepEqual(applies.map(({ flags }) => flags), ['producer', 'console'].map((name) => [
    '--server-side', '--field-manager=ok-172-live', '-f', f.artifact(name),
  ]))
  const replays = ledger.filter(({ op, flags }) => op === 'apply' && flags.includes('--dry-run=server'))
  assert.deepEqual(replays.map(({ flags }) => flags), ['producer', 'console'].map((name) => [
    '--server-side', '--dry-run=server', '--field-manager=ok-172-live', '-f', f.artifact(name), '--show-managed-fields', '-o', 'json',
  ]))
  assert.deepEqual(rows[0].appliedConfiguration, { derived: 225, object: producerId, status: 0 })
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
    PRE_H_SNAPSHOT: f.artifact('pre-h-' + n), RELEASE_SELECTED: f.input('selected'), HANDOVER_ARTIFACT: f.artifact('handover'),
  })
  await f.snapshot('p0')
  const ph1 = await release(1)
  const pu = await f.runner('pu', plan('undo-snapshot', 'adopt'), {
    UNDO_SNAPSHOT: f.artifact('undo'), UNDO_SELECTED: f.input('undo-selected'), HANDOVER_UNDO_ARTIFACT: f.artifact('undo-artifact'),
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
    const artifact = f.input(name)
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
    const calls = f.calls().filter(({ op, args }) => op === 'apply' && args.includes('-')).slice(-2)
    const replay = f.calls().filter(({ op, flags }) => op === 'apply' && flags.includes('--dry-run=server')).at(-1)
    const actual = f.read().replayRequest
    assert.ok(actual, 'The handover apply must record a separate replay request')
    assert.deepEqual(actual.request, {
      ...JSON.parse(readFileSync(artifact, 'utf8')),
      metadata: { ...JSON.parse(readFileSync(artifact, 'utf8')).metadata, resourceVersion: f.read().objects[2].metadata.resourceVersion },
    })
    assert.equal(actual.mode, 0o600)
    assert.equal(actual.directoryMode, 0o700)
    assert.equal(existsSync(actual.path), false)
    assert.deepEqual(replay.flags, [
      '--server-side', '--dry-run=server', '--force-conflicts=false', '--field-manager=ok-173-breakglass',
      '-f', actual.path, '--show-managed-fields', '-o', 'json',
    ])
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
      "import { readFileSync, rmSync } from 'node:fs'",
      'import { createProcedure, phaseStop } from ' + JSON.stringify(api.url),
      'export async function seed(config, input) {',
      '  const {id, steps, env, targetFails, wrappers, options, removedArtifact, checkFails, stopBefore, stopAfter} = JSON.parse(readFileSync(input))',
      '  let targetChecks = 0',
      '  const beforeApply = () => {',
      '    if (stopBefore) phaseStop(id, "fixture check refused")',
      '    if (targetFails) throw new Error("fixture refusal")',
      '    if (++targetChecks === 2 && removedArtifact) rmSync(removedArtifact)',
      '  }',
      '  const runner = createProcedure({...options, reviewedCheckout: wrappers ?? config.reviewedCheckout, kubeconfig: config.kubeconfig, beforeApply})',
      '  if (checkFails) steps[0].check = () => { throw new Error("fixture caller error") }',
      '  if (stopAfter) steps[0].check = () => phaseStop(id, "fixture check refused")',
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
    f.update((state) => { state.failReadAt = state.reads + 1 })
    const stopped = run({ id: 'pre-change-stop' })
    verify('Real Bash dispatcher classifies STOPs before an apply attempt as exit 2', () => assert.equal(stopped.status, 2, stopped.stderr))
    assert.equal(stopped.stderr.trim(), 'STOP pre-change-stop continuity read failed')
    assert.equal(applies(f).length, 0)
    const changed = run({
      steps: plan('initial-producer', 'initial-console'),
      env: { P1_MANIFEST: f.artifact('producer'), C1_UPGRADE: f.artifact('console') },
      removedArtifact: f.artifact('console'),
    })
    assert.equal(applies(f).length, 1)
    verify('The real shell CLI exits 1 after an apply actually ran', () => assert.equal(changed.status, 1, changed.stderr))
    assert.equal(changed.stderr.trim(), 'STOP g1 artifact must be a regular file')
    const before = run({ id: 'check-before', stopBefore: true })
    assert.equal(before.stderr.trim(), 'STOP check-before fixture check refused')
    assert.equal(before.status, 2, before.stderr)
    assert.equal(applies(f).length, 1)
    const after = run({ id: 'check-after', stopAfter: true })
    assert.equal(after.stderr.trim(), 'STOP check-after fixture check refused')
    assert.equal(after.status, 1, after.stderr)
    assert.equal(applies(f).length, 2)
    const priorApplies = applies(f).length
    const callerStop = run({
      id: 'caller-check-stop', checkFails: true, steps: plan('g0-service-snapshot'),
      env: { G0_SERVICE_SNAPSHOT: f.artifact('callback-snapshot') },
    })
    verify('Real Bash dispatcher classifies STOPs before an apply attempt as exit 2', () => assert.equal(callerStop.status, 2, callerStop.stderr))
    assert.equal(callerStop.stderr.trim(), 'STOP caller-check-stop step check failed g0-service-snapshot')
    assert.equal(applies(f).length, priorApplies)
  } finally {
    rmSync(cliFixture.dir, { recursive: true, force: true })
  }
}
add('stop-exit-class', 'Real Bash dispatcher classifies STOPs before an apply attempt as exit 2', cliCase, '      const error = failure')
add('cli-stop', 'The real shell CLI exits 1 after an apply actually ran', cliCase, '  process.exitCode = 2', true)

add('controller-revision-owner', 'A foreign-owned revision change blocks the next apply despite legitimate controller movement', async (api, dir) => {
  const f = procedureFixture(api, dir)
  f.update(({ objects }) => {
    objects[1].metadata.annotations = { [revision]: '2' }
    objects[1].metadata.managedFields.unshift(
      { ...revisionOwner(), manager: 'foreign-writer' },
      controller({ 'f:status': { 'f:ready': {} } }),
    )
  })
  const error = await outcome(() => afterProducer(f, () => f.update(({ objects }) => {
    objects[1].metadata.resourceVersion = '12'
    objects[1].metadata.annotations[revision] = '3'
    objects[1].status.ready = false
  })))
  effect(() => assert.equal(applies(f).length, 1))
  reason(error, 'STOP g1 unattributed apply movement ' + producerId)
})

const abortSnapshot = (f, runner, id) => runner(id, plan('undo-snapshot'), {
  UNDO_SNAPSHOT: f.artifact(id),
}, { kind: 'abort' })

add('rebaseline-write-order', 'An occupied evidence file leaves the prior baseline in force', async (api, dir) => {
  const f = procedureFixture(api, dir)
  await failedApply(f)
  const file = join(f.options.outputDir, 'rebaseline-1.json')
  writeFileSync(file, 'reserved')
  const error = await outcome(() => f.runner.rebaseline('operator confirmed'))
  reason(error, 'STOP procedure rebaseline evidence write failed')
  assert.equal(readFileSync(file, 'utf8'), 'reserved')
  const abort = await outcome(() => abortSnapshot(f, f.runner, 'abort'))
  effect(() => assert.equal(snapshots(f).length, 0))
  reason(abort, 'STOP abort continuity movement ' + producerId)
}, '        baseline = found\n        writePrivate(path, json(record))')

add('rebaseline-output', 'A replaced evidence parent cannot receive a rebaseline record', async (api, dir) => {
  const f = procedureFixture(api, dir)
  await failedApply(f)
  const displaced = join(dir, 'old-evidence')
  renameSync(f.options.outputDir, displaced)
  symlinkSync(displaced, f.options.outputDir)
  const error = await outcome(() => f.runner.rebaseline('operator confirmed'))
  effect(() => assert.equal(existsSync(join(displaced, 'rebaseline-1.json')), false))
  reason(error, 'STOP procedure rebaseline evidence write failed')
})

add('rebaseline-read', 'A failed rebaseline read writes no evidence and returns a STOP', async (api, dir) => {
  const f = procedureFixture(api, dir)
  await failedApply(f)
  f.update((state) => { state.readStatus = 9 })
  const error = await outcome(() => f.runner.rebaseline('operator confirmed'))
  effect(() => assert.equal(existsSync(join(f.options.outputDir, 'rebaseline-1.json')), false))
  reason(error, 'STOP procedure rebaseline read failed')
  assert.equal(error.code, 'OK170_PHASE_STOP')
})

add('abort-no-baseline', 'An abort after a failed first continuity read must obtain a recorded rebaseline', async (api, dir) => {
  const f = procedureFixture(api, dir)
  f.update((state) => { state.failReadAt = 1 })
  const failed = await outcome(() => f.snapshot('first'))
  reason(failed, 'STOP first continuity read failed')
  const error = await outcome(() => abortSnapshot(f, f.runner, 'abort'))
  effect(() => assert.equal(snapshots(f).length, 0))
  reason(error, 'STOP abort abort rebaseline required')
  await f.runner.rebaseline('operator confirmed')
  await abortSnapshot(f, f.runner, 'retry')
})

add('post-change-exit', 'A phase that ran a wet apply refuses the next invalid artifact with exit class 1', async (api, dir) => {
  const f = procedureFixture(api, dir)
  let checks = 0
  const runner = f.makeRunner({ beforeApply: () => {
    if (++checks === 2) {
      rmSync(f.artifact('console'))
      f.update(({ objects }) => { objects[0].metadata.resourceVersion = '11' })
    }
  } })
  const error = await outcome(() => runner('change', plan('initial-producer', 'initial-console'), {
    P1_MANIFEST: f.artifact('producer'), C1_UPGRADE: f.artifact('console'),
  }))
  reason(error, 'STOP change artifact must be a regular file')
  effect(() => assert.equal(error.code, 'OK170_PHASE_STOP'))
  assert.equal(applies(f).length, 1)
  assert.equal(error.abortBaseline.versions[consoleId].resourceVersion, '11')
  const next = await outcome(() => runner('next', plan('g0-service-snapshot'), { G0_SERVICE_SNAPSHOT: f.artifact('next') }))
  reason(next, 'STOP procedure abort phase required')
  assert.equal(next.code, 'OK170_PHASE_STOP')
  assert.equal(snapshots(f).length, 0)
})

add('phase-options', 'Unreadable phase options create no phase and latch the runner', async (api, dir) => {
  const f = procedureFixture(api, dir)
  const options = { get kind() { throw new Error(marker) } }
  const error = await outcome(() => f.runner('bad', plan('g0-service-snapshot'), {
    G0_SERVICE_SNAPSHOT: f.artifact('snapshot'),
  }, options))
  effect(() => assert.equal(existsSync(f.phase('bad', '')), false))
  reason(error, 'STOP procedure invalid phase options')
  assert.equal(error.code, undefined)
  reason(await outcome(() => f.snapshot('next')), 'STOP procedure abort phase required')
})

regression('unexpected-phase-error', async (api, dir) => {
  const f = procedureFixture(api, dir)
  const error = await outcome(() => f.runner('bad', [null]))
  reason(error, 'STOP bad operation failed')
  assert.equal(error.code, undefined)
  reason(await outcome(() => f.snapshot('next')), 'STOP procedure abort phase required')
  assert.equal(f.calls().length, 0)
})

regression('inspect records a derived check and sends only continuity reads', async (api, dir) => {
  const f = procedureFixture(api, dir)
  let checked = 0
  await f.runner('inspect', [{ command: 'inspect', check(stdout, signal, metadata) {
    checked++
    assert.equal(stdout, '')
    assert.equal(signal.aborted, false)
    assert.deepEqual(metadata, { stderrNonEmpty: false, before: evidenceBefore() })
    function evidenceBefore() {
      return Object.fromEntries(identities.map(([kind, name]) => [kind + '/' + name, {
        resourceVersion: '10', generation: ['Service', 'ConfigMap'].includes(kind) ? null : 1,
      }]))
    }
  } }])
  assert.equal(checked, 1)
  assert.equal(f.calls().length, 2)
  assert.ok(f.calls().every(({ op, flags }) => op === 'get' && flags[0] === 'deployment/ok-console'))
  assert.deepEqual(JSON.parse(readFileSync(f.phase('inspect', 'exit-codes.json'))), [{ command: 'inspect', derived: 225 }])
})

regression('check metadata carries warnings and the opening continuity state', async (api, dir) => {
  const f = procedureFixture(api, dir)
  f.update((state) => { state.warning = true })
  let metadata
  await f.runner('undo-check', [{ command: 'g0-undo-dry-run', check: (_stdout, _signal, result) => { metadata = result } }], {
    HANDOVER_UNDO_ARTIFACT: f.artifact('undo-artifact'), UNDO_DRY_RUN: f.artifact('private-result'),
  })
  assert.equal(metadata.stderrNonEmpty, true)
  assert.deepEqual(metadata.before, evidence(f, 'undo-check')[0].before)
  assert.equal(metadata.before[serviceId].resourceVersion, '10')
})

for (const command of ['recovery-bootstrap', 'recovery-post']) {
  regression(command + ' validates its extract before sending', async (api, dir) => {
    const f = procedureFixture(api, dir)
    reason(await outcome(() => f.makeRunner()('missing', plan(command))), 'STOP missing missing procedure environment')
    reason(await outcome(() => f.makeRunner()('relative', plan(command), { ARTIFACT: 'relative.json' })), 'STOP relative artifact must be absolute')
    reason(await outcome(() => f.makeRunner()('directory', plan(command), { ARTIFACT: dir })), 'STOP directory artifact must be a regular file')
    assert.equal(f.calls().length, 0)
    assert.equal(existsSync(f.paths.bash), false)
    const input = f.artifact('console')
    await f.makeRunner()('valid', plan(command), { ARTIFACT: input })
    assert.deepEqual(applies(f).at(-1).flags, ['--server-side', '--field-manager=ok-172-live', '-f', input])
  })
}

regression('onAttempt runs before a request whose response is lost', async (api, dir) => {
  const f = procedureFixture(api, dir)
  f.update((state) => { state.failAfterApply = 17 })
  let attempted = 0
  const error = await outcome(() => f.runner('lost', [{
    command: 'initial-producer',
    onAttempt() { assert.equal(applies(f).length, 0); attempted++ },
    check() { assert.fail('a lost response cannot confirm the apply') },
  }], { P1_MANIFEST: f.artifact('producer') }))
  reason(error, 'STOP lost command failed initial-producer')
  assert.equal(error.code, 'OK170_PHASE_STOP')
  assert.equal(attempted, 1)
  assert.equal(applies(f).length, 1)
  assert.equal(evidence(f, 'lost')[0].returned[producerId].resourceVersion, '11')
})

regression('read-only-without-target-check', async (api, dir) => {
  const f = procedureFixture(api, dir)
  const runner = f.makeRunner({ beforeApply: undefined })
  await runner('read', plan('g0-service-snapshot'), { G0_SERVICE_SNAPSHOT: f.artifact('snapshot') })
  assert.equal(snapshots(f).length, 1)
  assert.equal(applies(f).length, 0)
})

async function concurrentChange(api, dir, check) {
  const f = procedureFixture(api, dir)
  let started, release
  const ready = new Promise((resolve) => { started = resolve })
  const hold = new Promise((resolve) => { release = resolve })
  const first = outcome(() => afterProducer(f, () => { started(); return hold }))
  await Promise.race([ready, first])
  const second = await outcome(() => f.snapshot('concurrent'))
  release()
  await first
  reason(second, 'STOP procedure phase active')
  assert.equal(second.code, 'OK170_PHASE_STOP')
  await check(f)
}

add('latch-active', 'A rejected concurrent phase after a wet apply latches subsequent normal phases', (api, dir) =>
  concurrentChange(api, dir, async (f) => {
    const error = await outcome(() => f.snapshot('next'))
    effect(() => assert.equal(snapshots(f).length, 0))
    reason(error, 'STOP procedure abort phase required')
  }))

add('concurrent-step', 'Once latched, the in-flight phase starts no further approved commands', (api, dir) =>
  concurrentChange(api, dir, (f) => effect(() => assert.equal(applies(f).length, 1))))

const gatePlans = {
  PRE_H_ALLOWLIST: ['pre-h-inventory', ['PRE_H_ALLOWLIST']],
  POST_H_ALLOWLIST: ['post-h-inventory', ['POST_H_ALLOWLIST']],
  RELEASE_SELECTED: ['release-dry-run', ['PRE_H_SNAPSHOT', 'RELEASE_SELECTED', 'HANDOVER_ARTIFACT']],
  PRE_H_SNAPSHOT: ['release-dry-run', ['PRE_H_SNAPSHOT', 'RELEASE_SELECTED', 'HANDOVER_ARTIFACT']],
  UNDO_SELECTED: ['adopt-dry-run', ['UNDO_SNAPSHOT', 'UNDO_SELECTED', 'HANDOVER_UNDO_ARTIFACT']],
  UNDO_SNAPSHOT: ['adopt-dry-run', ['UNDO_SNAPSHOT', 'UNDO_SELECTED', 'HANDOVER_UNDO_ARTIFACT']],
}

function gateInput(f, name, value) {
  const [command, names] = gatePlans[name]
  return f.runner('gate', plan(command), Object.fromEntries(names.map((key) => [key, key === name ? value : f.input(key)])))
}

for (const name of Object.keys(gatePlans)) {
  regression('gate-input-' + name, async (api, dir) => {
    const f = procedureFixture(api, dir)
    const error = await outcome(() => gateInput(f, name, '/dev/stdin'))
    assert.equal(f.calls().length, 0)
    assert.equal(existsSync(f.phase('gate', '')), false)
    reason(error, 'STOP gate gate input must be a regular file')
  })
}

for (const [id, value, expected] of [
  ['dash', () => '-', 'must be absolute'],
  ['relative', (f) => relative(process.cwd(), f.input('allowlist')), 'must be absolute'],
  ['directory', (_f, dir) => dir, 'must be a regular file'],
]) {
  regression('gate-input-' + id, async (api, dir) => {
    const f = procedureFixture(api, dir)
    const error = await outcome(() => gateInput(f, 'PRE_H_ALLOWLIST', value(f, dir)))
    assert.equal(f.calls().length, 0)
    reason(error, 'STOP gate gate input ' + expected)
  })
}

add('input-parent', 'A regular gate input under a symlink parent is refused before planning completes', async (api, dir) => {
  const f = procedureFixture(api, dir)
  const path = f.input('allowlist')
  const link = join(dir, 'link')
  symlinkSync(dir, link)
  const error = await outcome(() => gateInput(f, 'PRE_H_ALLOWLIST', join(link, path.slice(dirname(path).length + 1))))
  effect(() => assert.equal(f.calls().length, 0))
  reason(error, 'STOP gate gate input has a symlink parent')
})

regression('gate-input-rechecked', async (api, dir) => {
  const f = procedureFixture(api, dir)
  const path = f.input('allowlist')
  let checked = false
  const error = await outcome(() => f.runner('gate', [
    { command: 'g0-service-snapshot', check: () => rmSync(path) },
    { command: 'pre-h-inventory', check: () => { checked = true } },
  ], { G0_SERVICE_SNAPSHOT: f.artifact('first'), PRE_H_ALLOWLIST: path }))
  assert.equal(checked, false)
  assert.equal(snapshots(f).length, 1)
  reason(error, 'STOP gate gate input must be a regular file')
})

async function replayRoot(api, dir, kind) {
  const f = procedureFixture(api, dir)
  writeFileSync(f.artifact('producer'), JSON.stringify({ metadata: { resourceVersion: '10' } }))
  const previous = process.env.TMPDIR
  const root = kind === 'evidence' ? f.options.outputDir : kind === 'link' ? join(dir, 'link') : relative(process.cwd(), dir)
  if (kind === 'link') symlinkSync(f.options.outputDir, root)
  process.env.TMPDIR = root
  let error
  try { error = await outcome(() => producer(f)) }
  finally {
    if (previous === undefined) delete process.env.TMPDIR
    else process.env.TMPDIR = previous
  }
  return { error, replayed: f.calls().some(({ flags }) => flags.includes('--dry-run=server')) }
}

add('replay-private-root', 'A replay never sends a private file under evidence or through a symlink into it', async (api, dir) => {
  const { error, replayed } = await replayRoot(api, dir, 'evidence')
  effect(() => assert.equal(replayed, false))
  reason(error, 'STOP g1 private output inside evidence')
})

regression('replay-private-symlink', async (api, dir) => {
  const { error, replayed } = await replayRoot(api, dir, 'link')
  assert.equal(replayed, false)
  reason(error, 'STOP g1 symlink output')
})

add('replay-private-path', 'A relative temp path cannot put the derived request in a cwd-relative location', async (api, dir) => {
  const { error, replayed } = await replayRoot(api, dir, 'relative')
  effect(() => assert.equal(replayed, false))
  reason(error, 'STOP g1 private output must be absolute')
})

regression('private-output-different-device', async (api, dir) => {
  const f = procedureFixture(api, dir)
  const parent = join(dir, 'private')
  mkdirSync(parent)
  const output = join(parent, 'snapshot.json')
  const original = fs.lstatSync
  const evidence = original(f.options.outputDir)
  // Inode numbers are only unique on a device. Model a second mount with the same number.
  fs.lstatSync = (path, options) => {
    const stat = original(path, options)
    if (path === parent) {
      stat.ino = evidence.ino
      stat.dev = evidence.dev + 1
    }
    return stat
  }
  syncBuiltinESMExports()
  try {
    await f.snapshot('private', output)
    assert.equal(existsSync(output), true)
  } finally {
    fs.lstatSync = original
    syncBuiltinESMExports()
  }
})

async function mutations() {
  const results = ['| Guard site | Selected test | Specific assertion | Outcome |', '|---|---|---|---|']
  let failed = false
  const rows = procedureCases.filter(({ proof }) => proof)
  const sourceFor = (row) => row.cli ? cliSource : row.id.startsWith('procedure-observe-') ? observeSource : source
  for (const path of [source, observeSource, cliSource]) {
    const sites = [...readFileSync(path, 'utf8').matchAll(/\/\/ guard: (procedure-\S+)/g)].map((match) => match[1])
    assert.deepEqual(sites.sort(), rows.filter((row) => sourceFor(row) === path).map(({ id }) => id).sort())
  }
  for (const row of rows) {
    const dir = mkdtempSync(join(tmpdir(), 'ok170-procedure-mutation-'))
    try {
      const original = sourceFor(row)
      const lines = readFileSync(original, 'utf8').split('\n')
      const index = lines.findIndex((line) => line.endsWith('// guard: ' + row.id))
      assert.ok(index >= 0, row.id)
      const back = row.replacement?.back ?? 0
      const replacement = typeof row.replacement === 'string' ? row.replacement : row.replacement?.text ?? ''
      lines.splice(index - back, back + 1, replacement)
      const mutant = join(dir, row.cli ? 'mutant.sh' : original.split('/').at(-1))
      writeFileSync(mutant, lines.join('\n'))
      if (!row.cli) {
        for (const name of ['config.mjs', 'seed.mjs', 'common.mjs', 'procedure-observe.mjs']) {
          if (name !== original.split('/').at(-1)) symlinkSync(resolve(dirname(source), name), join(dir, name))
        }
        if (original === observeSource) writeFileSync(join(dir, 'procedure.mjs'), readFileSync(source))
      }
      const url = pathToFileURL(row.cli ? source : join(dir, 'procedure.mjs')).href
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
  console.log('PROCEDURE_MUTATIONS: ' + results.filter((row) => row.endsWith('| Caught |')).length + '/' + rows.length + ' KILLED')
  if (failed) process.exitCode = 1
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  if (process.argv[2] === '--mutations') await mutations()
  else if (process.argv[2] === '--callsites') {
    // The run fixture imports this module for its real createProcedure harness.
    import('./run-cases.mjs').then(({ procedureCallsiteCampaign }) => procedureCallsiteCampaign()).catch((error) => {
      console.error(error)
      process.exitCode = 1
    })
  }
}
