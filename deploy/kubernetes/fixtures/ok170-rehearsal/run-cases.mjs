import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { setTimeout as delay } from 'node:timers/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import * as runApi from '../../rehearse-ok170/run.mjs'
import * as session from '../../rehearse-ok170/session.mjs'
import { assertCurlCaPath, curlRecorder } from './seed-cases.mjs'
import { provePreviousReadyReplicas } from './checks-cases.mjs'
import { sha256 } from '../../rehearse-ok170/common.mjs'
import { checkRollout } from '../../rehearse-ok170/phases.mjs'
import * as procedure from '../../rehearse-ok170/procedure.mjs'
import { inputFiles, verifySums } from '../../rehearse-ok170/binding.mjs'
import { generateOverlay, validateRunSecrets, writeSums } from '../../rehearse-ok170/packages.mjs'
import { packageFixture, pipelineFixture as bindingPipelineFixture } from './binding-cases.mjs'
import { deleteCreatedObjects } from '../../rehearse-ok170/target.mjs'
import { fixture, modules, source, uniqueMutationSite } from './guards.mjs'
import { procedureFixture } from './procedure-cases.mjs'

const endpointsWarning = readFileSync(new URL('./endpoints-stderr-1.34.1.txt', import.meta.url), 'utf8')
const rolloutTimeout = readFileSync(new URL('./rollout-timeout-stderr-1.34.1.txt', import.meta.url), 'utf8')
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

function routing(dir, { before = false, fault, failure, retry = false, config, output } = {}) {
  const original = opening()
  let live = opening()
  if (fault !== 'intact') live.metadata.managedFields = [active]
  if (fault === 'unapproved-opening') original.metadata.managedFields = [active]
  live.metadata.resourceVersion = '400'
  if (fault === 'uid') live.metadata.uid = 'foreign'
  if (fault === 'generation') live.metadata.generation++
  if (fault === 'values') live.spec.ports = []
  if (fault === 'shape') { delete original.metadata.uid; delete live.metadata.uid }
  if (fault === 'fields') {
    const invalid = { ...active }
    delete invalid.fieldsV1
    original.metadata.managedFields = [breakglass, invalid]
    live.metadata.managedFields = [breakglass, invalid]
  }
  if (fault === 'owner') live.metadata.managedFields = [{ ...active, manager: 'other' }]
  const workloads = {
    'Deployment/ok-console': deployment('ok-console', 'console', retry ? 'image-C1@sha256:C1' : 'image-C0@sha256:C0-index', fault === 'epoch' ? 'unused' : 'old'),
    'Deployment/observed-state-producer': deployment('observed-state-producer', 'producer', 'image-P0'),
  }
  function deployment(name, app, image, value) {
    return { kind: 'Deployment', metadata: { name }, spec: { template: { metadata: {}, spec: {
      containers: [{ name: app, image, ...(value ? { env: [epoch(value)] } : {}) }],
    } } } }
  }
  const console = workloads['Deployment/ok-console']
  console.metadata.uid = 'console-uid'
  if (fault === 'stuck') console.spec.template.spec.containers[0].image = 'image-C1@sha256:C1'
  const pods = (fault === 'mixed' ? ['C0', 'C1'] : [fault === 'prior' ? 'foreign' : retry || fault === 'candidate-index' ? 'C1' : 'C0']).map((role) => ({
    metadata: { ownerReferences: [{ controller: true, kind: 'ReplicaSet', uid: 'fixture-rs' }] },
    status: { phase: 'Running', conditions: [{ type: 'Ready', status: 'True' }],
      containerStatuses: [{ name: 'console', ready: true, imageID: 'image-' + role + '@sha256:' + role + (fault === 'candidate-index' || role === 'C0' ? '-index' : '') }] },
  }))
  const objects = {
    HANDOVER_UNDO_ARTIFACT: original,
    WITHDRAW: { ...opening(), spec: { selector: { 'openkubes.io/ok170-fault': 'unavailable' } } },
    WITHDRAW_RESTORE: original,
    EMERGENCY_P_MANIFEST: deployment('observed-state-producer', 'producer', 'image-P1'),
    EMERGENCY_C_MANIFEST: deployment('ok-console', 'console', 'image-C1@sha256:C1', params.epoch),
    EMERGENCY_C_RETRY: deployment('ok-console', 'console', 'image-C1@sha256:C1', 'retry'),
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
      const signal = fault === 'withdraw-fallback-signal' && step.command === 'withdraw'
        ? AbortSignal.abort(new Error('fixture withdrawal interrupted')) : AbortSignal.timeout(10_000)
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
      try {
        if (fault === 'withdraw-fallback-timeout' && step.command === 'withdraw') {
          now += 30_000
          throw new procedure.ProcedureStop(id, 'phase check timed out')
        }
        await step.check?.('', signal, { remainingMs: 150_000 })
      }
      finally {
        if (output) {
          const path = join(output, 'procedure', 'phase-' + id)
          mkdirSync(path)
          writeFileSync(join(path, 'timings.json'), JSON.stringify({ elapsedMs: 2500, boundSeconds: null, steps: [] }))
        }
      }
    }
  }
  engine.changeAttempted = () => fault !== 'no-attempt'
  engine.rebaseline = async (reason) => { events.push(['rebaseline', reason]) }
  let now = 100
  const helpers = {
    openingService: original, emergencyAttempted: retry, attemptedEpochs: new Set(fault === 'attempted-epoch' ? [params.epoch] : []),
    write, input: (name) => write(name), recoveryAllowlist: () => write('post-upgrade inventory'), artifact, retryArtifact: () => artifact('re', 'EMERGENCY_C_RETRY'),
    release: () => (Object.fromEntries(['C0', 'C1', 'C1R'].filter((role) => fault !== 'missing-release' || role !== 'C1R').map((role) => [role, { image: 'image-' + role + '@sha256:' + role + '-index', platforms: { 'linux/amd64': 'sha256:' + role } }]))),
    oldHandle: 'old-handle',
    rollout: async (_, command, _signal, remainingMs) => {
      assert.equal(remainingMs, 150_000)
      if (fault === 'emergency-until' && command === 'emergency-producer') now += 20_000
      if (fault === 'emergency-read') throw new procedure.ProcedureStop('g1', 'read or gate failed')
    },
    withdrawRoute: async (signal, start, report) => {
      events.push(['withdraw-proof'])
      const count = events.filter(([event]) => event === 'withdraw-proof').length
      if (fault === 'slow-pre-apply') {
        now += 2000
        if (now - start >= 30_000) throw new Error('fixture withdrawal budget exhausted')
      }
      if (fault === 'withdraw-fallback-signal') signal.throwIfAborted()
      if (fault === 'withdraw-fallback-unknown' || fault === 'withdraw-fallback-bound') {
        now += fault === 'withdraw-fallback-bound' ? 30_001 : 29_999
        throw new Error('fixture unreported withdrawal check failure')
      }
      if (['withdraw-proof', 'withdraw-secret', 'withdraw-timing'].includes(fault) || (fault === 're-withdraw-proof' && count === 2)) {
        const error = new Error(fault === 'withdraw-secret' ? readFileSync(config.oidc.clientSecretFile, 'utf8') : 'fixture withdrawal proof failed')
        report('producer', error)
        throw error
      }
    },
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
      if (fault === 'old-context' && parkCount++ === 0) throw new Error('context unavailable')
      events.push(['park', ++parkCount]); return { handle: 'flow' + parkCount }
    },
    resume: async (flow, _, control) => {
      events.push(['resume', flow?.handle, Boolean(control)])
      if (fault === 'stale-during-callback' && !control) now += 600_001
      if (fault === 'callback-failed-after-window' && !control) {
        now += 600_001
        throw new Error('parked transaction expired')
      }
    },
    probe: async (handle, expectation) => {
      events.push(['probe', handle, expectation])
      if (fault === 'expired-old-context' && expectation === 'withdrawn') throw new Error('session expired')
      if (fault === 'slow-old-context-rejection' && expectation === 'rejected') now += 600_001
    },
    restore: async (handle) => {
      events.push(['restore', handle])
      if (fault?.startsWith('re-withdraw')) throw new Error('fixture restore proof failed')
    },
    now: () => now,
    emergencyChecks: async (stdout, name, prior, _, deferred, until) => {
      assert.ok(now < until, 'emergency proof requires time remaining')
      if (fault === 'emergency-until' && name === 'EMERGENCY_P_MANIFEST') {
        assert.equal(until - now, 130_000, 'rollout consumes the emergency proof budget')
      }
      events.push(['identity', stdout, name, prior])
      if (fault === 'stuck' && name === 'EMERGENCY_P_MANIFEST') assert.equal(deferred, true, 'stuck Console pair proof must wait for the Console apply')
      if (retry && name === 'EMERGENCY_P_MANIFEST') assert.equal(deferred, false, 'a converged C1 child must be checked with the producer')
      if (fault === 'stale-old-context' && name === 'EMERGENCY_C_MANIFEST') now += 600_001
      if (fault === 'pair' && name === 'EMERGENCY_C_MANIFEST') throw new Error('pair verification failed')
    },
  }
  const read = async (_, [action, id]) => {
    if (action === 'rollout') return ''
    if (id === 'replicasets') return { items: [{ metadata: { uid: 'fixture-rs', ownerReferences: [{ controller: true, kind: 'Deployment', uid: 'console-uid' }] } }] }
    if (id === 'pods') return fault === 'prior-inventory' ? { items: null } : { items: pods }
    if (id === service && fault === 'read') throw new Error('child-secret')
    return structuredClone(id === service ? live : workloads[id])
  }
  const gate = async (_, args) => {
    if (args[0] === 'ownership-inventory') {
      const recovery = readFileSync(args[2], 'utf8') === 'post-upgrade inventory'
      events.push([recovery ? 'q3-ownership' : 'post-h-inventory'])
      if (fault === 'slow-pre-apply') now += 29_000
    }
    if (args[0] !== 'admission') return
    const snapshot = JSON.parse(readFileSync(args[args.indexOf('--snapshot') + 1]))
    const delta = JSON.parse(readFileSync(args[args.indexOf('--delta') + 1]))
    events.push(['admission', snapshot.metadata.resourceVersion, snapshot.spec?.selector, delta, args.includes('--force-conflicts')])
    if (fault === 'conflict') throw new Error('fixture conflict')
  }
  const details = { phase: retry ? 're' : before ? 'ph1' : 'g1', failure: new procedure.ProcedureStop('g1', failure ?? 'Q1 image mismatch'),
    lastAttempt: before ? 'HANDOVER_ARTIFACT' : 'P1_MANIFEST', helpers }
  const run = (api = runApi) => api.routeAbort(details, { procedure: engine, read, gate, q1: async () => 'fixture-q1', record, config })
  return { run, record, events, applies, engine, details, read, gate, get live() { return live } }
}

const cases = new Map()
const add = (id, callback) => cases.set(id, callback)
const rejects = async (fn, message) => {
  let failure
  try { await fn() } catch (error) { failure = error }
  if (failure instanceof TypeError) throw failure
  assert.equal(failure?.message, message, message)
}
for (const [id, fault] of [
  ['run-service-shape', 'shape'], ['run-service-fields', 'fields'], ['run-service-uid', 'uid'], ['run-service-generation', 'generation'], ['run-service-values', 'values'],
  ['read-lost', 'read'], ['run-service-opening', 'unapproved-opening'], ['unexpected-owner', 'owner'], ['run-undo-fresh', 'undo-fresh'], ['run-undo-verified', 'undo-unverified'],
]) add(id, async (api, dir) => {
  const f = routing(dir, { before: true, fault })
  await f.run(api)
  assert.equal(f.record.abortPath, 'abort-state-uncertain', 'expected abort-state-uncertain classification')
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
  assert.equal(f.record.closingState.withdrawalProof, 'route-level')
  assert.deepEqual(f.applies, ['WITHDRAW'])
  assert.deepEqual(f.events, [
    ['rebaseline', 'abort after 1.2'],
    ['post-h-inventory'],
    ['admission', '400', { app: 'producer' }, [{ path: '/spec/selector/app', deleted: true }, { path: '/spec/selector/openkubes.io~1ok170-fault', value: 'unavailable' }], false],
    ['commands', 'abort-withdraw', ['withdraw'], 'abort'],
    ['withdraw-proof'],
  ])
})
for (const [name, fault, retry, path, last] of [
  ['stuck-console-uses-running-role', 'stuck', false, 'emergency-restored', 'WITHDRAW_RESTORE'],
  ['emergency-restored', null, false, 'emergency-restored', 'WITHDRAW_RESTORE'],
  ['emergency-retry', null, true, 'emergency-restored', 'WITHDRAW_RESTORE'],
  ['emergency-oidc', 'oidc', false, 'emergency-withdrawn', 'EMERGENCY_C_MANIFEST'],
  ['run-old-context', 'old-context', false, 'emergency-withdrawn', 'EMERGENCY_C_MANIFEST'],
  ['run-old-context-live', 'expired-old-context', false, 'emergency-withdrawn', 'EMERGENCY_C_MANIFEST'],
  ['run-old-context-window', 'stale-old-context', false, 'emergency-withdrawn', 'EMERGENCY_C_MANIFEST'],
  ['run-old-context-age', 'stale-during-callback', false, 'emergency-withdrawn', 'EMERGENCY_C_MANIFEST'],
  ['run-old-context-failed-after-window', 'callback-failed-after-window', false, 'emergency-withdrawn', 'EMERGENCY_C_MANIFEST'],
  ['run-old-context-completion', 'slow-old-context-rejection', false, 'emergency-withdrawn', 'EMERGENCY_C_MANIFEST'],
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
  const oldContextBlocked = ['expired-old-context', 'stale-old-context', 'stale-during-callback',
    'callback-failed-after-window', 'slow-old-context-rejection'].includes(fault)
  assert.equal(f.record.restoreBlocked, oldContextBlocked ? 'old-context-unverified' : undefined)
  if (oldContextBlocked && fault !== 'slow-old-context-rejection') {
    assert.ok(!f.events.some(([event, , expectation]) => event === 'probe' && expectation === 'rejected'))
  }
  if (fault === 'stale-old-context') assert.ok(!f.events.some(([event]) => event === 'resume'))
  if (path === 'emergency-restored') {
    assert.deepEqual(f.events.filter(([event]) => event === 'resume'), [['resume', 'flow2', true], ['resume', 'flow1', false]])
    assert.deepEqual(f.events.filter(([event]) => event === 'restore' || event === 'probe'),
      [['probe', 'old-handle', 'withdrawn'], ['probe', 'old-handle', 'rejected'], ['restore', 'oidc-1']])
  }
})
for (const [name, fault, message, applies] of [
  ['run-unused-epoch', 'epoch', 'STOP abort emergency epoch unavailable', ['WITHDRAW']],
  ['emergency-rollout-read-failed', 'emergency-read', 'STOP g1 read or gate failed', ['WITHDRAW', 'EMERGENCY_P_MANIFEST']],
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
  if (fault === 'conflict') assert.equal(f.record.abortPath, 'withdraw-failed')
})

add('run-release-entry', async (api, dir) => {
  const f = routing(dir, { fault: 'missing-release' })
  await assert.rejects(() => f.run(api), { message: 'STOP abort missing release role C1R' })
  assert.deepEqual(f.applies, ['WITHDRAW'])
  assert.equal(f.record.closingState.route, 'withdrawn')
})

for (const [id, fault] of [['run-prior-console', 'prior'], ['run-prior-inventory', 'prior-inventory'], ['mixed-running-roles', 'mixed'], ['candidate-index-stays-withdrawn', 'candidate-index']]) {
  add(id, async (api, dir) => {
    const f = routing(dir, { fault })
    let failure
    try { await f.run(api) } catch (error) { failure = error }
    assert.equal(f.record.abortReason, 'ambiguous prior role', 'expected fail-closed classification for prior Console role')
    if (failure) throw failure
    assert.equal(f.record.abortPath, 'withdraw-only')
    assert.equal(f.record.abortReason, 'ambiguous prior role')
    assert.deepEqual(f.applies, ['WITHDRAW'])
  })
}

for (const [id, reason, expected] of [
  ['apply-conflict-withdraws', 'command failed initial-console', 'withdraw-only'],
  ['runner-invalid-withdraws', 'session-RUNNER_INVALID', 'withdraw-only'],
  ['rollout-timeout-recovers', 'Deployment rollout failed', 'emergency-restored'],
  ['rollout-budget-recovers', 'rollout budget exhausted', 'emergency-restored'],
]) add(id, async (api, dir) => {
  const f = routing(dir, { failure: reason })
  await f.run(api)
  assert.equal(f.record.abortPath, expected)
  assert.equal(f.applies.at(-1), expected === 'withdraw-only' ? 'WITHDRAW' : 'WITHDRAW_RESTORE')
})

for (const [fault, expected, path, route, expectedApplies] of [
  ['withdraw-proof', 'STOP g1 withdrawal-unverified', 'withdraw-unverified', 'unknown', ['WITHDRAW']],
  ['re-withdraw-proof', 'STOP g1 withdrawal-unverified', 'withdraw-unverified', 'unknown', ['WITHDRAW', 'EMERGENCY_P_MANIFEST', 'EMERGENCY_C_MANIFEST', 'WITHDRAW_RESTORE', 'WITHDRAW']],
  ['re-withdraw-verified', 'fixture restore proof failed', 'emergency-withdrawn', 'withdrawn', ['WITHDRAW', 'EMERGENCY_P_MANIFEST', 'EMERGENCY_C_MANIFEST', 'WITHDRAW_RESTORE', 'WITHDRAW']],
]) add(fault, async (api, dir) => {
  const f = routing(dir, { fault })
  await rejects(() => f.run(api), expected)
  assert.equal(f.record.abortPath, path)
  assert.equal(f.record.closingState.route, route)
  assert.equal(f.record.closingState.withdrawalProof, route === 'withdrawn' ? 'route-level' : undefined)
  assert.deepEqual(f.applies, expectedApplies)
  assert.equal(f.record.lastAttempt, 'WITHDRAW')
  assert.equal(f.events.filter(([event]) => event === 'withdraw-proof').length, expectedApplies.length === 1 ? 1 : 2)
  if (expectedApplies.length > 1) {
    const restore = f.events.findIndex(([event]) => event === 'restore')
    assert.deepEqual(f.events.slice(restore + 1).map(([event]) => event),
      ['rebaseline', 'post-h-inventory', 'admission', 'commands', 'withdraw-proof'])
  }
})

function adapterFixture(api, f, fault, { curl, inventory, inventoryStderr, inventoryExit } = {}) {
  const namespace = 'openkubes-console'
  const ready = { conditions: [{ type: 'Ready', status: 'True' }] }
  const calls = []
  const sessionCalls = [], warnings = []
  const items = (...objects) => ({ items: objects })
  const ref = (kind, name, uid, apiVersion) => ({ apiVersion, kind, name, uid })
  const object = ([name, uid, ownerReferences]) => ({ metadata: { ...(name ? { name } : {}), ...(uid ? { uid } : {}), ...(ownerReferences ? { ownerReferences } : {}) } })
  const good = (value) => ({ stdout: typeof value === 'string' ? value : JSON.stringify(value), stderr: '' })
  const io = api.adapters(f.config, 'approved', {
    acceptedReadWarning: (warning) => warnings.push(warning),
    async exec(bin, argv, options) {
      const { timeout } = options
      const [action, resource, ...args] = argv.slice(5)
      calls.push({ bin, action, resource, args, timeout })
      if (bin === 'curl') return curl ? curl(argv, options) : good('204')
      if (action === 'api-resources') {
        if (fault === 'empty') return good('')
        if (inventory) return good(inventory)
        return good('deployments.apps pods pods.metrics.k8s.io' + (fault === 'argo' ? ' applications.argoproj.io' : '')
          + (['churn', 'churn-items'].includes(fault) ? ' ciliumendpoints.cilium.io certificaterequests.cert-manager.io certificates.cert-manager.io' : ''))
      }
      if (action === 'rollout') return Promise.reject(Object.assign(new Error('fixture kubectl timeout'), { code: 1, stdout: '', stderr: 'fixture timeout' }))
      if (action === 'get' && !resource) throw Object.assign(new Error('fixture missing resource type'), { code: 1, stdout: '{}', stderr: 'resource type required' })
      if (action !== 'get') return good('')
      if (resource === inventory) {
        const result = { stdout: 'fixture endpoint-uid <none> <none> <none>\n', stderr: inventoryStderr }
        if (inventoryExit) throw Object.assign(new Error('fixture kubectl failure'), result, { code: inventoryExit })
        return result
      }
      switch (resource) {
        case 'ingress': return good(items({ metadata: { name: fault === 'ingress' ? 'foreign' : 'ok-console', namespace },
          spec: { rules: [{ host: 'console.ok-shared.internal' }] } }))
        case 'service': return good({ spec: { ports: [{ port: 443, protocol: 'TCP' }] } })
        case 'certificates,clusters.postgresql.cnpg.io,pvc':
          return good(items({ kind: 'Certificate', status: ready }, { kind: 'Cluster', status: ready }, { kind: 'PersistentVolumeClaim', status: { phase: 'Bound' } }))
        case 'resourcequota,limitrange,pdb,networkpolicy,ciliumnetworkpolicy':
          return good(items({ kind: 'ResourceQuota', metadata: { uid: 'quota' }, spec: {}, status: { hard: { pods: 4 }, used: { pods: fault === 'quota' ? 4 : 3 } } }))
        case 'applications.argoproj.io': return good(items({ kind: 'Application', spec: { destination: { namespace } } }))
        case 'clusterrole,clusterrolebinding': return good(fault === 'rbac' ? items() : items(
          { kind: 'ClusterRole', metadata: { uid: 'role' } }, { kind: 'ClusterRoleBinding', metadata: { uid: 'binding' } }))
        case 'pods': return good('bare pod-uid <none> <none> <none>\nowned other-uid owner-uid StatefulSet set\n')
        // Attributed rows point at live owners (other-uid Pod, cert-uid Certificate); dangling ones do not.
        // Attributed children point at live owners (other-uid Pod, cert-uid Certificate); the others must stay.
        case 'ciliumendpoints.cilium.io': return fault === 'churn-items' ? good({}) : good(items(...[
          ['pod-ep', 'cep-uid', [ref('Pod', 'owned', 'other-uid', 'v1')]], ['dangling-ep', 'cep4-uid', [ref('Pod', 'gone', 'gone-uid', 'v1')]],
          ['renamed-ep', 'cep5-uid', [ref('Pod', 'other', 'other-uid', 'v1')]], ['foreign-ep', 'cep6-uid', [ref('Pod', 'owned', 'other-uid', 'example.io/v1')]],
          ['spaced-ep', 'cep7-uid', [ref('Pod', 'owned', 'other-uid', 'v1 ')]], ['kind-ep', 'cep9-uid', [ref('Service', 'owned', 'other-uid', 'v1')]],
          ['uidless-ep', undefined, [ref('Pod', 'owned', 'other-uid', 'v1')]], ['nameless-ref-ep', 'cep10-uid', [ref('Pod', undefined, 'absent-uid', 'v1')]],
          ['multi-ep', 'cep8-uid', [ref('Pod', 'owned', 'other-uid', 'v1'), ref('Pod', 'owned', 'other-uid', 'v1')]],
          ['loose-ep', 'cep2-uid', undefined], ['set-ep', 'cep3-uid', [ref('StatefulSet', 'set', 'set-uid', 'apps/v1')]]].map(object)))
        case 'certificaterequests.cert-manager.io': return good(items(...[
          ['cr-1', 'cr-uid', [ref('Certificate', 'ok-console-tls', 'cert-uid', 'cert-manager.io/v1')]],
          ['dangling-cr', 'cr3-uid', [ref('Certificate', 'gone', 'gone-uid', 'cert-manager.io/v1')]],
          ['renamed-cr', 'cr4-uid', [ref('Certificate', 'other', 'cert-uid', 'cert-manager.io/v1')]],
          ['foreign-cr', 'cr5-uid', [ref('Certificate', 'ok-console-tls', 'cert-uid', 'example.io/v1')]],
          ['spaced-cr', 'cr6-uid', [ref('Certificate', 'ok-console-tls', 'cert-uid', ' cert-manager.io/v1')]],
          ['kind-cr', 'cr7-uid', [ref('Issuer', 'ok-console-tls', 'cert-uid', 'cert-manager.io/v1')]],
          ['stray-cr', 'cr2-uid', undefined]].map(object)))
        case 'certificates.cert-manager.io': return good('ok-console-tls cert-uid <none> <none> <none>\n')
        case 'nodes': return { ...good(items()), stderr: 'unexpected diagnostic' }
        default: return good('')
      }
    },
    async session() {
      return { async request(_, message) { sessionCalls.push(message); if (fault === 'ui-failure') throw new Error('fixture UI failure') }, close() {} }
    },
  })
  return { io, calls, sessionCalls, warnings }
}

for (const [id, fault, action] of [
  ['run-q6-argo-discovery', null, async ({ io, calls }) => {
    const result = await io.inspect('p0', 'q6').catch((error) => error.message)
    assert.ok(!calls.some(({ action, resource }) => action === 'get' && !resource), 'absent Argo must skip the get')
    assert.equal(result, true)
  }],
  ['q6-present-argo', 'argo', async ({ io }) => assert.equal(await io.inspect('p0', 'q6'), false)],
  ['q6-quota', 'quota', async ({ io }) => assert.equal(await io.inspect('p0', 'q6'), false)],
  ['q5-accepts-ingress', null, async ({ io }) => assert.equal(await io.inspect('p0', 'q5'), true)],
  ['q5-refuses-ingress', 'ingress', async ({ io }) => assert.equal(await io.inspect('p0', 'q5'), false)],
  ['run-command-status', null, async ({ io }) => rejects(() => io.readObject('p0', ['get', 'nodes']), 'STOP run read or gate failed')],
  ['run-empty-discovery', 'empty', async ({ io }) => rejects(() => io.inspect('p0', 'q6'), 'STOP run empty inventory discovery')],
  ['run-producer-inventory', 'rbac', async ({ io }) => rejects(() => io.inspect('p0', 'q7'), 'STOP run producer inventory missing')],
  ...['run-inventory-metrics', 'run-inventory-owned-pods'].map((id) => [id, null, async ({ io }) => {
    const inventory = await io.inspect('p0', 'q7')
    assert.deepEqual(Object.keys(inventory).sort(), ['deployments.apps', 'pods', 'producer'])
    assert.deepEqual(inventory.pods, [['bare', 'pod-uid', '<none>', '<none>', '<none>']])
  }]),
  ['run-inventory-child-items', 'churn-items', async ({ io }) => rejects(() => io.inspect('p0', 'q7'), 'STOP run inventory read without items')],
  ...['run-inventory-attributed-churn'].map((id) => [id, 'churn', async ({ io }) => {
    // Only owner-attributed churn is exempt (procedure 4.2); unowned or otherwise-owned objects stay in Q7.
    const inventory = await io.inspect('p0', 'q7')
    assert.deepEqual(inventory['ciliumendpoints.cilium.io'], [['dangling-ep', 'cep4-uid', 'gone-uid', 'Pod', 'gone'],
      ['foreign-ep', 'cep6-uid', 'other-uid', 'Pod', 'owned'], ['kind-ep', 'cep9-uid', 'other-uid', 'Service', 'owned'], ['loose-ep', 'cep2-uid', '<none>', '<none>', '<none>'],
      ['multi-ep', 'cep8-uid', 'other-uid,other-uid', 'Pod,Pod', 'owned,owned'], ['nameless-ref-ep', 'cep10-uid', 'absent-uid', 'Pod', ''], ['renamed-ep', 'cep5-uid', 'other-uid', 'Pod', 'other'],
      ['set-ep', 'cep3-uid', 'set-uid', 'StatefulSet', 'set'], ['spaced-ep', 'cep7-uid', 'other-uid', 'Pod', 'owned'],
      ['uidless-ep', undefined, 'other-uid', 'Pod', 'owned']])
    assert.deepEqual(inventory['certificaterequests.cert-manager.io'], [['dangling-cr', 'cr3-uid', 'gone-uid', 'Certificate', 'gone'],
      ['foreign-cr', 'cr5-uid', 'cert-uid', 'Certificate', 'ok-console-tls'], ['kind-cr', 'cr7-uid', 'cert-uid', 'Issuer', 'ok-console-tls'], ['renamed-cr', 'cr4-uid', 'cert-uid', 'Certificate', 'other'],
      ['spaced-cr', 'cr6-uid', 'cert-uid', 'Certificate', 'ok-console-tls'], ['stray-cr', 'cr2-uid', '<none>', '<none>', '<none>']])
  }]),
  ['ui-verification', null, async ({ io, sessionCalls }) => {
    const session = await io.session()
    await session.request('g3-withdraw', { action: 'probe', expectation: 'withdrawn' })
    assert.equal(sessionCalls[0].verifyUi, true)
    assert.equal(await io.inspect('g3-withdraw', 'withdrawn-ui'), true)
    assert.equal(await io.inspect('g3-withdraw', 'withdrawn-ui'), false)
  }],
  ['old-context-api-only', null, async ({ io, sessionCalls }) => {
    const session = await io.session()
    await session.request('g3-rollback', { action: 'probe', expectation: 'withdrawn', verifyUi: false })
    assert.equal(sessionCalls[0].verifyUi, false)
    assert.equal(await io.inspect('g3-rollback', 'withdrawn-ui'), false)
  }],
  ['ui-verification-failed', 'ui-failure', async ({ io }) => {
    const session = await io.session()
    await rejects(() => session.request('g3-withdraw', { action: 'probe', expectation: 'withdrawn' }), 'fixture UI failure')
    assert.equal(await io.inspect('g3-withdraw', 'withdrawn-ui'), false)
  }],
  ['command-timeout-margin', null, async ({ io, calls }) => {
    const result = await io.read('g1', ['rollout', 'status', 'Deployment/ok-console', '--timeout=300s'], undefined, 'initial-console')
    assert.equal(result.status, 1)
    await io.gate('g1', ['ownership-inventory'])
    assert.deepEqual(calls.map(({ timeout }) => timeout), [330_000, 180_000])
  }],
]) add(id, (api, dir) => configured(dir, (f) => action(adapterFixture(api, f, fault))))

add('run-curl-capath', (api, dir) => configured(dir, async (f) => {
  const recorder = curlRecorder(dir, { reject: true })
  const { io } = adapterFixture(api, f, null, { curl: recorder.exec })
  await assert.rejects(io.inspect('p0', 'q5'), { code: 60 })
  const [call] = recorder.calls()
  assertCurlCaPath(call, f.config.ingressCaFile)
}))

for (const [id, inventory, inventoryStderr, inventoryExit] of [
  ['run-inventory-endpoints-warning', 'endpoints', endpointsWarning],
  ['run-inventory-endpoints-exactness', 'endpoints', endpointsWarning + 'unexpected diagnostic\n'],
  ['run-inventory-endpoints-other-stderr', 'endpoints', 'unexpected diagnostic\n'],
  ['run-inventory-endpoints-scope', 'endpoints.example.org', endpointsWarning],
  ['run-inventory-endpoints-exit', 'endpoints', endpointsWarning, 1],
]) add(id, (api, dir) => configured(dir, async (f) => {
  const { io, warnings } = adapterFixture(api, f, null, { inventory, inventoryStderr, inventoryExit })
  if (id === 'run-inventory-endpoints-warning') {
    const result = await io.inspect('p0', 'q7').catch((error) => error.message)
    assert.deepEqual(result.endpoints, [['fixture', 'endpoint-uid', '<none>', '<none>', '<none>']], String(result))
    await rejects(() => io.readObject('p0', ['get', 'endpoints']), 'STOP run read or gate failed')
    assert.deepEqual(warnings, [{ phase: 'p0', read: ['get', 'endpoints'], sha256: sha256(endpointsWarning) }])
  } else {
    await rejects(() => io.inspect('p0', 'q7'), 'STOP run read or gate failed')
    assert.deepEqual(warnings, [])
  }
}))

for (const [id, outcome] of [
  ['run-rollout-check-timeout', 'read or gate failed'],
  ['rollout-check-remaining-budget', 'Deployment rollout failed'],
]) add(id, async (api, dir) => {
  const f = procedureFixture(api.procedure ?? procedure, dir)
  let attempted = false, cancelled = false, timeoutSeconds
  const now = performance.now.bind(performance)
  const timer = globalThis.setTimeout
  Object.defineProperty(performance, 'now', { configurable: true, value: () => now() + (attempted ? 162_000 : 0) })
  // Keep kubectl and the procedure timer on the same accelerated time scale.
  globalThis.setTimeout = (callback, ms, ...args) => timer(callback, attempted && ms < 30_000 ? ms / 100 : ms, ...args)
  try {
    const rollout = api.checkRollout ?? checkRollout
    const read = async (args, signal) => {
      timeoutSeconds = Number(/^--timeout=(\d+)s$/.exec(args[3])?.[1])
      signal.addEventListener('abort', () => { cancelled = true }, { once: true })
      await delay((id === 'run-rollout-check-timeout' ? 30_000 : timeoutSeconds * 1000) / 100, undefined, { signal })
      return { status: 1, stdout: '', stderr: rolloutTimeout }
    }
    await assert.rejects(() => f.runner('g1', [{
      command: 'initial-producer', rollout: true, onAttempt: () => { attempted = true },
      check: (_, signal, { remainingMs }) => rollout('g1', 'Deployment/observed-state-producer', remainingMs, read, signal),
    }], { P1_MANIFEST: f.artifact('producer') }), { message: 'STOP g1 ' + outcome, code: 'OK170_PHASE_STOP' })
    assert.ok(timeoutSeconds >= 1 && timeoutSeconds <= 3, 'kubectl receives the remaining budget less 15 seconds')
    assert.equal(cancelled, id === 'run-rollout-check-timeout')
    assert.equal(f.calls().filter(({ op, flags }) => op === 'apply' && !flags.includes('--dry-run=server')).length, 1)
  } finally {
    globalThis.setTimeout = timer
    delete performance.now
  }
})

add('bounded-pre-apply-identity', (api, dir) => configured(dir, async (f, output) => {
  const stub = procedureFixture(api.procedure ?? procedure, dir)
  const identityTrace = join(dir, 'identity-trace')
  const { clientTimeout } = JSON.parse(readFileSync(new URL('./transport-stderr-1.34.1.json', import.meta.url), 'utf8'))
  stub.update((state) => {
    state.target = { uid: f.config.expectedKubeSystemUid, nonce, identityTrace, firstError: clientTimeout }
  })
  f.config.nodePrefix = 'fixture-'
  let attempted = 0, refusal, signalWasLive
  const now = performance.now.bind(performance)
  let offset = 0
  Object.defineProperty(performance, 'now', { configurable: true, value: () => now() + offset })
  try {
    refusal = await api.runRehearsal(f.config, join(output, 'run'), {
      nonce, prepare: pipelineFixture, dependencies: () => ({ versions: async () => ({}) }),
      makeProcedure: ({ outputDir, beforeApply }) => stub.makeRunner({ outputDir, kubeconfig: f.config.kubeconfig,
        beforeApply(signal, remainingMs) {
          signalWasLive = !signal.aborted
          offset = 20_000
          return beforeApply(signal, remainingMs)
        },
      }),
      runPhases: (_, __, { procedure: apply }) => apply('g3', [{
        command: 'withdraw', onAttempt() { attempted++ },
      }], { WITHDRAW: stub.artifact('withdraw') }),
    }).catch((error) => error)
  } finally { delete performance.now }
  assert.equal(signalWasLive, true)
  const attempts = readFileSync(identityTrace, 'utf8').trim().split('\n').map(JSON.parse)
  assert.equal(attempts.length, 1, 'one identity attempt under the procedure deadline')
  assert.equal(attempted, 0)
  assert.equal(stub.calls().filter(({ op }) => op === 'apply').length, 0)
  assert.ok(refusal instanceof (api.procedure ?? procedure).ProcedureRefusal)
  assert.equal(refusal.message, 'STOP target phase recheck failed')
  assert.equal(refusal.code, undefined)
  const request = Number(/^--request-timeout=(\d+)ms$/.exec(attempts[0].at(-1))?.[1])
  assert.ok(request >= 7000 && request <= 10_000, 'the read receives the remaining command budget and a retry would fit')
}))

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

const publicIdentity = { username: 'public-user-170', displayName: 'Public Operator', password: 'planted-password-170' }
const mapping = { version: 'v1', subjects: [{ providerSubject: 'planted-provider-170', identityId: 'planted-identity-id-170',
  displayName: 'Public Operator', tenantIds: ['public-tenant-170'], permissions: ['public-permission-170'], assurance: ['Federated'] }] }
const caLines = ['Y2VydGlmaWNhdGUtc3RhcnQ=', 'Y2VydGlmaWNhdGUtZW5kaW5n']
const caBody = caLines.join('')
function evidenceConfig(f) {
  writeFileSync(f.config.oidc.testIdentitiesFile, JSON.stringify([publicIdentity]))
  f.config.oidc.subjectMappingsFile = f.put('subjects.json', mapping)
  f.config.oidc.caFile = f.put('ca.crt', '-----BEGIN CERTIFICATE-----\n' + caLines.join('\n') + '\n-----END CERTIFICATE-----\n')
  Object.assign(f.kube.users[0].user, {
    'client-key-data': Buffer.from('planted-client-key-170').toString('base64'),
    'client-certificate-data': 'public-client-certificate-170',
    username: 'public-kube-user-170', password: 'planted-kube-password-170',
    exec: { env: [{ name: 'AUTH_TOKEN', value: 'planted-exec-env-170' }], args: ['--token=planted-exec-arg-170'] },
    'auth-provider': { config: { 'refresh-token': 'planted-auth-provider-170' } },
  })
  writeFileSync(f.config.kubeconfig, JSON.stringify(f.kube))
}

const scanCases = [
  ['run-final-scan', 'nested/unsafe', 'planted-client-secret-170'],
  ['run-evidence-name', 'nested/new line\nfile', 'sanitized'],
  ['run-evidence-session', 'nested/evidence', 'set-cookie: opaque'],
  ['callback', 'nested/trace', 'https://example.invalid/callback?code=opaque&state=opaque'],
  ['run-evidence-raw', 'nested/trace', '{"kind":"Service","metadata":{"resourceVersion":"25"}}'],
  ['run-evidence-filename', 'nested/kube.json', 'sanitized'],
  ['credential-path-segment', 'nested/trace', '/fixture/secret/data'],
  ['node-token', 'nested/trace', 'planted-kube-token-170'],
  ['kube-password', 'nested/trace', 'planted-kube-password-170'],
  ['kube-client-key', 'nested/trace', 'planted-client-key-170'],
  ['kube-exec-env', 'nested/trace', 'planted-exec-env-170'],
  ['kube-exec-arg', 'nested/trace', 'planted-exec-arg-170'],
  ['kube-auth-provider', 'nested/trace', 'planted-auth-provider-170'],
  ['ingress-ca', 'nested/trace', 'planted-ingress-ca-170'],
  ['oidc-ca-body', 'nested/trace', caBody],
  ['subject-provider', 'nested/trace', 'planted-provider-170'],
  ['subject-identity', 'nested/trace', 'planted-identity-id-170'],
  ['test-identity', 'nested/trace', 'planted-password-170'],
  ['pull-credential', 'nested/trace', 'planted-pull-secret-170'],
  ...['kubeconfig', 'testIdentitiesFile', 'subjectMappingsFile', 'caFile', 'pullSecretFile']
    .map((key) => ['whole-' + key, 'nested/trace', (config) => readFileSync(config[key] ?? config.oidc[key], 'utf8').trim()]),
]
for (const [id, filename, contents] of scanCases) add(id, (api, dir) => configured(dir, (f, output) => {
  evidenceConfig(f)
  mkdirSync(join(output, 'nested'))
  writeFileSync(join(output, filename), typeof contents === 'function' ? contents(f.config) : contents)
  assert.throws(() => api.finishRecord(output, f.config, { nonce, result: 'STOP', abortPath: 'withdraw-only', lastAttempt: 'WITHDRAW' }),
    (error) => error.message === 'STOP secret output rejected')
  assert.deepEqual(readdirSync(output).sort(), ['nested', 'rehearsal-record.json'])
  assert.equal(JSON.parse(readFileSync(join(output, 'rehearsal-record.json'))).lastAttempt, 'WITHDRAW')
}))

add('run-public-inputs', (api, dir) => configured(dir, (f, output) => {
  for (const key of ['releaseJson', 'identifiersJson']) {
    cpSync(f.config[key], join(output, key + '.json'))
  }
  let failure
  try { api.finishRecord(output, f.config, { result: 'STOP' }) } catch (error) { failure = error.message }
  assert.equal(failure, undefined)
  assert.ok(verifySums(output).has('identifiersJson.json'))
}))

add('run-exec-split-credential', (api, dir) => configured(dir, (f, output) => {
  evidenceConfig(f)
  f.kube.users[0].user.exec.args = [
    '--use-token', 'fixture-public-token-mode', '--access-token', 'planted-split-access-token-170',
    '--oidc-client-secret', 'planted-split-oidc-secret-170', '--key-reference-file', 'planted-key-reference-170',
    '--oidc-client-secret-value=planted-inline-oidc-secret-170', '--print-token',
  ]
  writeFileSync(f.config.kubeconfig, JSON.stringify(f.kube))
  const benign = join(output, 'benign')
  mkdirSync(benign)
  writeFileSync(join(benign, 'public'), 'fixture-public-token-mode')
  assert.doesNotThrow(() => api.finishRecord(benign, f.config, { result: 'STOP' }))
  for (const [index, value] of ['planted-split-access-token-170', 'planted-split-oidc-secret-170',
    'planted-key-reference-170', 'planted-inline-oidc-secret-170'].entries()) {
    const leaked = join(output, 'leak-' + index)
    mkdirSync(leaked)
    writeFileSync(join(leaked, 'leak'), value)
    assert.throws(() => api.finishRecord(leaked, f.config, { result: 'STOP' }), { message: 'STOP secret output rejected' })
  }
}))

add('run-evidence-reviewed-segments', (api, dir) => configured(dir, (f, output) => {
  const artifact = 'bootstrap-packages/rendered.yaml'
  const bytes = 'fixture: /path/to/producer'
  const reviewed = validateRunSecrets(f.config, new Map([[artifact, bytes]]))
  mkdirSync(join(output, 'bootstrap-packages'))
  writeFileSync(join(output, artifact), bytes)
  api.finishRecord(output, f.config, { result: 'STOP' }, reviewed)
  const record = JSON.parse(readFileSync(join(output, 'rehearsal-record.json')))
  assert.equal(record.reviewedPathSegmentsSkipped, 10)
  assert.ok(verifySums(output).has('rehearsal-record.json'))
  const changed = join(dir, 'changed')
  mkdirSync(join(changed, 'bootstrap-packages'), { recursive: true })
  writeFileSync(join(changed, artifact), 'fixture: /path/to/kube.json')
  assert.throws(() => api.finishRecord(changed, f.config, { result: 'STOP' }, reviewed), { message: 'STOP secret output rejected' })
}))

function preflightFixture(config, packages) {
  mkdirSync(packages)
  writeFileSync(join(packages, 'manifest.json'), '{"public":"/path/fixture-package-only"}')
  generateOverlay(config, join(packages, 'overlay'), { PATH: process.env.PATH })
}

add('run-credential-collision', (api, dir) => configured(dir, async (f, output) => {
  const { kubeconfig, oidc: { clientSecretFile } } = f.config
  const configPath = f.put('config', f.kube)
  const clientPath = f.put('client-secret', 'planted-client-secret-170')
  const packageOnlyPath = f.put('fixture-package-only', f.kube)
  for (const [label, kube, secret, expected] of [
    ['kube-collides', configPath, clientSecretFile, 'STOP config credential filename collides with rendered artifacts'],
    ['client-collides', kubeconfig, clientPath, 'STOP config credential filename collides with rendered artifacts'],
    ['package-collides', packageOnlyPath, clientSecretFile, 'STOP config credential filename collides with rendered artifacts'],
    ['distinct', kubeconfig, clientSecretFile, 'STOP target fixture reached setup'],
  ]) {
    const config = { ...f.config, kubeconfig: kube, oidc: { ...f.config.oidc, clientSecretFile: secret } }
    const target = join(output, label)
    const visited = []
    await rejects(() => api.runRehearsal(config, target, { nonce, pipeline: {
      buildPackages(config, packages) {
        visited.push('build')
        preflightFixture(config, packages)
      },
      checkTarget() { visited.push('target'); throw new Error('STOP target fixture reached setup') },
      seed() { visited.push('seed') },
    } }), expected)
    assert.deepEqual(visited, label === 'distinct' ? ['build', 'target'] : ['build'])
    assert.equal(readdirSync(target).includes('rehearsal-record.json'), label === 'distinct')
  }
}))

for (const tree of ['packages', 'expectations', 'first-expectations-path', 'second-expectations-path']) {
  add('credential-collision-' + tree, (api, dir) => configured(dir, async (f, output) => {
    const { steps } = bindingPipelineFixture({ inputFiles }, dir)
    const build = steps.buildPackages
    const expect = steps.serverExpectations
    const kubeconfigName = { 'first-expectations-path': 'expectations-1', 'second-expectations-path': 'expectations-2' }[tree]
    f.config.kubeconfig = f.put(kubeconfigName ?? 'fixture-final-collision', f.kube)
    const plant = (root) => writeFileSync(join(root, 'fixture-artifact.json'), '{"path":"/generated/fixture-final-collision"}')
    steps.buildPackages = (config, path, inputs) => {
      build(config, path, inputs)
      if (tree === 'packages' && path.endsWith('/packages')) plant(path)
      writeFileSync(join(path, 'package-record.json'), '{"packages":{},"tools":{"ok170-gates.mjs":{"sha256":"approved"}}}')
      writeFileSync(join(path, 'deviation-proof.json'), '{}')
      writeSums(path)
    }
    steps.serverExpectations = (config, packs, path, options) => {
      expect(config, packs, path, options)
      if (tree === 'expectations') plant(path)
    }
    const target = join(output, 'run')
    let prepared = false, phasesStarted = false, failure
    try {
      await api.runRehearsal(f.config, target, {
        nonce, pipeline: steps, dependencies: () => ({ versions: async () => ({}) }),
        makeProcedure: () => { prepared = true; return { latchStop: (error) => error } },
        runPhases: async () => { phasesStarted = true; return { result: 'REHEARSAL PASS' } },
      })
    } catch (error) { failure = error }
    assert.equal(failure?.message, 'STOP config credential filename collides with rendered artifacts')
    assert.equal(failure?.code, undefined, 'the CLI classifies this as exit 2')
    assert.equal(prepared, false)
    assert.equal(phasesStarted, false)
    assert.equal(JSON.parse(readFileSync(join(target, 'rehearsal-record.json'))).lastAttempt, null)
  }))
}

export function proveRealisticRunEvidence(f, packages) {
  evidenceConfig(f)
  f.config.oidc.clientSecretFile = f.put('fixture-oidc-client-credential.txt', 'planted-client-secret-170')
  const output = join(f.dir, 'run-evidence')
  mkdirSync(output)
  cpSync(packages, join(output, 'packages'), { recursive: true })
  const fixtureDir = join(f.dir, 'expectations-fixture')
  mkdirSync(fixtureDir)
  const { expectations } = packageFixture({ inputFiles: [] }, fixtureDir)
  const result = join(output, 'expectations-1')
  cpSync(expectations, result, { recursive: true })
  writeFileSync(join(output, 'public.log'), [
    publicIdentity.username, publicIdentity.displayName, f.kube.users[0].user.username,
    f.kube.users[0].user['client-certificate-data'], ...mapping.subjects[0].tenantIds,
    ...mapping.subjects[0].permissions, ...mapping.subjects[0].assurance, caLines[1],
    '/run/secrets/ok-console/oidc-ca/ca.crt', '/run/subjects.json', '/run/identities.json', '/run/fixture-oidc-client-credential.txt+backup',
  ].join('\n'))
  runApi.finishRecord(output, f.config, { nonce, versions: { kubelet: { observed: ['v1.34.1'] } } })
  assert.ok(verifySums(output).has('expectations-1/expectations/package-bindings.json'))
}

add('run-secret-length', (api, dir) => configured(dir, async (f, output) => {
  f.kube.users[0].user.token = 'short-token'
  writeFileSync(f.config.kubeconfig, JSON.stringify(f.kube))
  const target = join(output, 'run')
  await rejects(() => api.runRehearsal(f.config, target, {
    prepare() { throw new Error('STOP target fixture reached setup') },
  }), 'STOP config secret input must be at least 12 characters')
  assert.deepEqual(readdirSync(output), [])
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

add('withdraw-partial-probe-timing', (api, dir) => configured(dir, async (f, output) => {
  const target = join(output, 'run')
  const procedureStep = 'phase-g3-withdraw-23'
  const parentOffsetsMs = { applyEndMs: 120, q4DoneMs: 750, producerDoneMs: 900, replicasVerifiedMs: 1800, runnerSentMs: 1810 }
  const forwardSetupMs = [2000, 2250]
  const forwardTiming = { preApplyInventoryMs: 830, forwardSetupMs, forwardTeardownMs: 20 }
  const runnerOffsetsMs = { firstRecordMs: 310 }
  const failure = new (api.procedure ?? procedure).ProcedureStop('g3-withdraw-23', 'phase check timed out')
  await assert.rejects(() => api.runRehearsal(f.config, target, {
    nonce, prepare: pipelineFixture, makeProcedure: () => ({ latchStop: (error) => error }),
    dependencies: () => ({ versions: async () => ({}) }),
    runPhases: async () => {
      const stepDir = join(target, 'procedure', procedureStep)
      mkdirSync(stepDir)
      writeFileSync(join(stepDir, 'timings.json'), JSON.stringify({ elapsedMs: 30100, boundSeconds: null,
        steps: [{ command: 'withdraw', elapsedMs: 30100, boundSeconds: 30 }] }))
      writeFileSync(join(target, 'phase-observations.json'), JSON.stringify({ events: [
        { phase: 'g3-withdraw', procedureStep, check: 'withdraw', parentOffsetsMs, ...forwardTiming },
        { phase: 'g3-withdraw', procedureStep, check: 'probe-timing', expectation: 'withdrawn', forwardSetupMs, runnerOffsetsMs },
      ] }))
      throw failure
    },
  }), failure)
  const record = JSON.parse(readFileSync(join(target, 'rehearsal-record.json')))
  assert.deepEqual(record.phaseDurations[procedureStep], {
    elapsedMs: 30100, boundSeconds: null, steps: [{ command: 'withdraw', elapsedMs: 30100, boundSeconds: 30 }],
    withdrawals: [{ parentOffsetsMs, ...forwardTiming }], probes: [{ expectation: 'withdrawn', forwardSetupMs, runnerOffsetsMs }],
  })
  assert.ok(verifySums(target).has('phase-observations.json'))
}))

add('withdraw-apply-start', async (api, dir) => {
  const f = routing(dir, { fault: 'slow-pre-apply', failure: 'Q8 permission differs' })
  assert.equal(await f.run(api).then(() => 'passed', (error) => error.message), 'passed')
  assert.equal(f.record.closingState.withdrawalProof, 'route-level')
})
add('runtime-not-settled-recovers', async (api, dir) => {
  const f = routing(dir, { failure: 'runtime-identity rollout not settled' })
  await f.run(api)
  assert.equal(f.record.abortPath, 'emergency-restored')
})
add('emergency-until', async (api, dir) => {
  const f = routing(dir, { fault: 'emergency-until' })
  await assert.doesNotReject(() => f.run(api))
  assert.equal(f.record.abortPath, 'emergency-restored')
})
for (const [suffix, check, elapsedMs, message] of [
  ['unknown', 'unknown', 29_999, 'fixture unreported withdrawal check failure'],
  ['bound', 'bound', 30_001, 'fixture unreported withdrawal check failure'],
  ['signal', 'signal', 0, 'fixture withdrawal interrupted'],
  ['timeout', 'bound', 30_000, 'STOP abort-withdraw phase check timed out'],
]) {
  const id = 'withdraw-fallback-' + suffix
  add(id, (api, dir) => configured(dir, async ({ config }) => {
    const f = routing(dir, { fault: id, config })
    await rejects(() => f.run(api), 'STOP g1 withdrawal-unverified')
    assert.equal(f.record.abortPath, 'withdraw-unverified')
    assert.deepEqual(f.record.closingState.withdrawalProofFailure, { check, elapsedMs, message })
  }))
}
for (const fault of ['withdraw-timing', 'withdraw-secret']) add(fault, (api, dir) => configured(dir, async (f, output) => {
  const target = join(output, 'new')
  const routed = routing(dir, { fault, config: f.config, output: target })
  routed.engine.latchStop = (error) => error
  await rejects(() => api.runRehearsal(f.config, target, {
    nonce, prepare: pipelineFixture, makeProcedure: () => routed.engine,
    dependencies: () => ({ versions: async () => ({}), readObject: routed.read, gate: routed.gate }),
    runPhases: async (_config, _prepared, { abort, acceptedReadWarning }) => {
      acceptedReadWarning({ phase: 'p0', read: ['get', 'endpoints'], sha256: sha256(endpointsWarning) })
      await abort(routed.details)
    },
  }), 'STOP g1 withdrawal-unverified')
  const record = JSON.parse(readFileSync(join(target, 'rehearsal-record.json')))
  const timing = JSON.parse(readFileSync(join(target, 'procedure', 'phase-abort-withdraw', 'timings.json')))
  const expected = { check: 'producer', elapsedMs: 0,
    message: fault === 'withdraw-secret' ? 'withdrawal diagnostic rejected by secret scan' : 'fixture withdrawal proof failed' }
  assert.deepEqual(record.closingState.withdrawalProofFailure, expected)
  assert.deepEqual(record.phaseDurations['phase-abort-withdraw'].withdrawalProofFailure, expected)
  assert.deepEqual(timing.withdrawalProofFailure, expected)
  assert.deepEqual(record.acceptedReadWarnings, [{ phase: 'p0', read: ['get', 'endpoints'], sha256: sha256(endpointsWarning) }])
  assert.ok(verifySums(target).has('procedure/phase-abort-withdraw/timings.json'))
}))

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

add('run-cleanup-partial', (api, dir) => configured(dir, (f, output) => {
  mkdirSync(join(output, 'seed'))
  f.marker.data.runNonce = nonce
  const ledger = [{ name: 'foreign', uid: 'original-uid' }, { name: 'owned', uid: 'owned-uid' }].map((entry) => ({
    apiVersion: 'v1', kind: 'ConfigMap', namespace: 'openkubes-console', ...entry,
  }))
  writeFileSync(join(output, 'rehearsal-record.json'), JSON.stringify({ nonce }))
  writeFileSync(join(output, 'seed/created-objects.json'), JSON.stringify(ledger))
  function remove(config, path, value, _, processed) {
    return deleteCreatedObjects(config, path, value, (cfg, argv, input) => {
      if (argv[1] === 'ConfigMap/owned') return '{"metadata":{"uid":"owned-uid"}}'
      if (argv[1] === 'ConfigMap/foreign') return '{"metadata":{"uid":"other-uid"}}'
      return f.run(cfg, argv, input)
    }, processed)
  }
  assert.throws(() => api.cleanupRehearsal(f.config, output, { remove }), {
    code: 'OK170_PHASE_STOP', message: 'STOP cleanup partial delete (processed=1 remaining=1)',
  })
  assert.deepEqual(f.calls.filter(({ args }) => args[0] === 'delete').map(({ args }) => args[2]),
    ['/api/v1/namespaces/openkubes-console/configmaps/owned'])
}))

add('uncertain-stop-wet', (api, dir) => configured(dir, async (f, output) => {
  const target = join(output, 'run')
  const changed = { changeAttempted: () => true, latchStop: (error) => error }
  let failure
  try {
    await api.runRehearsal(f.config, target, {
      prepare: pipelineFixture, makeProcedure: () => changed,
      dependencies: () => ({ versions: async () => ({}), readObject: async () => opening() }),
      runPhases: async (_, __, { abort }) => {
        const original = new procedure.ProcedureStop('g1-5', 'target recheck failed')
        await abort({ phase: 'g1', failure: original, lastAttempt: 'HANDOVER_ARTIFACT',
          helpers: { openingService: { ...opening(), metadata: { uid: 'foreign' } } } })
        throw original
      },
    })
  } catch (error) { failure = error }
  assert.equal(failure?.message, 'STOP g1 abort-state-uncertain')
  assert.equal(failure?.code, 'OK170_PHASE_STOP')
  const record = JSON.parse(readFileSync(join(target, 'rehearsal-record.json')))
  assert.equal(record.originalStop, 'STOP g1-5 target recheck failed')
  assert.equal(record.lastAttempt, 'HANDOVER_ARTIFACT')
  assert.equal(record.closingState.route, 'unknown')
}))

add('setup-stop-retained', (api, dir) => configured(dir, async (f, output) => {
  const run = join(output, 'run')
  await rejects(() => api.runRehearsal(f.config, run, {
    pipeline: { buildPackages: preflightFixture, checkTarget() { throw new Error('STOP target kube-system UID') } },
  }), 'STOP target kube-system UID')
  assert.equal(JSON.parse(readFileSync(join(run, 'rehearsal-record.json'))).abortPath, 'setup-refused')
}))

function invoke(cliPath, f, args, path = process.env.PATH) {
  return spawnSync('/bin/bash', [cliPath, ...args], {
    encoding: 'utf8', timeout: 30_000, env: { PATH: path, HOME: f.dir },
  })
}

add('run-delete-dispatched', (api, dir) => configured(dir, (f, output) => {
  const bash = join(dir, 'cli.sh'), app = join(dir, 'rehearse-ok170')
  mkdirSync(app)
  symlinkSync(join(source, 'config.mjs'), join(app, 'config.mjs'))
  writeFileSync(bash, readFileSync(cli))
  writeFileSync(join(app, 'run.mjs'), 'export { cleanupRehearsal } from ' + JSON.stringify(api.runUrl ?? new URL('../../rehearse-ok170/run.mjs', import.meta.url).href))
  const sent = join(dir, 'sent')
  f.marker.data.runNonce = nonce
  mkdirSync(join(output, 'seed'))
  writeFileSync(join(output, 'rehearsal-record.json'), JSON.stringify({ nonce }))
  writeFileSync(join(output, 'seed/created-objects.json'), JSON.stringify([
    { apiVersion: 'v1', kind: 'ConfigMap', namespace: 'kube-system', name: f.marker.metadata.name, uid: f.marker.metadata.uid },
    { apiVersion: 'v1', kind: 'ConfigMap', namespace: 'openkubes-console', name: 'owned', uid: 'owned-uid' },
  ]))
  writeFileSync(join(dir, 'kubectl'), `#!${process.execPath}
const { readFileSync, writeFileSync } = require('node:fs')
const args = process.argv.slice(4)
if (args[0] === 'config') console.log(${JSON.stringify(JSON.stringify(f.kube))})
else if (args[0] === 'delete') {
  writeFileSync(${JSON.stringify(sent)}, JSON.stringify({ url: args[2], options: JSON.parse(readFileSync(0, 'utf8')) }))
  console.error('fixture transport failed after sending DELETE')
  process.exit(1)
} else if (args[1] === 'namespace') console.log('expected-uid')
else if (args[1] === 'nodes') console.log(${JSON.stringify(JSON.stringify(f.nodes))})
else if (args[1] === 'configmap') console.log(${JSON.stringify(JSON.stringify(f.marker))})
else if (args[1] === 'ConfigMap/owned') console.log('{"metadata":{"uid":"owned-uid"}}')
else if (args[1] === '--raw') console.log('{"resources":[{"name":"configmaps","kind":"ConfigMap","namespaced":true}]}')
else process.exit(9)
`, { mode: 0o700 })
  const result = invoke(bash, f, ['cleanup', f.configPath, output], dir + ':' + process.env.PATH)
  assert.equal(result.stderr, 'STOP cleanup partial delete (processed=1 remaining=1)\n')
  assert.equal(result.status, 1)
  assert.equal(result.stdout, '')
  assert.deepEqual(JSON.parse(readFileSync(sent)), {
    url: '/api/v1/namespaces/openkubes-console/configmaps/owned',
    options: { apiVersion: 'v1', kind: 'DeleteOptions', preconditions: { uid: 'owned-uid' } },
  })
}))

add('cli-package-stop-paths', (_, dir) => configured(dir, (f, output) => {
  const checkout = join(dir, 'checkout')
  const tools = join(checkout, 'deploy/kubernetes')
  mkdirSync(tools, { recursive: true })
  for (const name of ['build-ok170-g0-package.mjs', 'ok170-gates.mjs', 'verify-ok-shared-readonly.sh', 'recovery-image.mjs', 'recovery-render.mjs']) {
    writeFileSync(join(tools, name), `console.error(process.argv[process.argv.indexOf('--out') + 1]); process.exit(9)`)
  }
  f.config.reviewedCheckout = checkout
  writeFileSync(f.configPath, JSON.stringify(f.config))
  const result = invoke(cli, f, ['build-packages', f.configPath, join(output, 'packages')])
  assert.equal(result.status, 2)
  assert.equal(result.stderr, 'STOP package tool refused\n')
  assert.ok(!result.stderr.includes('/'))
  assert.ok(readdirSync(output).some((name) => name.startsWith('.ok170-stage-')))
}))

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
  ['cli-uncertain', 'uncertain', 2, 'STOP g1 abort-state-uncertain'],
  ['cli-uncertain-after-h', 'uncertain-wet', 1, 'STOP ph1 abort-state-uncertain'],
  ['cli-leak', 'leak', 2, 'STOP run evidence rejected'],
  ['cli-pass', 'pass', 0, 'REHEARSAL PASS'],
  ['cli-rb-incomplete', 'rb', 3, 'REHEARSAL INCOMPLETE: RB'],
]) add(id, (api, dir) => configured(dir, (f, output) => {
  const stub = procedureFixture({ ...procedure, url: new URL('../../rehearse-ok170/procedure.mjs', import.meta.url).href }, dir)
  const wet = code === 1
  if (wet && mode !== 'uncertain-wet') stub.update((state) => { state.failAfterApply = 17 })
  const releaseEnv = { PRE_H_SNAPSHOT: stub.input('h-snapshot'), RELEASE_SELECTED: stub.input('h-selected'), HANDOVER_ARTIFACT: stub.artifact('handover') }
  if (mode === 'uncertain-wet') {
    stub.update((state) => {
      const service = opening()
      service.metadata.namespace = 'openkubes-console'
      state.objects[2] = service
      state.phaseHandover = { lost: true }
      writeFileSync(releaseEnv.PRE_H_SNAPSHOT, JSON.stringify(service))
    })
  }
  const bash = join(dir, 'cli.sh'), app = join(dir, 'rehearse-ok170')
  mkdirSync(app)
  symlinkSync(join(source, 'config.mjs'), join(app, 'config.mjs'))
  writeFileSync(bash, readFileSync(api.cli ?? cli))
  const producer = stub.artifact('producer')
  writeFileSync(join(app, 'run.mjs'), `
import { writeFileSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { phaseStop, createProcedure } from ${JSON.stringify(new URL('../../rehearse-ok170/procedure.mjs', import.meta.url).href)}
import { runRehearsal as run } from ${JSON.stringify(api.runUrl ?? new URL('../../rehearse-ok170/run.mjs', import.meta.url).href)}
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
      else if (mode === 'uncertain') await procedure('g1-5', [{ command: 'inspect', check: () => phaseStop('g1-5', 'fixture Service uncertain') }])
      else if (mode === 'uncertain-wet') await procedure('ph1', [{
        command: 'release', onAttempt: () => { lastAttempt = 'HANDOVER_ARTIFACT' },
      }], ${JSON.stringify(releaseEnv)}, {kind: 'handover'})
      else if (mode === 'wet' || mode === 'abort') await procedure('g1', [{
        command: 'initial-producer', onAttempt: () => { lastAttempt = 'P1_MANIFEST' },
      }], { P1_MANIFEST: ${JSON.stringify(producer)} })
    } catch (error) {
      try {
        if (mode !== 'pre') await abort({ phase: mode === 'uncertain-wet' ? 'ph1' : 'g1', failure: error, lastAttempt, helpers: {} })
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
  const stopped = code === 1 || code === 2
  assert.equal(result.stderr, stopped ? expected + '\n' : '')
  assert.equal(result.stdout, stopped ? '' : expected + '\n')
  assert.equal(stub.calls().filter(({ op, flags }) => op === 'apply' && !flags.includes('--dry-run=server')).length, wet ? 1 : 0)
  const record = JSON.parse(readFileSync(join(target, 'rehearsal-record.json')))
  assert.equal(record.lastAttempt, mode === 'uncertain-wet' ? 'HANDOVER_ARTIFACT' : wet ? 'P1_MANIFEST' : null)
  assert.equal(record.result, stopped ? 'STOP' : expected)
  if (mode === 'uncertain') assert.equal(record.originalStop, 'STOP g1-5 fixture Service uncertain')
  if (mode === 'uncertain-wet') assert.equal(record.originalStop, 'STOP ph1 command failed release')
  assert.equal(readFileSync(join(target, 'seed', 'created-objects.json'), 'utf8'), '[]')
  if (mode === 'leak') assert.throws(() => verifySums(target), { message: 'STOP binding checksums absent' })
  else assert.ok(verifySums(target).has('phase-observations.json'))
}))

add('mutation-empty-replacement', async (api) => {
  const requireCase = api.requireNegativeCase ?? (await import('./mutate.mjs')).requireNegativeCase
  for (const id of ['ui-consumed', 'original-stop-recorded', 'verify-q3-ownership']) {
    assert.doesNotThrow(() => requireCase(id, ''))
  }
  assert.doesNotThrow(() => requireCase('unlisted-mutation', 'replacement line'))
  for (const id of ['unlisted-mutation', 'run-old-context', 'run-credential-collision']) {
    assert.throws(() => requireCase(id, ''), { message: 'missing negative case ' + id })
  }
})

add('stuck-withdraw-replicas', (api) => provePreviousReadyReplicas(api.session ?? session))

export const runCases = [...cases.keys()]
export async function runRunCase(id, api = runApi) {
  const dir = mkdtempSync(join(tmpdir(), 'ok170-run-case-'))
  try { await cases.get(id)(api, dir) }
  finally { rmSync(dir, { recursive: true, force: true }) }
}

export const runCallsites = [
  ['run-inventory-endpoints-exactness', 'result.stderr === endpointsWarning', 'result.stderr.startsWith(endpointsWarning)', 'run-inventory-endpoints-exactness'],
  ['run-inventory-endpoints-other-stderr', 'result.stderr === endpointsWarning', 'Boolean(endpointsWarning)', 'run-inventory-endpoints-other-stderr'],
  ['run-inventory-endpoints-scope', "resource === 'endpoints' && ", '', 'run-inventory-endpoints-scope'],
  ['run-inventory-endpoints-exit', "result.status !== 0 || result.stderr !== ''", "result.stderr !== ''", 'run-inventory-endpoints-exit'],
  ['abort-runtime-index', "return imageIDs.some((digest) => reported === `${image.split('@')[0]}@${digest}`)", "return reported === release[role].image || imageIDs.some((digest) => reported === `${image.split('@')[0]}@${digest}`)", 'candidate-index-stays-withdrawn'],
  ['abort-deploy-form', '!== deploymentImage(release[priorConsoleRole], priorConsoleRole)', '!== release[priorConsoleRole].image', 'emergency-retry'],
  ['fresh-undo', "      await procedure.rebaseline('abort before 1.2')", '      void procedure', 'response-lost-released'],
  ['withdraw-apply-start', "    await callGate(['ownership-inventory', '--allowlist', helpers.input('post-h-allowlist'), '--forbid-manager', breakglass], budgetSignal)\n    await admitCurrent(item, readObject, callGate, helpers, budgetSignal)\n    const applyStart = helpers.now()",
    "    const applyStart = helpers.now()\n    await callGate(['ownership-inventory', '--allowlist', helpers.input('post-h-allowlist'), '--forbid-manager', breakglass], budgetSignal)\n    await admitCurrent(item, readObject, callGate, helpers, budgetSignal)", 'withdraw-apply-start'],
  ['withdraw-diagnostic', '      record.closingState.withdrawalProofFailure = diagnostic', '', 'withdraw-timing'],
  ['withdraw-fallback-unknown', "exceeded(start) ? 'bound' : 'unknown'", "'bound'", 'withdraw-fallback-unknown'],
  ['withdraw-fallback-bound', "exceeded(start) ? 'bound' : 'unknown'", "'unknown'", 'withdraw-fallback-bound'],
  ['withdraw-fallback-signal', "signal.aborted ? 'signal' : exceeded(start)", 'exceeded(start)', 'withdraw-fallback-signal'],
  ['withdraw-fallback-timeout', "if (!record.closingState.withdrawalProofFailure) reportFailure('bound', error)",
    "if (!record.closingState.withdrawalProofFailure) reportFailure('unknown', error)", 'withdraw-fallback-timeout'],
  ['withdraw-timing', "      withdrawalTimings.set('phase-abort-' + id, diagnostic)", '', 'withdraw-timing'],
  ['withdraw-diagnostic-secret-scan', 'try { scanSecrets(Buffer.from(message), config, { sessionEvidence: true }) }', 'try { void message }', 'withdraw-secret'],
  ['runtime-not-settled-recovers', "'runtime-identity rollout not settled',", '', 'runtime-not-settled-recovers'],
  ['endpoints-warning-record', '      if (accepted) acceptedReadWarning({ phase, read: args.slice(0, 2), sha256: sha256(result.stderr) })', '', 'run-inventory-endpoints-warning'],
  ['accepted-warning-final-record', 'const acceptedReadWarning = (warning) => (record.acceptedReadWarnings ??= []).push(warning)',
    'const acceptedReadWarning = () => {}', 'withdraw-timing'],
  ['admit-live', 'const live = await read(snapshot(item.id), signal)', "const live = { metadata: { resourceVersion: 'planned' }, spec: { selector: { app: 'producer' } } }", 'run-recovery-allowlist'],
  ['after-attempt', 'procedure.changeAttempted() && lastAttempt !== null && !serviceAttempts.has(lastAttempt)', 'procedure.changeAttempted() && lastAttempt !== null', 'response-lost-released'],
  ['abort-prior-role', 'await helpers.emergencyChecks(await q1(phase, signal), name, priorConsoleRole, signal, deferChecks, until)', "await helpers.emergencyChecks(await q1(phase, signal), name, 'C1', signal, deferChecks, until)", 'stuck-console-uses-running-role'],
  ['emergency-until', 'const until = helpers.now() + remainingMs', 'const until = _start + commandBound(command) * 1000', 'emergency-until'],
  ['verify-abort-withdrawal', 'try { await helpers.withdrawRoute(signal, start, reportFailure) }', 'try { void start }', 'withdraw-proof'],
  ['verify-restore-failure-withdrawal', "      await withdraw('re-withdraw')", "      record.closingState.route = 'withdrawn'", 're-withdraw-proof'],
  ['re-withdraw-ownership', "    await callGate(['ownership-inventory', '--allowlist', helpers.input('post-h-allowlist'), '--forbid-manager', breakglass], budgetSignal)",
    "    if (id !== 're-withdraw') await callGate(['ownership-inventory', '--allowlist', helpers.input('post-h-allowlist'), '--forbid-manager', breakglass], budgetSignal)", 're-withdraw-verified'],
  ['record-route-proof', "    record.closingState.withdrawalProof = 'route-level'", '    void record', 'run-recovery-allowlist'],
  ['clear-stale-route-proof', '    delete record.closingState.withdrawalProof\n', '    void record\n', 're-withdraw-proof'],
  ['verify-emergency-rollout', '    await helpers.rollout(artifact.id, command, signal, remainingMs)', '    void remainingMs', 'emergency-rollout-read-failed'],
  ['emergency-rollout-budget-handoff', 'helpers.rollout(artifact.id, command, signal, remainingMs)',
    'helpers.rollout(artifact.id, command, signal, commandBound(command) * 1000)', 'emergency-restored'],
  ['credential-preflight-handoff', '        reviewed = validateRunSecrets(config, artifacts)', '        void artifacts', 'run-credential-collision'],
  ['withdraw-conflict-path', "    record.abortPath = 'withdraw-failed'", "    record.abortPath = 'withdraw-only'", 'withdraw-conflict'],
  ['no-apply-recovery', 'if (!imageProfileStops.has(reason)) return', "if (!imageProfileStops.has(reason) && reason !== 'command failed initial-console') return", 'apply-conflict-withdraws'],
  ['no-runner-invalid-recovery', 'if (!imageProfileStops.has(reason)) return', "if (!imageProfileStops.has(reason) && reason !== 'session-RUNNER_INVALID') return", 'runner-invalid-withdraws'],
  ['rollout-recovery', "'Deployment rollout failed', ", '', 'rollout-timeout-recovers'],
  ['rollout-budget-recovery', "'rollout budget exhausted', ", '', 'rollout-budget-recovers'],
  ['old-context-api-only', " && message.verifyUi !== false", '', 'old-context-api-only'],
  ['old-context-reverify', "    await helpers.probe(oldHandle, 'withdrawn', AbortSignal.timeout(120_000), true, false)",
    '    void oldHandle', 'run-old-context-live'],
  ['credential-final-package', "          ...[...reviewedRunArtifacts(packages)].map(([name, bytes]) => ['packages/' + name, bytes]),", '          ...[],', 'credential-collision-packages'],
  ['credential-first-expectations', "          ...[...regularTree(first, 'pipeline')].map(([name, bytes]) => ['expectations-1/' + name, bytes]),", '          ...[],', 'credential-collision-first-expectations-path'],
  ['credential-second-expectations', "          ...[...regularTree(second, 'pipeline')].map(([name, bytes]) => ['expectations-2/' + name, bytes]),", '          ...[],', 'credential-collision-second-expectations-path'],
  ['credential-final-validation', '        const validated = validateRunSecrets(config, artifacts)', '        const validated = new Map()', 'credential-collision-packages'],
  ['ui-handoff', '{ ...message, verifyUi: true }', 'message', 'ui-verification'],
  ['ui-consumed', '      uiVerified = false // Consume one successful browser proof.', '', 'ui-verification'],
  ['exec-timeout-margin', '((commandBound(command) ?? 30) + 30) * 1000', '(commandBound(command) ?? 30) * 1000', 'command-timeout-margin'],
  ['setup-stop-reason', "/^STOP [a-z][a-z0-9-]* [^\\r\\n]+$/.test(message) ? message : 'STOP run preparation failed'", "'STOP run preparation failed'", 'setup-stop-retained'],
  ['original-stop-recorded', '      record.originalStop = details.failure.message', '', 'cli-uncertain'],
  ['epoch-history', ' || helpers.attemptedEpochs.has(candidateEpoch)', '', 'already-used-epoch'],
  ['abort-retry', "const consoleArtifact = helpers.emergencyAttempted ? 'EMERGENCY_C_RETRY' : 'EMERGENCY_C_MANIFEST'", "const consoleArtifact = 'EMERGENCY_C_MANIFEST'", 'emergency-retry'],
  ['verify-q3-ownership', "    await callGate(['ownership-inventory', '--allowlist', helpers.recoveryAllowlist()], signal)", '', 'emergency-restored'],
  ['verify-q4', '  await helpers.q4(checksSignal, true)', '  void checksSignal', 'emergency-restored'],
  ['verify-q5-q6', '  await helpers.q5q6(checksSignal)', '  void checksSignal', 'emergency-restored'],
  ['abort-callback-control', "    await helpers.resume(await helpers.park(authSignal), authSignal, true)", '    void authSignal', 'emergency-restored'],
  ['reject-old-context', "    await helpers.probe(oldHandle, 'rejected', authSignal)", '    void oldHandle', 'emergency-restored'],
  ['preserve-withdrawal', "    freshHandle = await helpers.fresh(authSignal, 'withdrawn')", "    freshHandle = 'unverified'", 'emergency-oidc'],
].map(([id, from, to, testId]) => ({ id, from, to, testId, file: 'run.mjs' }))

runCallsites.push(
  { id: 'withdraw-partial-timing-summary', file: 'run.mjs',
    from: 'for (const [phase, summary] of Object.entries(summaries)) Object.assign(durations[phase] ??= {}, summary)',
    to: 'void summaries', testId: 'withdraw-partial-probe-timing' },
  { id: 'credential-segment-byte-binding', file: 'packages.mjs', from: 'artifact?.sha256 === sha256(bytes)',
    to: 'artifact', testId: 'run-evidence-reviewed-segments' },
  { id: 'exec-inline-credential-option', file: 'packages.mjs', from: "arg.includes('=') && execSecretFlag.test(flag)",
    to: "arg.includes('=') && flag.startsWith('-') && secretKey.test(flag)", testId: 'run-exec-split-credential' },
  { id: 'exec-boolean-token-option', file: 'packages.mjs', from: ' && !booleanExecOptions.has(flag)',
    to: '', testId: 'run-exec-split-credential' },
  { id: 'credential-preflight-order', file: 'binding.mjs', from: "    preflightPackages(at('bootstrap-packages'))",
    to: '    void preflightPackages', testId: 'run-credential-collision' },
  { id: 'credential-final-preflight-order', file: 'binding.mjs', from: "  preflightFinal?.(at('packages'), at('expectations-1'), at('expectations-2'))",
    to: '  void preflightFinal', testId: 'credential-collision-packages' },
  { id: 'pre-apply-identity-one-attempt', file: 'run.mjs', from: 'remainingMs, retry: false',
    to: 'remainingMs', testId: 'bounded-pre-apply-identity' },
  { id: 'pre-apply-run-deadline', file: 'run.mjs', from: '{ nonce, signal, remainingMs, retry: false }',
    to: '{ nonce, signal, retry: false }', testId: 'bounded-pre-apply-identity' },
  { id: 'pre-apply-procedure-deadline', file: 'procedure.mjs', from: 'beforeApply?.(signal, budget)',
    to: 'beforeApply?.(signal)', testId: 'bounded-pre-apply-identity' },
  { id: 'rollout-budget-handoff', file: 'procedure.mjs', from: 'remainingMs: remaining',
    to: 'remainingMs: bound * 1000', testId: 'rollout-check-remaining-budget' },
  { id: 'rollout-timeout-margin', file: 'phases.mjs', from: 'Math.floor(remainingMs / 1000) - 15',
    to: 'Math.floor(remainingMs / 1000)', testId: 'rollout-check-remaining-budget' },
  { id: 'withdraw-previous-ready-replicas', file: 'session.mjs', from: 'allowPrevious && owned ? owned.map((rs) => rs.metadata?.uid).filter(Boolean)',
    to: 'false ? []', testId: 'stuck-withdraw-replicas' },
)
const mutationHarness = '../fixtures/ok170-rehearsal/mutate.mjs'
const emptyReplacementCallsite = {
  id: 'mutation-empty-replacement', file: mutationHarness,
  from: readFileSync(join(source, mutationHarness), 'utf8').split('\n').find((line) => line.endsWith('// guard: mutation-empty-replacement')),
  to: '',
}
const guardFiles = ['run.mjs', 'procedure.mjs', 'packages.mjs', 'target.mjs', 'rehearse-ok170-disposable.sh']
const guardPath = (file) => join(source, file.endsWith('.sh') ? '../' + file : file)
const caseForGuard = { 'run-cli-incomplete': 'cli-rb-incomplete', 'run-uncertain-stop': 'cli-uncertain', 'run-preflight-stop-retained': 'credential-collision-packages' }
async function campaign(mutations) {
  let failed = false
  for (const { file, id, testId = id, from, to } of mutations) {
    const code = readFileSync(guardPath(file), 'utf8')
    const offset = uniqueMutationSite(code, { file, id, from })
    const dir = mkdtempSync(join(tmpdir(), 'ok170-run-mutant-'))
    const mutant = join(dir, file === mutationHarness ? 'mutate.mjs' : file)
    let killed = false, failure
    try {
      for (const name of readdirSync(source).filter((name) => name.endsWith('.mjs') && !['run.mjs', file].includes(name))) {
        symlinkSync(join(source, name), join(dir, name))
      }
      symlinkSync(join(source, '../recovery-image.mjs'), join(dir, 'recovery-image.mjs'))
      const rewrite = (body) => body.replaceAll("'../recovery-image.mjs'", JSON.stringify(join(source, '../recovery-image.mjs')))
      if (file !== 'run.mjs') writeFileSync(join(dir, 'run.mjs'), rewrite(readFileSync(join(source, 'run.mjs'), 'utf8')))
      const modified = code.replace(from, to)
      writeFileSync(mutant, file === mutationHarness ? modified.replace(/from '\.\/(.+?\.mjs)'/g, (_, name) =>
        'from ' + JSON.stringify(new URL(name, import.meta.url).href)) : rewrite(modified))
      const runUrl = pathToFileURL(join(dir, 'run.mjs')).href
      const api = { ...await import(runUrl), runUrl, cli: file.endsWith('.sh') ? mutant : cli, procedure: await import(pathToFileURL(join(dir, 'procedure.mjs'))), session: await import(pathToFileURL(join(dir, 'session.mjs'))), checkRollout: (await import(pathToFileURL(join(dir, 'phases.mjs')))).checkRollout }
      if (file === mutationHarness) api.requireNegativeCase = (await import(pathToFileURL(mutant))).requireNegativeCase
      await runRunCase(caseForGuard[testId] ?? testId)
      try { await runRunCase(caseForGuard[testId] ?? testId, api) }
      catch (error) {
        killed = error.code === 'ERR_ASSERTION' && (!['run-service-shape', 'run-service-opening', 'run-service-fields'].includes(testId)
          || error.message.startsWith('expected abort-state-uncertain classification'))
        failure = error
      }
    } finally { rmSync(dir, { recursive: true, force: true }) }
    failed ||= !killed
    console.log(`${killed ? 'KILLED' : 'SURVIVED'} rehearse-ok170/${file}:${code.slice(0, offset).split('\n').length} test=${id}`)
    if (!killed && failure) console.error(failure)
  }
  if (failed) process.exitCode = 1
}

export const procedureCallsiteCampaign = () => campaign(runCallsites.filter(({ id }) => id === 'rollout-budget-handoff'))

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  if (process.argv[2] === '--mutations') {
    const rows = guardFiles.flatMap((file) => readFileSync(guardPath(file), 'utf8').split('\n').flatMap((line) => {
      const id = /\/\/ guard: (run-[\w-]+)$/.exec(line)?.[1]
      return id ? [{ id, file, from: line, to: '' }] : []
    }))
    for (const id of runCases) await runRunCase(id)
    await campaign(rows)
  } else if (process.argv[2] === '--callsites') await campaign([...runCallsites.filter(({ id }) => id !== 'rollout-budget-handoff'), emptyReplacementCallsite])
  else {
    const [id, directory] = process.argv.slice(2)
    try {
      const api = directory ? {
        ...(await import(pathToFileURL(join(directory, 'run.mjs')))),
        procedure: await import(pathToFileURL(join(directory, 'procedure.mjs'))),
        session: await import(pathToFileURL(join(directory, 'session.mjs'))),
        checkRollout: (await import(pathToFileURL(join(directory, 'phases.mjs')))).checkRollout,
        runUrl: pathToFileURL(join(directory, 'run.mjs')).href,
        cli: join(directory, 'rehearse-ok170-disposable.sh'),
      } : runApi
      await runRunCase(caseForGuard[id] ?? id, api)
      console.log('PASS ' + id)
    } catch (error) {
      console.error(`${error.name} [${error.code ?? 'unclassified'}]: ${error.message}`)
      process.exitCode = 1
    }
  }
}
