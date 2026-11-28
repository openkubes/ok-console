import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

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
fs.appendFileSync(log, JSON.stringify({ op, flags }) + '\\n')
const state = JSON.parse(fs.readFileSync(statePath, 'utf8'))
const save = () => fs.writeFileSync(statePath, JSON.stringify(state))
const emit = (value) => console.log(JSON.stringify(value))
if (op === 'get' && flags[0] === 'deployment/ok-console') {
  state.reads++
  if (state.reads === state.bumpAt) {
    const obj = state.objects[state.bumpObject ?? 0]
    obj.metadata.resourceVersion = String(Number(obj.metadata.resourceVersion) + 1)
    if (state.bumpStatus) obj.status.ready = false
    if (state.bumpGeneration) obj.metadata.generation++
    if (state.bumpUid) obj.metadata.uid = 'duplicate-new-uid'
  }
  save()
  emit({ kind: 'List', items: state.objects })
  if (state.readStatus) process.exitCode = state.readStatus
} else if (op === 'get' && flags[0] === 'service') {
  emit(state.objects[2])
  if (state.commandStatus) process.exitCode = state.commandStatus
} else if (op === 'apply') {
  if (flags.includes('--dry-run=server')) {
    emit(state.objects[2])
    if (state.warning) console.error(${JSON.stringify(marker)})
  } else {
    if (!flags.includes('-o') || flags.at(-1) !== 'json') process.exit(91)
    const artifact = flags[flags.indexOf('-f') + 1]
    if (artifact === '-' && fs.readFileSync(0, 'utf8') !== 'fixture-request-body') process.exit(95)
    const index = flags.some((flag) => flag === '--field-manager=ok-173-breakglass') ? 2 :
      artifact.includes('console') ? 0 : artifact.includes('withdraw') ? 2 : 1
    const obj = state.objects[state.returnWrongObject ? (index + 2) % state.objects.length : index]
    obj.metadata.resourceVersion = String(Number(obj.metadata.resourceVersion) + 1)
    if (obj.metadata.generation !== undefined) obj.metadata.generation += state.generationJump ?? 1
    if (state.returnWrongUid) obj.metadata.uid = 'other-uid'
    save()
    emit(obj)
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
    path: dir + ':' + process.env.PATH,
  }
  const calls = () => existsSync(paths.calls) ? readFileSync(paths.calls, 'utf8').trim().split('\n').map(JSON.parse) : []
  const phase = (id, name) => join(outputDir, 'phase-' + id, name)
  const runner = api.createProcedure(options)
  const snapshot = (id, snap = artifact(id)) => runner(id, plan('g0-service-snapshot'), { G0_SERVICE_SNAPSHOT: snap })
  return { paths, artifact, runner, snapshot, options, update, calls, phase }
}

function cliCase(api, dir, cli = cliSource) {
  const target = join(dir, 'rehearse-ok170-disposable.sh')
  const modules = join(dir, 'rehearse-ok170')
  mkdirSync(modules)
  writeFileSync(target, readFileSync(cli))
  writeFileSync(join(modules, 'config.mjs'), "export const loadConfig = (path) => { if (path === 'invalid') throw new Error('STOP config refused'); return { path } }")
  writeFileSync(join(modules, 'seed.mjs'), `
    import { ProcedureStop, loadWrapper } from ${JSON.stringify(api.url)}
    export const seed = ({ path }) => {
      if (path === 'wrapper') loadWrapper('/missing-reviewed-checkout')
      throw new ProcedureStop('g1', 'command failed')
    }
  `)
  const invoke = (...args) => spawnSync('bash', [target, ...args], { encoding: 'utf8' })
  const phase = invoke('seed', 'valid', 'output')
  assert.equal(phase.status, 1, phase.stderr)
  assert.equal(phase.stderr.trim(), 'STOP g1 command failed')
  const config = invoke('seed', 'invalid', 'output')
  assert.equal(config.status, 2)
  assert.equal(config.stderr.trim(), 'STOP config refused')
  const wrapper = invoke('seed', 'wrapper', 'output')
  assert.equal(wrapper.status, 2)
  assert.equal(wrapper.stderr.trim(), 'STOP procedure wrapper-drift')
  assert.equal(invoke('seed').status, 2)
}

const rejected = (run, reason) => assert.rejects(run, (error) => error.message.endsWith(reason))
export const procedureCases = []
const add = (id, run, replacement = '', cli = false) => procedureCases.push({ id: 'procedure-' + id, run, replacement, cli })

add('wrapper', async (api, dir) => {
  const f = procedureFixture(api, dir)
  writeFileSync(f.paths.doc, reviewed.replace('KUBECTL_KUBERC=false', 'KUBECTL_KUBERC=folse'))
  await rejected(() => f.snapshot('p0'), 'STOP procedure wrapper-drift')
  assert.equal(f.calls().length, 0)
})

add('output-link', async (api, dir) => {
  const f = procedureFixture(api, dir)
  const link = join(dir, 'parent-link')
  symlinkSync(f.options.outputDir, link)
  const runner = api.createProcedure({ ...f.options, outputDir: link })
  await rejected(() => runner('p0', plan('g0-service-snapshot'), { G0_SERVICE_SNAPSHOT: f.artifact('snapshot') }), 'symlink output')
  symlinkSync(join(dir, 'absent'), f.phase('p0', ''))
  await rejected(() => f.snapshot('p0'), 'symlink output')
  assert.equal(f.calls().length, 0)
})

add('output-exists', async (api, dir) => {
  const f = procedureFixture(api, dir)
  mkdirSync(f.phase('p0', ''))
  await rejected(() => f.snapshot('p0'), 'output exists')
  assert.equal(f.calls().length, 0)
})

add('output-exclusive', async (api, dir) => {
  const f = procedureFixture(api, dir)
  const path = f.phase('p0', 'commands.txt')
  const check = () => writeFileSync(path, 'prior contents')
  await rejected(() => f.runner('p0', [{ command: 'g0-service-snapshot', check }], { G0_SERVICE_SNAPSHOT: f.artifact('snapshot') }), 'write failed')
  assert.equal(readFileSync(path, 'utf8'), 'prior contents')
}, "  const fd = openSync(path, 'w', 0o600)")

add('steps', async (api, dir) => {
  const f = procedureFixture(api, dir)
  await rejected(() => f.runner('p0', []), 'steps required')
})

add('command', async (api, dir) => {
  const f = procedureFixture(api, dir)
  for (const id of [`G0_SERVICE_SNAPSHOT=${marker}`, f.artifact('snapshot'), 'constructor']) {
    await rejected(() => f.runner('p0', plan(id)), 'unreviewed command')
  }
  assert.equal(existsSync(f.phase('p0', 'commands.txt')), false)
})

add('env-missing', async (api, dir) => {
  const f = procedureFixture(api, dir)
  for (const env of [{}, { P1_MANIFEST: '' }, { P1_MANIFEST: null }]) {
    await rejected(() => f.runner('g1', plan('initial-producer'), env), 'missing procedure environment')
  }
  assert.equal(f.calls().length, 0)
})

add('env-extra', async (api, dir) => {
  const f = procedureFixture(api, dir)
  const env = { G0_SERVICE_SNAPSHOT: f.artifact('snapshot'), P1_MANIFEST: f.artifact('producer'), PATH: marker }
  await rejected(() => f.runner('p0', plan('g0-service-snapshot'), env), 'extra procedure environment')
  assert.equal(f.calls().length, 0)
})

add('version-identity', async (api, dir) => {
  const invalid = [
    (objects) => { objects[0].metadata.namespace = 'foreign' },
    (objects) => { objects.push(objects[0]) },
    (objects) => { objects[0].metadata.name = 'foreign' },
  ]
  for (const [i, mutate] of invalid.entries()) {
    const sub = join(dir, 'case-' + i)
    mkdirSync(sub)
    const f = procedureFixture(api, sub)
    f.update(({ objects }) => mutate(objects))
    await rejected(() => f.snapshot('p0'), 'invalid continuity response')
  }
})

add('version-metadata', async (api, dir) => {
  const f = procedureFixture(api, dir)
  const invalid = [
    { resourceVersion: null }, { resourceVersion: '' }, { resourceVersion: 10 },
    { uid: '' }, { generation: undefined }, { generation: -1 }, { generation: '1' },
  ]
  for (const [i, overlay] of invalid.entries()) {
    f.update((s) => Object.assign(s.objects[0].metadata, { generation: 1, resourceVersion: '10', uid: 'object-0' }, overlay))
    await rejected(() => f.snapshot('p' + i), 'invalid continuity response')
  }
}, { back: 2 })

add('movement', async (api, dir) => {
  for (const [mode, bumpStatus, bumpGeneration] of [
    ['status', true, false], ['resource-version', false, false], ['generation', false, true], ['uid', false, false],
  ]) {
    const sub = join(dir, mode)
    mkdirSync(sub)
    const f = procedureFixture(api, sub)
    f.update((s) => Object.assign(s, { bumpAt: 3, bumpStatus, bumpGeneration, bumpUid: mode === 'uid' }))
    await f.snapshot('p0')
    await rejected(() => f.snapshot('next'), 'STOP next continuity movement ' + consoleId)
    assert.equal(f.calls().filter(({ op, flags }) => op === 'get' && flags[0] === 'service').length, 1)
  }
})

add('attribution', async (api, dir) => {
  const changes = [
    (item) => { item.spec.selector = { changed: true } },
    (item) => { item.metadata.labels = { foreign: 'label' } },
    (item) => { item.metadata.managedFields.push({ manager: 'foreign-owner', operation: 'Apply' }) },
    null,
  ]
  for (const [index, mutate] of changes.entries()) {
    const sub = join(dir, String(index))
    mkdirSync(sub)
    const f = procedureFixture(api, sub)
    const check = () => f.update(({ objects }) => {
      const service = objects[2]
      service.metadata.resourceVersion = '12'
      if (mutate) {
        mutate(service)
        service.status.ready = false
      }
    })
    await rejected(() => f.runner('g3', [{ command: 'withdraw', check }], { WITHDRAW: f.artifact('withdraw') }), 'unattributed apply movement ' + serviceId)
  }
})

add('kubectl-stderr', async (api, dir) => {
  const f = procedureFixture(api, dir)
  f.update((s) => { s.warning = true })
  await rejected(() => f.runner('p0', plan('g0-undo-dry-run'), {
    HANDOVER_UNDO_ARTIFACT: f.artifact('undo'), UNDO_DRY_RUN: f.artifact('dry-run'),
  }), 'command failed g0-undo-dry-run')
  assert.ok(!readFileSync(f.phase('p0', 'exit-codes.json'), 'utf8').includes(marker))
})

add('read-status', async (api, dir) => {
  const f = procedureFixture(api, dir)
  f.update((s) => { s.readStatus = 9 })
  await rejected(() => f.snapshot('p0'), 'continuity read failed')
})

add('read-complete', async (api, dir) => {
  const f = procedureFixture(api, dir)
  f.update((s) => { s.objects.pop() })
  await rejected(() => f.snapshot('p0'), 'incomplete continuity response')
})

add('apply-identity', async (api, dir) => {
  for (const fault of ['returnWrongObject', 'returnWrongUid']) {
    const sub = join(dir, fault)
    mkdirSync(sub)
    const f = procedureFixture(api, sub)
    f.update((s) => { s[fault] = true })
    await rejected(() => f.runner('g1', plan('initial-producer'), { P1_MANIFEST: f.artifact('producer') }), 'unexpected apply response identity')
  }
})

add('apply-missing', async (api, dir) => {
  const f = procedureFixture(api, dir)
  const gate = join(dir, 'deploy/kubernetes/ok170-gates.mjs')
  writeFileSync(gate, 'console.log("PASS without an apply")')
  const runner = api.createProcedure({ ...f.options, gateSha256: createHash('sha256').update(readFileSync(gate)).digest('hex') })
  await rejected(() => runner('ph1', plan('release'), {
    PRE_H_SNAPSHOT: f.artifact('snapshot'), RELEASE_SELECTED: f.artifact('selected'), HANDOVER_ARTIFACT: f.artifact('handover'),
  }), 'missing apply response versions')
  const evidence = JSON.parse(readFileSync(f.phase('ph1', 'outputs/continuity.json'), 'utf8'))
  assert.equal(evidence[0].after[serviceId].resourceVersion, '10')
})

add('apply-generation', async (api, dir) => {
  const f = procedureFixture(api, dir)
  f.update((s) => { s.generationJump = 2 })
  await rejected(() => f.runner('g1', plan('initial-producer'), { P1_MANIFEST: f.artifact('producer') }), 'unexplained apply generation')
}, { back: 1 })

add('open-baseline', async (api, dir) => {
  const f = procedureFixture(api, dir)
  f.update((s) => { s.failAfterApply = 17 })
  await rejected(() => f.runner('g1', plan('initial-producer'), { P1_MANIFEST: f.artifact('producer') }), 'command failed initial-producer')
  await rejected(() => f.snapshot('next'), 'continuity movement ' + producerId)
  assert.equal(f.calls().filter(({ op, flags }) => op === 'get' && flags[0] === 'service').length, 0)
})

add('phase-id', async (api, dir) => {
  const f = procedureFixture(api, dir)
  await rejected(() => f.snapshot('nested/../p0'), 'invalid phase id')
})

add('phase-reuse', async (api, dir) => {
  const f = procedureFixture(api, dir)
  const first = f.snapshot('p0')
  // Await the refused request while the first phase still owns the shell.
  try { await rejected(() => f.runner('concurrent', plan('g0-service-snapshot')), 'phase id reused or phase active') }
  finally { await first }
  rmSync(f.phase('p0', ''), { recursive: true })
  await rejected(() => f.snapshot('p0', f.artifact('new-snapshot')), 'phase id reused or phase active')
})

add('ph2', async (api, dir) => {
  const f = procedureFixture(api, dir)
  await f.snapshot('p0')
  await rejected(() => f.snapshot('ph2'), 'fresh post-pu baseline required')
  await f.snapshot('pu')
  await rejected(() => f.snapshot('ph2'), 'fresh post-pu baseline required')
})

add('kubectl-stdin', async (api, dir) => {
  const f = procedureFixture(api, dir)
  const result = await f.runner('ph1', plan('release'), {
    PRE_H_SNAPSHOT: f.artifact('snapshot'), RELEASE_SELECTED: f.artifact('selected'), HANDOVER_ARTIFACT: f.artifact('handover'),
  }).catch(() => null)
  assert.equal(result?.[0].returned[serviceId].resourceVersion, '11')
}, '    env: { ...env, PATH: OK170_REAL_PATH },')

add('kubeconfig', (api, dir) => {
  const f = procedureFixture(api, dir)
  assert.throws(() => api.createProcedure({ ...f.options, kubeconfig: undefined }), /STOP target absolute single kubeconfig path required/)
  assert.equal(f.calls().length, 0)
})

add('target', async (api, dir) => {
  const f = procedureFixture(api, dir)
  const runner = api.createProcedure({ ...f.options, beforeApply: undefined })
  await rejected(() => runner('g1', plan('initial-producer'), { P1_MANIFEST: f.artifact('producer') }), 'target check required')
  assert.equal(f.calls().length, 0)
})

add('target-after-change', async (api, dir) => {
  const f = procedureFixture(api, dir)
  const refusing = api.createProcedure({ ...f.options, beforeApply: () => { throw new Error(marker) } })
  const first = () => refusing('g1', plan('initial-producer'), { P1_MANIFEST: f.artifact('producer') })
  await assert.rejects(first, (error) => error.code === undefined && error.message === 'STOP target phase recheck failed')
  assert.equal(f.calls().length, 0)

  let rechecks = 0
  const runner = api.createProcedure({ ...f.options, beforeApply: () => { if (++rechecks === 2) throw new Error(marker) } })
  await assert.rejects(
    () => runner('apply', plan('initial-producer', 'initial-console'), { P1_MANIFEST: f.artifact('producer'), C1_UPGRADE: f.artifact('console') }),
    (error) => error.code === 'OK170_PHASE_STOP' && error.message === 'STOP apply target recheck failed',
  )
  assert.equal(f.calls().filter(({ op }) => op === 'apply').length, 1)
})

add('private-path', async (api, dir) => {
  const f = procedureFixture(api, dir)
  await rejected(() => f.snapshot('p0', '.'), 'private output must be absolute')
})

add('private-evidence', async (api, dir) => {
  const f = procedureFixture(api, dir)
  const raw = join(f.options.outputDir, 'raw-snapshot.json')
  await rejected(() => f.snapshot('p0', raw), 'private output inside evidence')
  assert.equal(existsSync(raw), false)
})

add('command-status', async (api, dir) => {
  const f = procedureFixture(api, dir)
  f.update((s) => { s.commandStatus = 17 })
  await rejected(() => f.snapshot('p0'), 'STOP p0 command failed g0-service-snapshot')
  assert.deepEqual(JSON.parse(readFileSync(f.phase('p0', 'exit-codes.json'), 'utf8')), [{ command: 'g0-service-snapshot', status: 17 }])
})

add('step-check', async (api, dir) => {
  const f = procedureFixture(api, dir)
  const check = () => { throw new Error(marker) }
  await rejected(() => f.runner('p0', [{ command: 'g0-service-snapshot', check }], { G0_SERVICE_SNAPSHOT: f.artifact('snapshot') }), 'step check failed g0-service-snapshot')
})

add('time-bound', async (api, dir) => {
  const f = procedureFixture(api, dir)
  const now = performance.now.bind(performance)
  let advance = 0
  Object.defineProperty(performance, 'now', { configurable: true, value: () => now() + advance })
  try {
    const check = () => { advance = 31_000 }
    await rejected(() => f.runner('g3', [{ command: 'withdraw', check }], { WITHDRAW: f.artifact('withdraw') }), 'time bound exceeded')
  } finally {
    delete performance.now
  }
})

add('check-timeout', async (api, dir) => {
  const f = procedureFixture(api, dir)
  const now = performance.now.bind(performance)
  let reads = 0, cancelled = false
  Object.defineProperty(performance, 'now', { configurable: true, value: () => now() + (++reads > 2 ? 29_300 : 0) })
  const beforeApply = (signal) => new Promise((resume) => {
    const timer = setTimeout(resume, 1_200)
    signal.addEventListener('abort', () => { cancelled = true; clearTimeout(timer); resume() }, { once: true })
  })
  try {
    const runner = api.createProcedure({ ...f.options, beforeApply })
    await rejected(() => runner('g3', plan('withdraw'), { WITHDRAW: f.artifact('withdraw') }), 'phase check timed out')
    assert.equal(cancelled, true)
    assert.equal(f.calls().length, 0)
  } finally {
    delete performance.now
  }
})

add('cli-stop', cliCase, '  process.exitCode = 2', true)

export async function positiveProcedure(api, dir) {
  const f = procedureFixture(api, dir)
  const targetChecks = []
  const runner = api.createProcedure({ ...f.options, beforeApply: () => targetChecks.push(f.calls().length) })
  f.update((s) => Object.assign(s, { bumpAt: 3, bumpObject: 1, bumpStatus: true }))
  const bumpOnApply = (value) => {
    assert.ok(value.includes(marker))
    f.update((s) => {
      s.objects[1].metadata.resourceVersion = '12'
      const producer = s.objects[1]
      producer.status.updatedReplicas = 1
      producer.metadata.annotations = { 'deployment.kubernetes.io/revision': '2' }
      producer.metadata.managedFields.push({
        manager: 'kube-controller-manager', operation: 'Update', time: '2026-11-28T00:00:00Z',
        fieldsV1: { 'f:metadata': { 'f:annotations': { 'f:deployment.kubernetes.io/revision': {} } } },
      })
    })
  }
  const rows = await runner('g1', [
    { command: 'initial-producer', check: bumpOnApply }, { command: 'initial-console' },
  ], { P1_MANIFEST: f.artifact('producer'), C1_UPGRADE: f.artifact('console') })
  assert.equal(rows[0].before[producerId].resourceVersion, '10')
  assert.deepEqual(rows[0].returned[producerId], { generation: 2, resourceVersion: '11' })
  assert.equal(rows[0].attributed[producerId].resourceVersion, '12')
  assert.equal(rows[1].sincePrevious[producerId].resourceVersion, '13')
  assert.equal(rows[1].before[producerId].resourceVersion, '13')
  assert.equal(rows[1].returned[consoleId].resourceVersion, '11')
  assert.equal(rows[1].before[serviceId].generation, null)
  assert.equal(Object.keys(rows[0].after).length, 5)
  assert.deepEqual(targetChecks, [0, 3])
  assert.equal(readFileSync(f.paths.bash, 'utf8'), 'shell\n')
  const program = readFileSync(f.paths.program, 'utf8')
  assert.ok(program.includes('export ARTIFACT="$C1_UPGRADE"'))
  assert.ok(program.includes('k apply --server-side --field-manager=ok-172-live -f "$P1_MANIFEST"'))
  assert.ok(program.includes('k apply --server-side --field-manager="$PROCEDURE_MANAGER" -f "$ARTIFACT"'))
  assert.ok(!program.includes(dir) && !program.includes(marker))
  const ledger = f.calls()
  const snapshots = ledger.filter(({ op }) => op === 'get')
  assert.equal(snapshots.length, 4)
  for (const { flags } of snapshots) {
    assert.deepEqual(flags, [...identities.map(([kind, name]) => kind.toLowerCase() + '/' + name), '--show-managed-fields', '-o', 'json'])
  }
  const applies = ledger.filter(({ op }) => op === 'apply')
  assert.deepEqual(applies.map(({ flags }) => flags), ['producer', 'console'].map((name) => [
    '--server-side', '--field-manager=ok-172-live', '-f', f.artifact(name), '--show-managed-fields', '-o', 'json',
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

async function mutations() {
  const results = [
    '| Guard line | Selected test | Result |',
    '|---|---|---|',
  ]
  let failed = false
  for (const row of procedureCases) {
    const dir = mkdtempSync(join(tmpdir(), 'ok170-procedure-mutation-'))
    try {
      const original = row.cli ? cliSource : source
      const lines = readFileSync(original, 'utf8').split('\n')
      const index = lines.findIndex((line) => line.endsWith('// guard: ' + row.id))
      assert.ok(index >= 0, row.id)
      const back = row.replacement?.back ?? 0
      lines.splice(index - back, back + 1, typeof row.replacement === 'string' ? row.replacement : '')
      const mutant = join(dir, row.cli ? 'mutant.sh' : 'procedure.mjs')
      writeFileSync(mutant, lines.join('\n'))
      if (!row.cli) symlinkSync(resolve(dirname(source), 'config.mjs'), join(dir, 'config.mjs'))
      const url = pathToFileURL(row.cli ? source : mutant).href
      const api = { ...await import(url), url }
      let result = 'SURVIVED'
      try {
        await row.run(api, dir, row.cli ? mutant : undefined)
      } catch (error) {
        if (error.code !== 'ERR_ASSERTION') throw error
        result = 'FAIL as expected'
        console.error(row.id + ': ' + error.message)
      }
      if (result === 'SURVIVED') failed = true
      results.push(`| ${original.split('/').at(-1)}:${index + 1 - back} | ${row.id} | ${result} |`)
    } finally { rmSync(dir, { recursive: true, force: true }) }
  }
  console.log(results.join('\n'))
  if (failed) process.exitCode = 1
}

if (process.argv[1] === fileURLToPath(import.meta.url) && process.argv[2] === '--mutations') await mutations()
