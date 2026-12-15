import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { sha256 } from '../../rehearse-ok170/common.mjs'
import { bindingPlan, checkpointPlan, recoveryArtifacts, unscheduledArtifacts, writeExpectations } from '../../rehearse-ok170/expectations.mjs'
import { writeSums } from '../../rehearse-ok170/packages.mjs'
import * as procedureApi from '../../rehearse-ok170/procedure.mjs'
import { ProcedureRefusal, ProcedureStop } from '../../rehearse-ok170/procedure.mjs'
import { runRehearsalPhases } from '../../rehearse-ok170/phases.mjs'
import { openReplicaForwards, withReplicas } from '../../rehearse-ok170/session.mjs'
import { checkTarget, context } from '../../rehearse-ok170/target.mjs'
import { checkExpectedImages, createChecks, expectedImages } from '../../rehearse-ok170/checks.mjs'
import { procedureFixture } from './procedure-cases.mjs'
import { routeAbort } from '../../rehearse-ok170/run.mjs'
import { uniqueMutationSite } from './mutate.mjs'

const source = fileURLToPath(new URL('../../rehearse-ok170/', import.meta.url))
const h = 'HANDOVER_ARTIFACT', undo = 'HANDOVER_UNDO_ARTIFACT'
const producer = 'observed-state-producer', manager = 'ok-173-breakglass'
const serviceNames = [h, undo, 'WITHDRAW', 'WITHDRAW_RESTORE']
const withdrawal = { 'openkubes.io/ok170-fault': 'unavailable' }
const producerPod = { kind: 'Pod', namespace: 'openkubes-console', uid: 'producer-pod' }
// The EndpointSlice controller's empty reply captured after WITHDRAW.
const emptySlice = {
  addressType: 'IPv4', apiVersion: 'discovery.k8s.io/v1', kind: 'EndpointSlice',
  metadata: {
    name: producer + '-fixture', namespace: 'openkubes-console', uid: 'slice-uid',
    labels: {
      'app.kubernetes.io/name': producer,
      'endpointslice.kubernetes.io/managed-by': 'endpointslice-controller.k8s.io',
      'kubernetes.io/service-name': producer,
    },
    ownerReferences: [{ apiVersion: 'v1', blockOwnerDeletion: true, controller: true, kind: 'Service', name: producer, uid: 'service-uid' }],
  },
  endpoints: null, ports: null,
}
const routes = ['overview', 'clusters', 'clusters/fixture', 'evidence/fixture'].map((path) => '/api/console/v0/' + path)
const sensitive = ['fixture-leak-cookie', 'fixture-leak-callback', 'fixture-raw-object', 'private-client.txt']
const ok = (stdout = '') => ({ status: 0, stdout, stderr: '' })
const valid = (fields = {}) => ({ ok: true, outcome: 'pass', ...fields })
const nodesWarning = readFileSync(new URL('./cani-nodes-stderr-1.34.1.txt', import.meta.url), 'utf8')
const rolloutTimeout = readFileSync(new URL('./rollout-timeout-stderr-1.34.1.txt', import.meta.url), 'utf8')
const rolloutDeadline = readFileSync(new URL('./rollout-deadline-stderr-1.34.1.txt', import.meta.url), 'utf8')
const release = JSON.parse(readFileSync(new URL('./release.json', import.meta.url)))
const deployImage = (role) => release[role].image.split('@')[0] + '@' + release[role].platforms['linux/amd64']
const parseFile = (path) => JSON.parse(readFileSync(path))
const unsettledStatus = {
  observedGeneration: 7, replicas: 0, updatedReplicas: 0, readyReplicas: 0, availableReplicas: 0, unavailableReplicas: 1,
}
const change = {
  release: h, adopt: undo,
  'initial-producer': 'P1_MANIFEST', 'initial-console': 'C1_UPGRADE',
  'same-epoch-control': 'SAME_EPOCH_CONTROL', 'same-epoch-restore': 'SAME_EPOCH_RESTORE',
  withdraw: 'WITHDRAW', restore: 'WITHDRAW_RESTORE',
  'rollback-producer': 'P0_MANIFEST', 'rollback-console': 'C0_ROLLBACK',
  'forward-producer': 'P1_MANIFEST', 'forward-console': 'C1_FORWARD',
  'emergency-producer': 'EMERGENCY_P_MANIFEST', 'emergency-console': 'EMERGENCY_C_MANIFEST', 'emergency-console-retry': 'EMERGENCY_C_RETRY',
  'recovery-bootstrap': recoveryArtifacts[0], 'recovery-post': recoveryArtifacts[1],
}
function fixture(dir, fault, recovery = 'blocked') {
  const packages = join(dir, 'packages'), expectations = join(dir, 'oracle')
  const abortIntegration = fault?.startsWith('abort-seam-')
  const epochs = { C1_UPGRADE: 'transition', SAME_EPOCH_CONTROL: 'transition', SAME_EPOCH_RESTORE: 'transition',
    C0_ROLLBACK: 'rollback', C1_FORWARD: 'forward', EMERGENCY_C_MANIFEST: 'emergency',
    EMERGENCY_C_RETRY: fault === 'abort-seam-epoch' ? 'forward' : 'retry' }
  const role = (name) => ({ P0_MANIFEST: 'P0', C0_ROLLBACK: 'C0' })[name] ?? (/P1_MANIFEST|EMERGENCY_P_MANIFEST/.test(name) ? 'P1' : 'C1')
  const deployment = (name) => ({
    spec: { replicas: name === producer ? 1 : 2, template: { metadata: {}, spec: { containers: [{
      name: name === producer ? 'producer' : 'console', image: deployImage(name === producer ? producerRole : consoleRole), env: [],
    }] } } },
  })
  let routingAbort = false
  let realChecks
  let priorSnapshotGeneration = 1
  let consoleArtifact = 'C1_UPGRADE'
  const consoleUid = 'fixture-console-uid'
  const owner = (kind, uid) => [{ kind, uid, controller: true }]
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
      if (abortIntegration) {
        if (isService) obj.spec = { selector: name === 'WITHDRAW' ? withdrawal : { app: producer } }
        else obj.spec = { template: { metadata: {}, spec: { containers: [{
          name: obj.metadata.name === producer ? 'producer' : 'console', image: deployImage(role(name)),
          env: [{ name: 'OK_CONSOLE_SESSION_EPOCH', value: epochs[name] }],
        }] } } }
      }
      const path = put(join(packages, 'rehearsal-packages', pkg, name + '.json'), obj)
      paths[scope + '/' + name] = path
      bindings[scope][name] = { package: pkg, sha256: sha256(readFileSync(path)) }
    }
  }
  put(join(packages, 'packages/g0-post-h/manifest.json'), { recovery: { status: recovery }, ...(abortIntegration ? { release } : {}) })
  if (abortIntegration) {
    const item = parseFile(paths['re/EMERGENCY_C_MANIFEST'])
    item.fixtureArtifact = 'EMERGENCY_C_RETRY'
    item.spec.template.spec.containers[0].env[0].value = epochs[item.fixtureArtifact]
    put(join(packages, 'rehearsal-packages/post-upgrade/EMERGENCY_C_RETRY.json'), item)
    put(join(packages, 'overlay/kustomization.yaml'), { resources: ['fixture.yaml'] })
    put(join(packages, 'overlay/fixture.yaml'), { apiVersion: 'v1', kind: 'ConfigMap', metadata: { name: 'fixture' } })
    const original = join(packages, 'packages/g0-post-h')
    writeSums(original)
    put(join(packages, 'package-record.json'), { packages: {
      'g0-post-h': { sha256sums: sha256(readFileSync(join(original, 'SHA256SUMS'))),
        manifestSha256: sha256(readFileSync(join(original, 'manifest.json'))) },
    } })
    config.reviewedCheckout = fileURLToPath(new URL('../../../..', import.meta.url))
    config.ingressAddress = '192.0.2.2'
    config.ingressCaFile = join(dir, 'ca.crt')
  }
  const oracle = {}
  const expectationKey = (phase, file) => {
    oracle[phase] ??= {}
    oracle[phase][file] = [{ path: '/spec/fixture', value: phase + '/' + file }]
  }
  for (const step of checkpointPlan(recovery)) {
    for (const name of new Set([...step.applies, ...step.admits])) expectationKey(step.phase, name + '.delta.json')
    for (const name of step.applies.filter((name) => !serviceNames.includes(name))) expectationKey(step.phase, 'post-apply/deployment/' + name + '.delta.json')
    for (const name of step.readmit.filter((name) => step.applies.includes(name))) expectationKey(step.phase, 'post-apply/' + name + '.delta.json')
  }
  if (fault === 'missing') delete oracle.p0['P1_MANIFEST.delta.json']
  if (fault === 'extra') expectationKey('p0', 'FOREIGN.delta.json')
  if (fault === 'readmission-missing') delete oracle['g3-rollback']['post-apply/P0_MANIFEST.delta.json']
  if (fault === 'readmission-extra') expectationKey('g3-rollback', 'post-apply/FOREIGN.delta.json')
  oracle.p0['undo/' + undo + '.delta.json'] = []
  oracle.pu = { 'WITHDRAW.rejection.json': { paths: ['.spec.selector'], manager: fault === 'bad-expectation' ? 'foreign' : manager } }
  oracle['unscheduled.json'] = {
    artifacts: fault === 'unscheduled' ? [] : unscheduledArtifacts,
    notAdmitted: recovery === 'blocked' ? recoveryArtifacts : [],
  }
  writeExpectations(expectations, {
    expectations: oracle,
    inputs: {
      'pre-h': { 'pre-h-allowlist': { fixture: 'pre-h-allowlist' } },
      ...(abortIntegration ? { 'post-upgrade': { allowlist: { fixture: 'recovery-allowlist' } } } : {}),
      'post-h': Object.fromEntries(['release-selected', 'undo-selected', 'post-h-allowlist'].map((name) => [name, { fixture: name }])),
    },
  })
  writeSums(packages)
  const sum = (path) => sha256(readFileSync(join(path, 'SHA256SUMS')))
  const prepared = {
    packages, expectations, bindings,
    packageStageSha256: sum(packages),
    inputsSha256: sum(join(expectations, 'inputs')),
    expectationsSha256: sum(join(expectations, 'expectations')),
    ...(abortIntegration ? {
      overlayRenderSha256: sha256(execFileSync('kubectl', ['kustomize', join(packages, 'overlay')])),
      packageRecordSha256: sha256(readFileSync(join(packages, 'package-record.json'))),
    } : {}),
  }
  if (fault === 'pin') prepared.inputsSha256 = 'bad pin'
  if (fault === 'artifact') bindings.p0.P1_MANIFEST.sha256 = 'bad hash'
  const q9 = put(join(dir, 'q9.json'), { roles: fault === 'q9' ? { C1: {} } : { C1: {}, C1R: {}, P1: {} } })
  prepared.q9Sha256 = fault === 'q9-pin' ? 'foreign-q9-digest' : sha256(readFileSync(q9))
  if (['evidence-write', 'stop-evidence-write'].includes(fault)) put(join(dir, 'phase-observations.json'), { fixture: 'existing' })

  const target = { uid: 'fixture-cluster', nonce: 'fixture-run' }
  let withdrawn = false, released = false, rv = 10, now = 0, handle = 0, q7Reads = 0, sessionOpened = false
  let sleeps = 0, withdrawReads = 0, forwardVerified = false, abortWithdrawals = 0, emergencyConsoleApplied = false
  const runtimeSleeps = [], warnings = []
  const runtimeReads = [], delayedRecovery = new Set()
  let runtimePoll = 0, abortProducerReads = 0
  const settleCase = fault?.startsWith('settle-')
  const emergencySettle = () => fault === 'abort-seam-emergency-settle' && routingAbort && applies.at(-1) === 'EMERGENCY_P_MANIFEST'
  const retrySleeps = [], recoveryHandles = new Map(), parkedHandles = new Map()
  const revokedHandles = new Set(), verifiedProbeHandles = new Set(), flowEpochs = new Map()
  let callbackControlPassed = false
  // Attach a handler so removing an await fails the fixture assertion without
  // turning the mutation run into an unhandled rejection.
  const rejectCheck = (phase, reason) => {
    const rejection = Promise.reject(new ProcedureStop(phase, reason))
    void rejection.catch(() => {})
    return rejection
  }
  function checkPrior(phase, applied, prior) {
    if (phase === 're' && applied === 'EMERGENCY_P_MANIFEST' && (prior === undefined || !forwardVerified)) {
      throw new ProcedureStop(phase, 'ambiguous runtime-identity state')
    }
    assert.equal(prior, forwardVerified ? 'C1' : undefined)
  }
  let consoleRole = 'C0', producerRole = 'P0'
  const real = ['lost-h', 'uid', 'nonce'].includes(fault) ? procedureFixture(procedureApi, dir) : null
  const history = [], applies = [], aborts = [], handles = new Map()
  const recoveryFault = (phase, name) => fault === phase + '-' + name
    && ((phase === 're' && applies.at(-1) === 'EMERGENCY_C_MANIFEST')
      || (phase === 'rb' && applies.at(-1) === recoveryArtifacts[1]))
  const hit = (name, details) => history.push({ name, ...details })
  const snapshot = () => real ? real.read().objects[2] : ({
    kind: 'Service', apiVersion: 'v1',
    metadata: {
      name: producer, namespace: 'openkubes-console', uid: 'service-uid', resourceVersion: String(rv),
      ...(abortIntegration ? { generation: priorSnapshotGeneration } : {}),
      managedFields: [
        { manager: 'ok-172-live', operation: 'Apply', apiVersion: 'v1', fieldsV1: { 'f:spec': {} } },
        ...released ? [] : [{ manager, operation: 'Apply', apiVersion: 'v1', fieldsV1: { 'f:spec': {} } }],
      ],
    },
    spec: { clusterIP: '10.0.0.17', ports: [{ port: 8443 }], selector: withdrawn ? withdrawal : { app: producer } },
  })
  const consume = new AbortController().signal
  const withdrawalController = new AbortController()
  const unauthenticatedStatus = () => ['overview', 'abort-failure', 'stop-evidence-write'].includes(fault) ? 200 : 403
  let procedure = async (_id, steps, env = {}) => {
    for (const step of steps) {
      const { command } = step
      hit('open', { command })
      const changed = change[command]
      if (changed) {
        if (fault === 'abort-seam-g3' && !routingAbort) hit('rollout-plan', { command, rollout: step.rollout })
        hit('target', { artifact: changed })
        step.onAttempt?.()
        const file = Object.values(env).find((path) => path.includes('input-') && parseFile(path)?.fixtureArtifact === changed)
        assert.ok(file, 'the apply received the pinned copy for ' + changed)
        assert.ok(parseFile(file).fixtureArtifact === changed)
        if (!serviceNames.includes(changed)) assert.equal(file, admissions.get(changed))
        applies.push(changed)
        hit('apply', { artifact: changed })
        rv++
        if (changed === h) released = true
        if (changed === undo) {
          released = false
          if (abortIntegration && !routingAbort) priorSnapshotGeneration++
        }
        if (changed === 'WITHDRAW') {
          withdrawn = true
          if (routingAbort) {
            abortWithdrawals++
            hit('fixture-unauthenticated-overview', { status: unauthenticatedStatus() })
          }
        }
        if (routingAbort && ['EMERGENCY_C_MANIFEST', 'EMERGENCY_C_RETRY'].includes(changed)) {
          emergencyConsoleApplied = true
          if (fault === 'abort-seam-old-context-stale') now += 600_001
        }
        if (changed === 'WITHDRAW_RESTORE') withdrawn = false
        if (['C1_UPGRADE', 'C1_FORWARD'].includes(changed)) consoleRole = 'C1'
        if (changed === 'C0_ROLLBACK') consoleRole = 'C0'
        if (['C1_UPGRADE', 'C1_FORWARD', 'C0_ROLLBACK', 'EMERGENCY_C_MANIFEST', 'EMERGENCY_C_RETRY'].includes(changed)) consoleArtifact = changed
        if (changed === 'EMERGENCY_C_MANIFEST' || changed === 'EMERGENCY_C_RETRY') {
          consoleRole = fault === 're-c1r' ? 'C1R' : 'C1'
          if (fault === 're-restore-fresh-handle') revokedHandles.add(recoveryHandles.get('re'))
        }
        if (changed === recoveryArtifacts[0]) consoleRole = 'C1R'
        if (changed === recoveryArtifacts[1]) {
          consoleRole = fault === 'rb-c1r' ? 'C1R' : 'C1'
          if (fault === 'rb-restore-fresh-handle') revokedHandles.add(recoveryHandles.get('rb'))
        }
        if (['P1_MANIFEST', 'EMERGENCY_P_MANIFEST'].includes(changed)) {
          producerRole = routingAbort && fault === 'abort-seam-wrong-producer' ? 'P0' : 'P1'
        }
        if (changed === 'P0_MANIFEST') producerRole = 'P0'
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
      if (!routingAbort && abortIntegration) {
        if (fault === 'abort-seam-opening' && _id === 'ph2' && command === 'post-h-inventory') throw new ProcedureStop('ph2', 'fixture H failure')
        if (['abort-seam-epoch', 'abort-seam-retry'].includes(fault) && changed === 'EMERGENCY_C_MANIFEST') throw new ProcedureStop('re', 'Deployment rollout failed')
        if (fault === 'abort-seam-emergency-producer' && changed === 'EMERGENCY_P_MANIFEST') throw new ProcedureStop('re', 'Deployment rollout failed')
        if (fault === 'abort-seam-apply-conflict' && changed === 'C0_ROLLBACK') throw new ProcedureStop('g3-rollback', 'command failed rollback-console')
      }
      let signal = consume
      if (routingAbort && changed === 'WITHDRAW') {
        if (fault === 'abort-seam-signal') withdrawalController.abort(new Error('fixture withdrawal cancelled'))
        signal = withdrawalController.signal
      }
      await step.check?.('fixture-command-output', signal, { stderrNonEmpty: fault === 'undo-warning' && command === 'g0-undo-dry-run', remainingMs: 90_000 })
      hit('closed', { command })
    }
  }
  procedure.latchStop = (error) => {
    hit('latch')
    return applies.length ? error : new ProcedureRefusal(error.message)
  }
  if (real) {
    const server = 'https://fixture.invalid:6443'
    Object.assign(config, {
      expectedServer: server, expectedKubeSystemUid: target.uid, nodePrefix: 'fixture-',
      forbiddenServers: ['https://foreign.invalid:6443'],
    })
    put(config.kubeconfig, {
      apiVersion: 'v1', kind: 'Config',
      clusters: [{ name: 'fixture', cluster: { server, 'certificate-authority-data': 'Zml4dHVyZQ==' } }],
      users: [{ name: 'fixture', user: { token: 'fixture-token' } }],
      contexts: [{ name: context, context: { cluster: 'fixture', user: 'fixture' } }],
      'current-context': context,
    })
    const nonce = target.nonce
    const service = snapshot()
    const owned = (name) => ({ manager: name, operation: 'Apply', apiVersion: 'v1', fieldsV1: { 'f:spec': {} } })
    Object.assign(service, {
      apiVersion: 'v1', spec: { clusterIP: '10.0.0.17', ports: [{ port: 8443 }], selector: { app: producer } },
    })
    service.metadata.managedFields = ['ok-172-live', manager].map(owned)
    real.update((state) => {
      state.objects[2] = service
      state.q1 = 'fixture-q1'
      state.phaseHandover = { lost: fault === 'lost-h' }
      state.target = target
    })
    procedure = real.makeRunner({
      kubeconfig: config.kubeconfig,
      beforeApply() {
        try {
          checkTarget(config, { nonce, inherited: { ...process.env, PATH: dir + ':' + process.env.PATH }, lookup: (host) => [host === 'fixture.invalid' ? '192.0.2.1' : '192.0.2.2'] })
        } catch (error) {
          hit('target-refused', { message: error.message })
          throw error
        }
      },
    })
  }
  if (abortIntegration) {
    procedure.changeAttempted = () => applies.length > 0
    procedure.rebaseline = async () => {}
  }
  const admissions = new Map()
  const dependencies = {
    acceptedReadWarning: (warning) => warnings.push(warning),
    procedure, routes: fault === 'routes' ? routes.slice(0, 3) : routes,
    clock: {
      now: () => now,
      sleep: async (ms) => {
        if ((settleCase && applies.at(-1) === 'P1_MANIFEST') || emergencySettle()) {
          runtimeSleeps.push(ms)
          if (runtimeSleeps.length > 91) throw new ProcedureStop('g1', 'fixture wait exceeded deadline')
        }
        if (fault === 'producer' && now >= 30_000) throw new ProcedureStop('g3-withdraw', 'fixture producer exceeded deadline')
        if (fault === 'abort-seam-producer-never' && abortProducerReads > 16) throw new Error('fixture producer exceeded deadline')
        sleeps++
        if (withdrawn && ['backend-retry', 'backend-never'].includes(fault)) retrySleeps.push(ms)
        if (sleeps === 1 && fault === 'spacing') now--
        else if (sleeps === 1 && fault === 'spacing-short') now += 1
        else if (sleeps === 2 && fault === 'spacing-short') return
        else if (sleeps === 1 && fault === 'spacing-early') now += ms - 1
        else now += fault === 'restore-bound' ? ms + 120000 : ms
      },
    },
    checks(_config, _prepared, opts) {
      assert.equal(opts.latchStop, procedure.latchStop)
      if (abortIntegration) realChecks = dependencies.actualChecks(config, prepared, { ...opts, run: async (bin, argv) => {
        if (bin === 'curl') { hit('abort-health'); return ok('204') }
        assert.equal(argv[5], 'runtime-identity')
        assert.deepEqual(parseFile(argv.at(-1)), expectedImages(release, [consoleRole, producerRole]))
        hit('abort-runtime', fault === 'abort-seam-emergency-settle' ? { artifact: applies.at(-1), polls: runtimePoll } : {})
        return ok()
      } })
      return {
        namespace: 'openkubes-console',
        checkQ1(phase, _stdout, applied, prior, producerOnly) {
          if (routingAbort) {
            hit('abort-q1', { applied, producerOnly })
            return realChecks.checkQ1(phase, _stdout, applied, prior, producerOnly)
          }
          checkPrior(phase, applied, prior)
          hit('q1', { phase, applied })
          if (fault === 'q1' && applied === 'P1_MANIFEST') return rejectCheck(phase, 'Q1 spec proof failed')
        },
        runtimeIdentity: async (phase, roles, _signal, _expected, applied, prior) => {
          if (routingAbort) return realChecks.runtimeIdentity(phase, roles, _signal, _expected, applied, prior)
          if (roles) {
            hit('recovery-pair', { phase, applied, roles })
            checkExpectedImages(phase, expectedImages(release, roles), expectedImages(release, [consoleRole, producerRole]))
            return
          }
          checkPrior(phase, applied, prior)
          if (fault === 'settle-foreign' && applied === 'P1_MANIFEST') {
            hit('q2', { phase, applied })
            throw new ProcedureStop(phase, 'gate runtime-identity failed')
          }
          if (fault === 'q2' && applied === 'P1_MANIFEST') throw new ProcedureStop(phase, 'Q2 runtime identity failed')
          assert.deepEqual(history.at(-1), { name: 'q1', phase, applied })
          hit('q2', { phase, applied })
        },
        checkpointQ3(phase) {
          hit('q3-checkpoint', { phase })
          if (phase === 'g3-forward') {
            if (fault === 'checkpoint-q3') return rejectCheck(phase, 'Q3 checkpoint verification failed')
            forwardVerified = true
            if (fault === 'g3-checkpoint-delay') now += 300000
          }
        },
        intermediateQ3(phase, applied) {
          hit('q3', { phase, applied })
          assert.equal(sha256(opts.artifactBytes(phase, applied)), bindings[phase][applied].sha256)
          if (fault === 'intermediate-q3' && applied === 'P1_MANIFEST') return rejectCheck(phase, 'Q3 intermediate verification failed')
        },
        health: async (phase) => {
          if (routingAbort) return realChecks.health(phase)
          hit('health', { phase })
          if (fault === 'health' && phase === 'g1') throw new ProcedureStop(phase, 'health ready expected 204')
          if (fault === 'rollout-bound' && phase === 'g1') now += 181000
        },
      }
    },
    async gate(phase, args) {
      const [mode] = args
      if (routingAbort) {
        if (mode === 'ownership-inventory') {
          const wanted = args.includes('--forbid-manager') ? 'post-h-allowlist' : 'recovery-allowlist'
          assert.equal(parseFile(args[2]).fixture, wanted)
          hit(wanted)
          if (fault === 'abort-seam-slow-inventory' && abortWithdrawals === 0) now += 29_000
          if (fault === 'abort-seam-unverified' && wanted === 'post-h-allowlist' && abortWithdrawals === 1) throw new Error('ownership inventory rejected')
          if (abortWithdrawals === 1 && fault === 'abort-seam-pre-q4-bound') now += 30_000
          if (abortWithdrawals === 1 && ['abort-seam-signal-early', 'abort-seam-signal-at-bound'].includes(fault)) {
            now += fault === 'abort-seam-signal-early' ? 29_999 : 30_000
            withdrawalController.abort(new Error('fixture withdrawal cancelled'))
          }
        } else {
          const artifact = args[args.indexOf('--artifact') + 1]
          admissions.set(parseFile(artifact).fixtureArtifact, artifact)
        }
        return
      }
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
      assert.equal(admittedSnapshot.metadata.resourceVersion, snapshot().metadata.resourceVersion)
      assert.equal(statSync(dirname(option('--snapshot'))).mode & 0o777, 0o700)
      assert.equal(dirname(dirname(option('--snapshot'))), dir)
      admissions.set(name, option('--artifact'))
      const deltaPath = args.includes('--delta') ? option('--delta') : undefined
      const file = deltaPath ? parseFile(deltaPath)[0].value : 'pu/WITHDRAW.rejection.json'
      hit('admit', { phase, artifact: name, file })
      if (deltaPath) {
        assert.ok(file.endsWith('/' + name + '.delta.json'))
        assert.deepEqual(readFileSync(deltaPath), readFileSync(join(expectations, 'expectations', file)))
      }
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
        if (real) real.update((state) => { state.target = target })
      }
    },
    async read(phase, args, signal) {
      if (phase === 'p0' && fault === 'read' && args[1] === 'Service/' + producer) return { status: 8, stdout: JSON.stringify(snapshot()), stderr: sensitive[0] }
      if (args[0] === 'rollout') {
        hit('rollout', { phase, target: args[2], ...(abortIntegration && { timeout: args[3] }) })
        if (!routingAbort && abortIntegration && phase === 'g3-rollback' && args[2] === 'Deployment/ok-console') {
          if (fault === 'abort-seam-transport') throw new Error('dial tcp: connection refused')
          if (fault === 'abort-seam-forbidden') return { status: 1, stdout: '', stderr: 'Error from server (Forbidden): deployments.apps is forbidden' }
          if (fault === 'abort-seam-other-stderr') return { status: 1, stdout: '', stderr: 'error: unable to watch deployment' }
          if (fault === 'abort-seam-warning') return { status: 0, stdout: '', stderr: 'Warning: deprecated' }
          if (fault === 'abort-seam-warning-timeout') return { status: 1, stdout: '', stderr: 'Warning: deprecated\n' + rolloutTimeout }
          if (fault === 'abort-seam-deadline') return { status: 1, stdout: '', stderr: rolloutDeadline }
          if (fault === 'abort-seam-truncated-timeout') return { status: 1, stdout: '', stderr: rolloutTimeout.trimEnd() }
          if (!['abort-seam-epoch', 'abort-seam-retry', 'abort-seam-emergency-producer', 'abort-seam-opening', 'abort-seam-broken-login'].includes(fault)) {
            return { status: 1, stdout: '', stderr: rolloutTimeout }
          }
        }
        if (routingAbort && fault === 'abort-seam-emergency-read' && args[2] === 'Deployment/' + producer) {
          return { status: 1, stdout: '', stderr: 'Error from server (Forbidden): deployments.apps is forbidden' }
        }
        if (settleCase && phase === 'g1' && applies.at(-1) === 'P1_MANIFEST') {
          if (fault.startsWith('settle-expired-')) now += 180_000
          if (fault === 'settle-aborted-read') now += 179_980
        }
        return ok()
      }
      if (args[0] === 'auth') {
        const allow = args[3] === 'nodes' && args[4].endsWith(producer)
        hit('q8', { phase, verb: args[2], resource: args[3], subject: args[4].split(':').at(-1) })
        if (fault === 'q8' && !allow) return ok('yes')
        let stderr = args[3] === 'nodes' ? nodesWarning : ''
        if (args[3] === 'nodes' && fault === 'nodes-stderr-legacy') stderr = stderr.slice(0, -1)
        if (args[3] === 'nodes' && fault === 'nodes-stderr') stderr += 'unexpected warning\n'
        if (args[3] !== 'nodes' && fault === 'namespaced-stderr') stderr = nodesWarning
        return { ...ok(allow ? 'yes\n' : 'no\n'), status: allow ? 0 : 1, stderr }
      }
      if (args[1] === 'endpointslices') {
        hit('q4', { phase, withdrawn })
        let ready = fault === 'backend' && phase === 'p0' ? false : !withdrawn
        if (recoveryFault(phase, 'ready-backend')) ready = true
        if (routingAbort && (fault === 'abort-seam-ready-backend' || fault === 'abort-seam-re-withdraw-backend' && abortWithdrawals === 2)) ready = true
        if (phase === 'g3-withdraw' && ['backend-retry', 'backend-never'].includes(fault)) {
          if (++withdrawReads === 1) now += 29625
          ready = fault === 'backend-never' || withdrawReads < 3
          if (ready && fault === 'backend-retry') hit('q4-retry', { phase })
        }
        if (withdrawn && !ready) return ok(JSON.stringify({ items: [emptySlice] }))
        const targetRef = fault === 'backend-identity' ? null : producerPod
        return ok(JSON.stringify({ items: [{ endpoints: [{ conditions: { ready }, targetRef }] }] }))
      }
      if (args[0] === 'get' && args[1].startsWith('Deployment/') && !args.includes('--show-managed-fields')) {
        const name = args[1].split('/')[1]
        const object = deployment(name)
        const replicas = object.spec.replicas
        const initial = phase === 'g1' && settleCase && applies.at(-1) === 'P1_MANIFEST'
        const status = { observedGeneration: 8, replicas, updatedReplicas: replicas, readyReplicas: replicas, availableReplicas: replicas }
        if (initial || delayedRecovery.has(phase)) runtimeReads.push({ phase, name })
        if (initial && fault.startsWith('settle-expired-')) await delay(10, undefined, { signal })
        if (initial && name === producer) {
          runtimePoll++
          if (fault === 'settle-read-error' && runtimePoll === 1) {
            return { status: 1, stderr: sensitive[0], stdout: '{"status":{}}' }
          }
          if (fault === 'settle-aborted-read') await delay(1000, undefined, { signal })
          const field = fault.slice('settle-status-'.length)
          if (fault.startsWith('settle-status-') && runtimePoll <= 2) status[field] = unsettledStatus[field]
          if (fault === 'settle-expired-unsettled') status.updatedReplicas = 0
        }
        if (emergencySettle() && name === producer && ++runtimePoll <= 2) status.readyReplicas = 0
        const matchLabels = { app: name, ...(initial && fault === 'settle-multi-label' && name === producer && { tier: 'observer' }) }
        return ok(JSON.stringify({ ...object, metadata: { uid: name === producer ? 'producer-uid' : consoleUid, generation: 8,
          annotations: { 'deployment.kubernetes.io/revision': '2' } },
          spec: { ...object.spec, selector: { matchLabels } }, status }))
      }
      if (['replicasets', 'pods'].includes(args[1]) && args.at(-1) === 'json' && args.includes('-l')) {
        const active = phase === 'g1' && settleCase && applies.at(-1) === 'P1_MANIFEST' && args[3] === 'app=' + producer
        const old = active && (fault === 'settle-foreign' || fault === 'settle-never' || fault === 'settle-old-rs' && runtimePoll <= 2)
        const multi = phase === 'g1' && fault === 'settle-multi-label' && applies.at(-1) === 'P1_MANIFEST'
          && args[3] === 'app=' + producer + ',tier=observer' && runtimePoll <= 2
        const producerList = args[3].split(',').includes('app=' + producer)
        const uid = producerList ? 'producer-uid' : consoleUid
        const replicas = producerList ? 1 : 2
        const items = args[1] === 'replicasets' ? [{
          metadata: { ownerReferences: owner('Deployment', uid), annotations: { 'deployment.kubernetes.io/revision': '2' } },
          spec: { replicas }, status: { replicas },
        }] : []
        if (args[1] === 'replicasets' && (old || multi)) items.push({
          metadata: { uid: 'producer-old', ownerReferences: owner('Deployment', fault === 'settle-foreign' ? 'foreign' : 'producer-uid'),
            annotations: { 'deployment.kubernetes.io/revision': '1' } },
          spec: { replicas: 0 }, status: { replicas: multi ? 0 : 1 },
        })
        if (args[1] === 'pods' && (multi || active && fault === 'settle-terminating' && runtimePoll <= 2)) {
          items.push({ metadata: { ownerReferences: owner('ReplicaSet', 'producer-old'), deletionTimestamp: '2026-12-04T00:00:00Z' } })
        }
        return ok(JSON.stringify({ items }))
      }
      if (routingAbort && args[0] === 'get') {
        if (args[1] === 'replicasets') return ok(JSON.stringify({ items: [{ metadata: { uid: 'console-rs', ownerReferences: owner('Deployment', consoleUid) } }] }))
        if (args[1] === 'pods' && !args.includes('-l')) {
          return ok(JSON.stringify({ items: [{ metadata: { ownerReferences: owner('ReplicaSet', 'console-rs') },
            status: { phase: 'Running', conditions: [{ type: 'Ready', status: 'True' }],
              containerStatuses: [{ name: 'console', ready: true, imageID: release[consoleRole].image.split('@')[0] + '@' + Object.values(release[consoleRole].platforms)[0] }] } }] }))
        }
        if (args[1] === 'Deployment/ok-console') {
          const object = deployment('ok-console')
          object.spec.template.spec.containers[0].env = [{ name: 'OK_CONSOLE_SESSION_EPOCH', value: epochs[consoleArtifact] }]
          const stuck = ['abort-seam-stuck', 'abort-seam-wrong-producer'].includes(fault) && !emergencyConsoleApplied
          if (stuck) object.spec.template.spec.containers[0].image = deployImage('C1')
          return ok(JSON.stringify({ ...object, metadata: { uid: consoleUid, generation: 8 },
            status: { observedGeneration: 8, updatedReplicas: stuck ? 0 : 2 } }))
        }
        if (args[1] === 'Deployment/' + producer) {
          if (withdrawn) {
            hit('producer-ready', { phase })
            if (fault === 'abort-seam-bound') now += 30001
            if (fault === 'abort-seam-producer-read') return { status: 1, stderr: sensitive[0], stdout: '' }
            abortProducerReads++
          }
          const surge = fault === 'abort-seam-producer-never'
            || ['abort-seam-producer-retry', 'abort-seam-slow-inventory'].includes(fault) && abortWithdrawals === 1 && abortProducerReads < 2
          return ok(JSON.stringify({ ...deployment(producer), metadata: { generation: 8 },
            status: { observedGeneration: 8, readyReplicas: surge ? 2 : 1, updatedReplicas: 1 } }))
        }
      }
      if (args[1] === 'pods') return ok(fault === 'matching-pods' ? 'pod/foreign' : '')
      if (args[1] === 'Deployment/' + producer && withdrawn) {
        hit('producer-ready', { phase })
        const readyReplicas = fault === 'producer' ? 0 : 1
        return ok(JSON.stringify({ ...deployment(producer), metadata: { generation: 8, resourceVersion: String(rv) },
          status: { observedGeneration: 8, readyReplicas, updatedReplicas: 1 } }))
      }
      const object = snapshot()
      if (fault === 'service-identity') object.spec.clusterIP = '10.0.0.19'
      return ok(JSON.stringify(object))
    },
    async inspect(phase, check) {
      hit(check, { phase })
      if (fault === 'inspection' && check === 'q5') throw new Error(sensitive[0])
      if (check === 'q7') {
        q7Reads++
        if (fault === 'inventory-shape') return []
        return { role: { uid: fault === 'inventory-change' ? q7Reads : 1 } }
      }
      if (check === 'withdrawn-ui') {
        if (fault === 'stale-ui') return false
      }
      return fault !== 'dependencies' && !(check === 'q5' && recoveryFault(phase, 'q5'))
    },
    curl: async (phase, path) => {
      assert.equal(path, '/api/console/v0/overview')
      hit('unauthenticated-overview', { phase })
      return unauthenticatedStatus()
    },
    async replicas(_checks, _phase, use) {
      return use([{ slot: 0, podName: 'pod-1', port: 41001 }, { slot: 1, podName: 'pod-2', port: 41002 }])
    },
    async openReplicas(checks, phase, signal) {
      return { reverify: async () => {}, use: (use) => dependencies.replicas(checks, phase, use, signal), close: async () => {} }
    },
    async session(_config, phase, { latchStop }) {
      hit('session', { phase })
      assert.equal(latchStop, procedure.latchStop)
      sessionOpened = true
      return {
        async request(phase, message) {
          const { action, expectation } = message
          hit(action, { phase, expectation, now, ...(routingAbort && { handle: message.handle, verifyUi: message.verifyUi }) })
          if (['login', 'fresh-login', 'park'].includes(action)) {
            const id = 'handle-' + ++handle
            handles.set(id, action)
            if (action === 'park') {
              parkedHandles.set(phase, id)
              flowEpochs.set(id, consoleArtifact)
              if (fault === 'park-request-delay' && phase === 're'
                || fault === 'callback-start' && phase === 'g3-rollback' && callbackControlPassed) now += 300000
              return valid({ handle: id, parked: true, codeIssued: fault === 'park' })
            }
            const rejectedLogin = fault === 'login' || fault === 'abort-seam-broken-login' && phase === 'g3-forward' && !emergencyConsoleApplied
            if (rejectedLogin) hit('login-403')
            const response = valid({ handle: id, status: rejectedLogin ? 403 : 200, cookieSent: !rejectedLogin })
            if (action === 'fresh-login' && withdrawn && recoveryFault(phase, 'fresh-cookie')) delete response.cookieSent
            if (fault === 'raw-object') response.raw = { kind: 'Deployment', spec: { value: sensitive[2] } }
            if (fault === 'credential-filename') response.handle = sensitive[3]
            if (fault === 'cookie') response.handle = '__Host-ok_console_session=' + sensitive[0]
            if (fault === 'callback') response.handle = 'code=' + sensitive[1]
            return response
          }
          assert.ok(handles.has(message.handle))
          if (action === 'resume-control') {
            assert.equal(flowEpochs.get(message.handle), consoleArtifact)
            if (routingAbort && fault === 'abort-seam-broken-login' && !emergencyConsoleApplied) return valid({ status: 403 })
            if (fault !== 'control-200' && fault !== 'control') callbackControlPassed = true
            return valid({ status: fault === 'control-200' ? 200 : 303, control: fault !== 'control', transactionCookieSent: true, elapsedMs: 1 })
          }
          if (action === 'resume') {
            if (routingAbort) {
              assert.equal(callbackControlPassed, true)
              assert.ok(flowEpochs.has(message.handle))
              assert.notEqual(flowEpochs.get(message.handle), consoleArtifact)
            } else assert.equal(message.handle, parkedHandles.get(phase))
            if (fault === 'callback-response-delay' && phase === 're') now += 300001
            const measured = fault === 'resume-ttl-measurements'
            if (measured) now += { 'g3-rollback': 11, 'g3-forward': 22, re: 33, rb: 44 }[phase]
            const elapsedMs = measured ? { 'g3-rollback': 15, 'g3-forward': 5, re: 52, rb: 10 }[phase] : 1
            const expired = fault === 'callback-elapsed' || recoveryFault(phase, 'callback-elapsed')
            return valid({ status: 401, protectedStatus: 403, transactionCookieSent: true, newSession: false, elapsedMs: expired ? 300000 : elapsedMs })
          }
          if (['re', 'rb'].includes(phase)) {
            if (!withdrawn && expectation === 'valid' && !recoveryHandles.has(phase)) recoveryHandles.set(phase, message.handle)
            if (!routingAbort && expectation === 'rejected') assert.equal(message.handle, recoveryHandles.get(phase))
          }
          if (routingAbort && expectation === 'rejected') {
            const oldProbe = history.find((event) => event.name === 'probe' && event.expectation === 'withdrawn' && event.verifyUi === false)
            assert.equal(message.handle, oldProbe?.handle, 'reject the same old handle verified before Emergency C')
          }
          assert.deepEqual(message.routes, routes)
          if (expectation === 'rejected') assert.ok(verifiedProbeHandles.has(message.handle), 'runner requires prior probe proof')
          if (routingAbort && expectation === 'valid' && fault?.startsWith('abort-seam-re-withdraw')) {
            return { ok: false, reason: 'TRANSPORT_OR_INPUT_FAILED', outcome: 'fail' }
          }
          if (fault === 'proxy' && expectation === 'withdrawn') return { ok: false, reason: 'TRANSPORT_OR_INPUT_FAILED', outcome: 'fail' }
          if (fault === 'recovery-late-pair' && expectation === 'rejected' && ['re', 'rb'].includes(phase)) {
            now += 180_001
            delayedRecovery.add(phase)
          }
          const oldRecoveryHandle = expectation === 'valid' && revokedHandles.has(message.handle)
          const expired = routingAbort && fault === 'abort-seam-old-context-expired' && !emergencyConsoleApplied
          const protectedStatus = oldRecoveryHandle || expired ? 403 : { withdrawn: 503, rejected: 403, valid: 200 }[expectation]
          const status = expectation === 'rejected' || oldRecoveryHandle || expired ? 401 : 200
          const views = fault === 'three-views' && phase === 'g3-restore' && expectation === 'valid' ? 3 : 4
          const records = [['ingress-tls', null], ['port-forward-http', 0], ['port-forward-http', 1]].flatMap(([attribution, slot]) => [
            ...Array.from({ length: views }, () => ({ attribution, slot, route: 'protected', status: protectedStatus, cookieSent: true, elapsedMs: 1 })),
            { attribution, slot, route: 'session', status, cookieSent: true, elapsedMs: 1 },
          ])
          if (expectation === 'rejected') {
            if (fault === 'session-200' || recoveryFault(phase, 'old-session')) records[4].status = 200
            if (fault === 'session-route') records[4].route = 'protected'
            if (fault === 'session-order') [records[3], records[4]] = [records[4], records[3]]
            if (fault === 'session-no-cookie') delete records[4].cookieSent
          }
          if ((fault === 'valid-session-401' && phase === 'g3-restore' && expectation === 'valid')
            || (fault === 'withdrawn-session-401' && phase === 'g3-withdraw' && expectation === 'withdrawn')) records[4].status = 401
          if (expectation !== 'rejected') verifiedProbeHandles.add(message.handle)
          return valid({ records })
        },
        async close() { hit('close') },
      }
    },
    actualChecks: createChecks,
    async abort(details) {
      hit('abort')
      aborts.push(details)
      if (sessionOpened) assert.equal(history.some(({ name }) => name === 'close'), false)
      if (fault === 'abort-failure') throw new Error(sensitive[3])
      if (abortIntegration) {
        routingAbort = true
        const read = async (phase, args, signal, json = true) => {
          const { stdout, status } = await dependencies.read(phase, args, signal)
          assert.equal(status, 0)
          return json ? JSON.parse(stdout) : stdout
        }
        await routeAbort(details, { procedure: dependencies.procedure, read, gate: dependencies.gate, record: abortRecord, config,
          q1: async () => [
            'NAME GEN OBS DESIRED UPDATED READY AVAILABLE IMAGE',
            (['abort-seam-stuck', 'abort-seam-wrong-producer'].includes(fault) && !emergencyConsoleApplied
              ? 'ok-console 8 7 2 0 2 2 ' + deployImage('C1') : 'ok-console 8 8 2 2 2 2 ' + deployImage(consoleRole)),
            producer + ' 8 8 1 1 1 1 ' + deployImage(producerRole),
          ].join('\n'),
        })
      }
    },
  }
  const abortRecord = {}
  if (fault === 'latch') delete procedure.latchStop
  if (fault === 'foreign-error') dependencies.checks = () => { throw new Error(sensitive.join(' ')) }
  return {
    config, prepared, dependencies, history, aborts, real, retrySleeps, abortRecord, runtimeReads, runtimeSleeps, delayedRecovery, warnings, get runtimePoll() { return runtimePoll },
    get applies() {
      if (!real) return applies
      return real.calls().flatMap(({ op, flags, applied, artifact }) => {
        if (op !== 'apply' || flags.includes('--dry-run=server')) return []
        assert.equal(applied?.kind, 'Service')
        assert.equal(applied.metadata.name, producer)
        const owners = applied.metadata.managedFields.map(({ manager }) => manager)
        assert.deepEqual(owners, artifact === h ? ['ok-172-live'] : ['ok-172-live', manager])
        assert.ok([h, undo].includes(artifact), 'unrecognized applied artifact')
        return [artifact]
      })
    },
  }
}

const timingChecks = new Set(['probe-timing', 'withdraw'])
const rows = []
const add = (id, run, replacement, fault = id) => rows.push({ id, run, replacement, fault })
const stopCase = (fault, message, last = null, verify = () => {}) => async (run, dir) => {
  const f = fixture(dir, fault, fault?.startsWith('rb-') ? 'rendered' : 'blocked')
  await assert.rejects(() => run(f.config, f.prepared, f.dependencies), { message })
  assert.equal(f.applies.at(-1) ?? null, last)
  assert.equal(f.aborts.length, fault === 'latch' ? 0 : 1)
  if (fault !== 'latch') {
    assert.equal(f.aborts[0].lastAttempt, last)
    if (f.history.some(({ name }) => name === 'session')) {
      assert.deepEqual(f.history.filter(({ name }) => name === 'abort' || name === 'close').map(({ name }) => name), ['abort', 'close'])
    }
    const evidence = readFileSync(join(dir, 'phase-observations.json'), 'utf8')
    assert.equal(JSON.parse(evidence).finish, null)
    assert.deepEqual(JSON.parse(evidence).events.filter(({ check }) => check === 'apply-attempt').map(({ artifact }) => artifact), f.applies)
    assert.ok(readdirSync(dir).every((name) => !name.startsWith('ok170-phases-')))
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
reject('q4-pods', 'matching-pods', 'p0 Q4 withdrawal selector matches Pods')
reject('q4-backends', 'backend', 'p0 Q4 ready backend count', null, undefined, '      if (until === undefined) return')

const readySlice = { endpoints: [{ conditions: { ready: true }, targetRef: producerPod }] }
const emptySlices = { items: [emptySlice] }
const mixedSlices = { items: [emptySlice, readySlice] }
const q4Shape = 'Q4 EndpointSlice shape'
const q4Count = 'Q4 ready backend count'

function q4Case({ rounds, sleeps = [], withdrawn = true, ready, reason }) {
  return async (run, dir) => {
    const f = fixture(dir)
    const { dependencies } = f
    const { procedure, read } = dependencies
    const start = 1000
    let now = start
    let current, ended, error, fixtureError
    const replies = [], waited = []
    const signal = new AbortController().signal
    const serviceArgs = ['get', 'Service/' + producer, '--show-managed-fields', '-o', 'json']
    const sliceArgs = ['get', 'endpointslices', '-l', 'kubernetes.io/service-name=' + producer, '-o', 'json']
    const podArgs = ['get', 'pods', '-l', 'openkubes.io/ok170-fault=unavailable', '-o', 'name']
    const reads = rounds.flatMap(([, reply]) => [
      { args: serviceArgs }, { args: sliceArgs, reply }, ...(reason === q4Shape ? [] : [{ args: podArgs }]),
    ])
    const unexpected = (operation) => {
      fixtureError = new Error('fixture unexpected Q4 ' + operation)
      throw fixtureError
    }
    // Initialize the real P0 Service identity, then call the Q4 helper exposed to abort routing.
    dependencies.procedure = Object.assign((id, steps, env) => procedure(id, steps.map((step) =>
      step.command === 'q1' ? { ...step, check: () => { throw new ProcedureStop('p0', 'fixture Q4 entry') } } : step), env),
    { latchStop: procedure.latchStop })
    dependencies.read = async (phase, args, readSignal, command) => {
      if (!current) return read(phase, args, readSignal, command)
      const next = reads.shift()
      if (readSignal !== signal || JSON.stringify(args) !== JSON.stringify(next?.args)) unexpected('read')
      if (next.reply) {
        const stdout = JSON.stringify(next.reply)
        replies.push([now - start, JSON.parse(stdout)])
        return ok(stdout)
      }
      return next.args === serviceArgs ? ok(JSON.stringify(current)) : ok()
    }
    dependencies.abort = async ({ helpers }) => {
      current = JSON.parse((await read('p0', serviceArgs, signal)).stdout)
      if (withdrawn) current.spec.selector = withdrawal
      dependencies.clock.now = () => now
      dependencies.clock.sleep = async (ms, sleepSignal) => {
        if (sleepSignal !== signal || waited.length >= sleeps.length || ms !== sleeps[waited.length]) unexpected('sleep')
        waited.push(ms)
        now += ms
      }
      try { await helpers.q4(signal, withdrawn, start + 400) }
      catch (failure) { error = failure }
      ended = now - start
    }
    await assert.rejects(() => run(f.config, f.prepared, dependencies), { message: 'STOP p0 fixture Q4 entry' })
    assert.equal(fixtureError, undefined)
    assert.deepEqual(replies, rounds)
    assert.deepEqual(waited, sleeps)
    assert.equal(reads.length, 0)
    assert.equal(ended, rounds.at(-1)[0])
    if (reason) {
      assert.ok(error instanceof ProcedureStop)
      assert.equal(error.message, 'STOP p0 ' + reason)
    } else assert.equal(error, undefined)
    const { events } = parseFile(join(dir, 'phase-observations.json'))
    assert.deepEqual(events.filter(({ check }) => check === 'q4'),
      reason ? [] : [{ phase: 'p0', check: 'q4', withdrawn, ready }])
  }
}

const { endpoints: _emptyEndpoints, ...absentEndpoints } = emptySlice
const q4Cases = [
  ['q4-null-endpoints', { rounds: [[0, emptySlices]], ready: 0 }],
  ['q4-absent-endpoints', { rounds: [[0, { items: [absentEndpoints] }]], ready: 0 }],
  ['phases-q4-endpoint-arrays', { rounds: [[0, { items: [{ endpoints: {} }] }]], reason: q4Shape }],
  ['phases-q4-slice-items', { rounds: [[0, { items: [null] }]], reason: q4Shape }],
  ['phases-q4-slices', { rounds: [[0, { items: {} }]], reason: q4Shape }],
  ['phases-q4-endpoint-readiness', { rounds: [[0, { items: [{ endpoints: [{ conditions: { ready: 'true' } }] }] }]], reason: q4Shape }],
  ['q4-mixed-restored', { rounds: [[0, mixedSlices]], withdrawn: false, ready: 1 }],
  ['q4-mixed-withdrawn', { rounds: [[0, mixedSlices], [250, mixedSlices], [400, mixedSlices]], sleeps: [250, 150], reason: q4Count }],
  ['q4-poll-ready', { rounds: [[0, emptySlices], [250, { items: [readySlice] }]], sleeps: [250], withdrawn: false, ready: 1 }],
  ['q4-poll-expiry', { rounds: [[0, emptySlices], [250, emptySlices], [400, emptySlices]], sleeps: [250, 150], withdrawn: false, reason: q4Count }],
]
for (const [id, spec] of q4Cases) rows.push({ id, run: q4Case(spec), regression: !id.startsWith('phases-') })

rows.push({ id: 'q4-withdraw-route-empty-slice', regression: true, async run(run, dir) {
  const f = fixture(dir, 'abort-seam-g3')
  const { read } = f.dependencies
  const replies = []
  f.dependencies.read = async (phase, args, signal, command) => {
    const result = await read(phase, args, signal, command)
    if (args[1] === 'endpointslices' && f.history.at(-1)?.withdrawn && f.aborts.length) replies.push(JSON.parse(result.stdout))
    return result
  }
  await assert.rejects(() => run(f.config, f.prepared, f.dependencies), { message: 'STOP g3-rollback Deployment rollout failed' })
  assert.deepEqual(replies, [emptySlices, emptySlices])
  assert.equal(f.abortRecord.closingState.withdrawalProof, 'route-level')
  assert.equal(f.abortRecord.abortPath, 'emergency-restored')
  const { events } = parseFile(join(dir, 'phase-observations.json'))
  assert.deepEqual(events.filter(({ phase, check, withdrawn }) => phase === 'g3-rollback' && check === 'q4' && withdrawn),
    Array.from({ length: 2 }, () => ({ phase: 'g3-rollback', check: 'q4', withdrawn: true, ready: 0 })))
} })

reject('inspection', 'inspection', 'p0 q5 inspection failed', null, undefined, '    catch { return undefined }')
reject('q5-q6', 'dependencies', 'p0 q5 did not pass')
reject('q7-shape', 'inventory-shape', 'p0 Q7 inventory shape')
reject('q7-changed', 'inventory-change', 're Q7 retained inventory changed', 'WITHDRAW_RESTORE')
reject('q8', 'q8', 'p0 Q8 permission differs')
for (const [fault, phase, message, last] of [
  ['nodes-stderr-legacy', 'p0', 'Q8 permission differs', null],
  ['q1', 'g1', 'Q1 spec proof failed', 'P1_MANIFEST'],
  ['intermediate-q3', 'g1', 'Q3 intermediate verification failed', 'P1_MANIFEST'],
  ['checkpoint-q3', 'g3-forward', 'Q3 checkpoint verification failed', 'C1_FORWARD'],
  ['control-200', 'g3-rollback', 'session control proof missing', 'WITHDRAW'],
  ['session-200', 'g3-rollback', 'session four-view replica proof missing', 'C0_ROLLBACK'],
  ['session-order', 'g3-rollback', 'session four-view replica proof missing', 'C0_ROLLBACK'],
  ['session-route', 'g3-rollback', 'session four-view replica proof missing', 'C0_ROLLBACK'],
  ['valid-session-401', 'g3-restore', 'session four-view replica proof missing', 'WITHDRAW_RESTORE'],
  ['withdrawn-session-401', 'g3-withdraw', 'session four-view replica proof missing', 'WITHDRAW'],
  ['session-no-cookie', 'g3-rollback', 'session four-view replica proof missing', 'C0_ROLLBACK'],
  ['nodes-stderr', 'p0', 'Q8 permission differs', null],
  ['namespaced-stderr', 'p0', 'Q8 permission differs', null],
  ['readmission-missing', 'g3-rollback', 'admission file missing', 'WITHDRAW'],
  ['readmission-extra', 'g3-rollback', 'admission file unlisted', 'WITHDRAW'],
  ['spacing-short', 'g3-restore', 'restore probes less than 5 s apart', 'WITHDRAW_RESTORE'],
  ['rb-c1r', 'rb', 'runtime-identity release mismatch', recoveryArtifacts[1]],
]) rows.push({ id: fault, run: stopCase(fault, 'STOP ' + phase + ' ' + message, last), regression: true })
rows.push({ id: 'backend-never', regression: true,
  run: stopCase('backend-never', 'STOP g3-withdraw Q4 ready backend count', 'WITHDRAW', (f) => {
    assert.deepEqual(f.retrySleeps, [250, 125])
    assert.equal(f.history.filter(({ phase, name }) => phase === 'g3-withdraw' && name === 'q4').length, 3)
  }),
})
reject('recovery-pair', 're-c1r', 're runtime-identity release mismatch', 'EMERGENCY_C_MANIFEST')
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
reject('withdraw-producer', 'producer', 'g3-withdraw withdrawal producer not Ready', 'WITHDRAW', undefined, '      if (clock.now() >= until) return')
add('phases-withdraw-bound', async (run, dir) => heldWithdrawal(run, dir, 'late'))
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
  ['lost-h', 'ph1 command failed release', h],
  ['proxy', 'g3-withdraw session-TRANSPORT_OR_INPUT_FAILED', 'WITHDRAW'],
  ['cookie', 'g1 session evidence rejected', h], ['callback', 'g1 session evidence rejected', h],
]) rows.push({ id: fault, run: stopCase(fault, 'STOP ' + reason, last, (f, dir) => {
  if (fault === 'lost-h') {
    assert.deepEqual(f.real.read().objects[2].metadata.managedFields.map(({ manager }) => manager), ['ok-172-live'])
    const ledger = parseFile(f.real.phase('ph1', 'outputs/continuity.json'))
    assert.equal(ledger.find(({ command }) => command === 'release').returned['Service/' + producer].resourceVersion, '11')
    assert.equal(f.aborts[0].failure.code, 'OK170_PHASE_STOP')
    assert.equal(f.aborts[0].failure.abortBaseline.rebaseline, true)
    const { events } = parseFile(join(dir, 'phase-observations.json'))
    assert.ok(!events.some(({ check }) => check === 'H'))
  }
}), regression: true })

for (const [fault, reason] of [['uid', 'kube-system UID'], ['nonce', 'marker nonce']]) {
  rows.push({ id: fault, regression: true, async run(run, dir) {
    const f = fixture(dir, fault)
    await assert.rejects(() => run(f.config, f.prepared, f.dependencies), {
      message: 'STOP g1-7 target recheck failed', code: 'OK170_PHASE_STOP',
    })
    assert.deepEqual(f.applies, [h, undo, h])
    assert.equal(f.aborts.length, 1)
    assert.equal(f.aborts[0].lastAttempt, h)
    assert.equal(f.aborts[0].failure.abortBaseline.rebaseline, true)
    assert.deepEqual(f.history.slice(-4).map(({ name }) => name), ['admit', 'target-refused', 'abort', 'close'])
    assert.equal(f.history.at(-3).message, 'STOP target ' + reason)
    const evidence = parseFile(join(dir, 'phase-observations.json'))
    assert.equal(evidence.finish, null)
    assert.deepEqual(evidence.events.filter(({ check }) => check === 'apply-attempt').map(({ artifact }) => artifact), [h, undo, h])
    assert.deepEqual(evidence.events.at(-1), { phase: 'g1', check: 'stop', lastAttempt: h })
  } })
}

for (const [fault, polls] of [
  ...['settle-old-rs', 'settle-terminating', 'settle-multi-label'].map((id) => [id, 3]),
  ...Object.keys(unsettledStatus).map((field) => ['settle-status-' + field, 3]),
  ['settle-current-rs', 1], ['settle-expired-settled', 1],
]) rows.push({ id: fault, regression: true, async run(run, dir) {
  const f = fixture(dir, fault)
  await assert.doesNotReject(async () => {
    assert.equal((await run(f.config, f.prepared, f.dependencies)).result, 'REHEARSAL INCOMPLETE: RB')
  })
  assert.equal(f.runtimePoll, polls)
  assert.deepEqual(f.runtimeSleeps, Array(polls - 1).fill(2000))
  assert.equal(f.history.filter(({ name, phase, applied }) => name === 'q2' && phase === 'g1' && applied === 'P1_MANIFEST').length, 1)
} })
for (const [fault, reason, polls, calls] of [
  ['settle-never', 'runtime-identity rollout not settled', 90, 0],
  ['settle-expired-unsettled', 'runtime-identity rollout not settled', 1, 0],
  ['settle-aborted-read', 'runtime-identity rollout not settled', 1, 0],
  ['settle-read-error', 'runtime-identity rollout read failed', 1, 0],
  ['settle-foreign', 'gate runtime-identity failed', 1, 1],
]) rows.push({ id: fault, regression: true, run: stopCase(fault, 'STOP g1 ' + reason, 'P1_MANIFEST', (f) => {
  assert.equal(f.runtimePoll, polls)
  assert.equal(f.history.filter(({ name, phase, applied }) => name === 'q2' && phase === 'g1' && applied === 'P1_MANIFEST').length, calls)
  assert.equal(f.runtimeSleeps.reduce((a, b) => a + b, 0), fault === 'settle-never' ? 180_000 : 0)
  if (fault === 'settle-expired-unsettled') {
    assert.deepEqual(f.runtimeReads.map(({ name }) => name), ['ok-console', producer])
  }
}) })
rows.push({ id: 'q8-warning-evidence', regression: true, async run(run, dir) {
  const f = fixture(dir)
  await run(f.config, f.prepared, f.dependencies)
  const expected = ['p0', 'g1'].flatMap((phase) => ['ok-console', producer].flatMap((subject) => ['get', 'list'].map((verb) => ({
    phase, read: ['auth', 'can-i', verb, 'nodes', '--as=system:serviceaccount:openkubes-console:' + subject],
    sha256: sha256(nodesWarning),
  }))))
  assert.deepEqual(f.warnings, expected)
} })

for (const [suffix, phase, reason, path, last, checks, guard] of [
  ['retry', 're', 'Deployment rollout failed', 'emergency-restored', 'WITHDRAW_RESTORE', 2],
  ['epoch', 're', 'recovery-failed', 'emergency-withdrawn', 'WITHDRAW', 0],
  ['emergency-producer', 're', 'Deployment rollout failed', 'emergency-restored', 'WITHDRAW_RESTORE', 2],
  ['g3', 'g3-rollback', 'Deployment rollout failed', 'emergency-restored', 'WITHDRAW_RESTORE', 2],
  ['unverified', 'g3-rollback', 'withdrawal-unverified', 'withdraw-unverified', 'WITHDRAW', 0, 'phases-abort-withdraw-inventory'],
  ['producer-retry', 'g3-rollback', 'Deployment rollout failed', 'emergency-restored', 'WITHDRAW_RESTORE', 2],
  ['emergency-settle', 'g3-rollback', 'Deployment rollout failed', 'emergency-restored', 'WITHDRAW_RESTORE', 2],
  ['slow-inventory', 'g3-rollback', 'Deployment rollout failed', 'emergency-restored', 'WITHDRAW_RESTORE', 2],
  ['producer-never', 'g3-rollback', 'withdrawal-unverified', 'withdraw-unverified', 'WITHDRAW', 0],
  ['producer-read', 'g3-rollback', 'withdrawal-unverified', 'withdraw-unverified', 'WITHDRAW', 0],
  ['signal', 'g3-rollback', 'withdrawal-unverified', 'withdraw-unverified', 'WITHDRAW', 0],
  ['signal-early', 'g3-rollback', 'withdrawal-unverified', 'withdraw-unverified', 'WITHDRAW', 0],
  ['signal-at-bound', 'g3-rollback', 'withdrawal-unverified', 'withdraw-unverified', 'WITHDRAW', 0],
  ['pre-q4-bound', 'g3-rollback', 'withdrawal-unverified', 'withdraw-unverified', 'WITHDRAW', 0],
  ['bound', 'g3-rollback', 'withdrawal-unverified', 'withdraw-unverified', 'WITHDRAW', 0, 'phases-abort-withdraw-bound'],
  ['ready-backend', 'g3-rollback', 'withdrawal-unverified', 'withdraw-unverified', 'WITHDRAW', 0],
  ['re-withdraw-backend', 'g3-rollback', 'withdrawal-unverified', 'withdraw-unverified', 'WITHDRAW', 2],
  ['re-withdraw-verified', 'g3-rollback', 'recovery-failed', 'emergency-withdrawn', 'WITHDRAW', 2],
  ['broken-login', 'g3-forward', 'session login proof missing', 'emergency-restored', 'WITHDRAW_RESTORE', 2],
  ['old-context-expired', 'g3-rollback', 'Deployment rollout failed', 'emergency-withdrawn', 'EMERGENCY_C_MANIFEST', 2],
  ['old-context-stale', 'g3-rollback', 'Deployment rollout failed', 'emergency-withdrawn', 'EMERGENCY_C_MANIFEST', 2],
  ['deadline', 'g3-rollback', 'Deployment rollout failed', 'emergency-restored', 'WITHDRAW_RESTORE', 2, 'phases-rollout-outcome'],
  ...['transport', 'forbidden', 'other-stderr', 'warning', 'warning-timeout', 'truncated-timeout'].map((failure) =>
    [failure, 'g3-rollback', 'read or gate failed', 'withdraw-only', 'WITHDRAW', 0]),
  ['stuck', 'g3-rollback', 'Deployment rollout failed', 'emergency-restored', 'WITHDRAW_RESTORE', 1, 'phases-abort-defer-pair'],
  ['wrong-producer', 'g3-rollback', 'recovery-failed', 'emergency-withdrawn', 'EMERGENCY_P_MANIFEST', 0],
  ['emergency-read', 'g3-rollback', 'recovery-failed', 'emergency-withdrawn', 'EMERGENCY_P_MANIFEST', 0],
  ['apply-conflict', 'g3-rollback', 'command failed rollback-console', 'withdraw-only', 'WITHDRAW', 0],
  ['opening', 're', 'fixture H failure', 'undo-h', undo, 0],
]) {
  const id = 'abort-seam-' + suffix
  const row = { id: guard ?? id, regression: !guard, async run(run, dir, actualChecks = createChecks) {
    const f = fixture(dir, id)
    f.dependencies.actualChecks = actualChecks
    const wantedPhase = suffix === 'opening' ? 'ph2' : phase
    await assert.rejects(() => run(f.config, f.prepared, f.dependencies), { message: 'STOP ' + wantedPhase + ' ' + reason })
    assert.equal(f.abortRecord.abortPath, path)
    assert.equal(f.applies.at(-1), last)
    assert.equal(f.abortRecord.lastAttempt, last)
    assert.equal(f.abortRecord.closingState.withdrawalProof, ['undo-h', 'withdraw-unverified'].includes(path) ? undefined : 'route-level')
    if (path === 'withdraw-unverified') {
      assert.equal(f.abortRecord.closingState.route, 'unknown')
      const [check, message, elapsedMs] = {
        unverified: ['ownership', 'STOP g3-rollback post-H ownership inventory failed', 0],
        bound: ['bound', 'STOP g3-rollback withdrawal time bound exceeded', 30_001],
        'ready-backend': ['q4', 'STOP g3-rollback Q4 ready backend count', 30_000],
        're-withdraw-backend': ['q4', 'STOP g3-rollback Q4 ready backend count', 30_000],
        'producer-never': ['producer', 'STOP g3-rollback withdrawal producer not Ready', 30_000],
        'producer-read': ['producer', 'STOP g3-rollback withdrawal producer read failed', 0],
        signal: ['signal', 'fixture withdrawal cancelled', 0],
        'signal-early': ['signal', 'fixture withdrawal cancelled', 29_999],
        'signal-at-bound': ['ownership', 'fixture withdrawal cancelled', 30_000],
        'pre-q4-bound': ['bound', 'STOP g3-rollback withdrawal time bound exceeded', 30_000],
      }[suffix]
      assert.deepEqual(f.abortRecord.closingState.withdrawalProofFailure, { check, message, elapsedMs })
    }
    const routed = f.history.slice(f.history.findIndex(({ name }) => name === 'abort'))
    const index = (name, artifact) => routed.findIndex((event) => event.name === name && (!artifact || event.artifact === artifact))
    if (suffix === 'pre-q4-bound') assert.equal(index('q4'), -1)
    if (suffix === 'emergency-settle') {
      assert.deepEqual(f.runtimeSleeps, [2000, 2000])
      assert.deepEqual(routed.filter(({ name, artifact }) => name === 'abort-runtime' && artifact === 'EMERGENCY_P_MANIFEST'),
        [{ name: 'abort-runtime', artifact: 'EMERGENCY_P_MANIFEST', polls: 3 }])
    }
    if (suffix === 'signal') {
      assert.equal(routed.slice(index('apply', 'WITHDRAW') + 1).some(({ name }) =>
        ['post-h-allowlist', 'q4', 'producer-ready'].includes(name)), false)
    }
    if (suffix === 'g3') {
      const checked = ['initial-producer', 'initial-console', 'withdraw']
      assert.deepEqual(f.history.filter(({ name, command }) => name === 'rollout-plan' && checked.includes(command))
        .map(({ command, rollout }) => [command, rollout]),
      [['initial-producer', true], ['initial-console', true], ['withdraw', false]])
    }
    if (['producer-retry', 'slow-inventory'].includes(suffix)) {
      const nextAdmission = routed.findIndex(({ name }, i) => i > index('producer-ready') && name === 'post-h-allowlist')
      assert.ok(nextAdmission > 0)
      assert.equal(routed.slice(0, nextAdmission).filter(({ name }) => name === 'producer-ready').length, 2)
    }
    if (suffix === 'g3' || suffix === 'broken-login') {
      const withdraw = index('apply', 'WITHDRAW')
      const inventory = routed.findIndex(({ name }, i) => i > withdraw && name === 'post-h-allowlist')
      const proofEnd = index('producer-ready')
      const recoveryStart = index('apply', 'EMERGENCY_P_MANIFEST')
      assert.ok(index('post-h-allowlist') < withdraw && withdraw < inventory && inventory < index('q4'))
      assert.ok(index('q4') < proofEnd && proofEnd < recoveryStart)
      assert.deepEqual(routed.filter(({ name }) => name === 'fixture-unauthenticated-overview'),
        [{ name: 'fixture-unauthenticated-overview', status: 403 }])
      assert.deepEqual(routed.slice(0, proofEnd).filter(({ name }) =>
        ['probe', 'withdrawn-ui', 'fresh-login', 'unauthenticated-overview'].includes(name)), [])
      assert.ok(f.history.filter(({ name }) => name === 'rollout').every(({ timeout }) => timeout === '--timeout=75s'))
      const console = index('apply', 'EMERGENCY_C_MANIFEST')
      const oldLive = routed.findIndex(({ name, expectation, verifyUi }) => name === 'probe' && expectation === 'withdrawn' && verifyUi === false)
      const fourViews = routed.findIndex(({ name, expectation, verifyUi }) => name === 'probe' && expectation === 'withdrawn' && verifyUi === true)
      assert.ok(index('park') < oldLive && oldLive < console && console < fourViews && fourViews < index('apply', 'WITHDRAW_RESTORE'))
      const rejected = routed.find(({ name, expectation }) => name === 'probe' && expectation === 'rejected')
      assert.equal(rejected?.handle, routed[oldLive].handle)
      assert.ok(!routed.slice(oldLive, console).some(({ name }) => name === 'withdrawn-ui'))
      assert.ok(recoveryStart < index('park') && index('park') < console)
      assert.ok(console < index('resume-control') && index('resume-control') < index('resume'))
      if (suffix === 'broken-login') {
        assert.ok(f.history.findIndex(({ name }) => name === 'login-403') < f.history.findIndex(({ name }) => name === 'abort'))
        assert.equal(routed.filter(({ name }) => name === 'fresh-login').length, 1)
      }
    }
    if (suffix.startsWith('re-withdraw')) {
      const restore = index('apply', 'WITHDRAW_RESTORE')
      const afterRestore = routed.slice(restore + 1)
      const withdraw = afterRestore.findIndex(({ name, artifact }) => name === 'apply' && artifact === 'WITHDRAW')
      const inventory = afterRestore.findIndex(({ name }) => name === 'post-h-allowlist')
      assert.ok(inventory >= 0 && inventory < withdraw)
      const second = afterRestore.slice(withdraw + 1).map(({ name }) => name)
      if (suffix === 're-withdraw-backend') {
        assert.ok(second.includes('q4'))
        assert.ok(!second.includes('producer-ready'))
        assert.ok(!second.includes('unauthenticated-overview'))
      } else {
        assert.deepEqual(second.filter((name) => ['post-h-allowlist', 'q4', 'producer-ready', 'unauthenticated-overview'].includes(name)),
          ['post-h-allowlist', 'q4', 'producer-ready'])
      }
      assert.ok(!second.some((name) => ['probe', 'withdrawn-ui', 'fresh-login'].includes(name)))
    }
    if (suffix.startsWith('old-context')) {
      assert.equal(f.abortRecord.restoreBlocked, 'old-context-unverified')
      assert.ok(!routed.some(({ name, expectation }) => name === 'probe' && expectation === 'rejected'))
    }
    if (suffix === 'wrong-producer') assert.deepEqual(routed.filter(({ name }) => name === 'abort-q1'),
      [{ name: 'abort-q1', applied: 'EMERGENCY_P_MANIFEST', producerOnly: true }])
    if (suffix === 'emergency-read') assert.ok(!routed.some(({ name }) => name === 'abort-q1'))
    assert.equal(f.history.filter(({ name }) => name === 'abort-runtime').length, checks, 'abort runtime identity observations')
    assert.equal(f.history.filter(({ name }) => name === 'abort-health').length, checks * 2, 'abort health observations')
    assert.equal(f.applies.includes('EMERGENCY_C_RETRY'), suffix === 'retry')
    if (suffix === 'emergency-producer') assert.equal(f.applies.filter((name) => name === 'EMERGENCY_C_MANIFEST').length, 1)
  } }
  rows.push(row)
  // Keep the review script's stable audit ID for the withdrawal STOP case.
  if (suffix === 'unverified') rows.push({ ...row, id, regression: true })
}

const recoveryFailures = [
  ['callback-elapsed', 'session-PARK_EXPIRED', 'resume', 'await resume(flow, signal)'],
  ['ready-backend', 'Q4 ready backend count', 'q4', 'await q4(signal, true)'],
  ['q5', 'q5 did not pass', 'q5', 'await q5q6(signal)'],
  ['fresh-cookie', 'session login proof missing', 'fresh-login', "freshHandle = await fresh(signal, 'withdrawn')"],
  ['old-session', 'session four-view replica proof missing', 'probe', "await probe(handle, 'rejected', signal)"],
]
for (const [phase, last] of [['re', 'EMERGENCY_C_MANIFEST'], ['rb', recoveryArtifacts[1]]]) {
  for (const [name, message, check] of recoveryFailures) {
    const id = phase + '-' + name
    rows.push({ id, regression: true, run: stopCase(id, `STOP ${phase} ${message}`, last, (f, dir) => {
      const events = parseFile(join(dir, 'phase-observations.json')).events.filter((event) => event.phase === phase && !timingChecks.has(event.check))
      const scheduled = schedule(phase === 'rb').events
      const expected = scheduled.filter((event) => event.phase === phase)
      const converged = expected.findIndex((event) => event.check === 'deployment-checks' && event.artifact === last)
      const failed = expected.findIndex((event, index) => index > converged && event.check === check
        && (check !== 'probe' || event.expectation === 'rejected'))
      assert.ok(converged >= 0 && failed > converged)
      assert.deepEqual(events, [...expected.slice(0, failed), { phase, check: 'stop', lastAttempt: last }])
      const lastApply = scheduled.findIndex((event) => event.phase === phase && event.check === 'apply-attempt' && event.artifact === last)
      assert.deepEqual(f.applies, scheduled.slice(0, lastApply + 1)
        .filter((event) => event.check === 'apply-attempt').map((event) => event.artifact))
    }) })
  }
}
for (const [id, resumed] of [['park-request-delay', false], ['callback-response-delay', true]]) {
  rows.push({ id, regression: true, run: stopCase(id, 'STOP re session-PARK_EXPIRED', 'EMERGENCY_C_MANIFEST', (f) => {
    assert.equal(f.history.some(({ phase, name }) => phase === 're' && name === 'resume'), resumed)
  }) })
}

// Independently transcribed admission owners and checkpoint order. Each
// admission gets a distinct oracle value, including post-apply versions.
function schedule(rendered, retry = false, measured = false) {
  const checks = []
  const events = []
  const note = (check, details = {}) => events.push({ phase, check, ...details })
  const recovery = rendered ? ['recovery/bootstrap-deployment', 'recovery/post-recovery-deployment'] : []
  const emergency = ['EMERGENCY_P_MANIFEST', 'EMERGENCY_C_MANIFEST']
  const service = ['WITHDRAW', 'WITHDRAW_RESTORE']
  const common = [...service, ...emergency, ...recovery]
  const original = ['P1_MANIFEST', 'C1_UPGRADE', 'P0_MANIFEST', 'C0_ROLLBACK']
  const rollback = ['P0_MANIFEST', 'C0_ROLLBACK', 'P1_MANIFEST', 'C1_FORWARD']
  const forward = ['P1_MANIFEST', 'C1_FORWARD', 'P0_MANIFEST', 'C0_ROLLBACK']
  let phase = 'p0', postH = false
  const event = (name, detail = '') => checks.push([phase, name, detail])
  function admit(owner, names, applied = []) {
    for (const artifact of names) {
      if (postH) event('inventory')
      const prefix = applied.includes(artifact) ? 'post-apply/' : ''
      event('admit', owner + '/' + prefix + artifact + '.delta.json')
      note('admission', { artifact })
    }
  }
  function gate(owner, applies, admits, post = [], extra = []) {
    phase = owner
    note('admission-coverage', {
      owner,
      files: [
        ...new Set([...admits, ...applies].map((name) => name + '.delta.json')),
        ...post.map((name) => 'post-apply/' + name + '.delta.json'),
        ...applies.filter((name) => !serviceNames.includes(name)).map((name) => 'post-apply/deployment/' + name + '.delta.json'),
        ...extra,
      ],
    })
  }
  function deploy(artifact, target, park = false) {
    admit(phase, [artifact])
    if (park) parkFlow()
    applyEvent(artifact)
    event('rollout', 'Deployment/' + target)
    event('q1', artifact)
    event('q2', artifact)
    note('q1-q2', { artifact })
    event('inventory')
    event('q3', artifact)
    event('health')
    note('deployment-checks', { artifact })
  }
  function checkpoint() {
    if (postH) event('inventory')
    event('q3-checkpoint')
    note('q3-checkpoint')
  }
  function permissions() {
    for (const subject of ['ok-console', producer]) {
      for (const check of ['get secrets', 'get pods', 'create deployments.apps', 'patch deployments.apps', 'delete pods', 'get nodes', 'list nodes']) event('q8', subject + ' ' + check)
    }
    note('q8')
  }
  function applyEvent(artifact) {
    event('apply', artifact)
    note('apply-attempt', { artifact })
  }
  function parkFlow() {
    event('park')
    note('park', { codeIssued: false })
  }
  function resumeFlow(control = false) {
    const action = control ? 'resume-control' : 'resume'
    event(action)
    const metrics = measured && !control ? {
      'g3-rollback': { elapsedMs: 15, parkAgeMs: 11, marginMs: 299985 },
      'g3-forward': { elapsedMs: 5, parkAgeMs: 22, marginMs: 299978 },
      re: { elapsedMs: 52, parkAgeMs: 33, marginMs: 299948 },
      rb: { elapsedMs: 10, parkAgeMs: 44, marginMs: 299956 },
    }[phase] : { elapsedMs: 1, parkAgeMs: 0, marginMs: 299999 }
    note(action, { status: control ? 303 : 401, ...metrics, transactionCookieSent: true })
  }
  function q4(withdrawn) {
    event('q4', withdrawn ? 'withdrawn' : 'restored')
    note('q4', { withdrawn, ready: withdrawn ? 0 : 1 })
  }
  function observed(check) {
    event(check)
    note(check)
  }
  function probe(expectation) {
    event('probe', expectation)
    if (expectation === 'withdrawn') event('withdrawn-ui')
    const statuses = {
      valid: [200, 200, 200, 200, 200],
      withdrawn: [503, 503, 503, 503, 200],
      rejected: [403, 403, 403, 403, 401],
    }[expectation]
    const records = [null, 0, 1].flatMap((slot) => statuses.map((status, index) => ({
      attribution: slot === null ? 'ingress-tls' : 'port-forward-http', slot,
      route: index === 4 ? 'session' : 'protected', status, elapsedMs: 1, cookieSent: true,
    })))
    note('probe', { expectation, records })
  }
  function fresh(expectation) {
    event('fresh-login')
    note('fresh-login', { status: 200 })
    probe(expectation)
  }
  function withdraw() {
    admit(phase, ['WITHDRAW'])
    applyEvent('WITHDRAW')
    if (retry && phase === 'g3-withdraw') {
      for (let i = 0; i < 2; i++) {
        event('q4', 'withdrawn')
        event('q4-retry')
      }
    }
    q4(true)
    event('producer-ready')
    probe('withdrawn')
  }
  function restore() {
    admit(phase, ['WITHDRAW_RESTORE'])
    applyEvent('WITHDRAW_RESTORE')
    q4(false)
    probe('valid')
    probe('valid')
    note('restored', { intervalMs: 5000 })
  }
  function recoveryVerification(artifact) {
    resumeFlow()
    q4(true)
    observed('q5')
    observed('q6')
    fresh('withdrawn')
    probe('rejected')
    event('recovery-pair', artifact)
    note('recovery-pair', { roles: ['C1', 'P1'] })
  }
  const extracts = { notAdmitted: rendered ? [] : ['recovery/bootstrap-deployment', 'recovery/post-recovery-deployment'] }
  const p0 = [...original, ...emergency, ...recovery]
  gate('p0', [], p0, [], ['undo/HANDOVER_UNDO_ARTIFACT.delta.json'])
  event('g0-service-snapshot')
  event('q1')
  event('q2')
  note('q1-q2')
  checkpoint()
  q4(false)
  observed('q5')
  observed('q6')
  observed('q7')
  permissions()
  note('q9')
  admit('p0', p0)
  note('recovery-extracts', extracts)
  event('g0-undo-dry-run')
  note('undo-dry-run')
  function handover(id) {
    phase = id
    for (const command of ['pre-h-inventory', 'pre-h-snapshot', 'release-dry-run', 'release']) event(command)
    applyEvent(h)
    note('H')
    event('post-h-inventory')
    postH = true
  }
  handover('ph1')
  gate('pu', [], [], [], ['WITHDRAW.rejection.json'])
  for (const command of ['undo-snapshot', 'adopt-dry-run', 'adopt']) event(command)
  applyEvent(undo)
  note('undo-H')
  event('restored-inventory')
  event('admit', 'pu/WITHDRAW.rejection.json')
  note('admission', { artifact: 'WITHDRAW' })
  handover('ph2')

  gate('p0b', [], [...original, ...common])
  checkpoint()
  note('recovery-extracts', extracts)
  admit('p0b', [...original, ...common])

  gate('g1', ['P1_MANIFEST', 'C1_UPGRADE'], [...original, ...common, 'SAME_EPOCH_RESTORE'])
  admit('p0b', [...common, 'C1_UPGRADE', 'P0_MANIFEST', 'C0_ROLLBACK'])
  event('session')
  event('login')
  note('login', { status: 200 })
  probe('valid')
  deploy('P1_MANIFEST', producer)
  deploy('C1_UPGRADE', 'ok-console')
  probe('valid')
  checkpoint()
  permissions()
  event('unauthenticated-overview')
  note('unauthenticated-overview', { status: 403 })
  note('unscheduled', { artifact: 'C1_UPGRADE_CONFIGMAP' })
  admit('g1', ['P0_MANIFEST', 'C0_ROLLBACK', ...common, 'SAME_EPOCH_RESTORE'])

  const sameEpoch = ['SAME_EPOCH_CONTROL', 'SAME_EPOCH_RESTORE']
  gate('g2r', sameEpoch, [...sameEpoch, ...common])
  admit('g1', [...common, 'SAME_EPOCH_RESTORE'])
  for (const artifact of sameEpoch) {
    deploy(artifact, 'ok-console')
    probe('valid')
  }
  admit('g2r', common)

  gate('g3-withdraw', ['WITHDRAW'], [...rollback, ...common], ['WITHDRAW'])
  fresh('valid')
  parkFlow()
  admit('g2r', common.slice(1))
  withdraw()
  admit('g3-withdraw', [...rollback, ...common.slice(1)])
  admit('g3-withdraw', ['WITHDRAW'], ['WITHDRAW'])

  gate('g3-rollback', rollback.slice(0, 2), [...rollback, ...common], rollback.slice(0, 2))
  parkFlow()
  resumeFlow(true)
  fresh('withdrawn')
  admit('g3-withdraw', [...common, 'C0_ROLLBACK', 'P1_MANIFEST', 'C1_FORWARD'], ['WITHDRAW'])
  deploy('P0_MANIFEST', producer, true)
  deploy('C0_ROLLBACK', 'ok-console')
  resumeFlow()
  checkpoint()
  probe('rejected')
  fresh('withdrawn')
  admit('g3-rollback', ['P1_MANIFEST', 'C1_FORWARD', ...common])
  admit('g3-rollback', rollback.slice(0, 2), rollback.slice(0, 2))

  gate('g3-forward', forward.slice(0, 2), [...forward, ...common])
  fresh('withdrawn')
  admit('g3-rollback', [...common, 'C1_FORWARD', 'P0_MANIFEST', 'C0_ROLLBACK'], rollback.slice(0, 2))
  deploy('P1_MANIFEST', producer, true)
  deploy('C1_FORWARD', 'ok-console')
  resumeFlow()
  checkpoint()
  probe('rejected')
  fresh('withdrawn')
  admit('g3-forward', ['P0_MANIFEST', 'C0_ROLLBACK', ...common])

  gate('g3-restore', ['WITHDRAW_RESTORE'], common, ['WITHDRAW_RESTORE'])
  fresh('withdrawn')
  parkFlow()
  admit('g3-forward', ['WITHDRAW', ...common.slice(2)])
  restore()
  admit('g3-restore', ['WITHDRAW', ...common.slice(2)])
  admit('g3-restore', ['WITHDRAW_RESTORE'], ['WITHDRAW_RESTORE'])

  const rePost = rendered ? ['WITHDRAW_RESTORE', ...emergency] : []
  gate('re', ['WITHDRAW', ...emergency, 'WITHDRAW_RESTORE'], ['P0_MANIFEST', 'C0_ROLLBACK', ...common], rePost)
  fresh('valid')
  admit('g3-restore', common.slice(1), ['WITHDRAW_RESTORE'])
  withdraw()
  deploy(emergency[0], producer, true)
  deploy(emergency[1], 'ok-console')
  recoveryVerification(emergency[1])
  restore()
  admit('re', ['P0_MANIFEST', 'C0_ROLLBACK', ...recovery])
  admit('re', rePost, rePost)

  if (rendered) {
    gate('rb', ['WITHDRAW', ...recovery, 'WITHDRAW_RESTORE'], common)
    fresh('valid')
    admit('re', common.slice(1), rePost)
    withdraw()
    deploy(recovery[0], 'ok-console', true)
    deploy(recovery[1], 'ok-console')
    recoveryVerification(recovery[1])
    restore()
    admit('rb', emergency)
  } else note('RB-skipped')
  observed('q7')
  event('close')
  return { checks, events }
}

function orderedChecks(history) {
  const commands = new Set([
    'g0-service-snapshot', 'g0-undo-dry-run', 'pre-h-inventory', 'pre-h-snapshot',
    'release-dry-run', 'release', 'post-h-inventory', 'undo-snapshot',
    'adopt-dry-run', 'adopt', 'restored-inventory',
  ])
  let applyPhase = 'p0', handovers = 0
  return history.flatMap(({ phase, name, command, artifact, applied, expectation, target, subject, verb, resource, file, withdrawn }, i) => {
    // The same Deployment GET supplies a snapshot during admission.
    if (name === 'producer-ready' && history[i + 1]?.name === 'admit') return []
    if (name === 'open' && commands.has(command)) {
      if (command === 'pre-h-inventory') applyPhase = 'ph' + ++handovers
      if (command === 'undo-snapshot') applyPhase = 'pu'
      return [[applyPhase, command, '']]
    }
    if (name === 'admit') {
      applyPhase = phase
      return [[phase, name, file]]
    }
    if (name === 'apply' || name === 'close') return [[applyPhase, name, artifact ?? '']]
    if (['open', 'closed', 'target'].includes(name)) return []
    const detail = name === 'q8' ? subject + ' ' + verb + ' ' + resource
      : name === 'q4' ? (withdrawn ? 'withdrawn' : 'restored') : applied ?? expectation ?? target ?? ''
    return [[phase, name, detail]]
  })
}

async function success(run, dir, recovery = 'blocked', fault) {
  const f = fixture(dir, fault, recovery)
  const rendered = recovery === 'rendered'
  const expected = schedule(rendered, fault === 'backend-retry', fault === 'resume-ttl-measurements')
  let result
  try { result = await run(f.config, f.prepared, f.dependencies) }
  catch (error) {
    const observed = orderedChecks(f.history.filter(({ name }) => !['abort', 'latch', 'close'].includes(name)))
    assert.deepEqual(observed, expected.checks.slice(0, observed.length))
    assert.fail(error.message)
  }
  assert.deepEqual(result, { result: rendered ? 'REHEARSAL PASS' : 'REHEARSAL INCOMPLETE: RB' })
  assert.equal(f.aborts.length, 0)
  const evidence = parseFile(join(dir, 'phase-observations.json'))
  assert.deepEqual(orderedChecks(f.history), expected.checks)
  assert.deepEqual({ ...evidence, events: evidence.events.filter(({ check }) => !timingChecks.has(check)) }, { finish: result.result, events: expected.events })
  assert.deepEqual(f.applies, expected.events.filter(({ check }) => check === 'apply-attempt').map(({ artifact }) => artifact))
  if (fault === 'backend-retry') assert.deepEqual(f.retrySleeps, [250, 125])
  if (fault === 'recovery-late-pair') {
    assert.deepEqual([...f.delayedRecovery], ['re', 'rb'])
    assert.deepEqual(f.runtimeReads, [])
  }
  for (const phase of ['g3-restore', 're', ...(rendered ? ['rb'] : [])]) {
    const probes = f.history.filter((event) => event.phase === phase && event.name === 'probe' && event.expectation === 'valid').slice(-2)
    assert.equal(probes[1].now - probes[0].now, 5000)
  }
}
for (const id of ['resume-ttl-measurements', 'g3-checkpoint-delay']) {
  rows.push({ id, regression: true, run: (run, dir) => success(run, dir, 'rendered', id) })
}
add('phases-evidence-write', async (run, dir) => {
  const f = fixture(dir, 'evidence-write')
  await assert.rejects(() => run(f.config, f.prepared, f.dependencies), { message: 'STOP re phase observations write failed' })
  assert.equal(f.applies.at(-1), 'WITHDRAW_RESTORE')
  assert.deepEqual(parseFile(join(dir, 'phase-observations.json')), { fixture: 'existing' })
}, '    catch { /* mutant */ }')
rows.push({ id: 'stop-evidence-write', regression: true, async run(run, dir) {
  const f = fixture(dir, 'stop-evidence-write')
  await assert.rejects(() => run(f.config, f.prepared, f.dependencies), { message: 'STOP g1 unauthenticated overview expected 403' })
  assert.equal(f.applies.at(-1), 'C1_UPGRADE')
  assert.equal(f.aborts.length, 1)
  assert.equal(f.aborts[0].lastAttempt, 'C1_UPGRADE')
  assert.deepEqual(f.history.slice(-2).map(({ name }) => name), ['abort', 'close'])
  assert.deepEqual(parseFile(join(dir, 'phase-observations.json')), { fixture: 'existing' })
} })
rows.push({ id: 'backend-retry', regression: true, run: (run, dir) => success(run, dir, 'blocked', 'backend-retry') })
add('phases-rb-skipped', success)
add('phases-rb-result', success, "    evidence.finish = 'REHEARSAL PASS'")
rows.push({ id: 'rendered happy path', run: (run, dir) => success(run, dir, 'rendered'), regression: true })
rows.push({ id: 'recovery-late-pair', run: (run, dir) => success(run, dir, 'rendered', 'recovery-late-pair'), regression: true })
for (const phase of ['re', 'rb']) {
  const id = phase + '-restore-fresh-handle'
  rows.push({ id, run: (run, dir) => success(run, dir, 'rendered', id), regression: true })
}
rows.push({ id: 'early timer waits for full restore gap', run: (run, dir) => success(run, dir, 'blocked', 'spacing-early'), regression: true })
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

const withdrawalDrifts = [
  'deployment-uid', 'resource-version', 'revision', 'replicaset', 'pod-name', 'pod-uid', 'pod-owner',
  'slots-swapped', 'pod-not-running', 'pod-unready', 'pod-deleting', 'child-before', 'child-after',
]
async function heldWithdrawal(run, dir, scenario, open = openReplicaForwards) {
  const f = fixture(dir, scenario === 'abort-route' ? 'abort-seam-g3' : undefined, 'rendered')
  const io = f.dependencies
  const trace = []
  const afterApplyRecords = []
  const afterApplyTargets = []
  const started = []
  let elapsed = 0, afterApply = false, scheduled = false, openKind = 'per-probe', controller
  let applyAttemptAt, verdictConsumedAt
  let releaseReply, pendingCheck, lateCheckFailure
  const abortRouteSteps = [], abortRouteRequests = []
  const revisionKey = 'deployment.kubernetes.io/revision'
  const timeout = scenario === 'runner-timeout' ? new ProcedureStop('g3-withdraw', 'phase check timed out') : undefined
  const applyAbort = scenario === 'apply-abort' ? new ProcedureStop('g3-withdraw', 'fixture apply aborted') : undefined
  const scope = (phase) => phase === 'g3-withdraw' && scheduled
  const checks = io.checks, procedure = io.procedure, makeSession = io.session
  const now = io.clock.now
  io.clock.now = () => now() + elapsed
  io.checks = (...args) => ({
    ...checks(...args), latchStop: procedure.latchStop,
    async k(phase, argv) {
      const drift = scope(phase) && afterApply ? scenario : undefined
      const uid = drift === 'deployment-uid' ? 'replacement-console' : 'console'
      // A synthetic revision change with the identical resourceVersion isolates revision equality.
      const revision = drift === 'revision' ? '2' : '1'
      const rs = 'console-rs'
      if (scope(phase) && afterApply) {
        trace.push(argv[1])
        elapsed += 200
        if (drift === 'child-before' && argv[1] === 'pods') started[0].child.kill('SIGTERM')
      } else if (scope(phase) && openKind === 'held') elapsed += 100
      const ns = 'openkubes-console'
      const owner = (kind, uid) => [{ controller: true, kind, uid }]
      return JSON.stringify({
        'deployment/ok-console': {
          kind: 'Deployment', metadata: { name: 'ok-console', namespace: ns, uid,
            resourceVersion: drift === 'resource-version' ? '101' : '100', annotations: { [revisionKey]: revision } },
          spec: { selector: { matchLabels: { app: 'console' } } },
        },
        replicasets: { items: [{ metadata: {
          name: drift === 'replicaset' ? 'replacement-rs' : rs, uid: rs, annotations: { [revisionKey]: revision }, ownerReferences: owner('Deployment', uid),
        } }] },
        pods: { items: [1, 0].map((slot) => ({
          kind: 'Pod', metadata: { name: 'pod-' + slot + (slot === 1 && drift === 'pod-name' ? '-new' : ''), namespace: ns,
            uid: 'uid-' + (drift === 'slots-swapped' ? 1 - slot : slot) + (slot === 1 && drift === 'pod-uid' ? '-new' : ''),
            ownerReferences: [{ ...owner('ReplicaSet', rs)[0],
              name: slot === 1 && drift === 'pod-owner' ? 'different-owner' : rs }],
            ...(slot === 1 && drift === 'pod-deleting' && { deletionTimestamp: '2026-01-01T00:00:00Z' }) },
          status: { phase: slot === 1 && drift === 'pod-not-running' ? 'Pending' : 'Running', conditions: [{ type: 'Ready', status: slot === 1 && drift === 'pod-unready' ? 'False' : 'True' }] },
        })) },
      }[argv[1]])
    },
    startPortForward(name) {
      const slot = Number(name.at(-1))
      const child = new EventEmitter()
      const held = openKind === 'held' && scope('g3-withdraw')
      const port = held && scenario === 'duplicate-port' ? 41999 : 41000 + f.history.length + slot
      Object.assign(child, {
        stdout: new PassThrough(), pid: 100 + slot, exitCode: null, signalCode: null,
        kill(signal) {
          if (held) elapsed += 25
          child.signalCode = signal
          child.stdout.end()
          child.emit('exit')
        },
      })
      f.history.push({ name: 'forward', kind: openKind, port })
      if (held) {
        started.push({ child, port, podName: name, slot })
        trace.push('forward-' + slot)
        elapsed += 10000
      }
      queueMicrotask(() => {
        if (scenario === 'partial-setup' && openKind === 'held' && started[1]?.child === child) child.kill('SIGTERM')
        else child.stdout.write('Forwarding from 127.0.0.1:' + port + ' -> 8787\n')
      })
      return child
    },
  })
  io.replicas = (...args) => withReplicas(...args)
  io.openReplicas = async (...args) => {
    if (args[1] === 'g3-withdraw') scheduled = true
    openKind = 'held'
    try { return await open(...args) } finally { openKind = 'per-probe' }
  }
  io.procedure = Object.assign(async (id, steps, env, opts) => {
    if (id.startsWith('g3-withdraw-') && steps[0].command === 'withdraw') {
      const [step] = steps
      await procedure(id, [{
        ...step,
        onAttempt() {
          step.onAttempt()
          trace.push('apply-attempt')
          applyAttemptAt = elapsed
          assert.equal(started.filter(({ child }) => child.signalCode === null).length, 2)
          if (applyAbort) throw applyAbort
          afterApply = true
        },
        async check(stdout, signal, metadata) {
          elapsed += 100
          if (!timeout) return step.check(stdout, signal, metadata)
          controller = new AbortController()
          const expired = new Promise((_, reject) => {
            controller.signal.addEventListener('abort', () => reject(timeout), { once: true })
          })
          pendingCheck = step.check(stdout, controller.signal, metadata)
          await Promise.race([pendingCheck, expired])
        },
      }], env, opts)
      scheduled = false
    } else {
      const first = f.history.length
      try { await procedure(id, steps, env, opts) }
      finally {
        if (id === 'abort-withdraw' || id === 'abort-re-withdraw') {
          abortRouteSteps.push(id)
          abortRouteRequests.push(...f.history.slice(first).filter(({ name }) => name === 'probe' || name === 'forward'))
        }
      }
    }
  }, procedure)
  io.session = async (...args) => {
    const session = await makeSession(...args)
    return {
      ...session,
      async request(phase, message, timing) {
        if (message.action !== 'probe') return session.request(phase, message, timing)
        timing.onSent?.()
        const postApply = scope(phase) && afterApply && message.expectation === 'withdrawn'
        if (postApply) {
          trace.push('runner')
          afterApplyTargets.push(...message.replicas)
          assert.equal(message.freshIngress, true)
          assert.equal(message.verifyUi, true)
          if (timeout) {
            await new Promise((resolve) => {
              releaseReply = resolve
              elapsed += 29200
              controller.abort(timeout)
            })
          }
          if (scenario === 'child-after') started[0].child.kill('SIGTERM')
          if (!timeout) elapsed += scenario === 'late' ? 29300 : 29100
        }
        const result = await session.request(phase, message, timing)
        if (postApply) afterApplyRecords.push(...result.records)
        timing.onProgress?.('firstRecordMs', 10)
        timing.onProgress?.('lastRecordMs', 20)
        timing.onReturn?.()
        return result
      },
    }
  }
  const inspect = io.inspect
  io.inspect = async (...args) => {
    const [phase, check] = args
    if (scope(phase) && check === 'withdrawn-ui') {
      if (!afterApply) return true
      trace.push('ui-verdict')
      assert.equal(started.filter(({ child }) => child.signalCode === null).length, 2)
      if (scenario === 'exact-bound') elapsed += 100
      if (scenario === 'late-ui') elapsed += 200
      verdictConsumedAt = elapsed
      return scenario !== 'bad-ui'
    }
    return inspect(...args)
  }
  const abort = io.abort
  io.abort = async (details) => {
    if (timeout && details.phase === 'g3-withdraw') {
      assert.equal(details.failure, timeout)
      assert.ok(started.every(({ child }) => child.signalCode === 'SIGTERM'))
      assert.equal(typeof releaseReply, 'function')
      releaseReply()
      try { await pendingCheck } catch (error) { lateCheckFailure = error }
    }
    return abort(details)
  }
  const read = io.read
  io.read = (...args) => {
    const [phase, argv] = args
    if (scope(phase) && afterApply && argv[1] === 'Deployment/observed-state-producer') elapsed += 100
    return read(...args)
  }
  let failure
  try { await run(f.config, f.prepared, io) } catch (error) { failure = error }
  assert.ok(started.every(({ child }) => child.signalCode === 'SIGTERM'), 'all setup children must be closed')
  const { events } = parseFile(join(dir, 'phase-observations.json'))
  const withdraw = events.find(({ phase, check }) => phase === 'g3-withdraw' && check === 'withdraw')
  const probe = events.find(({ phase, check, expectation }) => phase === 'g3-withdraw' && check === 'probe-timing' && expectation === 'withdrawn')
  const proved = events.find(({ phase, check, expectation }) => phase === 'g3-withdraw' && check === 'probe' && expectation === 'withdrawn')
  if (withdrawalDrifts.includes(scenario)) {
    assert.equal(failure?.message, 'STOP g3-withdraw session-withdraw-replica-drift')
    assert.equal(failure.code, 'OK170_PHASE_STOP')
    assert.equal(proved, undefined)
    assert.equal(trace.includes('runner'), scenario === 'child-after')
  } else if (scenario === 'partial-setup') {
    assert.equal(failure?.message, 'STOP g3-withdraw session-port-forward-unavailable')
    assert.deepEqual(trace, ['forward-0', 'forward-1'])
    assert.equal(f.applies.includes('WITHDRAW'), false)
    assert.equal(proved, undefined)
  } else if (scenario === 'duplicate-port' || scenario === 'apply-abort') {
    assert.equal(failure?.message, 'STOP g3-withdraw ' + (applyAbort ? 'fixture apply aborted' : 'session-duplicate-port'))
    assert.equal(started.length, 2)
    assert.equal(trace.includes('apply-attempt'), Boolean(applyAbort))
    assert.equal(trace.includes('runner'), false)
    assert.equal(proved, undefined)
  } else if (timeout) {
    assert.equal(failure, timeout)
    assert.equal(lateCheckFailure?.message, 'STOP g3-withdraw session-withdraw-replica-drift')
    assert.deepEqual(withdraw.parentOffsetsMs, {
      applyEndMs: 100, q4DoneMs: 100, producerDoneMs: 200, replicasVerifiedMs: 800, runnerSentMs: 800,
    })
    assert.deepEqual(probe.runnerOffsetsMs, {})
    assert.equal(trace.includes('ui-verdict'), false)
    assert.equal(proved, undefined)
  } else if (['late', 'late-ui', 'bad-ui'].includes(scenario)) {
    const reason = scenario === 'bad-ui' ? 'withdrawn UI proof failed' : 'withdrawal time bound exceeded'
    assert.equal(failure?.message, 'STOP g3-withdraw ' + reason)
    assert.equal(withdraw.parentOffsetsMs.runnerReturnMs, scenario === 'late' ? 30100 : 29900)
    assert.equal(trace.at(-1), 'ui-verdict')
    assert.equal(proved, undefined)
  } else {
    if (scenario === 'abort-route') {
      assert.equal(failure?.message, 'STOP g3-rollback Deployment rollout failed')
      assert.equal(f.abortRecord.closingState.withdrawalProof, 'route-level')
      assert.deepEqual(abortRouteSteps, ['abort-withdraw'])
      assert.deepEqual(abortRouteRequests, [])
    } else assert.equal(failure?.message, undefined)
    assert.ok(proved)
    assert.deepEqual(trace, ['forward-0', 'forward-1', 'apply-attempt', 'deployment/ok-console', 'replicasets', 'pods', 'runner', 'ui-verdict'])
    assert.equal(withdraw.parentOffsetsMs.applyEndMs, 100)
    assert.equal(withdraw.parentOffsetsMs.runnerReturnMs, 29900)
    assert.deepEqual(probe.runnerOffsetsMs, { firstRecordMs: 10, lastRecordMs: 20 })
    if (scenario !== 'abort-route') {
      const probes = f.history.filter(({ name }) => name === 'probe')
      const held = f.history.filter(({ name, kind }) => name === 'forward' && kind === 'held')
      const others = f.history.filter(({ name, kind }) => name === 'forward' && kind === 'per-probe')
      assert.equal(held.length, 6, 'G3, RE and RB each hold two forwards')
      assert.equal(others.length, (probes.length - 3) * 2)
      for (const { phase, expectation } of probes.filter(({ phase }) => phase === 'g3-restore')) {
        assert.ok(['valid', 'withdrawn'].includes(expectation), phase)
      }
    }
  }
  if (['happy', 'exact-bound', 'late-ui', 'bad-ui'].includes(scenario)) {
    const expectedRecords = [['ingress-tls', null], ['port-forward-http', 0], ['port-forward-http', 1]].flatMap(([attribution, slot]) =>
      [503, 503, 503, 503, 200].map((status, index) =>
        ({ attribution, slot, route: index === 4 ? 'session' : 'protected', status, elapsedMs: 1, cookieSent: true })))
    assert.deepEqual(afterApplyRecords, expectedRecords)
    assert.deepEqual(afterApplyTargets, started.map(({ slot, podName, port }) => ({ slot, podName, port })))
    assert.equal(verdictConsumedAt - applyAttemptAt, { 'exact-bound': 30000, 'late-ui': 30100 }[scenario] ?? 29900)
    if (proved) assert.deepEqual(proved.records, expectedRecords)
  }
  if (['happy', 'exact-bound', 'late-ui', 'bad-ui', 'apply-abort', 'runner-timeout'].includes(scenario)) {
    assert.equal(started.length, 2)
    assert.equal(withdraw.preApplyInventoryMs, 300)
    assert.deepEqual(withdraw.forwardSetupMs, [10000, 10000])
    assert.equal(withdraw.forwardTeardownMs, 50)
  }
}

for (const scenario of [...withdrawalDrifts, 'partial-setup', 'duplicate-port', 'apply-abort',
  'runner-timeout', 'happy', 'exact-bound', 'late-ui', 'bad-ui', 'abort-route']) {
  rows.push({ id: 'held-withdraw-' + scenario, regression: true, run: (run, dir, open) => heldWithdrawal(run, dir, scenario, open) })
}

async function isolated(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'ok170-d-'))
  try { return await fn(dir) } finally { rmSync(dir, { recursive: true, force: true }) }
}

export const phasesCases = rows
export const runPhasesCase = (row) => isolated((dir) => row.run(runRehearsalPhases, dir))

async function withMutant(code, fn, file = 'phases.mjs') {
  return isolated(async (dir) => {
    const path = join(dir, file)
    writeFileSync(path, code.replace(/from '(\.\.?\/.+?\.mjs)'/g, (_match, name) => 'from ' + JSON.stringify(pathToFileURL(join(source, name)).href)))
    const mutant = await import(pathToFileURL(path))
    if (file === 'checks.mjs') return fn(runRehearsalPhases, mutant.createChecks)
    if (file === 'session.mjs') return fn(runRehearsalPhases, mutant.openReplicaForwards)
    return fn(mutant.runRehearsalPhases)
  })
}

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
    const removed = [...lines]
    removed[index] = row.replacement ?? ''
    const error = await withMutant(removed.join('\n'), async (run) => {
      try { await isolated((caseDir) => row.run(run, caseDir)) }
      catch (error) { return error }
    })
    const killed = error?.code === 'ERR_ASSERTION'
    failed ||= !killed
    console.log(`${killed ? 'KILLED' : 'SURVIVED'} rehearse-ok170/phases.mjs:${index + 1} test=${row.id}`)
    if (!killed && error) console.error(error)
  }
  if (failed) process.exitCode = 1
}

// Optional case IDs select the invalid input that distinguishes a mutation.
// Other deletions are checked against both complete success schedules.
export const phaseCallsites = [
  ['runtime-terminal-unsettled', '      } while (!expired())\n      unsettled()', '      } while (!expired())', 'settle-never'],
  ['g3-resume-after-checkpoint', '            await resume(flow, signal)\n            await checkpointQ3(signal)',
    '            await checkpointQ3(signal)\n            await resume(flow, signal)', 'g3-checkpoint-delay'],
  ['resume-runner-elapsed', 'elapsedMs: result.elapsedMs, parkAgeMs', 'elapsedMs: parkAgeMs, parkAgeMs', 'resume-ttl-measurements'],
  ['resume-driver-age', 'elapsedMs: result.elapsedMs, parkAgeMs,', 'elapsedMs: result.elapsedMs, parkAgeMs: result.elapsedMs,', 'resume-ttl-measurements'],
  ['resume-ttl-margin', '300000 - Math.max(result.elapsedMs, parkAgeMs)', '300000 - result.elapsedMs', 'resume-ttl-measurements'],
  ['runtime-no-wait', '    if (applied) await settleRuntimeIdentity(phase, signal, until)', '', 'settle-old-rs'],
  ['runtime-expiry-before-first-poll', '      do {\n        let settled', '      do {\n        if (expired()) unsettled()\n        let settled', 'settle-expired-unsettled'],
  ['runtime-expired-settled', 'initiallyExpired ? !bounded.aborted : !expired()', '!expired()', 'settle-expired-settled'],
  ['runtime-expired-read-signal', 'initiallyExpired ? signal : AbortSignal.any([signal, AbortSignal.timeout(Math.floor(remaining))])',
    'AbortSignal.any([signal, AbortSignal.timeout(Math.max(0, Math.floor(remaining)))])', 'settle-expired-settled'],
  ['runtime-recovery-repeat-wait', '    await checks.runtimeIdentity(phase, c1p1, signal, undefined, applied)',
    '    await settleRuntimeIdentity(phase, signal, clock.now() - 1)\n    await checks.runtimeIdentity(phase, c1p1, signal, undefined, applied)', 'recovery-late-pair'],
  ['runtime-emergency-no-wait', "        await settleRuntimeIdentity('re', signal, until)", '', 'abort-seam-emergency-settle'],
  ['runtime-status-observedGeneration', 'status?.observedGeneration !== generation || ', '', 'settle-status-observedGeneration'],
  ['runtime-status-unavailableReplicas', ' || status.unavailableReplicas', '', 'settle-status-unavailableReplicas'],
  ...['replicas', 'updatedReplicas', 'readyReplicas', 'availableReplicas'].map((field) => [
    'runtime-status-' + field, "['replicas', 'updatedReplicas', 'readyReplicas', 'availableReplicas']",
    JSON.stringify(['replicas', 'updatedReplicas', 'readyReplicas', 'availableReplicas'].filter((key) => key !== field)), 'settle-status-' + field,
  ]),
  ['runtime-current-rs', '\n          && deploymentRevision(set) !== revision', '', 'settle-current-rs'],
  ['runtime-aborted-read', '      if (bounded.aborted) unsettled()', '', 'settle-aborted-read'],
  ['runtime-multi-label', 'Object.keys(labels).length === 0', 'Object.keys(labels).length !== 1', 'settle-multi-label'],
  ['runtime-old-rs', '      if (old.some((set) => set.spec?.replicas !== 0 || set.status?.replicas)) return false', '', 'settle-old-rs'],
  ['runtime-terminating', 'pod.metadata?.deletionTimestamp !== undefined)', 'false)', 'settle-terminating'],
  ['runtime-unbounded', 'bounded.aborted || clock.now() >= until', 'bounded.aborted', 'settle-never'],
  ['runtime-read-error', "      const deployment = await readJson(['get', id, '-o', 'json'], bounded, 'runtime-identity rollout read failed')",
    "      let deployment; try { deployment = await readJson(['get', id, '-o', 'json'], bounded, 'runtime-identity rollout read failed') } catch { return false }", 'settle-read-error'],
  ['runtime-foreign-owner', " && owners[0].uid === deployment.metadata.uid", '', 'settle-foreign'],
  ['withdrawal-producer-no-poll', '      await clock.sleep(Math.min(pollMs, until - clock.now()), signal)', "      fail('withdrawal producer not Ready')", 'abort-seam-producer-retry'],
  ['withdrawal-producer-check', "      check = 'producer'\n      await withdrawalProducer(signal, until)", "      check = 'producer'", 'abort-seam-producer-read'],
  ['withdrawal-preaborted', "    try {\n      signal.throwIfAborted()", "    try {", 'abort-seam-signal'],
  ['withdrawal-pre-q4-bound', "      if (clock.now() >= until) fail('withdrawal time bound exceeded')", '', 'abort-seam-pre-q4-bound'],
  ['withdrawal-signal-before-bound', 'signal.aborted && clock.now() < until', 'signal.aborted', 'abort-seam-signal-at-bound'],
  ['withdrawal-signal-during-check', "signal.aborted && clock.now() < until ? 'signal' : check", 'check', 'abort-seam-signal-early'],
  ['q8-warning-record', "        if (accepted) acceptedReadWarning({ phase, read: ['auth', 'can-i', verb, resource, subject], sha256: sha256(result.stderr) })", '', 'q8-warning-evidence'],
  ['admission-ownership', '    await ownership(signal)\n    const snapshot', '    const snapshot'],
  ['intermediate-q3-ownership', '      await ownership(signal)\n      await checks.intermediateQ3', '      await checks.intermediateQ3'],
  ['checkpoint-q3-ownership', '    await ownership(signal)\n    await checks.checkpointQ3', '    await checks.checkpointQ3'],
  ['withdraw-q4', "        await q4(signal, true, until)\n        mark('q4DoneMs')", ''],
  ['restore-q4', '    await q4(signal, false, until)\n', ''],
  ['restore-second-probe', "    }\n    await probe(handle, 'valid', signal)\n    if (clock.now() > until)", '    }\n    if (clock.now() > until)'],
  ['g1-baseline-probe', "            await probe(baseline, 'valid', signal)\n            await checkpointQ3(signal)", '            await checkpointQ3(signal)'],
  ['g1-q3', '            await checkpointQ3(signal)\n            await q8(signal)', '            await q8(signal)'],
  ['g1-q8', '            await q8(signal)\n            let status', '            let status'],
  ['g2r-control-probe', "          await readStep((signal) => probe(baseline, 'valid', signal))\n          await apply('SAME_EPOCH_RESTORE'", "          await apply('SAME_EPOCH_RESTORE'"],
  ['g2r-restore-probe', "          await readStep((signal) => probe(baseline, 'valid', signal))\n          break", '          break'],
  ['g3-q3', '            await checkpointQ3(signal)\n            if (!rollback)', '            if (!rollback)'],
  ['g3-prior-rejection', "            await probe(handle, 'rejected', signal)\n", ''],
  ['g3-resume', '            await resume(flow, signal)\n            await checkpointQ3(signal)', '            await checkpointQ3(signal)'],
  ['g3-fresh', "            await fresh(signal, 'withdrawn')\n          })\n          break", '          })\n          break'],
  ['recovery-q4', '      await q4(signal, true)\n', ''],
  ['recovery-q5-q6', '      await q5q6(signal)\n      freshHandle', '      freshHandle'],
  ['recovery-fresh', "      freshHandle = await fresh(signal, 'withdrawn')\n", ''],
  ['recovery-prior-rejection', "\n      await probe(handle, 'rejected', signal)\n", '\n'],
  ['recovery-resume', '      await resume(flow, signal)\n      await q4', '      await q4'],
  ...recoveryFailures.flatMap(([name, , , call]) => ['re', 'rb'].map((phase) =>
    [phase + '-swallowed-' + name, '\n      ' + call + '\n', '\n      ' + call + '.catch(() => {})\n', phase + '-' + name])),
  ...['re', 'rb'].map((phase) => [phase + '-restore-old-handle', 'restore(freshHandle, signal, start)', 'restore(handle, signal, start)',
    phase + '-restore-fresh-handle', stopCase(phase + '-restore-fresh-handle',
      'STOP ' + phase + ' session four-view replica proof missing', 'WITHDRAW_RESTORE')]),
  ['recovery-resume-after-q4', '      await resume(flow, signal)\n      await q4(signal, true)\n',
    '      await q4(signal, true)\n      await resume(flow, signal)\n'],
  ['rb-recovery-verification', '          await recoverService(handle, flow, recoveryArtifacts[1])\n', ''],
  ['p0-exit-admissions', '        await exitAdmissions(p0, signal)\n', ''],
  ['gate-exit-admissions', '      await readStep((signal) => exitAdmissions(step, signal))\n', ''],
  ['gate-entry-readmissions', '      await admit(previous.phase, name, file, signal)\n', ''],
  ['gate-coverage', '      guardCoverage(step)\n', ''],
  ['pre-epoch-park', '      if (before) await before(signal)\n', ''],
  ['p0b-q3', '          await readStep(checkpointQ3)\n', ''],
  ['deployment-health', '      await checks.health(phase, signal)\n', ''],
  ['deployment-intermediate-q3', '      await checks.intermediateQ3(phase, name, signal)\n', ''],
  ['withdraw-probe', `        await probe(probeHandle, 'withdrawn', signal, allowPrevious, true, {
          forwards, timing,
          onSent: () => mark('runnerSentMs'),
          onReturn: () => {
            if (!signal.aborted) mark('runnerReturnMs')
          },
          checkBound: () => {
            if (clock.now() > until) fail('withdrawal time bound exceeded') // guard: phases-withdraw-bound
          },
        })
`, ''],
  ['q1-unawaited', '\n    await checks.checkQ1', '\n    void checks.checkQ1', 'q1'],
  ['checkpoint-q3-unawaited', '    await checks.checkpointQ3', '    void checks.checkpointQ3', 'checkpoint-q3'],
  ['intermediate-q3-unawaited', '      await checks.intermediateQ3', '      void checks.intermediateQ3', 'intermediate-q3'],
  ['verified-console', '            if (!rollback) verifiedConsole = c1p1[0]\n', '', undefined,
    stopCase(undefined, 'STOP re ambiguous runtime-identity state', 'EMERGENCY_P_MANIFEST')],
  ['session-route', "subset[4].route === 'session' && ", '', 'session-route'],
  ...['valid', 'withdrawn'].map((expectation) => [expectation + '-session-status',
    'subset[4].status === sessionStatus', "(expectation === '" + expectation + "' || subset[4].status === sessionStatus)",
    expectation + '-session-401']),
  ['callback-response-time', ' || parkAgeMs >= 300000) fail', ') fail', 'callback-response-delay'],
  ['park-start-before-request', "    const started = clock.now()\n    const result = await request({ action: 'park' }, signal)\n",
    "    const result = await request({ action: 'park' }, signal)\n    const started = clock.now()\n", 'park-request-delay'],
  ['session-status', ' && subset[4].status === sessionStatus', '', 'session-200'],
  ['session-order', 'Number.isFinite(row.elapsedMs) && row.elapsedMs >= 0)',
    "Number.isFinite(row.elapsedMs) && row.elapsedMs >= 0).sort((a, b) => Number(a.route === 'session') - Number(b.route === 'session'))", 'session-order'],
  ['session-cookie-sent', ' && subset[4].cookieSent === true', '', 'session-no-cookie'],
  ['control-status', ' || result.status !== 303', '', 'control-200'],
  ['legacy-nodes-warning', "result?.stderr === nodesWarning", "result?.stderr === nodesWarning.slice(0, -1)", 'nodes-stderr-legacy'],
  ['q4-bounded-sleep', 'Math.min(250, until - clock.now())', '250', 'backend-retry'],
  ['q4-retry-sleep', '      await clock.sleep(Math.min(250, until - clock.now()), signal)\n', '', 'backend-retry'],
  ['evidence-write-original-stop', "catch { if (!stopped) throw latchStop(new ProcedureStop(phase, 'phase observations write failed')) }",
    "catch { throw latchStop(new ProcedureStop(phase, 'phase observations write failed')) }", 'stop-evidence-write'],
  ['note-apply-attempt', "    noted('apply-attempt', { artifact: name })\n", ''],
  ['note-admission', "    noted('admission', { artifact: name })\n", ''],
  ['note-admission-coverage', "    noted('admission-coverage', { owner, files: expected })\n", ''],
  ['note-q3-checkpoint', "    noted('q3-checkpoint')\n", ''],
  ['note-q1-q2', "    noted('q1-q2', applied ? { artifact: applied } : {})\n", ''],
  ['note-deployment-checks', "      noted('deployment-checks', { artifact: name })\n", ''],
  ['note-q4', "        noted('q4', { withdrawn, ready: ready.length })\n", ''],
  ['note-q5-q6', '      noted(q)\n', ''],
  ['note-q7', "    noted('q7')\n", ''],
  ['note-q8', "    noted('q8')\n", ''],
  ['note-login', '    noted(action, { status: 200 })\n', ''],
  ['note-park', "    noted('park', { codeIssued: false })\n", ''],
  ['note-resume', '    noted(action, { status: result.status, elapsedMs: result.elapsedMs, parkAgeMs, marginMs: 300000 - Math.max(result.elapsedMs, parkAgeMs), transactionCookieSent: true })\n', ''],
  ['note-probe', "    noted('probe', { expectation, records: records.map(({ attribution, slot, route, status, elapsedMs, cookieSent }) =>\n      ({ attribution, slot, route, status, elapsedMs, cookieSent })) })\n", ''],
  ['note-restored', "    noted('restored', { intervalMs: interval })\n", ''],
  ['note-recovery-pair', "    noted('recovery-pair', { roles: c1p1 })\n", ''],
  ['note-H', "; noted('H')", ''],
  ['note-q9', "        noted('q9')\n", ''],
  ['note-recovery-extracts-p0', "        noted('recovery-extracts', { notAdmitted: unscheduled.notAdmitted })\n      } },", '      } },'],
  ['note-undo-dry-run', "        noted('undo-dry-run')\n", ''],
  ['note-undo-H', "; noted('undo-H')", ''],
  ['note-recovery-extracts-p0b', "          await readStep(checkpointQ3)\n          noted('recovery-extracts', { notAdmitted: unscheduled.notAdmitted })\n", '          await readStep(checkpointQ3)\n'],
  ['note-unauthenticated-overview', "            noted('unauthenticated-overview', { status: 403 })\n", ''],
  ['note-unscheduled', "          noted('unscheduled', { artifact: 'C1_UPGRADE_CONFIGMAP' })\n", ''],
  ['note-RB-skipped', "    if (recovery !== 'rendered') noted('RB-skipped')", '    // removed note'],
  ['note-stop', "    noted('stop', { lastAttempt })\n", '', 'phases-overview'],
].map(([id, from, to, testId, verifyMutant]) => ({ id, file: 'phases.mjs', from, to, testId, verifyMutant }))

phaseCallsites.push(
  { id: 'q4-nullish-endpoints', file: 'phases.mjs',
    from: 'slices.items.map((item) => item.endpoints ?? [])', to: 'slices.items.map((item) => item.endpoints)',
    testIds: ['q4-null-endpoints', 'q4-absent-endpoints', 'q4-mixed-restored', 'q4-mixed-withdrawn', 'q4-withdraw-route-empty-slice'] },
  { id: 'q4-poll-first-mismatch', file: 'phases.mjs',
    from: 'until === undefined || clock.now() >= until) fail(\'Q4 ready backend count\')',
    to: 'ready.length !== (withdrawn ? 0 : 1)) fail(\'Q4 ready backend count\')', testId: 'q4-poll-ready' },
  { id: 'q4-poll-expiry', file: 'phases.mjs',
    from: 'until === undefined || clock.now() >= until) fail(\'Q4 ready backend count\')',
    to: 'until === undefined) fail(\'Q4 ready backend count\')', testId: 'q4-poll-expiry' },
  { id: 'abort-withdraw-backends', file: 'phases.mjs',
    from: "      check = 'q4'\n      await q4(signal, true, until)",
    to: "      check = 'q4'", testId: 'abort-seam-ready-backend' },
  { id: 'scheduled-rollout-budget-handoff', file: 'phases.mjs', from: 'checkRollout(phase, item.id, remainingMs,',
    to: 'checkRollout(phase, item.id, 180_000,', testId: 'abort-seam-g3' },
  { id: 'abort-withdraw-no-curl-status', file: 'phases.mjs',
    from: "      if (clock.now() > until) fail('withdrawal time bound exceeded') // guard: phases-abort-withdraw-bound",
    to: "    if (await curl(phase, overview, signal) !== 503) fail('withdrawal overview expected 503')", testId: 'abort-seam-g3' },
  { id: 'old-context-withdrawn-ui', file: 'phases.mjs', from: "'withdrawn' && verifyUi && await inspectCheck",
    to: "'withdrawn' && await inspectCheck", testId: 'abort-seam-g3' },
  { id: 'rollout-stderr-byte-match', file: 'phases.mjs', from: "[timeout, deadline].includes(result.stderr)",
    to: "[timeout, deadline].some((text) => text.trimEnd() === result.stderr?.trimEnd())", testId: 'abort-seam-truncated-timeout' },
  { id: 'retain-probed-handle', file: 'phases.mjs', from: "    if (expectation !== 'rejected') lastVerifiedHandle = handle",
    to: '', testId: 'abort-seam-broken-login' },
  { id: 'scheduled-phase-rollout-flag', file: 'phases.mjs', from: 'rollout: isDeployment(name), ',
    to: '', testId: 'abort-seam-g3' },
  { id: 'rollout-stop-classification', file: 'phases.mjs', from: "phaseStop(phase, 'read or gate failed')",
    to: "phaseStop(phase, 'Deployment rollout failed')", testId: 'abort-seam-forbidden' },
  { id: 'deferred-producer-q1', file: 'phases.mjs', from: "        await checks.checkQ1('re', stdout, name, priorConsoleRole, deferPair)",
    to: "        if (!deferPair) await checks.checkQ1('re', stdout, name, priorConsoleRole)", testId: 'abort-seam-wrong-producer' },
  { id: 'deferred-console-q1', file: 'checks.mjs', from: "producerOnly ? workloads.slice(1) : workloads",
    to: "workloads", testId: 'phases-abort-defer-pair' },
  { id: 'preserve-withdrawal-stop', file: 'phases.mjs', from: "error instanceof AbortRoutingStop ? error : new ProcedureStop(phase, 'recovery-failed')",
    to: "new ProcedureStop(phase, 'recovery-failed')", testId: 'abort-seam-unverified' },
  { id: 'no-epoch-history', file: 'phases.mjs', from: '    if (epoch) attemptedEpochs.add(epoch)', to: '', testId: 'abort-seam-epoch' },
  { id: 'no-emergency-flag', file: 'phases.mjs', from: "    if (name === 'EMERGENCY_C_MANIFEST') emergencyAttempted = true", to: '', testId: 'abort-seam-retry' },
  { id: 'producer-is-not-console', file: 'phases.mjs', from: "    if (name === 'EMERGENCY_C_MANIFEST') emergencyAttempted = true",
    to: "    if (name === 'EMERGENCY_P_MANIFEST' || name === 'EMERGENCY_C_MANIFEST') emergencyAttempted = true", testId: 'abort-seam-emergency-producer' },
  { id: 'opening-ignores-undo', file: 'phases.mjs', from: 'openingService: afterUndo ?? p0Service,', to: 'openingService: p0Service,', testId: 'abort-seam-opening' },
  { id: 'abort-runtime-identity', file: 'phases.mjs', from: "        await checks.runtimeIdentity('re', roles, signal, undefined, name, priorConsoleRole)", to: '', testId: 'abort-seam-g3' },
  { id: 'abort-health', file: 'phases.mjs', from: "        await checks.health('re', signal)", to: '', testId: 'abort-seam-g3' },
  { id: 'abort-retry-expected-images', file: 'checks.mjs', from: "['EMERGENCY_C_MANIFEST', 'EMERGENCY_C_RETRY'].includes(applied)",
    to: "['EMERGENCY_C_MANIFEST'].includes(applied)", testId: 'abort-seam-retry' },
)

phaseCallsites.push(
  { id: 'withdraw-reuse-forwards', file: 'phases.mjs', from: '? await withdrawal.forwards.use(use, signal)',
    to: '? await replicas(checks, phase, use, signal, allowPrevious)', testId: 'held-withdraw-happy' },
  { id: 'withdraw-close-forwards', file: 'phases.mjs', from: 'try { await forwards?.close() }',
    to: 'try { void forwards }', testIds: ['happy', 'runner-timeout', 'bad-ui', 'apply-abort'].map((id) => 'held-withdraw-' + id) },
  ...[
    ['deployment-uid', 'deployment.uid'], ['resource-version', 'deployment.resourceVersion'], ['revision', 'deployment.revision'],
    ['pod-name', 'pods[1].name'], ['pod-uid', 'pods[1].uid'], ['pod-owner', 'pods[1].owner.name'], ['replicaset', 'replicaSet.name'],
  ].map(([id, field]) => ({
    id: 'withdraw-' + id, file: 'session.mjs', from: '        if (typeof resourceVersion',
    to: `        if (current) current.${field} = inventory.${field}\n        if (typeof resourceVersion`,
    testId: 'held-withdraw-' + id,
  })),
  { id: 'withdraw-slot-pod-uids', file: 'session.mjs', from: '        if (typeof resourceVersion',
    to: '        if (current) current.pods.forEach((pod, slot) => { pod.uid = inventory.pods[slot].uid })\n        if (typeof resourceVersion',
    testId: 'held-withdraw-slots-swapped' },
  ...[
    ['pod-not-running', "pod.status?.phase === 'Running'", 'true'],
    ['pod-unready', "pod.status.conditions.some((condition) => condition?.type === 'Ready' && condition.status === 'True')", 'true'],
    ['pod-deleting', 'pod.metadata.deletionTimestamp === undefined', 'true'],
  ].map(([id, from, to]) => ({
    id: 'withdraw-' + id, file: 'session.mjs', from, to, testId: 'held-withdraw-' + id,
  })),
  { id: 'withdraw-duplicate-port', file: 'session.mjs', from: "    if (replicas[0].port === replicas[1].port) phaseStop(phase, 'session-duplicate-port')",
    to: '', testId: 'held-withdraw-duplicate-port' },
  { id: 'withdraw-verdict-consumption-bound', file: 'phases.mjs',
    from: "      withdrawal.checkBound()\n    }\n    if (expectation",
    to: "    }\n    if (expectation",
    testId: 'held-withdraw-late-ui' },
  { id: 'withdraw-inclusive-bound', file: 'phases.mjs',
    from: "if (clock.now() > until) fail('withdrawal time bound exceeded') // guard: phases-withdraw-bound",
    to: "if (clock.now() >= until) fail('withdrawal time bound exceeded') // guard: phases-withdraw-bound",
    testId: 'held-withdraw-exact-bound' },
  { id: 'withdraw-inventory-timing', file: 'session.mjs',
    from: 'if (withdrawalTiming) withdrawalTiming.preApplyInventoryMs = now() - started',
    to: '', testId: 'held-withdraw-happy' },
  { id: 'withdraw-teardown-timing', file: 'session.mjs',
    from: 'if (withdrawalTiming) withdrawalTiming.forwardTeardownMs = now() - started',
    to: '', testId: 'held-withdraw-happy' },
  { id: 'withdraw-late-return-timing', file: 'phases.mjs', from: "            if (!signal.aborted) mark('runnerReturnMs')",
    to: "            mark('runnerReturnMs')", testId: 'held-withdraw-runner-timeout' },
  { id: 'withdraw-late-progress-timing', file: 'phases.mjs', from: '        if (!withdrawal || !signal.aborted) runnerOffsetsMs[milestone] = ms',
    to: '        runnerOffsetsMs[milestone] = ms', testId: 'held-withdraw-runner-timeout' },
  { id: 'withdraw-fresh-ui-wiring', file: 'phases.mjs',
    from: "expectation === 'withdrawn' && verifyUi && await inspectCheck('withdrawn-ui', { routes }, signal) !== true",
    to: "expectation === 'withdrawn' && verifyUi && !withdrawal && await inspectCheck('withdrawn-ui', { routes }, signal) !== true",
    testId: 'held-withdraw-bad-ui' },
  { id: 'withdraw-child-before', file: 'session.mjs',
    from: '        requireAlive(reason)',
    to: '        if (!holdForApply) requireAlive(reason)', testId: 'held-withdraw-child-before' },
  { id: 'withdraw-child-after', file: 'session.mjs', from: 'if ((holdForApply || completed) && children.some',
    to: 'if (!holdForApply && completed && children.some', testId: 'held-withdraw-child-after' },
  { id: 'withdraw-partial-setup', file: 'session.mjs', from: '    await close()\n    throw error',
    to: '    throw error', testId: 'held-withdraw-partial-setup' },
  { id: 'withdraw-runner-request-milestone', file: 'phases.mjs', from: "          onSent: () => mark('runnerSentMs'),",
    to: '', testId: 'held-withdraw-runner-timeout' },
  { id: 'withdraw-start-clock-before-setup', file: 'phases.mjs', from: '    const start = clock.now()\n    const epoch',
    to: '    const start = clock.now() - (name === "WITHDRAW" ? 20000 : 0)\n    const epoch', testId: 'held-withdraw-happy' },
  { id: 'withdraw-per-probe-forwards', file: 'phases.mjs',
    from: 'await replicas(checks, phase, use, signal, allowPrevious, { now: clock.now, forwardSetupMs })',
    to: 'await use([{ slot: 0, podName: "pod-0", port: 41001 }, { slot: 1, podName: "pod-1", port: 41002 }])',
    testId: 'held-withdraw-happy' },
  { id: 'withdraw-abort-route-no-forwards', file: 'phases.mjs', from: "      check = 'signal'\n      signal.throwIfAborted()",
    to: "      check = 'signal'\n      signal.throwIfAborted()\n      await replicas(checks, phase, () => {}, signal)",
    testId: 'held-withdraw-abort-route' },
)

async function callsites() {
  let failed = false
  const selected = process.argv.slice(3)
  for (const row of phaseCallsites.filter(({ id }) => !selected.length || selected.includes(id))) {
    const code = readFileSync(join(source, row.file), 'utf8')
    const offset = uniqueMutationSite(code, row)
    const caseIds = row.testIds ?? (row.testId ? [row.testId] : [])
    const selectedCases = caseIds.map((caseId) => rows.find(({ id }) => id === caseId))
    for (const test of selectedCases) await runPhasesCase(test)
    const killed = await withMutant(code.replace(row.from, row.to), async (run, actualChecks) => {
      if (row.verifyMutant) await isolated((dir) => row.verifyMutant(run, dir))
      const tests = selectedCases.length
        ? selectedCases.map((row) => row.run)
        : [success, (run, dir) => success(run, dir, 'rendered')]
      const results = []
      for (const [index, test] of tests.entries()) {
        let killed = false
        try { await isolated((dir) => test(run, dir, actualChecks)) }
        catch (error) {
          if (error.code !== 'ERR_ASSERTION') throw error
          killed = true
        }
        if (row.testIds) console.log(`  ${killed ? 'KILLED' : 'SURVIVED'} case=${caseIds[index]}`)
        results.push(killed)
        if (killed && !selectedCases.length) return true
      }
      return results.every(Boolean)
    }, row.file)
    failed ||= !killed
    console.log(`${killed ? 'KILLED' : 'SURVIVED'} rehearse-ok170/${row.file}:${code.slice(0, offset).split('\n').length} callsite=${row.id}`)
  }
  if (failed) process.exitCode = 1
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  if (process.argv[2] === '--mutations') await mutations()
  if (process.argv[2] === '--callsites') await callsites()
}
