import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import * as runApi from '../../rehearse-ok170/run.mjs'
import * as procedure from '../../rehearse-ok170/procedure.mjs'
import { verifySums } from '../../rehearse-ok170/binding.mjs'
import { deleteCreatedObjects } from '../../rehearse-ok170/target.mjs'
import { fixture, modules, source, uniqueMutationSite } from './guards.mjs'
import { procedureFixture } from './procedure-cases.mjs'

const cli = fileURLToPath(new URL('../../rehearse-ok170-disposable.sh', import.meta.url))
const nonce = 'ab'.repeat(16)
const breakglass = { manager: 'ok-173-breakglass', operation: 'Apply', fieldsV1: { 'f:spec': {} } }
const active = { manager: 'ok-172-live', operation: 'Apply', fieldsV1: { 'f:spec': {} } }
const service = 'Service/observed-state-producer'
const epoch = (value) => ({ name: 'OK_CONSOLE_SESSION_EPOCH', value })
const params = { applyPath: 'EMERGENCY_C_MANIFEST', prior: 'C0', epoch: 'unused' }
const opening = () => ({
  apiVersion: 'v1', kind: 'Service', metadata: { name: 'observed-state-producer', uid: 'uid', resourceVersion: '100', generation: 1, managedFields: [breakglass, active] },
  spec: { clusterIP: '192.0.2.2', ports: [{ port: 443 }], selector: { app: 'producer' } },
})

function routing(dir, { before = false, fault, failure, retry = false } = {}) {
  const original = opening()
  let live = opening()
  if (fault !== 'intact') live.metadata.managedFields = [active]
  if (fault === 'unapproved-opening') original.metadata.managedFields = [active]
  live.metadata.resourceVersion = '400'
  if (fault === 'uid') live.metadata.uid = 'foreign'
  if (fault === 'generation') live.metadata.generation++
  if (fault === 'values') live.spec.ports = []
  if (fault === 'shape') live.metadata.managedFields = null
  if (fault === 'owner') live.metadata.managedFields = [{ ...active, manager: 'other' }]
  const workloads = {
    'Deployment/ok-console': deployment('ok-console', 'console', retry ? 'image-C1' : 'image-C0', fault === 'epoch' ? 'unused' : 'old'),
    'Deployment/observed-state-producer': deployment('observed-state-producer', 'producer', 'image-P0'),
  }
  function deployment(name, app, image, value) {
    return { kind: 'Deployment', metadata: { name }, spec: { template: { metadata: {}, spec: {
      containers: [{ name: app, image, ...(value ? { env: [epoch(value)] } : {}) }],
    } } } }
  }
  if (fault === 'prior') workloads['Deployment/ok-console'].spec.template.spec.containers[0].image = 'foreign'
  const objects = {
    HANDOVER_UNDO_ARTIFACT: original,
    WITHDRAW: { ...opening(), spec: { selector: { 'openkubes.io/ok170-fault': 'unavailable' } } },
    WITHDRAW_RESTORE: original,
    EMERGENCY_P_MANIFEST: deployment('observed-state-producer', 'producer', 'image-P1'),
    EMERGENCY_C_MANIFEST: deployment('ok-console', 'console', 'image-C1', params.epoch),
    EMERGENCY_C_RETRY: deployment('ok-console', 'console', 'image-C1', 'retry'),
  }
  const events = [], applies = [], record = {}
  let n = 0, parkCount = 0, loginCount = 0
  const write = (bytes) => {
    const path = join(dir, 'fixture-' + n++)
    writeFileSync(path, bytes)
    return path
  }
  const artifact = (_, name) => {
    const obj = objects[name], bytes = Buffer.from(JSON.stringify(obj))
    return { path: write(bytes), bytes, id: obj.kind + '/' + obj.metadata.name }
  }
  const engine = async (id, steps, env, options) => {
    events.push(['commands', id, steps.map(({ command }) => command), options.kind])
    for (const step of steps) {
      const signal = AbortSignal.timeout(10_000)
      if (step.command === 'undo-snapshot') {
        if (fault === 'undo-fresh') live.metadata.uid = 'foreign'
        writeFileSync(env.UNDO_SNAPSHOT, JSON.stringify(live))
      }
      if (step.onAttempt) {
        step.onAttempt()
        const name = step.command === 'adopt' ? 'HANDOVER_UNDO_ARTIFACT' : Object.keys(env)[0]
        applies.push(name)
        if (name === 'HANDOVER_UNDO_ARTIFACT') {
          if (fault !== 'undo-unverified') live.metadata.managedFields = [breakglass, active]
        } else if (name.startsWith('WITHDRAW')) live.spec.selector = objects[name].spec.selector
        else {
          if (fault === 'apply' && name === 'EMERGENCY_C_MANIFEST') throw new Error('lost response fixture')
          workloads[objects[name].kind + '/' + objects[name].metadata.name] = structuredClone(objects[name])
        }
      }
      await step.check?.('', signal)
    }
  }
  engine.changeAttempted = () => fault !== 'no-attempt'
  engine.rebaseline = async (reason) => { events.push(['rebaseline', reason]) }
  const helpers = {
    openingService: original, emergencyAttempted: retry, attemptedEpochs: new Set(fault === 'attempted-epoch' ? [params.epoch] : []),
    write, input: (name) => write(name), recoveryAllowlist: () => write('post-upgrade inventory'), artifact, retryArtifact: () => artifact('re', 'EMERGENCY_C_RETRY'),
    release: () => ({ C0: { image: 'image-C0' }, C1: { image: 'image-C1' }, C1R: { image: 'image-C1R' } }),
    q4: async (_, withdrawn) => { events.push(['q4', withdrawn]); assert.equal(withdrawn, true) },
    q5q6: async () => {
      events.push(['q5-q6'])
      if (fault === 'q6') throw new Error('Q6 verification failed')
    },
    fresh: async (_, expectation) => {
      events.push(['fresh', expectation])
      if (fault === 'oidc' && applies.includes('EMERGENCY_C_MANIFEST')) throw new Error('OIDC refused')
      return 'oidc-' + ++loginCount
    },
    park: async () => {
      if (fault === 'old-context') throw new Error('context unavailable')
      events.push(['park', ++parkCount]); return { handle: 'flow' + parkCount }
    },
    resume: async (flow, _, control) => { events.push(['resume', flow?.handle, Boolean(control)]) },
    probe: async (handle, expectation) => { events.push(['probe', handle, expectation]) },
    restore: async (handle) => { events.push(['restore', handle]) },
    now: () => 100,
    emergencyChecks: async (stdout, name, prior) => {
      events.push(['identity', stdout, name, prior])
      if (fault === 'pair' && name === 'EMERGENCY_C_MANIFEST') throw new Error('pair verification failed')
    },
  }
  const read = async (_, [action, id]) => {
    if (action === 'rollout') return ''
    if (id === service && fault === 'read') throw new Error('child-secret')
    return structuredClone(id === service ? live : workloads[id])
  }
  const gate = async (_, args) => {
    if (args[0] === 'ownership-inventory' && readFileSync(args[2], 'utf8') === 'post-upgrade inventory') events.push(['q3-ownership'])
    if (args[0] !== 'admission') return
    const snapshot = JSON.parse(readFileSync(args[args.indexOf('--snapshot') + 1]))
    const delta = JSON.parse(readFileSync(args[args.indexOf('--delta') + 1]))
    events.push(['admission', snapshot.metadata.resourceVersion, snapshot.spec?.selector, delta, args.includes('--force-conflicts')])
    if (fault === 'conflict') throw new Error('fixture conflict')
  }
  const details = { phase: retry ? 're' : before ? 'ph1' : 'g1', failure: new procedure.ProcedureStop('g1', failure ?? 'Q1 image mismatch'),
    lastAttempt: before ? 'HANDOVER_ARTIFACT' : 'P1_MANIFEST', helpers }
  const run = (api = runApi) => api.routeAbort(details, { procedure: engine, read, gate, q1: async () => 'fixture-q1', record })
  return { run, record, events, applies, get live() { return live } }
}

const cases = new Map()
const add = (id, callback) => cases.set(id, callback)
const rejects = async (fn, message) => assert.rejects(fn, (error) => error.message === message)
for (const [id, fault] of [
  ['run-service-shape', 'shape'], ['run-service-uid', 'uid'], ['run-service-generation', 'generation'], ['run-service-values', 'values'],
  ['read-lost', 'read'], ['unapproved-opening', 'unapproved-opening'], ['unexpected-owner', 'owner'], ['run-undo-fresh', 'undo-fresh'], ['run-undo-verified', 'undo-unverified'],
]) add(id, async (api, dir) => {
  const f = routing(dir, { before: true, fault })
  await assert.doesNotReject(() => f.run(api))
  assert.equal(f.record.abortPath, 'abort-state-uncertain')
  assert.equal(f.record.closingState.ownership, 'unknown')
  assert.deepEqual(f.applies, fault === 'undo-unverified' ? ['HANDOVER_UNDO_ARTIFACT'] : [])
  assert.equal(f.record.lastAttempt, fault === 'undo-unverified' ? 'HANDOVER_UNDO_ARTIFACT' : 'HANDOVER_ARTIFACT')
})
for (const [fault, path, applies] of [['intact', 'pre-h-intact', []], ['released', 'undo-h', ['HANDOVER_UNDO_ARTIFACT']]]) {
  add('response-lost-' + fault, async (api, dir) => {
    const f = routing(dir, { before: true, fault })
    await f.run(api)
    assert.equal(f.record.abortPath, path)
    assert.deepEqual(f.applies, applies)
    assert.equal(f.record.lastAttempt, applies.at(-1) ?? 'HANDOVER_ARTIFACT')
    assert.deepEqual(f.events, fault === 'intact' ? [] : [
      ['rebaseline', 'abort before 1.2'],
      ['commands', 'abort-undo', ['undo-snapshot', 'adopt-dry-run', 'adopt', 'restored-inventory'], 'abort'],
    ])
  })
}

add('run-recovery-allowlist', async (api, dir) => {
  const f = routing(dir, { failure: 'unrelated approval expiry' })
  await f.run(api)
  assert.equal(f.record.abortPath, 'withdraw-only')
  assert.equal(f.record.lastAttempt, 'WITHDRAW')
  assert.equal(f.record.closingState.route, 'withdrawn')
  assert.deepEqual(f.applies, ['WITHDRAW'])
  assert.deepEqual(f.events, [
    ['rebaseline', 'abort after 1.2'],
    ['admission', '400', { app: 'producer' }, [{ path: '/spec/selector/app', deleted: true }, { path: '/spec/selector/openkubes.io~1ok170-fault', value: 'unavailable' }], false],
    ['commands', 'abort-withdraw', ['withdraw'], 'abort'],
  ])
})
for (const [name, fault, retry, path, last] of [
  ['emergency-restored', null, false, 'emergency-restored', 'WITHDRAW_RESTORE'],
  ['emergency-retry', null, true, 'emergency-restored', 'WITHDRAW_RESTORE'],
  ['emergency-oidc', 'oidc', false, 'emergency-withdrawn', 'EMERGENCY_C_MANIFEST'],
  ['run-old-context', 'old-context', false, 'emergency-withdrawn', 'EMERGENCY_C_MANIFEST'],
]) add(name, async (api, dir) => {
  const f = routing(dir, { fault, retry })
  await f.run(api)
  assert.equal(f.record.abortPath, path)
  assert.equal(f.record.lastAttempt, last)
  assert.equal(f.record.closingState.route, path === 'emergency-restored' ? 'original' : 'withdrawn')
  const console = retry ? 'EMERGENCY_C_RETRY' : 'EMERGENCY_C_MANIFEST'
  const recovery = ['WITHDRAW', 'EMERGENCY_P_MANIFEST', console]
  assert.deepEqual(f.applies, path === 'emergency-restored' ? [...recovery, 'WITHDRAW_RESTORE'] : recovery)
  assert.deepEqual(f.events.filter(([event]) => event === 'identity'), [
    ['identity', 'fixture-q1', 'EMERGENCY_P_MANIFEST', retry ? 'C1' : 'C0'],
    ['identity', 'fixture-q1', console, retry ? 'C1' : 'C0'],
  ])
  assert.equal(f.events.filter(([event]) => event === 'q3-ownership').length, 2)
  assert.equal(f.events.filter(([event]) => event === 'q4').length, 1)
  assert.equal(f.events.filter(([event]) => event === 'q5-q6').length, 1)
  if (path === 'emergency-restored') {
    assert.deepEqual(f.events.filter(([event]) => event === 'restore' || event === 'probe'),
      [['probe', 'oidc-1', 'rejected'], ['restore', 'oidc-2']])
  }
})
for (const [name, fault, message, applies] of [
  ['run-prior-console', 'prior', 'STOP abort unknown prior Console role', ['WITHDRAW']],
  ['run-unused-epoch', 'epoch', 'STOP abort emergency epoch unavailable', ['WITHDRAW']],
  ['emergency-apply-failed', 'apply', 'lost response fixture', ['WITHDRAW', 'EMERGENCY_P_MANIFEST', 'EMERGENCY_C_MANIFEST']],
  ['already-used-epoch', 'attempted-epoch', 'STOP abort emergency epoch unavailable', ['WITHDRAW']],
  ['emergency-q6-failed', 'q6', 'Q6 verification failed', ['WITHDRAW', 'EMERGENCY_P_MANIFEST', 'EMERGENCY_C_MANIFEST']],
  ['emergency-pair-failed', 'pair', 'pair verification failed', ['WITHDRAW', 'EMERGENCY_P_MANIFEST', 'EMERGENCY_C_MANIFEST']],
  ['withdraw-conflict', 'conflict', 'fixture conflict', []],
]) add(name, async (api, dir) => {
  const f = routing(dir, { fault })
  await rejects(() => f.run(api), message)
  assert.equal(f.record.lastAttempt, applies.at(-1) ?? 'P1_MANIFEST')
  assert.deepEqual(f.applies, applies)
  assert.equal(f.record.closingState.route, fault === 'conflict' ? 'unknown' : 'withdrawn')
  assert.equal(f.record.closingState.pair, null)
})

add('run-q6-argo-discovery', async (api) => {
  const calls = []
  const get = async (args) => { calls.push(args); return { items: [{ kind: 'Application' }] } }
  assert.deepEqual(await api.reconciliationInventory(['deployments.apps'], get), [])
  assert.deepEqual(calls, [])
  assert.deepEqual(await api.reconciliationInventory(['deployments.apps', 'applications.argoproj.io'], get), [{ kind: 'Application' }])
  assert.deepEqual(calls, [['applications.argoproj.io', '-A']])
})

add('run-abort-command', async (api, dir) => {
  const f = procedureFixture(api.procedure ?? procedure, dir)
  await rejects(() => f.runner('invalid', [{ command: 'q1' }], {}, { kind: 'abort' }), 'STOP invalid command forbidden in abort')
  assert.deepEqual(f.calls(), [])
})

async function configured(dir, callback) {
  const f = fixture(await modules())
  const output = join(dir, 'output')
  mkdirSync(output)
  try { return await callback(f, output) } finally { rmSync(f.dir, { recursive: true, force: true }) }
}

const scanCases = [
  ['run-final-scan', 'nested/unsafe', 'planted-client-secret-170'],
  ['run-evidence-name', 'nested/new line\nfile', 'sanitized'],
  ['run-evidence-session', 'nested/evidence', 'set-cookie: opaque'],
  ['callback', 'nested/trace', 'https://example.invalid/callback?code=opaque&state=opaque'],
  ['run-evidence-raw', 'nested/trace', '{"kind":"Service","metadata":{"resourceVersion":"25"}}'],
  ['run-evidence-filename', 'nested/identities.json', 'sanitized'],
  ['node-token', 'nested/trace', 'planted-kube-token-170'],
  ['ingress-ca', 'nested/trace', 'planted-ingress-ca-170'],
  ['oidc-ca', 'nested/trace', 'planted-oidc-ca-170'],
  ['subject-mapping', 'nested/trace', 'planted-subject-mapping-170'],
  ['test-identity', 'nested/trace', 'planted-identity-170'],
  ['pull-credential', 'nested/trace', 'planted-pull-secret-170'],
  ['release-input', 'nested/trace', 'extra-release-fixture-170'],
  ['ledger-input', 'nested/trace', 'extra-ledger-fixture-170'],
]
for (const [id, filename, contents] of scanCases) add(id, (api, dir) => configured(dir, (f, output) => {
  for (const [key, value] of [['releaseJson', 'extra-release-fixture-170'], ['identifiersJson', 'extra-ledger-fixture-170']]) {
    f.config[key] = f.put(key + '.json', { ...JSON.parse(readFileSync(f.config[key])), extra: value })
  }
  mkdirSync(join(output, 'nested'))
  writeFileSync(join(output, filename), contents)
  assert.throws(() => api.finishRecord(output, f.config, { nonce, result: 'STOP', abortPath: 'withdraw-only', lastAttempt: 'WITHDRAW' }),
    (error) => error.message === 'STOP secret output rejected')
  assert.deepEqual(readdirSync(output).sort(), ['nested', 'rehearsal-record.json'])
  assert.equal(JSON.parse(readFileSync(join(output, 'rehearsal-record.json'))).lastAttempt, 'WITHDRAW')
}))

add('run-final-sums', (api, dir) => configured(dir, (f, output) => {
  mkdirSync(join(output, 'nested'))
  writeFileSync(join(output, 'nested', 'file'), 'retained evidence')
  api.finishRecord(output, f.config, { result: 'STOP' })
  const verification = spawnSync('sha256sum', ['--check', 'SHA256SUMS'], { cwd: output, encoding: 'utf8' })
  assert.equal(verification.status, 0, verification.stderr)
  assert.deepEqual([...verifySums(output).keys()].sort(), ['SHA256SUMS', 'nested/file', 'rehearsal-record.json'])
}))

export function pipelineFixture(_config, output, _, { onOutput }) {
  mkdirSync(output)
  onOutput()
  const packages = join(output, 'packages')
  mkdirSync(packages)
  writeFileSync(join(packages, 'package-record.json'), JSON.stringify({ packages: {}, tools: { 'ok170-gates.mjs': { sha256: 'approved' } } }))
  writeFileSync(join(packages, 'deviation-proof.json'), '{}')
  mkdirSync(join(output, 'seed'))
  writeFileSync(join(output, 'seed', 'seed-record.json'), '{"imageIDs":[]}')
  writeFileSync(join(output, 'seed', 'created-objects.json'), '[]')
  return { packages }
}

for (const [id, result] of [['result-pass', 'REHEARSAL PASS'], ['result-rb', 'REHEARSAL INCOMPLETE: RB'], ['run-outcome', 'OTHER']]) {
  add(id, (api, dir) => configured(dir, async (f, output) => {
    const target = join(output, 'new')
    const run = () => api.runRehearsal(f.config, target, {
      nonce, prepare: pipelineFixture,
      makeProcedure: () => ({ latchStop: (err) => err }),
      dependencies: () => ({ versions: async () => ({}) }),
      runPhases: async () => {
        writeFileSync(join(target, 'phase-observations.json'), '{"events":[{"check":"apply-attempt","artifact":"WITHDRAW_RESTORE"}]}')
        return { result }
      },
    })
    if (result === 'OTHER') await rejects(run, 'STOP run invalid phase result')
    else assert.equal(await run(), result)
    assert.equal(JSON.parse(readFileSync(join(target, 'rehearsal-record.json'))).result, result === 'OTHER' ? 'STOP' : result)
    assert.equal(readFileSync(join(target, 'seed', 'created-objects.json'), 'utf8'), '[]')
    assert.ok(verifySums(target).has('phase-observations.json'))
  }))
}

for (const [id, fault] of [['cleanup-valid', null], ['cleanup-mismatch', 'uid'], ['run-cleanup-ledger', 'ledger'],
  ['run-cleanup-record', 'record'], ['run-cleanup-nonce', 'nonce'], ['cleanup-symlink-ancestor', 'ancestor']]) {
  add(id, (api, dir) => configured(dir, (f, output) => {
    f.marker.data.runNonce = nonce
    mkdirSync(join(output, 'seed'))
    const ledger = join(output, 'seed', 'created-objects.json')
    const records = [{ apiVersion: 'v1', kind: 'ConfigMap', namespace: 'openkubes-console', name: 'fixture', uid: 'recorded-uid' }]
    const doc = join(output, 'rehearsal-record.json')
    const outside = join(dir, 'outside.json')
    if (fault === 'record') {
      writeFileSync(outside, JSON.stringify({ nonce }))
      symlinkSync(outside, doc)
    } else writeFileSync(doc, JSON.stringify({ nonce: fault === 'nonce' ? 44 : nonce }))
    if (fault === 'ledger') {
      writeFileSync(outside, JSON.stringify(records))
      symlinkSync(outside, ledger)
    } else writeFileSync(ledger, JSON.stringify(records))
    const link = join(dir, 'output-alias')
    symlinkSync(output, link)
    const remove = (config, path, value) => deleteCreatedObjects(config, path, value, (cfg, argv, input) =>
      argv[1] === 'ConfigMap/fixture' ? JSON.stringify({ metadata: { uid: fault === 'uid' ? 'replacement-uid' : 'recorded-uid' } }) : f.run(cfg, argv, input))
    const call = () => api.cleanupRehearsal(f.config, fault === 'ancestor' ? link : output, { remove })
    const messages = { ledger: 'STOP cleanup invalid UID record path', record: 'STOP cleanup run record required', nonce: 'STOP cleanup run nonce required',
      ancestor: 'STOP cleanup symlink output', uid: 'STOP target delete UID mismatch' }
    if (fault) assert.throws(call, (error) => error.message === messages[fault])
    else call()
    const deletes = f.calls.filter(({ args }) => args[0] === 'delete')
    assert.deepEqual(deletes.map(({ args, input }) => [args[2], JSON.parse(input)]), fault ? [] : [
      ['/api/v1/namespaces/openkubes-console/configmaps/fixture', { kind: 'DeleteOptions', apiVersion: 'v1', preconditions: { uid: 'recorded-uid' } }],
    ])
    assert.deepEqual(JSON.parse(readFileSync(ledger)), records)
  }))
}

function invoke(cliPath, f, args, path = process.env.PATH) {
  return spawnSync('/bin/bash', [cliPath, ...args], {
    encoding: 'utf8', timeout: 30_000, env: { PATH: path, HOME: f.dir },
  })
}

add('cli-existing-and-grandparent', (_, dir) => configured(dir, (f, output) => {
  const link = join(dir, 'alias')
  const actual = join(dir, 'real')
  mkdirSync(actual)
  mkdirSync(join(actual, 'parent'))
  symlinkSync(actual, link)
  for (const [path, message] of [[output, 'STOP pipeline output exists'], [link, 'STOP pipeline output exists'],
    [join(link, 'parent', 'new-output'), 'STOP pipeline symlink output']]) {
    const result = invoke(cli, f, ['run', f.configPath, path])
    assert.equal(result.status, 2)
    assert.equal(result.stderr.trim(), message)
    assert.equal(result.stdout, '')
  }
  assert.deepEqual(readdirSync(join(actual, 'parent')), [])
  assert.deepEqual(readdirSync(output), [])
}))

for (const [id, mode, code, expected] of [
  ['cli-pre-apply', 'pre', 2, 'STOP g1 fixture pre-apply refusal'],
  ['cli-wet-apply', 'wet', 1, 'STOP g1 command failed initial-producer'],
  ['cli-abort-failure', 'abort', 1, 'STOP g1 recovery-failed'],
  ['cli-leak', 'leak', 2, 'STOP run evidence rejected'],
  ['cli-pass', 'pass', 0, 'REHEARSAL PASS'],
  ['cli-rb-incomplete', 'rb', 0, 'REHEARSAL INCOMPLETE: RB'],
]) add(id, (api, dir) => configured(dir, (f, output) => {
  const stub = procedureFixture({ ...procedure, url: new URL('../../rehearse-ok170/procedure.mjs', import.meta.url).href }, dir)
  const wet = code === 1
  if (wet) stub.update((state) => { state.failAfterApply = 17 })
  const bash = join(dir, 'cli.sh'), app = join(dir, 'rehearse-ok170')
  mkdirSync(app)
  symlinkSync(join(source, 'config.mjs'), join(app, 'config.mjs'))
  writeFileSync(bash, readFileSync(api.cli ?? cli))
  const producer = stub.artifact('producer')
  writeFileSync(join(app, 'run.mjs'), `
import { writeFileSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { phaseStop, createProcedure } from ${JSON.stringify(new URL('../../rehearse-ok170/procedure.mjs', import.meta.url).href)}
import { runRehearsal as run } from ${JSON.stringify(new URL('../../rehearse-ok170/run.mjs', import.meta.url).href)}
import { pipelineFixture } from ${JSON.stringify(import.meta.url)}
const mode = ${JSON.stringify(mode)}
export const runRehearsal = (config, output) => run(config, output, {
  nonce: '${nonce}',
  prepare: pipelineFixture,
  makeProcedure: ({ outputDir }) => createProcedure({ ...${JSON.stringify(stub.options)}, outputDir, beforeApply: () => {} }),
  dependencies: () => ({
    readObject: async () => { throw new Error('child output fixture') },
    gate: async () => { throw new Error('child output fixture') },
    versions: async () => ({})
  }),
  runPhases: async (_, __, { procedure, abort }) => {
    let lastAttempt = null
    const record = (events) => writeFileSync(join(output, 'phase-observations.json'), JSON.stringify({events}))
    try {
      if (mode === 'pre') await procedure('g1', [{ command: 'inspect', check: () => phaseStop('g1', 'fixture pre-apply refusal') }])
      else if (mode === 'wet' || mode === 'abort') await procedure('g1', [{
        command: 'initial-producer', onAttempt: () => { lastAttempt = 'P1_MANIFEST' },
      }], { P1_MANIFEST: ${JSON.stringify(producer)} })
    } catch (error) {
      try {
        if (mode !== 'pre') await abort({ phase: 'g1', failure: error, lastAttempt, helpers: {} })
      } catch {
        if (mode === 'abort') phaseStop('g1', 'recovery-failed')
      } finally {
        record(lastAttempt ? [{ check: 'apply-attempt', artifact: lastAttempt }] : [])
      }
      throw error
    }
    record([])
    if (mode === 'leak') writeFileSync(join(output, 'fixture-leak'), readFileSync(config.oidc.clientSecretFile))
    return { result: mode === 'rb' ? 'REHEARSAL INCOMPLETE: RB' : 'REHEARSAL PASS' }
  }
})
`)
  const target = join(output, 'run')
  const result = invoke(bash, f, ['run', f.configPath, target], dir + ':' + process.env.PATH)
  assert.equal(result.status, code, result.stderr)
  assert.equal(result.stderr, code ? expected + '\n' : '')
  assert.equal(result.stdout, code ? '' : expected + '\n')
  assert.equal(stub.calls().filter(({ op, flags }) => op === 'apply' && !flags.includes('--dry-run=server')).length, wet ? 1 : 0)
  const record = JSON.parse(readFileSync(join(target, 'rehearsal-record.json')))
  assert.equal(record.lastAttempt, wet ? 'P1_MANIFEST' : null)
  assert.equal(record.result, code ? 'STOP' : expected)
  assert.equal(readFileSync(join(target, 'seed', 'created-objects.json'), 'utf8'), '[]')
  if (mode === 'leak') assert.throws(() => verifySums(target), { message: 'STOP binding checksums absent' })
  else assert.ok(verifySums(target).has('phase-observations.json'))
}))

export const runCases = [...cases.keys()]
export async function runRunCase(id, api = runApi) {
  const dir = mkdtempSync(join(tmpdir(), 'ok170-run-case-'))
  try { await cases.get(id)(api, dir) }
  finally { rmSync(dir, { recursive: true, force: true }) }
}

export const runCallsites = [
  ['fresh-undo', "      await procedure.rebaseline('abort before 1.2')", '      void procedure', 'response-lost-released'],
  ['admit-live', 'const live = await read(snapshot(item.id), signal)', "const live = { metadata: { resourceVersion: 'planned' }, spec: { selector: { app: 'producer' } } }", 'run-recovery-allowlist'],
  ['after-attempt', 'procedure.changeAttempted() && lastAttempt !== null && !serviceAttempts.has(lastAttempt)', 'procedure.changeAttempted() && lastAttempt !== null', 'response-lost-released'],
  ['abort-prior-role', 'await helpers.emergencyChecks(await q1(phase, signal), name, priorConsoleRole, signal)', "await helpers.emergencyChecks(await q1(phase, signal), name, 'C1', signal)", 'emergency-restored'],
  ['epoch-history', ' || helpers.attemptedEpochs.has(candidateEpoch)', '', 'already-used-epoch'],
  ['abort-retry', "const consoleArtifact = helpers.emergencyAttempted ? 'EMERGENCY_C_RETRY' : 'EMERGENCY_C_MANIFEST'", "const consoleArtifact = 'EMERGENCY_C_MANIFEST'", 'emergency-retry'],
  ['verify-q3-ownership', "    await callGate(['ownership-inventory', '--allowlist', helpers.recoveryAllowlist()], signal)", '', 'emergency-restored'],
  ['verify-q4', '  await helpers.q4(checksSignal, true)', '  void checksSignal', 'emergency-restored'],
  ['verify-q5-q6', '  await helpers.q5q6(checksSignal)', '  void checksSignal', 'emergency-restored'],
  ['reject-old-context', "    await helpers.probe(oldHandle, 'rejected', authSignal)", '    void oldHandle', 'emergency-restored'],
  ['preserve-withdrawal', "    freshHandle = await helpers.fresh(authSignal, 'withdrawn')", "    freshHandle = 'unverified'", 'emergency-oidc'],
].map(([id, from, to, testId]) => ({ id, from, to, testId, file: 'run.mjs' }))

const guardFiles = ['run.mjs', 'procedure.mjs', 'packages.mjs']
async function campaign(mutations) {
  let failed = false
  for (const { file, id, testId = id, from, to } of mutations) {
    const code = readFileSync(join(source, file), 'utf8')
    const offset = uniqueMutationSite(code, { file, id, from })
    const dir = mkdtempSync(join(tmpdir(), 'ok170-run-mutant-'))
    const mutant = join(dir, file)
    let killed = false, failure
    try {
      for (const name of readdirSync(source).filter((name) => name.endsWith('.mjs') && !['run.mjs', file].includes(name))) {
        symlinkSync(join(source, name), join(dir, name))
      }
      symlinkSync(join(source, '../recovery-image.mjs'), join(dir, 'recovery-image.mjs'))
      const rewrite = (body) => body.replaceAll("'../recovery-image.mjs'", JSON.stringify(join(source, '../recovery-image.mjs')))
      if (file !== 'run.mjs') writeFileSync(join(dir, 'run.mjs'), readFileSync(join(source, 'run.mjs')))
      writeFileSync(mutant, rewrite(code.replace(from, to)))
      const api = { ...await import(pathToFileURL(join(dir, 'run.mjs'))), procedure: await import(pathToFileURL(join(dir, 'procedure.mjs'))) }
      await runRunCase(testId)
      try { await runRunCase(testId, api) }
      catch (error) { killed = error.code === 'ERR_ASSERTION'; failure = error }
    } finally { rmSync(dir, { recursive: true, force: true }) }
    failed ||= !killed
    console.log(`${killed ? 'KILLED' : 'SURVIVED'} rehearse-ok170/${file}:${code.slice(0, offset).split('\n').length} test=${id}`)
    if (!killed && failure) console.error(failure)
  }
  if (failed) process.exitCode = 1
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  if (process.argv[2] === '--mutations') {
    const rows = guardFiles.flatMap((file) => readFileSync(join(source, file), 'utf8').split('\n').flatMap((line) => {
      const id = /\/\/ guard: (run-[\w-]+)$/.exec(line)?.[1]
      return id ? [{ id, file, from: line, to: '' }] : []
    }))
    for (const id of runCases) await runRunCase(id)
    await campaign(rows)
  } else if (process.argv[2] === '--callsites') await campaign(runCallsites)
  else {
    const [id, directory] = process.argv.slice(2)
    try {
      const api = directory ? {
        ...(await import(pathToFileURL(join(directory, 'run.mjs')))),
        procedure: await import(pathToFileURL(join(directory, 'procedure.mjs'))),
      } : runApi
      await runRunCase(id, api)
      console.log('PASS ' + id)
    } catch (error) {
      console.error(`${error.name}: ${error.message}`)
      process.exitCode = 1
    }
  }
}
