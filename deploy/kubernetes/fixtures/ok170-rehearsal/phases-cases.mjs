import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { sha256 } from '../../rehearse-ok170/common.mjs'
import { bindingPlan, checkpointPlan, recoveryArtifacts, unscheduledArtifacts } from '../../rehearse-ok170/expectations.mjs'
import { writeSums } from '../../rehearse-ok170/packages.mjs'
import * as procedureApi from '../../rehearse-ok170/procedure.mjs'
import { ProcedureRefusal, ProcedureStop } from '../../rehearse-ok170/procedure.mjs'
import { runRehearsalPhases } from '../../rehearse-ok170/phases.mjs'
import { procedureFixture } from './procedure-cases.mjs'

const source = fileURLToPath(new URL('../../rehearse-ok170/', import.meta.url))
const h = 'HANDOVER_ARTIFACT', undo = 'HANDOVER_UNDO_ARTIFACT'
const producer = 'observed-state-producer', manager = 'ok-173-breakglass'
const serviceNames = [h, undo, 'WITHDRAW', 'WITHDRAW_RESTORE']
const withdrawal = { 'openkubes.io/ok170-fault': 'unavailable' }
const routes = ['overview', 'clusters', 'clusters/fixture', 'evidence/fixture'].map((path) => '/api/console/v0/' + path)
const sensitive = ['fixture-leak-cookie', 'fixture-leak-callback', 'fixture-raw-object', 'private-client.txt']
const ok = (stdout = '') => ({ status: 0, stdout, stderr: '' })
const valid = (fields = {}) => ({ ok: true, outcome: 'pass', ...fields })
const parseFile = (path) => JSON.parse(readFileSync(path))
const change = {
  release: h, adopt: undo,
  'initial-producer': 'P1_MANIFEST', 'initial-console': 'C1_UPGRADE',
  'same-epoch-control': 'SAME_EPOCH_CONTROL', 'same-epoch-restore': 'SAME_EPOCH_RESTORE',
  withdraw: 'WITHDRAW', restore: 'WITHDRAW_RESTORE',
  'rollback-producer': 'P0_MANIFEST', 'rollback-console': 'C0_ROLLBACK',
  'forward-producer': 'P1_MANIFEST', 'forward-console': 'C1_FORWARD',
  'emergency-producer': 'EMERGENCY_P_MANIFEST', 'emergency-console': 'EMERGENCY_C_MANIFEST',
  'recovery-bootstrap': recoveryArtifacts[0], 'recovery-post': recoveryArtifacts[1],
}
function fixture(dir, fault, recovery = 'blocked') {
  const packages = join(dir, 'packages'), expectations = join(dir, 'oracle')
  const put = (path, data) => {
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, JSON.stringify(data))
    return path
  }
  const config = {
    kubeconfig: put(join(dir, 'private-kubeconfig'), {}),
    oidc: {
      clientSecretFile: put(join(dir, 'private-client.txt'), 'fixture-client-secret'),
      testIdentitiesFile: put(join(dir, 'private-identities'), [{ username: 'fixture', password: 'fixture-password' }]),
    },
  }
  const bindings = {}
  const paths = {}
  for (const [scope, artifacts] of Object.entries(bindingPlan(recovery))) {
    bindings[scope] = {}
    for (const [name, pkg] of Object.entries(artifacts)) {
      const isService = serviceNames.includes(name)
      const obj = {
        apiVersion: isService ? 'v1' : 'apps/v1',
        kind: isService ? 'Service' : 'Deployment',
        metadata: { namespace: 'openkubes-console', name: isService || /P[01]_MANIFEST|EMERGENCY_P_MANIFEST/.test(name) ? producer : 'ok-console' },
        fixtureArtifact: name,
      }
      const path = put(join(packages, 'rehearsal-packages', pkg, name + '.json'), obj)
      paths[scope + '/' + name] = path
      bindings[scope][name] = { package: pkg, sha256: sha256(readFileSync(path)) }
    }
  }
  put(join(packages, 'packages/g0-post-h/manifest.json'), { recovery: { status: recovery } })
  const oracle = (path, value) => put(join(expectations, 'expectations', path), value)
  for (const step of checkpointPlan(recovery)) {
    for (const name of new Set([...step.applies, ...step.admits])) {
      if (fault !== 'missing' || step.phase !== 'p0' || name !== 'P1_MANIFEST') oracle(step.phase + '/' + name + '.delta.json', [])
    }
    for (const name of step.applies.filter((name) => !serviceNames.includes(name))) oracle(step.phase + '/post-apply/deployment/' + name + '.delta.json', [])
    for (const name of step.readmit.filter((name) => step.applies.includes(name))) oracle(step.phase + '/post-apply/' + name + '.delta.json', [])
  }
  if (fault === 'extra') oracle('p0/FOREIGN.delta.json', [])
  oracle('undo/' + undo + '.delta.json', [])
  oracle('pu/WITHDRAW.rejection.json', { paths: ['.spec.selector'], manager: fault === 'bad-expectation' ? 'foreign' : manager })
  oracle('unscheduled.json', {
    artifacts: fault === 'unscheduled' ? [] : unscheduledArtifacts,
    notAdmitted: recovery === 'blocked' ? recoveryArtifacts : [],
  })
  for (const name of ['release-selected', 'undo-selected', 'post-h-allowlist', 'pre-h-allowlist']) put(join(expectations, 'inputs', name === 'pre-h-allowlist' ? 'pre-h' : 'post-h', name + '.json'), { fixture: name })
  const sums = (path) => {
    writeSums(path)
    return sha256(readFileSync(join(path, 'SHA256SUMS')))
  }
  const prepared = {
    packages, expectations, bindings,
    packageStageSha256: sums(packages),
    inputsSha256: sums(join(expectations, 'inputs')),
    expectationsSha256: sums(join(expectations, 'expectations')),
  }
  if (fault === 'pin') prepared.inputsSha256 = 'bad pin'
  if (fault === 'artifact') bindings.p0.P1_MANIFEST.sha256 = 'bad hash'
  const q9 = put(join(dir, 'q9.json'), { roles: fault === 'q9' ? { C1: {} } : { C1: {}, C1R: {}, P1: {} } })
  prepared.q9Sha256 = fault === 'q9-pin' ? 'foreign-q9-digest' : sha256(readFileSync(q9))
  if (fault === 'evidence-write') put(join(dir, 'phase-observations.json'), { fixture: 'existing' })

  const target = { uid: 'fixture-cluster', nonce: 'fixture-run' }
  const approvedTarget = { ...target }
  let withdrawn = false, released = false, rv = 10, now = 0, handle = 0, q7Reads = 0, sessionOpened = false
  const history = [], applies = [], aborts = [], handles = new Map()
  const hit = (name, details) => history.push({ name, ...details })
  const snapshot = () => ({
    kind: 'Service', apiVersion: 'v1',
    metadata: {
      name: producer, namespace: 'openkubes-console', uid: 'service-uid', resourceVersion: String(rv),
      managedFields: [
        { manager: 'ok-172-live', operation: 'Apply', apiVersion: 'v1', fieldsV1: { 'f:spec': {} } },
        ...released ? [] : [{ manager, operation: 'Apply', apiVersion: 'v1', fieldsV1: { 'f:spec': {} } }],
      ],
    },
    spec: { clusterIP: '10.0.0.17', ports: [{ port: 8443 }], selector: withdrawn ? withdrawal : { app: producer } },
  })
  const consume = new AbortController().signal
  const procedure = async (_id, steps, env = {}) => {
    for (const step of steps) {
      const { command } = step
      hit('open', { command })
      const changed = change[command]
      if (changed) {
        hit('target', { artifact: changed })
        if (target.uid !== approvedTarget.uid || target.nonce !== approvedTarget.nonce) throw new ProcedureStop('g1', 'target recheck failed')
        step.onAttempt?.()
        const file = Object.values(env).find((path) => path.includes('input-') && parseFile(path)?.fixtureArtifact === changed)
        assert.ok(file, 'the apply received the pinned copy for ' + changed)
        assert.ok(parseFile(file).fixtureArtifact === changed)
        if (!serviceNames.includes(changed)) assert.equal(file, admissions.get(changed))
        applies.push(changed)
        hit('apply', { artifact: changed })
        rv++
        if (changed === h) released = true
        if (changed === undo) released = false
        if (changed === 'WITHDRAW') withdrawn = true
        if (changed === 'WITHDRAW_RESTORE') withdrawn = false
        if (changed === h && fault === 'lost-h') {
          put(join(dir, 'returned-h.json'), { owners: ['ok-172-live'], resourceVersion: rv })
          throw new ProcedureStop('ph1', 'command failed release')
        }
      }
      for (const [name, matches] of Object.entries({
        G0_SERVICE_SNAPSHOT: 'g0-service-snapshot',
        PRE_H_SNAPSHOT: 'pre-h-snapshot',
        UNDO_SNAPSHOT: 'undo-snapshot',
        UNDO_DRY_RUN: 'g0-undo-dry-run',
      })) {
        if (command !== matches) continue
        const object = snapshot()
        if (fault === 'g0-shape' && name === 'G0_SERVICE_SNAPSHOT') delete object.spec.ports
        if (fault === 'h-changed' && name === 'PRE_H_SNAPSHOT') object.metadata.resourceVersion = '999'
        if (fault === 'undo-delta' && name === 'UNDO_DRY_RUN') object.metadata.labels = { foreign: 'change' }
        put(env[name], object)
      }
      await step.check?.('fixture-command-output', consume, { stderrNonEmpty: fault === 'undo-warning' && command === 'g0-undo-dry-run' })
      hit('closed', { command })
    }
  }
  procedure.latchStop = (error) => {
    hit('latch')
    return applies.length ? error : new ProcedureRefusal(error.message)
  }
  const admissions = new Map()
  const dependencies = {
    procedure, routes: fault === 'routes' ? routes.slice(0, 3) : routes,
    clock: {
      now: () => now,
      sleep: async (ms) => { now += fault === 'spacing' ? ms - 1 : fault === 'restore-bound' ? ms + 120000 : ms },
    },
    checks(_config, _prepared, opts) {
      assert.equal(opts.latchStop, procedure.latchStop)
      return {
        namespace: 'openkubes-console',
        checkQ1: async (phase, _stdout, applied) => { hit('q1', { phase, applied }) },
        runtimeIdentity: async (phase, _roles, _signal, _expected, applied) => {
          if (fault === 'q2' && applied === 'P1_MANIFEST') throw new ProcedureStop(phase, 'Q2 runtime identity failed')
          assert.deepEqual(history.at(-1), { name: 'q1', phase, applied })
          hit('q2', { phase, applied })
        },
        checkpointQ3: async (phase) => { hit('q3-checkpoint', { phase }) },
        intermediateQ3: async (phase, applied) => {
          hit('q3', { phase, applied })
          assert.equal(sha256(opts.artifactBytes(phase, applied)), bindings[phase][applied].sha256)
        },
        health: async (phase) => {
          hit('health', { phase })
          if (fault === 'health' && phase === 'g1') throw new ProcedureStop(phase, 'health ready expected 204')
          if (fault === 'rollout-bound' && phase === 'g1') now += 181000
        },
      }
    },
    async gate(phase, args) {
      const [mode] = args
      if (mode === 'ownership-inventory') {
        assert.deepEqual(args.slice(-2), ['--forbid-manager', manager])
        assert.equal(parseFile(args[2]).fixture, 'post-h-allowlist')
        if (fault === 'h-inventory') throw new Error(sensitive[0])
        hit('inventory', { phase })
        return
      }
      const option = (name) => args[args.indexOf(name) + 1]
      const name = parseFile(option('--artifact')).fixtureArtifact
      const admittedSnapshot = parseFile(option('--snapshot'))
      assert.equal(admittedSnapshot.metadata.resourceVersion, String(rv))
      if (released) assert.ok(history.findLast(({ name }) => name === 'inventory'))
      admissions.set(name, option('--artifact'))
      hit('admit', { phase, artifact: name })
      if (phase === 'pu') {
        assert.equal(option('--expect-rejection'), 'conflict')
        assert.equal(option('--expect-conflict-manager'), manager)
        assert.deepEqual(JSON.parse(option('--expect-paths')), ['.spec.selector'])
        const actualManager = fault === 'wrong-manager' ? 'foreign' : manager
        if (actualManager !== option('--expect-conflict-manager')) throw new Error(sensitive[0])
      }
      if (phase === 'g1' && name === 'P1_MANIFEST') {
        if (fault === 'replay') put(paths['g1/P1_MANIFEST'], { fixtureArtifact: 'different-bytes' })
        if (fault === 'uid') target.uid = 'different-cluster'
        if (fault === 'nonce') target.nonce = 'different-run'
      }
    },
    async read(phase, args) {
      if (phase === 'p0' && fault === 'read' && args[1] === 'Service/' + producer) return { status: 8, stdout: JSON.stringify(snapshot()), stderr: sensitive[0] }
      if (args[0] === 'rollout') return ok()
      if (args[0] === 'auth') {
        const allow = args[3] === 'nodes' && args[4].endsWith(producer)
        if (fault === 'q8' && !allow) return ok('yes')
        return allow ? ok('yes') : { ...ok('no'), status: 1 }
      }
      if (args[1] === 'endpointslices') {
        if (fault === 'slices') return ok('{}')
        const ready = fault === 'backend' && phase === 'p0' ? false : !withdrawn
        const targetRef = fault === 'backend-identity' ? null : { kind: 'Pod', namespace: 'openkubes-console', uid: 'producer-pod' }
        return ok(JSON.stringify({ items: [{ endpoints: [{ conditions: { ready }, targetRef }] }] }))
      }
      if (args[1] === 'pods') return ok(fault === 'matching-pods' ? 'pod/foreign' : '')
      if (args[1] === 'Deployment/' + producer && withdrawn) {
        const readyReplicas = fault === 'producer' ? 0 : 1
        return ok(JSON.stringify({ metadata: { generation: 8, resourceVersion: String(rv) }, status: { observedGeneration: 8, readyReplicas } }))
      }
      const object = snapshot()
      if (fault === 'service-identity') object.spec.clusterIP = '10.0.0.19'
      return ok(JSON.stringify(object))
    },
    async inspect(_phase, check) {
      if (fault === 'inspection' && check === 'q5') throw new Error(sensitive[0])
      if (check === 'q7') {
        q7Reads++
        if (fault === 'inventory-shape') return []
        return { role: { uid: fault === 'inventory-change' ? q7Reads : 1 } }
      }
      if (check === 'withdrawn-ui') {
        if (fault === 'withdraw-bound') now += 30001
        if (fault === 'stale-ui') return false
      }
      return fault !== 'dependencies'
    },
    curl: async () => fault === 'overview' ? 200 : 403,
    async replicas(_checks, _phase, use) {
      return use([{ slot: 0, podName: 'pod-1', port: 41001 }, { slot: 1, podName: 'pod-2', port: 41002 }])
    },
    async session(_config, _phase, { latchStop }) {
      assert.equal(latchStop, procedure.latchStop)
      sessionOpened = true
      return {
        async request(phase, message) {
          const { action, expectation } = message
          hit(action, { phase, expectation, now })
          if (['login', 'fresh-login', 'park'].includes(action)) {
            const id = 'handle-' + ++handle
            handles.set(id, action)
            if (action === 'park') return valid({ handle: id, parked: true, codeIssued: fault === 'park' })
            const response = valid({ handle: id, status: fault === 'login' ? 403 : 200, cookieSent: true })
            if (fault === 'raw-object') response.raw = { kind: 'Deployment', spec: { value: sensitive[2] } }
            if (fault === 'credential-filename') response.handle = sensitive[3]
            if (fault === 'cookie') response.handle = '__Host-ok_console_session=' + sensitive[0]
            if (fault === 'callback') response.handle = 'code=' + sensitive[1]
            return response
          }
          assert.ok(handles.has(message.handle))
          if (action === 'resume-control') return valid({ status: 303, control: fault !== 'control', transactionCookieSent: true, elapsedMs: 1 })
          if (action === 'resume') return valid({ status: 401, protectedStatus: 403, transactionCookieSent: true, newSession: false, elapsedMs: fault === 'callback-elapsed' ? 300000 : 1 })
          assert.deepEqual(message.routes, routes)
          if (fault === 'proxy' && expectation === 'withdrawn') return { ok: false, reason: 'TRANSPORT_OR_INPUT_FAILED', outcome: 'fail' }
          if (fault === 'callback-start' && phase === 'g3-rollback' && expectation === 'rejected') now += 300000
          const protectedStatus = { withdrawn: 503, rejected: 403, valid: 200 }[expectation]
          const status = expectation === 'rejected' ? 401 : 200
          const views = fault === 'three-views' && phase === 'g3-restore' && expectation === 'valid' ? 3 : 4
          const records = [['ingress-tls', null], ['port-forward-http', 0], ['port-forward-http', 1]].flatMap(([attribution, slot]) => [
            ...Array.from({ length: views }, () => ({ attribution, slot, route: 'protected', status: protectedStatus, cookieSent: true, elapsedMs: 1 })),
            { attribution, slot, route: 'session', status, cookieSent: true, elapsedMs: 1 },
          ])
          return valid({ records })
        },
        async close() { hit('close') },
      }
    },
    async abort(details) {
      hit('abort')
      aborts.push(details)
      if (sessionOpened) assert.equal(history.some(({ name }) => name === 'close'), false)
      if (fault === 'abort-failure') throw new Error(sensitive[3])
    },
  }
  if (fault === 'latch') delete procedure.latchStop
  if (fault === 'foreign-error') dependencies.checks = () => { throw new Error(sensitive.join(' ')) }
  if (fault === 'abort-failure') dependencies.curl = async () => 503
  return { config, prepared, dependencies, history, aborts, applies }
}

const rows = []
const add = (id, run, replacement, fault = id) => rows.push({ id, run, replacement, fault })
const stopCase = (fault, message, last = null, verify = () => {}) => async (run, dir) => {
  const f = fixture(dir, fault)
  await assert.rejects(() => run(f.config, f.prepared, f.dependencies), { message })
  assert.equal(f.applies.at(-1) ?? null, last)
  assert.equal(f.aborts.length, fault === 'latch' ? 0 : 1)
  if (fault !== 'latch') {
    assert.equal(f.aborts[0].lastAttempt, last)
    const evidence = readFileSync(join(dir, 'phase-observations.json'), 'utf8')
    assert.equal(JSON.parse(evidence).finish, null)
    assert.deepEqual(JSON.parse(evidence).events.at(-1), { phase: f.aborts[0].phase, check: 'stop', lastAttempt: last })
    for (const value of sensitive) assert.ok(!evidence.includes(value))
  }
  await verify(f, dir)
}
const reject = (id, fault, message, last, verify, replacement) => add('phases-' + id, stopCase(fault, 'STOP ' + message, last, verify), replacement, fault)
reject('latch', 'latch', 'p0 procedure latch required')
reject('artifact', 'artifact', 'p0 artifact binding mismatch')
reject('read', 'read', 'p0 Q4 Service read failed')
reject('gate', 'wrong-manager', 'pu WITHDRAW selector conflict proof failed', undo, undefined, '    catch { /* mutant */ }')
reject('h-inventory', 'h-inventory', 'p0b post-H ownership inventory failed', h)
reject('pu-expectation', 'bad-expectation', 'pu invalid PU rejection expectation', undo)
reject('admission-missing', 'missing', 'p0 admission file missing')
reject('admission-extra', 'extra', 'p0 admission file unlisted')
reject('runtime-identity', 'q2', 'g1 Q2 runtime identity failed', 'P1_MANIFEST')
reject('rollout-bound', 'rollout-bound', 'g1 Deployment time bound exceeded', 'P1_MANIFEST')
reject('q4-service', 'service-identity', 'p0 Q4 Service identity or selector changed')
reject('q4-backend-identity', 'backend-identity', 'p0 Q4 ready backend identity')
reject('q4-slices', 'slices', 'p0 Q4 EndpointSlice shape')
reject('q4-pods', 'matching-pods', 'p0 Q4 withdrawal selector matches Pods')
reject('q4-backends', 'backend', 'p0 Q4 ready backend count', null, undefined, '      if (until === undefined) return')
reject('inspection', 'inspection', 'p0 q5 inspection failed', null, undefined, '    catch { return undefined }')
reject('q5-q6', 'dependencies', 'p0 q5 did not pass')
reject('q7-shape', 'inventory-shape', 'p0 Q7 inventory shape')
reject('q7-changed', 'inventory-change', 're Q7 retained inventory changed', 'WITHDRAW_RESTORE')
reject('q8', 'q8', 'p0 Q8 permission differs')
reject('response-shape', 'raw-object', 'g1 session evidence shape', h)
reject('session-evidence', 'credential-filename', 'g1 session evidence rejected', h, undefined, '    catch { /* mutant */ }')
reject('login', 'login', 'g1 session login proof missing', h)
reject('park', 'park', 'g3-withdraw session park proof missing', 'SAME_EPOCH_RESTORE')
reject('callback-start', 'callback-start', 'g3-rollback session-PARK_EXPIRED', 'C0_ROLLBACK', (f) => {
  assert.ok(!f.history.some(({ name }) => name === 'resume'), 'the expired callback was never sent')
})
reject('callback-elapsed', 'callback-elapsed', 'g3-rollback session-PARK_EXPIRED', 'C0_ROLLBACK')
reject('control', 'control', 'g3-rollback session control proof missing', 'WITHDRAW')
reject('four-views', 'three-views', 'g3-restore session four-view replica proof missing', 'WITHDRAW_RESTORE', undefined, "    })) void records")
reject('safe-ui', 'stale-ui', 'g3-withdraw withdrawn UI proof failed', 'WITHDRAW')
reject('withdraw-producer', 'producer', 'g3-withdraw withdrawal producer not Ready', 'WITHDRAW')
reject('withdraw-bound', 'withdraw-bound', 'g3-withdraw withdrawal time bound exceeded', 'WITHDRAW')
reject('restore-spacing', 'spacing', 'g3-restore restore probes less than 5 s apart', 'WITHDRAW_RESTORE')
reject('restore-bound', 'restore-bound', 'g3-restore restore time bound exceeded', 'WITHDRAW_RESTORE')
reject('h-snapshot', 'h-changed', 'ph1 pre-H Service snapshot changed')
reject('pins', 'pin', 'p0 prepared checksum pin mismatch')
reject('unscheduled', 'unscheduled', 'p0 unscheduled record invalid')
reject('routes', 'routes', 'p0 four reviewed routes required')
reject('g0-service', 'g0-shape', 'p0 G0 Service snapshot shape')
reject('q9-pin', 'q9-pin', 'p0 Q9 evidence pin mismatch')
reject('q9', 'q9', 'p0 Q9 evidence incomplete')
reject('undo-warning', 'undo-warning', 'p0 G0 undo dry-run warning')
reject('undo-delta', 'undo-delta', 'p0 G0 undo dry-run differs', null, undefined, '        catch { /* mutant */ }')
reject('overview', 'overview', 'g1 unauthenticated overview expected 403', 'C1_UPGRADE')
reject('checks-latch', 'read', 'p0 Q4 Service read failed', null, undefined, '    checks = makeChecks(config, prepared, {})')
reject('session-latch', 'login', 'g1 session login proof missing', h, undefined, '            session = await makeSession(config, phase, { signal })')
reject('safe-stop', 'foreign-error', 'p0 phase operation failed', null, undefined, '    const safe = error')
reject('abort', 'health', 'g1 health ready expected 204', 'P1_MANIFEST', (f) => {
  assert.ok(f.history.findIndex(({ name }) => name === 'abort') < f.history.findIndex(({ name }) => name === 'close'))
}, '    try { await session?.close(phase); await abort({ phase, failure, lastAttempt }) }')
reject('recovery-failure', 'abort-failure', 'g1 recovery-failed', 'C1_UPGRADE', undefined, '    catch { /* mutant */ }')
for (const [fault, reason, last] of [
  ['lost-h', 'ph1 command failed release', h], ['uid', 'g1 target recheck failed', h], ['nonce', 'g1 target recheck failed', h],
  ['proxy', 'g3-withdraw session-TRANSPORT_OR_INPUT_FAILED', 'WITHDRAW'],
  ['cookie', 'g1 session evidence rejected', h], ['callback', 'g1 session evidence rejected', h],
]) rows.push({ id: fault, run: stopCase(fault, 'STOP ' + reason, last, (f, dir) => {
  if (fault === 'lost-h') assert.deepEqual(parseFile(join(dir, 'returned-h.json')), { owners: ['ok-172-live'], resourceVersion: 11 })
  if (['uid', 'nonce'].includes(fault)) assert.ok(f.history.some(({ name, artifact }) => name === 'admit' && artifact === 'P1_MANIFEST'))
}), regression: true })

async function success(run, dir, recovery = 'blocked', fault) {
  const f = fixture(dir, fault, recovery)
  const result = await run(f.config, f.prepared, f.dependencies)
  assert.deepEqual(result, { result: recovery === 'rendered' ? 'REHEARSAL PASS' : 'REHEARSAL INCOMPLETE: RB' })
  assert.equal(f.aborts.length, 0)
  const evidence = parseFile(join(dir, 'phase-observations.json'))
  assert.equal(evidence.finish, result.result)
  assert.deepEqual(f.applies, [
    h, undo, h, 'P1_MANIFEST', 'C1_UPGRADE', 'SAME_EPOCH_CONTROL', 'SAME_EPOCH_RESTORE',
    'WITHDRAW', 'P0_MANIFEST', 'C0_ROLLBACK', 'P1_MANIFEST', 'C1_FORWARD', 'WITHDRAW_RESTORE',
    'WITHDRAW', 'EMERGENCY_P_MANIFEST', 'EMERGENCY_C_MANIFEST', 'WITHDRAW_RESTORE',
    ...(recovery === 'rendered' ? ['WITHDRAW', ...recoveryArtifacts, 'WITHDRAW_RESTORE'] : []),
  ])
  assert.equal(evidence.events.some(({ check }) => check === 'RB-skipped'), recovery !== 'rendered')
  assert.equal(evidence.events.filter(({ check }) => check === 'q7').length, 2)
  const qChecks = f.history.filter(({ name }) => name === 'q1' || name === 'q2')
  assert.deepEqual(qChecks.filter(({ name }) => name === 'q1').map(({ applied }) => applied),
    [undefined, ...f.applies.filter((name) => !serviceNames.includes(name))])
  assert.deepEqual(qChecks.filter(({ name }) => name === 'q2').map(({ applied }) => applied),
    qChecks.filter(({ name }) => name === 'q1').map(({ applied }) => applied))
}
add('phases-evidence-write', async (run, dir) => {
  const f = fixture(dir, 'evidence-write')
  await assert.rejects(() => run(f.config, f.prepared, f.dependencies), { message: 'STOP re phase observations write failed' })
  assert.equal(f.applies.at(-1), 'WITHDRAW_RESTORE')
  assert.deepEqual(parseFile(join(dir, 'phase-observations.json')), { fixture: 'existing' })
}, '    catch { /* mutant */ }')
add('phases-rb-skipped', success)
add('phases-rb-result', success, "    evidence.finish = 'REHEARSAL PASS'")
rows.push({ id: 'rendered happy path', run: (run, dir) => success(run, dir, 'rendered'), regression: true })
rows.push({ id: 'hashed replay after package rewrite', run: (run, dir) => success(run, dir, 'blocked', 'replay'), regression: true })
rows.push({ id: 'concurrent procedure call during beforeApply', regression: true, async run(_run, dir) {
  const f = procedureFixture(procedureApi, dir)
  let started, unblock
  const entered = new Promise((resolve) => { started = resolve })
  const waiting = new Promise((resolve) => { unblock = resolve })
  const runner = f.makeRunner({ beforeApply: () => { started(); return waiting } })
  const first = runner('change', [{ command: 'initial-producer' }], { P1_MANIFEST: f.artifact('producer') })
  try {
    await entered
    await assert.rejects(() => runner('overlap', [{ command: 'inspect' }]), { message: 'STOP procedure phase active' })
  } finally { unblock() }
  await assert.rejects(first, { message: 'STOP procedure phase active' })
  assert.equal(f.calls().filter((call) => JSON.stringify(call).includes('"apply"')).length, 0)
  const evidence = parseFile(f.phase('change', 'outputs/continuity.json'))
  assert.equal(evidence.at(-1).reason, 'STOP procedure phase active')
} })

async function isolated(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'ok170-d-'))
  try { return await fn(dir) } finally { rmSync(dir, { recursive: true, force: true }) }
}

export const phasesCases = rows
export const runPhasesCase = (row) => isolated((dir) => row.run(runRehearsalPhases, dir))

async function mutations() {
  const lines = readFileSync(join(source, 'phases.mjs'), 'utf8').split('\n')
  const markers = lines.flatMap((line, index) => {
    const match = /\/\/ guard: ([\w-]+)$/.exec(line)
    return match ? [[match[1], index]] : []
  })
  const sites = new Map(markers)
  assert.equal(sites.size, markers.length)
  assert.deepEqual([...sites.keys()].sort(), rows.filter((row) => !row.regression).map(({ id }) => id).sort())
  let failed = false
  for (const row of rows) {
    await runPhasesCase(row)
    if (row.regression) { console.log('PASS ' + row.id); continue }
    const index = sites.get(row.id)
    const error = await isolated(async (dir) => {
      const removed = [...lines]
      removed[index] = row.replacement ?? ''
      const path = join(dir, 'phases.mjs')
      writeFileSync(path, removed.join('\n').replace(/from '\.\/(.+?\.mjs)'/g, (_match, name) => 'from ' + JSON.stringify(pathToFileURL(join(source, name)).href)))
      const mutant = await import(pathToFileURL(path))
      try { await isolated((caseDir) => row.run(mutant.runRehearsalPhases, caseDir)) }
      catch (error) { return error }
    })
    const killed = error?.code === 'ERR_ASSERTION'
    failed ||= !killed
    console.log(`${killed ? 'KILLED' : 'SURVIVED'} rehearse-ok170/phases.mjs:${index + 1} test=${row.id}`)
    if (!killed && error) console.error(error)
  }
  if (failed) process.exitCode = 1
}

if (process.argv[1] === fileURLToPath(import.meta.url) && process.argv[2] === '--mutations') await mutations()
