// The phase abort hook lends its bound checks and session to this driver. That
// keeps Recovery E on the same Q1–Q6, login, probe, and timing assertions as
// the scheduled recovery, and lets it reject pre-emergency contexts.
import { execFile } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { lstatSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { isIP } from 'node:net'
import { dirname, join, resolve } from 'node:path'
import { isDeepStrictEqual as equal, promisify } from 'node:util'
import { prepareRun } from './binding.mjs'
import { isRecord, prettyJson, refuseSymlinkAncestors, regularTree, sha256, stop, writePrivateJson } from './common.mjs'
import { readJson } from './config.mjs'
import { gateDelta } from './expectations.mjs'
import { serverExpectations } from './expectations-server.mjs'
import { buildPackages, scanSecrets, writeSums } from './packages.mjs'
import { consoleEpoch, runRehearsalPhases } from './phases.mjs'
import { COMMANDS, createProcedure, derivedCommands, loadWrapper, PROCEDURE_MANAGER, ProcedureStop, WRAPPER_SHA256 } from './procedure.mjs'
import { q9 } from './q9.mjs'
import { seed } from './seed.mjs'
import { startSession } from './session.mjs'
import { checkTarget, deleteCreatedObjects, targetEnvironment } from './target.mjs'

const execute = promisify(execFile)
const host = 'console.ok-shared.internal'
const service = 'Service/observed-state-producer'
const consoleDeployment = 'Deployment/ok-console'
const breakglass = 'ok-173-breakglass'
const snapshot = (id) => ['get', id, '--show-managed-fields', '-o', 'json']
const serviceAttempts = new Set(['HANDOVER_ARTIFACT', 'HANDOVER_UNDO_ARTIFACT'])

// This allowlist covers image identity, Deployment convergence, a failed
// login proof, and health failures. Other STOPs (including drift, ownership,
// TLS admission failures, and invalid contexts being accepted) withdraw only.
const imageProfileStops = new Set([
  'Q1 image mismatch', 'Q1 generation not observed', 'Q1 replicas not converged',
  'runtime-identity release mismatch', 'gate runtime-identity failed',
  'Deployment rollout failed', 'Deployment time bound exceeded', 'session login proof missing',
  'health live expected 204', 'health ready expected 204',
  'command failed initial-producer', 'command failed initial-console',
  'command failed rollback-producer', 'command failed rollback-console',
  'command failed forward-producer', 'command failed forward-console',
  'command failed emergency-producer', 'command failed emergency-console',
  'command failed recovery-bootstrap', 'command failed recovery-post',
])

function serviceState(opening, live) {
  const mainApply = (entry, manager) => entry.manager === manager && entry.operation === 'Apply' && !entry.subresource
  const valid = (obj) => typeof obj?.metadata?.uid === 'string' && obj.metadata.uid.length > 0
    && (obj.metadata.generation === undefined || (Number.isSafeInteger(obj.metadata.generation) && obj.metadata.generation > 0))
    && Array.isArray(obj.metadata.managedFields) && isRecord(obj.spec)
    && obj.metadata.managedFields.every((entry) => isRecord(entry?.fieldsV1))
  const approvedOpening = () => [breakglass, PROCEDURE_MANAGER].every((manager) =>
    opening.metadata.managedFields.filter((entry) => mainApply(entry, manager)).length === 1)
  if (!valid(opening) || !valid(live) || !approvedOpening()) return 'uncertain' // guard: run-service-shape
  if (live.metadata.uid !== opening.metadata.uid) return 'uncertain' // guard: run-service-uid
  if (live.metadata.generation !== opening.metadata.generation) return 'uncertain' // guard: run-service-generation
  if (gateDelta(opening, live).length) return 'uncertain' // guard: run-service-values
  const ownership = (obj) => obj.metadata.managedFields.map(({ time, ...entry }) => entry)
  const before = ownership(opening), after = ownership(live)
  const isBreakglass = (entry) => mainApply(entry, breakglass)
  const same = (a, b) => a.length === b.length && a.every((entry) => b.filter((candidate) => equal(candidate, entry)).length === 1)
  if (same(before, after)) return 'intact'
  if (same(before.filter((entry) => !isBreakglass(entry)), after)) return 'released'
  return 'uncertain'
}

function closing(ownership = 'unknown', route = 'unknown', pair = null, profile = null) {
  return { ownership, route, pair, profile, epochRow: ownership === 'pre-h' ? 'baseline' : null, requiresReviewedOverlay: true, requiresEmptyDelta: true }
}

// Project the approved changes onto the live snapshot to derive an independent
// expectation for the server dry-run. The pinned artifact supplies every value.
function desiredState(current, artifact) {
  const desired = structuredClone(current)
  if (artifact.kind === 'Service') {
    desired.spec.selector = artifact.spec.selector
  } else {
    const pod = (obj) => obj.spec.template.spec
    const [wanted] = pod(artifact).containers
    const container = pod(desired).containers.find(({ name }) => name === wanted.name)
    container.image = wanted.image
    if (artifact.metadata.name === 'ok-console') {
      container.env = wanted.env
      const labels = desired.spec.template.metadata
      const key = 'openkubes.io/ok170-rollout-control'
      if (labels.annotations && !Object.hasOwn(artifact.spec.template.metadata.annotations ?? {}, key)) {
        delete labels.annotations[key]
        if (!Object.keys(labels.annotations).length) delete labels.annotations
      }
    }
  }
  return desired
}

async function admitCurrent(item, read, gate, helpers, signal) {
  const live = await read(snapshot(item.id), signal)
  const artifact = JSON.parse(item.bytes)
  const expected = gateDelta(live, desiredState(live, artifact))
  await gate(['admission', '--snapshot', helpers.write(JSON.stringify(live)), '--artifact', item.path,
    '--manager', PROCEDURE_MANAGER, '--delta', helpers.write(JSON.stringify(expected))], signal)
  return live
}

export async function routeAbort({ phase, failure, lastAttempt, helpers }, { procedure, read, gate, q1, record }) {
  const run = (id, steps, env) => procedure('abort-' + id, steps, env, { kind: 'abort' })
  const attempt = (artifact) => () => { record.lastAttempt = artifact }
  record.lastAttempt = lastAttempt
  const readObject = (args, signal) => read(phase, args, signal)
  const callGate = (args, signal) => gate(phase, args, signal)
  const afterDeploy = procedure.changeAttempted() && lastAttempt !== null && !serviceAttempts.has(lastAttempt)
  if (!afterDeploy) {
    record.abortPath = 'abort-state-uncertain'
    record.closingState = closing()
    const signal = AbortSignal.timeout(30_000)
    const current = await readObject(snapshot(service), signal).catch(() => null)
    const state = serviceState(helpers.openingService, current)
    if (state === 'intact') {
      record.abortPath = 'pre-h-intact'
      record.closingState = closing('pre-h', 'original', ['C0', 'P0'], 'oidc')
      return
    }
    if (state !== 'released') return
    try {
      await procedure.rebaseline('abort before 1.2')
      const checkSnapshot = () => {
        if (serviceState(helpers.openingService, readJson(undoSnapshot)) !== 'released') stop('abort', 'abort-state-uncertain') // guard: run-undo-fresh
      }
      const undoSnapshot = join(dirname(helpers.artifact('pu', 'HANDOVER_UNDO_ARTIFACT').path), 'abort-undo-snapshot.json')
      await run('undo', [
        { command: 'undo-snapshot', check: checkSnapshot },
        { command: 'adopt-dry-run' },
        { command: 'adopt', onAttempt: attempt('HANDOVER_UNDO_ARTIFACT') },
        { command: 'restored-inventory', check: async (_, signal) => {
          if (serviceState(helpers.openingService, await readObject(snapshot(service), signal)) !== 'intact') stop('abort', 'abort-state-uncertain') // guard: run-undo-verified
        } },
      ], { UNDO_SNAPSHOT: undoSnapshot, UNDO_SELECTED: helpers.input('undo-selected'),
        HANDOVER_UNDO_ARTIFACT: helpers.artifact('pu', 'HANDOVER_UNDO_ARTIFACT').path,
        PRE_H_ALLOWLIST: helpers.input('pre-h-allowlist') })
      record.abortPath = 'undo-h'
      record.closingState = closing('pre-h', 'original', ['C0', 'P0'], 'oidc')
    } catch { /* Retain the uncertain classification if undo cannot be verified. */ }
    return
  }

  record.abortPath = 'withdraw-only'
  record.closingState = closing('post-h')
  const apply = async (name, command, item, check) => {
    const signal = AbortSignal.timeout((COMMANDS[command] ?? derivedCommands[command]).bound * 1000)
    await callGate(['ownership-inventory', '--allowlist', helpers.input('post-h-allowlist'), '--forbid-manager', breakglass], signal)
    await admitCurrent(item, readObject, callGate, helpers, signal)
    await run(command, [{ command, onAttempt: attempt(name), check }], { [name]: item.path })
  }
  await procedure.rebaseline('abort after 1.2')
  await apply('WITHDRAW', 'withdraw', helpers.artifact('re', 'WITHDRAW'))
  record.closingState.route = 'withdrawn'
  const reason = failure.message.split(' ').slice(2).join(' ')
  if (!imageProfileStops.has(reason) && !(phase === 'g1' && reason === 'session-RUNNER_INVALID')) return // guard: run-recovery-allowlist

  record.abortPath = 'emergency-withdrawn'
  const readSignal = AbortSignal.timeout(30_000)
  const release = helpers.release()
  const before = await readObject(snapshot(consoleDeployment), readSignal)
  const priorImage = before.spec?.template?.spec?.containers?.find(({ name }) => name === 'console')?.image
  const priorConsoleRole = ['C0', 'C1', 'C1R'].find((role) => release[role]?.image === priorImage)
  if (!priorConsoleRole) stop('abort', 'unknown prior Console role') // guard: run-prior-console
  const consoleArtifact = helpers.emergencyAttempted ? 'EMERGENCY_C_RETRY' : 'EMERGENCY_C_MANIFEST'
  const item = helpers.emergencyAttempted ? helpers.retryArtifact() : helpers.artifact('re', consoleArtifact)
  const candidateEpoch = consoleEpoch(JSON.parse(item.bytes))
  if (typeof candidateEpoch !== 'string' || !candidateEpoch || consoleEpoch(before) === candidateEpoch || helpers.attemptedEpochs.has(candidateEpoch)) stop('abort', 'emergency epoch unavailable') // guard: run-unused-epoch

  const deploy = (name, command, artifact) => apply(name, command, artifact, async (_, signal) => {
    await read(phase, ['rollout', 'status', artifact.id, '--timeout=180s'], signal, false)
    await helpers.emergencyChecks(await q1(phase, signal), name, priorConsoleRole, signal)
    await admitCurrent(artifact, readObject, callGate, helpers, signal)
    await callGate(['ownership-inventory', '--allowlist', helpers.recoveryAllowlist()], signal)
  })
  await deploy('EMERGENCY_P_MANIFEST', 'emergency-producer', helpers.artifact('re', 'EMERGENCY_P_MANIFEST'))

  let flow, oldHandle
  try {
    const setupSignal = AbortSignal.timeout(120_000)
    await helpers.resume(await helpers.park(setupSignal), setupSignal, true)
    oldHandle = await helpers.fresh(setupSignal, 'withdrawn')
    flow = await helpers.park(setupSignal)
  } catch { /* The pair can recover while the route remains withdrawn. */ }
  await deploy(consoleArtifact, helpers.emergencyAttempted ? 'emergency-console-retry' : 'emergency-console', item)
  const checksSignal = AbortSignal.timeout(120_000)
  await helpers.q4(checksSignal, true)
  await helpers.q5q6(checksSignal)
  record.closingState.pair = ['C1', 'P1']
  record.closingState.epochRow = helpers.emergencyAttempted ? 'retry' : 'emergency'
  let freshHandle
  try {
    const authSignal = AbortSignal.timeout(120_000)
    if (!flow || !oldHandle) stop('abort', 'old context proof unavailable') // guard: run-old-context
    await helpers.resume(flow, authSignal)
    await helpers.probe(oldHandle, 'rejected', authSignal)
    freshHandle = await helpers.fresh(authSignal, 'withdrawn')
  } catch { return }
  record.closingState.profile = 'oidc'
  const start = helpers.now()
  try {
    await apply('WITHDRAW_RESTORE', 'restore', helpers.artifact('re', 'WITHDRAW_RESTORE'),
      (_, signal) => helpers.restore(freshHandle, signal, start))
  } catch (error) {
    if (record.lastAttempt === 'WITHDRAW_RESTORE') {
      record.closingState.route = 'unknown'
      await procedure.rebaseline('abort restoration did not verify')
      const item = helpers.artifact('re', 'WITHDRAW')
      await admitCurrent(item, readObject, callGate, helpers, AbortSignal.timeout(30_000))
      await run('re-withdraw', [{ command: 'withdraw', onAttempt: attempt('WITHDRAW') }], { WITHDRAW: item.path })
      record.closingState.route = 'withdrawn'
    }
    throw error
  }
  record.abortPath = 'emergency-restored'
  record.closingState.route = 'original'
}

const namespace = 'openkubes-console'
const routes = [
  '/api/console/v0/overview', '/api/console/v0/clusters',
  '/api/console/v0/clusters/cluster-ok-mgmt',
  '/api/console/v0/evidence/ev-observed-deployment-openkubes-console-ok-console',
]

// Argo is optional on the disposable cluster. Discovery must succeed before
// its absence can establish that there are no Application or ApplicationSet objects.
export async function reconciliationInventory(resources, get) {
  const discovered = ['applications.argoproj.io', 'applicationsets.argoproj.io'].filter((name) => resources.includes(name))
  if (!discovered.length) return [] // guard: run-q6-argo-discovery
  return (await get([discovered.join(','), '-A'])).items
}

function adapters(config, gateSha256) {
  const env = targetEnvironment(config, { PATH: process.env.PATH, HOME: process.env.HOME })
  Object.assign(env, { REVIEWED_CHECKOUT: config.reviewedCheckout, GATE_SHA256: gateSha256 })
  const wrapper = loadWrapper(config.reviewedCheckout)
  const shell = async (command, args, signal) => {
    try {
      const result = await execute('bash', ['--noprofile', '--norc', '-c', wrapper + '\n' + command, 'ok170-run', ...args],
        { env, signal, timeout: 180_000, maxBuffer: 32 * 1024 * 1024 })
      return { ...result, status: 0 }
    } catch (error) {
      return { status: typeof error.code === 'number' ? error.code : null, stdout: error.stdout, stderr: error.stderr }
    }
  }
  const requireSuccess = (result) => {
    if (result.status !== 0 || result.stderr !== '') stop('run', 'read or gate failed')
    return result.stdout
  }
  const read = (_, args, signal) => shell('k "$@"', args, signal)
  const gate = async (_, args, signal) => { requireSuccess(await shell('gate "$@"', args, signal)) }
  const readObject = async (phase, args, signal, json = true) => {
    const stdout = requireSuccess(await read(phase, args, signal))
    return json ? JSON.parse(stdout) : stdout
  }
  const q1 = async (_, signal) => requireSuccess(await shell(COMMANDS.q1.text, [], signal))
  const curl = async (_, path, signal) => {
    const address = isIP(config.ingressAddress) === 6 ? '[' + config.ingressAddress + ']' : config.ingressAddress
    const result = await execute('curl', ['-q', '--silent', '--show-error', '--output', '/dev/null', '--write-out', '%{http_code}',
      '--resolve', host + ':443:' + address, '--cacert', config.ingressCaFile, 'https://' + host + path],
    { env, signal, timeout: 15_000 })
    return Number(result.stdout)
  }

  let uiVerified = false
  async function makeSession(...args) {
    const session = await startSession(...args)
    return {
      close: session.close,
      async request(phase, message, options) {
        const withdrawn = message.action === 'probe' && message.expectation === 'withdrawn'
        if (withdrawn) uiVerified = false
        const result = await session.request(phase, withdrawn ? { ...message, verifyUi: true } : message, options)
        if (withdrawn) uiVerified = true
        return result
      },
    }
  }

  const condition = (object, type) => object.status?.conditions?.some((entry) => entry.type === type && entry.status === 'True')
  let policyBaseline
  async function inspect(phase, check, _, signal) {
    const get = (args) => readObject(phase, ['get', ...args, '-o', 'json'], signal)
    const discover = async (...flags) => {
      const names = requireSuccess(await shell('k "$@"', ['api-resources', '--verbs=list', ...flags, '-o', 'name'], signal)).trim()
      if (!names) stop('run', 'empty inventory discovery')
      return names.split(/\s+/)
    }
    if (check === 'withdrawn-ui') {
      const verified = uiVerified
      uiVerified = false
      return verified
    }
    if (check === 'q5') {
      const ingress = (await get(['ingress', '-A'])).items
      const traefik = await get(['service', 'traefik', '-n', 'ingress'])
      return ingress.length === 1 && ingress[0].metadata.name === 'ok-console' && ingress[0].metadata.namespace === namespace
        && ingress[0].spec.rules.length === 1 && ingress[0].spec.rules[0].host === host
        && traefik.spec.ports.some((entry) => entry.port === 443 && entry.protocol === 'TCP')
        && [200, 204].includes(await curl(phase, '/health/live', signal))
    }
    if (check === 'q6') {
      const deps = (await get(['certificates,clusters.postgresql.cnpg.io,pvc'])).items
      const certs = deps.filter(({ kind }) => kind === 'Certificate')
      const db = deps.filter(({ kind }) => kind === 'Cluster')
      const claims = deps.filter(({ kind }) => kind === 'PersistentVolumeClaim')
      const policies = (await get(['resourcequota,limitrange,pdb,networkpolicy,ciliumnetworkpolicy'])).items
      const reconciliation = await reconciliationInventory(await discover(), get)
      const desired = policies.map(({ kind, metadata, spec }) => ({ kind, uid: metadata.uid, spec }))
        .sort((a, b) => a.uid.localeCompare(b.uid))
      policyBaseline ??= desired
      return certs.length > 0 && certs.every((item) => condition(item, 'Ready'))
        && db.length === 1 && condition(db[0], 'Ready') && claims.length > 0 && claims.every((item) => item.status.phase === 'Bound')
        && equal(policyBaseline, desired)
        && policies.filter(({ kind }) => kind === 'ResourceQuota').every(({ status }) =>
          status?.hard?.pods === undefined || Number(status.hard.pods) - Number(status.used?.pods) >= 1)
        && reconciliation.every((item) => item.spec?.destination?.namespace !== namespace && item.kind !== 'ApplicationSet')
    }
    const discovery = await discover('--namespaced')
    const inventory = {}
    for (const resource of discovery) {
      const kind = resource.split('.')[0]
      if (['events', 'leases', 'endpointslices'].includes(kind)) continue
      if (kind === 'secrets') {
        // Default table output is the procedure's metadata-only Secret read.
        const table = await readObject(phase, ['get', 'secrets', '--no-headers'], signal, false)
        inventory.secrets = table.trim().split('\n').filter(Boolean).map((line) => line.trim().split(/\s+/).slice(0, 3)).sort()
        continue
      }
      const cols = 'NAME:.metadata.name,UID:.metadata.uid,OWNER:.metadata.ownerReferences[*].uid,OWNER_KIND:.metadata.ownerReferences[*].kind,OWNER_NAME:.metadata.ownerReferences[*].name'
      const table = await readObject(phase, ['get', resource, '-o', 'custom-columns=' + cols, '--no-headers'], signal, false)
      inventory[resource] = table.trim().split('\n').filter(Boolean).map((line) => line.trim().split(/\s+/))
        .filter(([, , , ownerKind, ownerName]) => !(kind === 'pods' && ownerKind === 'ReplicaSet')
          && !(kind === 'replicasets' && ownerKind === 'Deployment' && ['ok-console', 'observed-state-producer'].includes(ownerName)))
        .sort()
    }
    const rbac = (await get(['clusterrole,clusterrolebinding', 'ok-shared-observed-state-producer'])).items
    if (!Array.isArray(rbac) || rbac.length !== 2) stop('run', 'producer inventory missing')
    inventory.producer = rbac.map(({ kind, metadata, rules, roleRef, subjects }) => ({ kind, uid: metadata.uid, rules, roleRef, subjects }))
      .sort((a, b) => a.kind.localeCompare(b.kind))
    return inventory
  }
  const versions = async () => {
    const nodes = await readObject('p0', ['get', 'nodes', '-o', 'json'], AbortSignal.timeout(15_000))
    return Object.fromEntries([['kubelet', 'kubeletVersion'], ['containerd', 'containerRuntimeVersion']].map(([name, key]) => {
      const observed = [...new Set(nodes.items.map((entry) => entry.status?.nodeInfo?.[key]))].sort()
      return [name, { matchesLiveBaseline: observed.length === 1 && observed[0]?.replace(/^containerd:\/\//, '') === config.liveBaseline[name],
        observed: observed.filter((version) => typeof version === 'string' && /^(?:containerd:\/\/)?v?\d+\.\d+\.\d+(?:[-+][A-Za-z0-9.+-]+)?$/.test(version)) }]
    }))
  }
  return { routes, read, gate, readObject, q1, curl, inspect, versions, session: makeSession }
}

function phaseDurations(output) {
  return Object.fromEntries([...regularTree(output, 'run').entries()]
    .filter(([name]) => /^procedure\/phase-[a-z0-9-]+\/timings\.json$/.test(name))
    .map(([name, bytes]) => {
      const timing = JSON.parse(bytes)
      return [name.split('/')[1], {
        elapsedMs: timing.elapsedMs, boundSeconds: timing.boundSeconds,
        steps: timing.steps.map(({ command, elapsedMs, boundSeconds }) => ({ command, elapsedMs, boundSeconds })),
      }]
    }))
}

export function finishRecord(output, config, record) {
  writePrivateJson(join(output, 'rehearsal-record.json'), record)
  scanSecrets(output, config, { runEvidence: true }) // guard: run-final-scan
  writeSums(output) // guard: run-final-sums
}

const steps = {
  checkTarget, q9, seed, buildPackages,
  serverExpectations: (config, packages, output, options) => serverExpectations(config, packages, output, { ...options, log: () => {} }),
}

export async function runRehearsal(config, directory, {
  prepare = prepareRun, pipeline = steps, makeProcedure = createProcedure, runPhases = runRehearsalPhases,
  dependencies = adapters, nonce = randomBytes(16).toString('hex'),
} = {}) {
  const output = resolve(directory)
  const record = { schemaVersion: 1, nonce, abortPath: 'setup-refused', lastAttempt: null, stoppedAtAttempt: null,
    closingState: closing(), versions: null, imageIDForms: [], phaseDurations: {}, packageHashes: null, toolHashes: null,
    deviationProofSha256: null, wrapperSha256: WRAPPER_SHA256, result: 'STOP' }
  let started = false, procedure, failure
  try {
    const prepared = prepare(config, output, pipeline, { nonce, onOutput: () => { started = true } })
    const pkg = readJson(join(prepared.packages, 'package-record.json'))
    record.packageHashes = pkg.packages
    record.toolHashes = Object.fromEntries(Object.entries(pkg.tools).map(([name, entry]) => [name, entry.sha256]))
    record.deviationProofSha256 = sha256(readFileSync(join(prepared.packages, 'deviation-proof.json')))
    const gateSha256 = record.toolHashes['ok170-gates.mjs']
    const io = dependencies(config, gateSha256)
    record.versions = await io.versions()
    const seedRecord = readJson(join(output, 'seed', 'seed-record.json'))
    record.imageIDForms = seedRecord.imageIDs.map(({ role, form, approved }) => ({ role, form, approved }))
    const procedureDir = join(output, 'procedure')
    mkdirSync(procedureDir, { mode: 0o700 })
    procedure = makeProcedure({ reviewedCheckout: config.reviewedCheckout, gateSha256, kubeconfig: config.kubeconfig,
      outputDir: procedureDir, beforeApply: () => checkTarget(config, { nonce }) })
    const outcome = await runPhases(config, prepared, { ...io, procedure, abort: async (details) => {
      record.stoppedAtAttempt = details.lastAttempt
      await routeAbort(details, { procedure, read: io.readObject, gate: io.gate, q1: io.q1, record })
    } })
    if (!['REHEARSAL PASS', 'REHEARSAL INCOMPLETE: RB'].includes(outcome?.result)) stop('run', 'invalid phase result') // guard: run-outcome
    record.result = outcome.result
    record.abortPath = 'none'
    record.closingState = closing('post-h', 'original', ['C1', 'P1'], 'oidc')
    record.closingState.epochRow = outcome.result === 'REHEARSAL PASS' ? 'post-recovery' : 'emergency'
    const observations = readJson(join(output, 'phase-observations.json'))
    record.lastAttempt = observations.events.findLast(({ check }) => check === 'apply-attempt')?.artifact ?? null
  } catch (error) {
    failure = error
    if (record.abortPath === 'abort-state-uncertain') {
      const phase = /^STOP ([a-z][a-z0-9-]*) /.exec(error.message)?.[1] ?? 'run'
      failure = new ProcedureStop(phase, 'abort-state-uncertain')
    } else if (error.code !== 'OK170_PHASE_STOP' && !procedure && started) {
      failure = new Error('STOP run preparation failed')
    }
  }
  if (started) {
    try {
      record.phaseDurations = phaseDurations(output)
      finishRecord(output, config, record)
    } catch (error) {
      if (record.result !== 'STOP') {
        record.result = 'STOP'
        record.abortPath = 'evidence-rejected'
        try {
          writeFileSync(join(output, 'rehearsal-record.json'), prettyJson(record), { flag: 'w', mode: 0o600 })
        } catch { /* Keep the original evidence failure. */ }
      }
      failure = new ProcedureStop('run', error.message === 'STOP secret output rejected' ? 'evidence rejected' : 'evidence finalization failed')
    }
  }
  if (failure) throw procedure ? procedure.latchStop(failure) : new Error(failure.message)
  return record.result
}

export function cleanupRehearsal(config, directory, { remove = deleteCreatedObjects } = {}) {
  const output = resolve(directory)
  const recordPath = join(output, 'rehearsal-record.json')
  refuseSymlinkAncestors(recordPath, 'cleanup')
  if (!lstatSync(recordPath, { throwIfNoEntry: false })?.isFile()) stop('cleanup', 'run record required') // guard: run-cleanup-record
  const record = readJson(recordPath)
  const nonce = record?.nonce
  if (typeof nonce !== 'string' || !/^[a-f0-9]{32}$/.test(nonce)) stop('cleanup', 'run nonce required') // guard: run-cleanup-nonce
  const paths = ['expectations-2.created-objects.json', 'expectations-1.created-objects.json', 'seed/created-objects.json']
    .map((name) => join(output, name))
  // Preflight all paths before the first deletion. The seed ledger contains the
  // run marker first, so reversing it removes the marker last.
  const existing = paths.filter((path) => {
    refuseSymlinkAncestors(path, 'cleanup')
    const info = lstatSync(path, { throwIfNoEntry: false })
    if (info && !info.isFile()) stop('cleanup', 'invalid UID record path') // guard: run-cleanup-ledger
    return Boolean(info)
  })
  for (const path of existing) remove(config, path, nonce)
}
