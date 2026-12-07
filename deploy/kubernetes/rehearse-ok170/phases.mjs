// runRehearsalPhases(config, prepared, dependencies) consumes prepareRun's pinned
// output. procedure is one createProcedure runner, including its beforeApply
// target/marker check and latchStop. Its evidence directory is separate from
// the private snapshots under the run output. checks and session are the M5c
// factories, and replicas wraps each probe with M5c's replica port forwards.
// gate(phase, argv, signal) runs the reviewed gate or throws.
// read(phase, argv, signal) returns {status, stdout, stderr} from k, including
// the expected denials of auth can-i. inspect(phase, check, input, signal)
// supplies the read-only ingress/dependency attestations (q5/q6: true), Q7
// retained inventory, or safe browser UI verdict (withdrawn-ui: true).
// Q7 returns a nonempty map of stable object identity/owner records including
// producer RBAC, after validating any controller churn and list errors.
// curl(phase, path, signal) returns the verified-TLS unauthenticated status.
// routes are the four reviewed API paths. abort({phase, failure, lastAttempt})
// owns routing; clock.now()/sleep(ms, signal) are monotonic milliseconds.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { setTimeout as sleep } from 'node:timers/promises'
import { dirname, join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { verifySums } from './binding.mjs'
import { createChecks, workloads } from './checks.mjs'
import { isRecord, sha256, writePrivateJson } from './common.mjs'
import { bindingPlan, checkpointPlan, readmissionRequired, recoveryArtifacts } from './expectations.mjs'
import { assertUndoDryRun } from './expectations-server.mjs'
import { scanSecrets } from './packages.mjs'
import { AbortRoutingStop, COMMANDS, derivedCommands, PROCEDURE_MANAGER, ProcedureRefusal, ProcedureStop, phaseStop } from './procedure.mjs'
import { q9Roles } from './q9.mjs'
import { checkSessionOutcome, openReplicaForwards, startSession, withReplicas } from './session.mjs'

const service = 'Service/observed-state-producer'
const manager = 'ok-173-breakglass'
const selector = 'openkubes.io/ok170-fault=unavailable'
const c1p1 = ['C1', 'P1']
// Exact kubectl v1.34.1 output from the gates image.
const nodesWarning = "Warning: resource 'nodes' is not namespace scoped\n\n"
const managedFields = '--show-managed-fields'
const routeKinds = [
  /^\/api\/console\/v0\/overview$/, /^\/api\/console\/v0\/clusters$/,
  /^\/api\/console\/v0\/clusters\/[A-Za-z0-9_-]+$/, /^\/api\/console\/v0\/evidence\/[A-Za-z0-9_-]+$/,
]
const defaultClock = { now: () => performance.now(), sleep: (ms, signal) => sleep(ms, undefined, { signal }) }
const parse = (bytes) => JSON.parse(bytes)
const delta = (name) => name + '.delta.json'
const post = (name) => 'post-apply/' + delta(name)
const deploymentDelta = (name) => 'post-apply/deployment/' + delta(name)
const isServiceChange = (name) => name === 'WITHDRAW' || name === 'WITHDRAW_RESTORE'
const isDeployment = (name) => !isServiceChange(name)
const kubectlOk = (result) => result?.status === 0 && result.stderr === '' && typeof result.stdout === 'string'
const pollMs = 2000
const deploymentRevision = (object) => object.metadata?.annotations?.['deployment.kubernetes.io/revision']
const overview = '/api/console/v0/overview'
const snapshotArgs = (id) => ['get', id, managedFields, '-o', 'json']

export async function checkRollout(phase, id, remainingMs, read, signal) {
  const timeoutSeconds = Math.floor(remainingMs / 1000) - 15
  let result
  try { result = await read(['rollout', 'status', id, '--timeout=' + timeoutSeconds + 's'], signal) }
  catch { /* Keep transport diagnostics out of evidence. */ }
  if (kubectlOk(result)) return
  const name = id.slice('Deployment/'.length)
  const timeout = 'error: timed out waiting for the condition\n'
  const deadline = 'error: deployment "' + name + '" exceeded its progress deadline\n'
  if (result?.status === 1 && [timeout, deadline].includes(result.stderr)) phaseStop(phase, 'Deployment rollout failed') // guard: phases-rollout-outcome
  phaseStop(phase, 'read or gate failed')
}

export function consoleEpoch(object) {
  return object?.spec?.template?.spec?.containers?.find((container) => container.name === 'console')
    ?.env?.find((entry) => entry.name === 'OK_CONSOLE_SESSION_EPOCH')?.value
}

export async function runRehearsalPhases(config, prepared, {
  procedure, gate, read, inspect, routes, abort, curl, acceptedReadWarning = () => {},
  checks: makeChecks = createChecks, session: makeSession = startSession, replicas = withReplicas, openReplicas = openReplicaForwards, clock = defaultClock,
}) {
  const latchStop = procedure?.latchStop
  if (typeof latchStop !== 'function') phaseStop('p0', 'procedure latch required') // guard: phases-latch
  const output = dirname(prepared.packages)
  const evidence = { finish: null, events: [] }
  let stopped = false
  let scratch, sequence = 0, fileNumber = 0, phase = 'p0', session, checks, lastAttempt = null, emergencyAttempted = false, h = false
  let stage, oracle, inputs, pins, plan, recovery, p0Service, afterUndo, initialInventory, unscheduled, baseline, verifiedConsole, lastVerifiedHandle
  const copies = new Map()
  const attemptedEpochs = new Set()
  const fail = (reason) => phaseStop(phase, reason)
  const noted = (check, details = {}) => evidence.events.push({ phase, check, ...details })
  const attempted = (name, epoch) => () => {
    lastAttempt = name
    if (epoch) attemptedEpochs.add(epoch)
    if (name === 'EMERGENCY_C_MANIFEST') emergencyAttempted = true
    noted('apply-attempt', { artifact: name })
  }
  const write = (value) => {
    const path = join(scratch, 'input-' + ++fileNumber + '.json')
    writeFileSync(path, value, { flag: 'wx', mode: 0o600 })
    return path
  }
  // A path is allocated once for a given phase binding. Every subsequent use
  // replays the same copy, even if the source package path changes.
  function artifact(owner, name) {
    const key = owner + '/' + name
    if (!copies.has(key)) {
      const pkg = pins[owner]?.[name]
      const binding = prepared.bindings[owner]?.[name]
      const bytes = stage.get('rehearsal-packages/' + pkg + '/' + name + '.json')
      if (!bytes || !binding || binding.package !== pkg || sha256(bytes) !== binding.sha256) fail('artifact binding mismatch') // guard: phases-artifact
      const object = parse(bytes)
      copies.set(key, { path: write(bytes), bytes, id: object.kind + '/' + object.metadata.name })
    }
    return copies.get(key)
  }
  const input = (name) => write(inputs.get((name.endsWith('pre-h-allowlist') ? 'pre-h' : 'post-h') + '/' + name + '.json'))
  let procedureStep
  const run = async (steps, env, id = phase + '-' + ++sequence) => {
    procedureStep = 'phase-' + id
    try { return await procedure(id, steps, env) }
    finally { procedureStep = undefined }
  }
  const readStep = (check) => run([{ command: 'inspect', check: (_, signal) => check(signal) }])
  async function commandRead(args, signal, reason, command) {
    let result
    try { result = await read(phase, args, signal, command) } catch { /* Keep transport diagnostics out of evidence. */ }
    if (!kubectlOk(result)) fail(reason) // guard: phases-read
    return result.stdout
  }
  async function gateCall(args, signal, reason) {
    try { await gate(phase, args, signal) }
    catch { fail(reason) } // guard: phases-gate
  }
  async function ownership(signal) {
    if (h) await gateCall(['ownership-inventory', '--allowlist', input('post-h-allowlist'), '--forbid-manager', manager], signal, 'post-H ownership inventory failed') // guard: phases-h-inventory
  }
  async function admit(owner, name, file, signal, rejection = false) {
    const item = artifact(owner, name)
    await ownership(signal)
    const snapshot = await commandRead(snapshotArgs(item.id), signal, 'admission snapshot failed')
    const args = ['admission', '--snapshot', write(snapshot), '--artifact', item.path, '--manager', PROCEDURE_MANAGER]
    if (rejection) {
      const expected = parse(oracle.get(file))
      if (!isDeepStrictEqual(expected, { paths: ['.spec.selector'], manager })) fail('invalid PU rejection expectation') // guard: phases-pu-expectation
      args.push('--expect-rejection', 'conflict', '--expect-paths', JSON.stringify(expected.paths), '--expect-conflict-manager', expected.manager)
    } else args.push('--delta', write(oracle.get(owner + '/' + file)))
    await gateCall(args, signal, rejection ? 'WITHDRAW selector conflict proof failed' : 'admission failed')
    noted('admission', { artifact: name })
  }
  function coverage(owner, expected) {
    const actual = [...oracle.keys()].filter((key) => key.startsWith(owner + '/')).map((key) => key.slice(owner.length + 1))
    if (expected.some((key) => !actual.includes(key))) fail('admission file missing') // guard: phases-admission-missing
    if (actual.some((key) => !expected.includes(key))) fail('admission file unlisted') // guard: phases-admission-extra
    noted('admission-coverage', { owner, files: expected })
  }
  function guardCoverage(step) {
    const { phase: owner, admits, applies, readmit } = step
    coverage(owner, [
      ...new Set([...admits, ...applies].map(delta)),
      ...readmit.filter((name) => applies.includes(name)).map(post),
      ...applies.filter(isDeployment).map(deploymentDelta),
      ...(owner === 'p0' ? ['undo/' + delta('HANDOVER_UNDO_ARTIFACT')] : []),
    ])
  }
  async function entry(step, signal) {
    const previous = plan[plan.indexOf(step) - 1]
    const first = step.applies[0]
    for (const name of readmissionRequired(step, recovery)) {
      if (name === first) continue // First scheduled admission occurs immediately before apply.
      const file = previous.applies.includes(name) ? post(name) : delta(name)
      await admit(previous.phase, name, file, signal)
    }
  }
  async function exitAdmissions(step, signal) {
    for (const name of step.admits.filter((name) => !step.applies.includes(name))) await admit(step.phase, name, delta(name), signal)
    for (const name of step.readmit.filter((name) => step.applies.includes(name))) await admit(step.phase, name, post(name), signal)
  }
  const checkpointQ3 = async (signal) => {
    await ownership(signal)
    await checks.checkpointQ3(phase, signal)
    noted('q3-checkpoint')
  }
  async function q1q2(stdout, signal, applied, until) {
    await checks.checkQ1(phase, stdout, applied, verifiedConsole)
    if (applied) await settleRuntimeIdentity(phase, signal, until)
    await checks.runtimeIdentity(phase, undefined, signal, undefined, applied, verifiedConsole) // guard: phases-runtime-identity
    noted('q1-q2', applied ? { artifact: applied } : {})
  }
  async function apply(name, command, variable, after, before) {
    await readStep(async (signal) => {
      await admit(phase, name, delta(name), signal)
      if (before) await before(signal)
    })
    const item = artifact(phase, name)
    const start = clock.now()
    const epoch = item.id === 'Deployment/ok-console' ? consoleEpoch(parse(item.bytes)) : undefined
    const steps = [{ command, onAttempt: attempted(name, epoch), rollout: isDeployment(name), check: isDeployment(name) ? async (_, signal, { remainingMs }) => {
      await checkRollout(phase, item.id, remainingMs, (args, signal) => read(phase, args, signal, command), signal)
    } : after && ((_, signal) => after(signal, start)) }]
    const bound = (COMMANDS[command] ?? derivedCommands[command]).bound
    if (isDeployment(name)) steps.push({ command: 'q1', check: async (stdout, signal) => {
      await q1q2(stdout, signal, name, start + bound * 1000)
      await ownership(signal)
      await checks.intermediateQ3(phase, name, signal)
      await checks.health(phase, signal)
      if (clock.now() - start > bound * 1000) fail('Deployment time bound exceeded') // guard: phases-rollout-bound
      noted('deployment-checks', { artifact: name })
    } })
    await run(steps, { [variable]: item.path })
  }
  const readJson = async (args, signal, reason) => {
    try { return parse(await commandRead(args, signal, reason)) }
    catch { fail(reason) }
  }
  async function settleRuntimeIdentity(checkPhase, signal, until) {
    const remaining = until - clock.now()
    const initiallyExpired = remaining <= 0
    // A late first poll still needs time to read, under the caller's signal.
    const bounded = initiallyExpired ? signal : AbortSignal.any([signal, AbortSignal.timeout(Math.floor(remaining))])
    const expired = () => bounded.aborted || clock.now() >= until
    const unsettled = () => phaseStop(checkPhase, 'runtime-identity rollout not settled')
    const list = async (kind, selector) => {
      const result = await readJson(['get', kind, '-l', selector, '-o', 'json'], bounded, 'runtime-identity rollout read failed')
      if (!Array.isArray(result?.items) || !result.items.every(isRecord)) fail('runtime-identity rollout read failed')
      return result.items
    }
    async function deploymentSettled(id) {
      const deployment = await readJson(['get', id, '-o', 'json'], bounded, 'runtime-identity rollout read failed')
      const replicas = deployment?.spec?.replicas
      const generation = deployment?.metadata?.generation
      if (!Number.isSafeInteger(generation) || !Number.isSafeInteger(replicas) || !deployment.metadata.uid) fail('runtime-identity rollout read failed')
      const status = deployment.status
      if (status?.observedGeneration !== generation || status.unavailableReplicas
        || !['replicas', 'updatedReplicas', 'readyReplicas', 'availableReplicas'].every((key) => status[key] === replicas)) return false
      const labels = deployment.spec.selector?.matchLabels
      // The gate owns selector validation. Avoid issuing an unqualified list.
      if (!isRecord(labels) || Object.keys(labels).length === 0 || deployment.spec.selector.matchExpressions !== undefined) return true
      const selector = Object.entries(labels).map(([key, value]) => key + '=' + value).join(',')
      const sets = await list('replicasets', selector)
      const revision = deploymentRevision(deployment)
      const old = sets.filter((set) => {
        const owners = (set.metadata?.ownerReferences ?? []).filter((owner) => owner?.controller === true)
        return owners.length === 1 && owners[0].kind === 'Deployment' && owners[0].uid === deployment.metadata.uid
          && deploymentRevision(set) !== revision
      })
      if (old.some((set) => set.spec?.replicas !== 0 || set.status?.replicas)) return false
      return !(await list('pods', selector)).some((pod) => pod.metadata?.deletionTimestamp !== undefined)
    }
    try {
      do {
        let settled = true
        for (const [id] of workloads) {
          if (!await deploymentSettled(id)) settled = false
        }
        if (settled && (initiallyExpired ? !bounded.aborted : !expired())) return
        if (expired()) unsettled()
        await clock.sleep(Math.min(pollMs, until - clock.now()), bounded)
      } while (!expired())
      unsettled()
    } catch (error) {
      if (bounded.aborted) unsettled()
      throw error
    }
  }
  function readPrivate(path, reason) {
    try { return parse(readFileSync(path)) } catch { fail(reason) }
  }
  const serviceIdentity = (s) => ({ uid: s?.metadata?.uid, ip: s?.spec?.clusterIP, ports: s?.spec?.ports })
  async function q4(signal, withdrawn = false, until) {
    do {
      const current = await readJson(snapshotArgs(service), signal, 'Q4 Service read failed')
      const wantedSelector = withdrawn ? { 'openkubes.io/ok170-fault': 'unavailable' } : p0Service.spec.selector
      if (!isDeepStrictEqual(serviceIdentity(current), serviceIdentity(p0Service)) || !isDeepStrictEqual(current?.spec?.selector, wantedSelector)) fail('Q4 Service identity or selector changed') // guard: phases-q4-service
      const slices = await readJson(['get', 'endpointslices', '-l', 'kubernetes.io/service-name=observed-state-producer', '-o', 'json'], signal, 'Q4 EndpointSlice read failed')
      if (!Array.isArray(slices?.items)) fail('Q4 EndpointSlice shape') // guard: phases-q4-slices
      if (!slices.items.every(isRecord)) fail('Q4 EndpointSlice shape') // guard: phases-q4-slice-items
      const endpoints = slices.items.map((item) => item.endpoints ?? [])
      if (!endpoints.every(Array.isArray)) fail('Q4 EndpointSlice shape') // guard: phases-q4-endpoint-arrays
      if (!endpoints.every((list) => list.every((ep) => typeof ep?.conditions?.ready === 'boolean'))) fail('Q4 EndpointSlice shape') // guard: phases-q4-endpoint-readiness
      const ready = endpoints.flat().filter((ep) => ep.conditions.ready)
      const pods = await commandRead(['get', 'pods', '-l', selector, '-o', 'name'], signal, 'Q4 Pod lookup failed')
      if (pods.trim() !== '') fail('Q4 withdrawal selector matches Pods') // guard: phases-q4-pods
      if (ready.length === (withdrawn ? 0 : 1)) {
        if (ready.some((endpoint) => endpoint.targetRef?.kind !== 'Pod' || endpoint.targetRef.namespace !== checks.namespace || !endpoint.targetRef.uid)) fail('Q4 ready backend identity') // guard: phases-q4-backend-identity
        noted('q4', { withdrawn, ready: ready.length })
        return
      }
      if (until === undefined || clock.now() >= until) fail('Q4 ready backend count') // guard: phases-q4-backends
      await clock.sleep(Math.min(250, until - clock.now()), signal)
    } while (!signal.aborted)
    fail('Q4 read timed out')
  }
  async function inspectCheck(id, data, signal) {
    try { return await inspect(phase, id, data, signal) }
    catch { fail(id + ' inspection failed') } // guard: phases-inspection
  }
  async function q5q6(signal) {
    for (const q of ['q5', 'q6']) {
      if (await inspectCheck(q, undefined, signal) !== true) fail(q + ' did not pass') // guard: phases-q5-q6
      noted(q)
    }
  }
  async function q7(signal) {
    const current = await inspectCheck('q7', undefined, signal)
    if (!isRecord(current) || !Object.keys(current).length) fail('Q7 inventory shape') // guard: phases-q7-shape
    if (initialInventory && !isDeepStrictEqual(initialInventory, current)) fail('Q7 retained inventory changed') // guard: phases-q7-changed
    initialInventory ??= structuredClone(current)
    noted('q7')
  }
  async function q8(signal) {
    for (const name of ['ok-console', 'observed-state-producer']) {
      const subject = '--as=system:serviceaccount:openkubes-console:' + name
      for (const [verb, resource] of [['get', 'secrets'], ['get', 'pods'], ['create', 'deployments.apps'], ['patch', 'deployments.apps'], ['delete', 'pods'], ['get', 'nodes'], ['list', 'nodes']]) {
        const allow = name === 'observed-state-producer' && resource === 'nodes'
        let result
        try { result = await read(phase, ['auth', 'can-i', verb, resource, subject], signal) } catch { /* Refuse transport failures. */ }
        const accepted = resource === 'nodes' && result?.stderr === nodesWarning
        const clean = result?.stderr === '' || accepted
        if (result?.status !== (allow ? 0 : 1) || !clean || typeof result.stdout !== 'string' || result.stdout.trim() !== (allow ? 'yes' : 'no')) fail('Q8 permission differs') // guard: phases-q8
        if (accepted) acceptedReadWarning({ phase, read: ['auth', 'can-i', verb, resource, subject], sha256: sha256(result.stderr) })
      }
    }
    noted('q8')
  }
  async function request(message, signal, timing) {
    const response = checkSessionOutcome(phase, message.action, await session.request(phase, message, { signal, ...timing }))
    const responseFields = ['ok', 'outcome', 'handle', 'elapsedMs', 'status', 'cookieSent', 'parked', 'codeIssued', 'control', 'transactionCookieSent', 'newSession', 'protectedStatus', 'records']
    if (Object.keys(response).some((key) => !responseFields.includes(key))) fail('session evidence shape') // guard: phases-response-shape
    try { scanSecrets(Buffer.from(JSON.stringify(response)), config, { sessionEvidence: true }) }
    catch { fail('session evidence rejected') } // guard: phases-session-evidence
    return response
  }
  async function login(signal, action = 'login') {
    const result = await request({ action }, signal)
    if (typeof result.handle !== 'string' || !result.handle || result.status !== 200 || result.cookieSent !== true) fail('session login proof missing') // guard: phases-login
    noted(action, { status: 200 })
    return result.handle
  }
  async function park(signal) {
    const started = clock.now()
    const result = await request({ action: 'park' }, signal)
    if (typeof result.handle !== 'string' || !result.handle || result.parked !== true || result.codeIssued !== false) fail('session park proof missing') // guard: phases-park
    noted('park', { codeIssued: false })
    return { handle: result.handle, started }
  }
  async function resume(flow, signal, control = false) {
    const action = control ? 'resume-control' : 'resume'
    if (clock.now() - flow.started >= 300000) fail('session-PARK_EXPIRED') // guard: phases-callback-start
    const result = await request({ action, handle: flow.handle }, signal)
    const parkAgeMs = clock.now() - flow.started
    if (!Number.isFinite(result.elapsedMs) || result.elapsedMs < 0 || result.elapsedMs >= 300000 || parkAgeMs >= 300000) fail('session-PARK_EXPIRED') // guard: phases-callback-elapsed
    if (control && (result.control !== true || result.status !== 303 || result.transactionCookieSent !== true)) fail('session control proof missing') // guard: phases-control
    noted(action, { status: result.status, elapsedMs: result.elapsedMs, parkAgeMs, marginMs: 300000 - Math.max(result.elapsedMs, parkAgeMs), transactionCookieSent: true })
  }
  async function probe(handle, expectation, signal, allowPrevious, verifyUi = true, withdrawal) {
    const forwardSetupMs = withdrawal?.timing.forwardSetupMs ?? []
    const runnerOffsetsMs = {}
    noted('probe-timing', { procedureStep, expectation, forwardSetupMs, runnerOffsetsMs })
    const use = (ports) => request({
      action: 'probe', handle, expectation, routes, replicas: ports, verifyUi, ...(withdrawal && { freshIngress: true }),
    }, signal, {
      onSent: withdrawal?.onSent,
      onReturn: withdrawal?.onReturn,
      onProgress: (milestone, ms) => {
        if (!withdrawal || !signal.aborted) runnerOffsetsMs[milestone] = ms
      },
    })
    const result = withdrawal
      ? await withdrawal.forwards.use(use, signal)
      : await replicas(checks, phase, use, signal, allowPrevious, { now: clock.now, forwardSetupMs })
    if (withdrawal) signal.throwIfAborted()
    const wanted = expectation === 'valid' ? 200 : expectation === 'withdrawn' ? 503 : 403
    const sessionStatus = expectation === 'rejected' ? 401 : 200
    const records = result?.records
    const channels = [['ingress-tls', null], ['port-forward-http', 0], ['port-forward-http', 1]]
    if (!Array.isArray(records) || records.length !== 15 || !channels.every(([attribution, slot]) => {
      const subset = records.filter((row) => row?.attribution === attribution && row.slot === slot && Number.isFinite(row.elapsedMs) && row.elapsedMs >= 0)
      return subset.length === 5 && subset.slice(0, 4).every((row) => row.route === 'protected' && row.status === wanted && row.cookieSent === true)
        && subset[4].route === 'session' && subset[4].status === sessionStatus && subset[4].cookieSent === true
    })) fail('session four-view replica proof missing') // guard: phases-four-views
    if (expectation === 'withdrawn' && verifyUi && await inspectCheck('withdrawn-ui', { routes }, signal) !== true) fail('withdrawn UI proof failed') // guard: phases-safe-ui
    if (withdrawal) {
      signal.throwIfAborted()
      withdrawal.checkBound()
    }
    if (expectation !== 'rejected') lastVerifiedHandle = handle
    noted('probe', { expectation, records: records.map(({ attribution, slot, route, status, elapsedMs, cookieSent }) =>
      ({ attribution, slot, route, status, elapsedMs, cookieSent })) })
  }
  async function fresh(signal, expectation, allowPrevious) {
    const handle = await login(signal, 'fresh-login')
    await probe(handle, expectation, signal, allowPrevious)
    return handle
  }
  async function withdrawalProducer(signal, until) {
    while (true) {
      signal.throwIfAborted()
      const producer = await readJson(snapshotArgs('Deployment/observed-state-producer'), signal, 'withdrawal producer read failed')
      if (Number.isSafeInteger(producer?.metadata?.generation) && producer.status?.observedGeneration === producer.metadata.generation
        && producer.status.readyReplicas === 1 && Number.isSafeInteger(producer.spec?.replicas)
        && producer.status.updatedReplicas === producer.spec.replicas) return
      if (clock.now() >= until) fail('withdrawal producer not Ready') // guard: phases-withdraw-producer
      await clock.sleep(Math.min(pollMs, until - clock.now()), signal)
    }
  }
  async function withdraw(handle) {
    const allowPrevious = handle === undefined
    let forwards
    const timing = { forwardSetupMs: [], parentOffsetsMs: {} }
    try {
      await apply('WITHDRAW', 'withdraw', 'WITHDRAW', async (signal, start) => {
        const until = start + COMMANDS.withdraw.bound * 1000
        const mark = (name) => { timing.parentOffsetsMs[name] = clock.now() - start }
        timing.procedureStep = procedureStep
        // The procedure invokes the check after apply and its mandatory readback.
        mark('applyEndMs')
        await q4(signal, true, until)
        mark('q4DoneMs')
        await withdrawalProducer(signal, until)
        mark('producerDoneMs')
        const probeHandle = handle ?? await login(signal, 'fresh-login')
        await forwards.reverify(signal)
        mark('replicasVerifiedMs')
        signal.throwIfAborted()
        await probe(probeHandle, 'withdrawn', signal, allowPrevious, true, {
          forwards, timing,
          onSent: () => mark('runnerSentMs'),
          onReturn: () => {
            if (!signal.aborted) mark('runnerReturnMs')
          },
          checkBound: () => {
            if (clock.now() > until) fail('withdrawal time bound exceeded') // guard: phases-withdraw-bound
          },
        })
      }, async (signal) => {
        timing.procedureStep = procedureStep
        forwards = await openReplicas(checks, phase, signal, allowPrevious, {
          now: clock.now, forwardSetupMs: timing.forwardSetupMs, withdrawalTiming: timing,
        })
      })
    } finally {
      try { await forwards?.close() }
      finally { noted('withdraw', timing) }
    }
  }
  async function withdrawRoute(signal, start, reportFailure) {
    const until = start + COMMANDS.withdraw.bound * 1000
    let check = 'signal'
    const report = (error) => reportFailure(signal.aborted && clock.now() < until ? 'signal' : check, error)
    const aborted = () => report(signal.reason)
    signal.addEventListener('abort', aborted, { once: true })
    try {
      signal.throwIfAborted()
      check = 'ownership'
      await ownership(signal) // guard: phases-abort-withdraw-inventory
      check = 'bound'
      if (clock.now() >= until) fail('withdrawal time bound exceeded')
      check = 'q4'
      await q4(signal, true, until)
      check = 'producer'
      await withdrawalProducer(signal, until)
      check = 'bound'
      if (clock.now() > until) fail('withdrawal time bound exceeded') // guard: phases-abort-withdraw-bound
      check = 'signal'
      signal.throwIfAborted()
    } catch (error) {
      if (!signal.aborted || check === 'signal') report(error)
      throw error
    } finally { signal.removeEventListener('abort', aborted) }
  }
  async function restore(handle, signal, start) {
    const until = start + COMMANDS.restore.bound * 1000
    await q4(signal, false, until)
    await probe(handle, 'valid', signal)
    const first = clock.now()
    let interval = 0
    while (interval < 5000) {
      await clock.sleep(5000 - interval, signal)
      const measured = clock.now() - first
      if (!Number.isFinite(measured) || measured <= interval) fail('restore probes less than 5 s apart') // guard: phases-restore-spacing
      interval = measured
    }
    await probe(handle, 'valid', signal)
    if (clock.now() > until) fail('restore time bound exceeded') // guard: phases-restore-bound
    noted('restored', { intervalMs: interval })
  }
  async function validBefore(expectation, parkNow = false) {
    let handle
    await readStep(async (signal) => {
      handle = await fresh(signal, expectation)
      if (parkNow) await park(signal)
    })
    return handle
  }
  async function verifyRecoveryPair(signal, applied) {
    await checks.runtimeIdentity(phase, c1p1, signal, undefined, applied) // guard: phases-recovery-pair
    noted('recovery-pair', { roles: c1p1 })
  }
  async function recoverService(handle, flow, applied) {
    let freshHandle
    await readStep(async (signal) => {
      await resume(flow, signal)
      await q4(signal, true)
      await q5q6(signal)
      freshHandle = await fresh(signal, 'withdrawn')
      await probe(handle, 'rejected', signal)
    })
    await readStep((signal) => verifyRecoveryPair(signal, applied))
    await apply('WITHDRAW_RESTORE', 'restore', 'WITHDRAW_RESTORE', (signal, start) => restore(freshHandle, signal, start))
  }
  async function handover(id, baseline) {
    phase = id
    const snapshot = join(scratch, id + '-snapshot')
    const env = {
      PRE_H_ALLOWLIST: input('pre-h-allowlist'), PRE_H_SNAPSHOT: snapshot,
      RELEASE_SELECTED: input('release-selected'), HANDOVER_ARTIFACT: artifact('ph', 'HANDOVER_ARTIFACT').path,
      POST_H_ALLOWLIST: input('post-h-allowlist'),
    }
    await run([
      { command: 'pre-h-inventory' },
      { command: 'pre-h-snapshot', check: () => {
        const current = readPrivate(snapshot, 'pre-H Service snapshot invalid')
        if (!isDeepStrictEqual(current, baseline)) fail('pre-H Service snapshot changed') // guard: phases-h-snapshot
      } },
      { command: 'release-dry-run' },
      { command: 'release', onAttempt: attempted('HANDOVER_ARTIFACT'), check: () => { h = true; noted('H') } },
      { command: 'post-h-inventory' },
    ], env, id)
  }
  // Bound to the same private artifacts, checks, and session as the phase.
  function abortHelpers() {
    return {
      openingService: afterUndo ?? p0Service, emergencyAttempted, attemptedEpochs, write, input,
      artifact, q4, q5q6, fresh, withdrawRoute, restore, probe, park, resume, oldHandle: lastVerifiedHandle,
      rollout: (id, command, signal, remainingMs) => checkRollout(phase, id, remainingMs,
        (args, signal) => read(phase, args, signal, command), signal),
      emergencyChecks: async (stdout, name, priorConsoleRole, signal, deferPair, until) => {
        await checks.checkQ1('re', stdout, name, priorConsoleRole, deferPair)
        if (deferPair) return // guard: phases-abort-defer-pair
        await settleRuntimeIdentity('re', signal, until)
        const roles = name === 'EMERGENCY_P_MANIFEST' ? undefined : c1p1
        await checks.runtimeIdentity('re', roles, signal, undefined, name, priorConsoleRole)
        await checks.health('re', signal)
      },
      retryArtifact: () => {
        const bytes = stage.get('rehearsal-packages/post-upgrade/EMERGENCY_C_RETRY.json')
        // The retry is deliberately outside the happy-path plan. stage has already
        // passed the final package checksum pin and bootstrap/final parity checks.
        return { bytes, path: write(bytes), id: 'Deployment/ok-console' }
      },
      release: () => parse(stage.get('packages/g0-post-h/manifest.json')).release,
      recoveryAllowlist: () => write(inputs.get('post-upgrade/allowlist.json')),
      now: clock.now,
    }
  }
  function load() {
    const files = (path) => {
      try { return verifySums(path, 'phases') } catch { fail('prepared checksum verification failed') }
    }
    stage = files(prepared.packages)
    oracle = files(join(prepared.expectations, 'expectations'))
    inputs = files(join(prepared.expectations, 'inputs'))
    if (sha256(stage.get('SHA256SUMS')) !== prepared.packageStageSha256 || sha256(oracle.get('SHA256SUMS')) !== prepared.expectationsSha256 || sha256(inputs.get('SHA256SUMS')) !== prepared.inputsSha256) fail('prepared checksum pin mismatch') // guard: phases-pins
    recovery = parse(stage.get('packages/g0-post-h/manifest.json')).recovery?.status
    plan = checkpointPlan(recovery)
    pins = bindingPlan(recovery)
    unscheduled = parse(oracle.get('unscheduled.json'))
    if (!Array.isArray(unscheduled?.artifacts) || !unscheduled.artifacts.includes('C1_UPGRADE_CONFIGMAP') || !isDeepStrictEqual(unscheduled.notAdmitted, recovery === 'rendered' ? [] : recoveryArtifacts)) fail('unscheduled record invalid') // guard: phases-unscheduled
    if (!Array.isArray(routes) || routes.length !== 4 || !routeKinds.every((kind) => routes.some((route) => typeof route === 'string' && kind.test(route)))) fail('four reviewed routes required') // guard: phases-routes
  }

  try {
    load()
    scratch = mkdtempSync(join(output, 'ok170-phases-'))
    checks = makeChecks(config, prepared, { latchStop, artifactBytes: (owner, name) => artifact(owner, name).bytes }) // guard: phases-checks-latch
    const p0 = plan[0]
    guardCoverage(p0)
    const g0 = join(scratch, 'g0-snapshot'), undone = join(scratch, 'undo-dry-run')
    await run([
      { command: 'g0-service-snapshot', check: () => {
        p0Service = readPrivate(g0, 'G0 Service snapshot invalid')
        if (!p0Service?.metadata?.uid || !p0Service?.spec?.clusterIP || !Array.isArray(p0Service.spec.ports) || !isRecord(p0Service.spec.selector)) fail('G0 Service snapshot shape') // guard: phases-g0-service
      } },
      { command: 'q1', check: async (stdout, signal) => {
        await q1q2(stdout, signal)
        await checkpointQ3(signal)
        await q4(signal)
        await q5q6(signal)
        await q7(signal)
        await q8(signal)
        const q9Bytes = readFileSync(join(output, 'q9.json'))
        if (sha256(q9Bytes) !== prepared.q9Sha256) fail('Q9 evidence pin mismatch') // guard: phases-q9-pin
        const proof = parse(q9Bytes)
        if (q9Roles.some((role) => !proof?.roles?.[role])) fail('Q9 evidence incomplete') // guard: phases-q9
        noted('q9')
        await exitAdmissions(p0, signal)
        noted('recovery-extracts', { notAdmitted: unscheduled.notAdmitted })
      } },
      { command: 'g0-undo-dry-run', check: (_, _signal, result) => {
        if (result.stderrNonEmpty) fail('G0 undo dry-run warning') // guard: phases-undo-warning
        try { assertUndoDryRun(p0Service, readPrivate(undone, 'G0 undo dry-run invalid')) }
        catch { fail('G0 undo dry-run differs') } // guard: phases-undo-delta
        noted('undo-dry-run')
      } },
    ], { G0_SERVICE_SNAPSHOT: g0, UNDO_DRY_RUN: undone, HANDOVER_UNDO_ARTIFACT: artifact('p0', 'HANDOVER_UNDO_ARTIFACT').path })
    await handover('ph1', p0Service)
    phase = 'pu'
    coverage('pu', ['WITHDRAW.rejection.json'])
    await run([
      { command: 'undo-snapshot' },
      { command: 'adopt-dry-run' },
      { command: 'adopt', onAttempt: attempted('HANDOVER_UNDO_ARTIFACT'), check: () => { h = false; noted('undo-H') } },
      { command: 'restored-inventory', check: async (_, signal) => {
        await admit('pu', 'WITHDRAW', 'pu/WITHDRAW.rejection.json', signal, true)
        afterUndo = await readJson(snapshotArgs(service), signal, 'post-PU Service snapshot failed')
      } },
    ], {
      UNDO_SNAPSHOT: join(scratch, 'pu-snapshot'), UNDO_SELECTED: input('undo-selected'),
      HANDOVER_UNDO_ARTIFACT: artifact('pu', 'HANDOVER_UNDO_ARTIFACT').path, PRE_H_ALLOWLIST: input('pre-h-allowlist'),
    }, 'pu')
    await handover('ph2', afterUndo)

    for (const step of plan.slice(1)) {
      phase = step.phase
      guardCoverage(step)
      const enter = () => readStep((signal) => entry(step, signal))
      switch (phase) {
        case 'p0b':
          await readStep(checkpointQ3)
          noted('recovery-extracts', { notAdmitted: unscheduled.notAdmitted })
          break
        case 'g1':
          await enter()
          await readStep(async (signal) => {
            session = await makeSession(config, phase, { latchStop, signal }) // guard: phases-session-latch
            baseline = await login(signal)
            await probe(baseline, 'valid', signal)
          })
          await apply('P1_MANIFEST', 'initial-producer', 'P1_MANIFEST')
          await apply('C1_UPGRADE', 'initial-console', 'C1_UPGRADE')
          await readStep(async (signal) => {
            await probe(baseline, 'valid', signal)
            await checkpointQ3(signal)
            await q8(signal)
            let status
            try { status = await curl(phase, overview, signal) } catch { /* Treat transport errors as a denial proof failure. */ }
            if (status !== 403) fail('unauthenticated overview expected 403') // guard: phases-overview
            noted('unauthenticated-overview', { status: 403 })
          })
          noted('unscheduled', { artifact: 'C1_UPGRADE_CONFIGMAP' })
          break
        case 'g2r':
          await enter()
          await apply('SAME_EPOCH_CONTROL', 'same-epoch-control', 'SAME_EPOCH_CONTROL')
          await readStep((signal) => probe(baseline, 'valid', signal))
          await apply('SAME_EPOCH_RESTORE', 'same-epoch-restore', 'SAME_EPOCH_RESTORE')
          await readStep((signal) => probe(baseline, 'valid', signal))
          break
        case 'g3-withdraw': {
          const handle = await validBefore('valid', true)
          await enter()
          await withdraw(handle)
          break
        }
        case 'g3-rollback':
        case 'g3-forward': {
          const rollback = phase === 'g3-rollback'
          if (rollback) await readStep(async (signal) => resume(await park(signal), signal, true))
          let flow
          const handle = await validBefore('withdrawn')
          await enter()
          await apply(rollback ? 'P0_MANIFEST' : 'P1_MANIFEST', rollback ? 'rollback-producer' : 'forward-producer', rollback ? 'P0_MANIFEST' : 'P1_MANIFEST', undefined, async (signal) => { flow = await park(signal) })
          await apply(rollback ? 'C0_ROLLBACK' : 'C1_FORWARD', rollback ? 'rollback-console' : 'forward-console', rollback ? 'C0_ROLLBACK' : 'C1_FORWARD')
          await readStep(async (signal) => {
            await resume(flow, signal)
            await checkpointQ3(signal)
            if (!rollback) verifiedConsole = c1p1[0]
            await probe(handle, 'rejected', signal)
            await fresh(signal, 'withdrawn')
          })
          break
        }
        case 'g3-restore': {
          const handle = await validBefore('withdrawn', true)
          await enter()
          await apply('WITHDRAW_RESTORE', 'restore', 'WITHDRAW_RESTORE', (signal, start) => restore(handle, signal, start))
          break
        }
        case 're': {
          let flow
          const handle = await validBefore('valid')
          await enter()
          await withdraw(handle)
          await apply('EMERGENCY_P_MANIFEST', 'emergency-producer', 'EMERGENCY_P_MANIFEST', undefined, async (signal) => { flow = await park(signal) })
          await apply('EMERGENCY_C_MANIFEST', 'emergency-console', 'EMERGENCY_C_MANIFEST')
          await recoverService(handle, flow, 'EMERGENCY_C_MANIFEST')
          break
        }
        case 'rb': {
          let flow
          const handle = await validBefore('valid')
          await enter()
          await withdraw(handle)
          await apply(recoveryArtifacts[0], 'recovery-bootstrap', 'ARTIFACT', undefined, async (signal) => { flow = await park(signal) })
          await apply(recoveryArtifacts[1], 'recovery-post', 'ARTIFACT')
          await recoverService(handle, flow, recoveryArtifacts[1])
          break
        }
      }
      await readStep((signal) => exitAdmissions(step, signal))
    }
    if (recovery !== 'rendered') noted('RB-skipped') // guard: phases-rb-skipped
    await readStep(q7)
    await readStep((signal) => session.close(phase, { signal }))
    session = undefined
    evidence.finish = recovery === 'rendered' ? 'REHEARSAL PASS' : 'REHEARSAL INCOMPLETE: RB' // guard: phases-rb-result
    return { result: evidence.finish }
  } catch (error) {
    stopped = true
    const safe = error instanceof ProcedureStop || error instanceof ProcedureRefusal ? error : new ProcedureStop(phase, 'phase operation failed') // guard: phases-safe-stop
    // Procedure pre-apply refusals carry no exit code. Its latch remains the
    // authority for classification when a phase check fails outside the shell.
    let failure = latchStop(safe)
    try { await abort({ phase, failure, lastAttempt, helpers: abortHelpers() }) } // guard: phases-abort
    catch (error) { failure = latchStop(error instanceof AbortRoutingStop ? error : new ProcedureStop(phase, 'recovery-failed')) } // guard: phases-recovery-failure
    finally {
      try { await session?.close(phase) } catch { /* Preserve the first STOP or recovery failure. */ }
    }
    noted('stop', { lastAttempt })
    throw failure
  } finally {
    try { writePrivateJson(join(output, 'phase-observations.json'), evidence) }
    catch { if (!stopped) throw latchStop(new ProcedureStop(phase, 'phase observations write failed')) } // guard: phases-evidence-write
    finally { if (scratch) rmSync(scratch, { recursive: true, force: true }) }
  }
}
