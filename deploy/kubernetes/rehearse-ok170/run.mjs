// The phase abort hook lends its bound checks and session to this driver. That
// keeps Recovery E on the same Q1–Q6, login, probe, and timing assertions as
// the scheduled recovery, and lets it reject pre-emergency contexts.
import { execFile } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { isIP } from 'node:net'
import { dirname, join, resolve } from 'node:path'
import { isDeepStrictEqual as equal, promisify } from 'node:util'
import { deploymentImage, runtimeImage } from '../recovery-image.mjs'
import { prepareRun } from './binding.mjs'
import { isRecord, prettyJson, refuseSymlinkAncestors, regularTree, sha256, stop, writePrivateJson } from './common.mjs'
import { readJson } from './config.mjs'
import { gateDelta } from './expectations.mjs'
import { serverExpectations } from './expectations-server.mjs'
import { buildPackages, reviewedRunArtifacts, scanSecrets, validateRunSecrets, writeSums } from './packages.mjs'
import { consoleEpoch, runRehearsalPhases } from './phases.mjs'
import { AbortRoutingStop, COMMANDS, createProcedure, derivedCommands, loadWrapper, PROCEDURE_MANAGER, ProcedureStop, WRAPPER_SHA256 } from './procedure.mjs'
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
  'runtime-identity release mismatch', 'gate runtime-identity failed', 'runtime-identity rollout not settled',
  'Deployment rollout failed', 'rollout budget exhausted', 'Deployment time bound exceeded', 'session login proof missing',
  'health live expected 204', 'health ready expected 204',
])

const commandBound = (command) => (COMMANDS[command] ?? derivedCommands[command])?.bound
const controllerUid = (object, kind) =>
  object?.metadata?.ownerReferences?.find((owner) => owner?.controller === true && owner.kind === kind)?.uid

async function runningConsoleRole(deployment, release, read, signal) {
  const uid = deployment.metadata?.uid
  const sets = (await read(['get', 'replicasets', '-o', 'json'], signal))?.items
  const pods = (await read(['get', 'pods', '-o', 'json'], signal))?.items
  if (!Array.isArray(sets) || !Array.isArray(pods)) return undefined // guard: run-prior-inventory
  const owned = new Set(sets.filter((set) => uid && controllerUid(set, 'Deployment') === uid).map((set) => set.metadata.uid).filter(Boolean))
  const ready = pods.filter((pod) => owned.has(controllerUid(pod, 'ReplicaSet'))
    && !pod.metadata.deletionTimestamp && pod.status?.phase === 'Running'
    && pod.status.conditions?.some(({ type, status }) => type === 'Ready' && status === 'True'))
  const matches = ready.map((pod) => {
    const imageID = pod.status.containerStatuses?.find((entry) => entry?.name === 'console' && entry.ready === true)?.imageID
    if (typeof imageID !== 'string') return []
    const reported = imageID.replace(/^docker-pullable:\/\//, '')
    return ['C0', 'C1', 'C1R'].filter((role) => {
      if (!isRecord(release[role])) stop('abort', 'missing release role ' + role) // guard: run-release-entry
      const { image, imageIDs } = runtimeImage('console', release[role], role)
      return imageIDs.some((digest) => reported === `${image.split('@')[0]}@${digest}`)
    })
  })
  return matches.length && matches.every((roles) => roles.length === 1 && roles[0] === matches[0][0])
    ? matches[0][0] : undefined
}

function serviceState(opening, live) {
  const mainApply = (entry, manager) => entry.manager === manager && entry.operation === 'Apply' && !entry.subresource
  const valid = (obj) => typeof obj?.metadata?.uid === 'string' && obj.metadata.uid.length > 0
    && (obj.metadata.generation === undefined || (Number.isSafeInteger(obj.metadata.generation) && obj.metadata.generation > 0))
    && Array.isArray(obj.metadata.managedFields) && isRecord(obj.spec)
  const validFields = (obj) => obj.metadata.managedFields.every((entry) => isRecord(entry?.fieldsV1))
  const approvedOpening = () => [breakglass, PROCEDURE_MANAGER].every((manager) =>
    opening.metadata.managedFields.filter((entry) => mainApply(entry, manager)).length === 1)
  if (!valid(opening) || !valid(live)) return 'uncertain' // guard: run-service-shape
  if (!validFields(opening) || !validFields(live)) return 'uncertain' // guard: run-service-fields
  if (!approvedOpening()) return 'uncertain' // guard: run-service-opening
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

export async function routeAbort({ phase, failure, lastAttempt, helpers }, { procedure, read, gate, q1, record, config, withdrawalTimings = new Map() }) {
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
  const apply = async (name, command, item, check, { id = command, rollout = false, started } = {}) => {
    const budgetSignal = AbortSignal.timeout(commandBound(command) * 1000)
    await callGate(['ownership-inventory', '--allowlist', helpers.input('post-h-allowlist'), '--forbid-manager', breakglass], budgetSignal)
    await admitCurrent(item, readObject, callGate, helpers, budgetSignal)
    const applyStart = helpers.now()
    started?.(applyStart)
    await run(id, [{ command, onAttempt: attempt(name), rollout,
      check: (stdout, signal, proof) => check(stdout, signal, applyStart, proof),
    }], { [name]: item.path })
  }
  const withdraw = async (id) => {
    record.abortPath = 'withdraw-failed'
    record.closingState.route = 'unknown'
    delete record.closingState.withdrawalProof
    delete record.closingState.withdrawalProofFailure
    let applyStart
    const exceeded = (start) => helpers.now() - start >= commandBound('withdraw') * 1000
    const reportFailure = (check, error) => {
      let message = error.message
      try { scanSecrets(Buffer.from(message), config, { sessionEvidence: true }) }
      catch { message = 'withdrawal diagnostic rejected by secret scan' }
      const diagnostic = { check, message, elapsedMs: Math.max(0, Math.ceil(helpers.now() - applyStart)) }
      record.closingState.withdrawalProofFailure = diagnostic
      withdrawalTimings.set('phase-abort-' + id, diagnostic)
    }
    try {
      await apply('WITHDRAW', 'withdraw', helpers.artifact('re', 'WITHDRAW'), async (_, signal, start) => {
        try { await helpers.withdrawRoute(signal, start, reportFailure) }
        catch (error) {
          if (!record.closingState.withdrawalProofFailure) {
            reportFailure(signal.aborted ? 'signal' : exceeded(start) ? 'bound' : 'unknown', error)
          }
          throw new AbortRoutingStop(phase, 'withdrawal-unverified')
        }
      }, { id, started: (start) => { applyStart = start } })
    } catch (error) {
      if (error instanceof AbortRoutingStop || / (?:phase check timed out|time bound exceeded)$/.test(error.message)) {
        if (!record.closingState.withdrawalProofFailure) reportFailure('bound', error)
        record.abortPath = 'withdraw-unverified'
        throw new AbortRoutingStop(phase, 'withdrawal-unverified')
      }
      throw error
    }
    record.abortPath = 'withdraw-only'
    record.closingState.route = 'withdrawn'
    record.closingState.withdrawalProof = 'route-level'
  }
  await procedure.rebaseline('abort after 1.2')
  await withdraw('withdraw')
  const reason = failure.message.split(' ').slice(2).join(' ')
  if (!imageProfileStops.has(reason)) return // guard: run-recovery-allowlist

  const readSignal = AbortSignal.timeout(30_000)
  const release = helpers.release()
  const before = await readObject(snapshot(consoleDeployment), readSignal)
  const priorConsoleRole = await runningConsoleRole(before, release, readObject, readSignal)
  if (!priorConsoleRole) { record.abortReason = 'ambiguous prior role'; return } // guard: run-prior-console
  record.abortPath = 'emergency-withdrawn'
  const deferPair = before.spec?.template?.spec?.containers?.find(({ name }) => name === 'console')?.image !== deploymentImage(release[priorConsoleRole], priorConsoleRole)
    || before.status?.observedGeneration !== before.metadata.generation || before.status?.updatedReplicas !== before.spec?.replicas
  const consoleArtifact = helpers.emergencyAttempted ? 'EMERGENCY_C_RETRY' : 'EMERGENCY_C_MANIFEST'
  const item = helpers.emergencyAttempted ? helpers.retryArtifact() : helpers.artifact('re', consoleArtifact)
  const candidateEpoch = consoleEpoch(JSON.parse(item.bytes))
  if (typeof candidateEpoch !== 'string' || !candidateEpoch || consoleEpoch(before) === candidateEpoch || helpers.attemptedEpochs.has(candidateEpoch)) stop('abort', 'emergency epoch unavailable') // guard: run-unused-epoch

  const deploy = (name, command, artifact, deferChecks = false) => apply(name, command, artifact, async (_, signal, _start, { remainingMs }) => {
    const until = helpers.now() + remainingMs
    await helpers.rollout(artifact.id, command, signal, remainingMs)
    await helpers.emergencyChecks(await q1(phase, signal), name, priorConsoleRole, signal, deferChecks, until)
    await admitCurrent(artifact, readObject, callGate, helpers, signal)
    await callGate(['ownership-inventory', '--allowlist', helpers.recoveryAllowlist()], signal)
  }, { rollout: true })
  await deploy('EMERGENCY_P_MANIFEST', 'emergency-producer', helpers.artifact('re', 'EMERGENCY_P_MANIFEST'), deferPair)

  const oldHandle = helpers.oldHandle
  let flow
  // Capture the old transaction without submitting a login to the broken
  // Console. Its negative callback needs a same-epoch control after recovery.
  try { flow = await helpers.park(AbortSignal.timeout(120_000)) }
  catch { /* The pair can recover while the route remains withdrawn. */ }
  const blockOldContext = () => { record.restoreBlocked = 'old-context-unverified' }
  let oldVerifiedAt
  try {
    await helpers.probe(oldHandle, 'withdrawn', AbortSignal.timeout(120_000), true, false)
    oldVerifiedAt = helpers.now()
  } catch { blockOldContext() }
  await deploy(consoleArtifact, helpers.emergencyAttempted ? 'emergency-console-retry' : 'emergency-console', item)
  const checksSignal = AbortSignal.timeout(120_000)
  await helpers.q4(checksSignal, true)
  await helpers.q5q6(checksSignal)
  record.closingState.pair = ['C1', 'P1']
  record.closingState.epochRow = helpers.emergencyAttempted ? 'retry' : 'emergency'
  if (oldVerifiedAt === undefined) return // guard: run-old-context-live
  const oldContextExpired = () => helpers.now() - oldVerifiedAt > 600_000
  if (oldContextExpired()) return blockOldContext() // guard: run-old-context-window
  let freshHandle, denialVerified = false
  try {
    const authSignal = AbortSignal.timeout(120_000)
    if (!flow) stop('abort', 'old context proof unavailable') // guard: run-old-context
    await helpers.resume(await helpers.park(authSignal), authSignal, true)
    await helpers.resume(flow, authSignal)
    if (oldContextExpired()) return blockOldContext() // guard: run-old-context-age
    await helpers.probe(oldHandle, 'rejected', authSignal)
    if (oldContextExpired()) return blockOldContext() // guard: run-old-context-completion
    denialVerified = true
    freshHandle = await helpers.fresh(authSignal, 'withdrawn')
  } catch {
    if (!denialVerified && oldContextExpired()) blockOldContext() // guard: run-old-context-failed-after-window
    return
  }
  record.closingState.profile = 'oidc'
  try {
    await apply('WITHDRAW_RESTORE', 'restore', helpers.artifact('re', 'WITHDRAW_RESTORE'),
      (_, signal, start) => helpers.restore(freshHandle, signal, start))
  } catch (error) {
    if (record.lastAttempt === 'WITHDRAW_RESTORE') {
      record.closingState.route = 'unknown'
      await procedure.rebaseline('abort restoration did not verify')
      await withdraw('re-withdraw')
      record.abortPath = 'emergency-withdrawn'
    }
    throw error
  }
  record.abortPath = 'emergency-restored'
  record.closingState.route = 'original'
}

const namespace = 'openkubes-console'
const endpointsWarning = 'Warning: v1 Endpoints is deprecated in v1.33+; use discovery.k8s.io/v1 EndpointSlice\n'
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

export function adapters(config, gateSha256, { exec = execute, session: openSession = startSession, acceptedReadWarning = () => {} } = {}) {
  const env = targetEnvironment(config, { PATH: process.env.PATH, HOME: process.env.HOME })
  Object.assign(env, { REVIEWED_CHECKOUT: config.reviewedCheckout, GATE_SHA256: gateSha256 })
  const wrapper = loadWrapper(config.reviewedCheckout)
  const shell = async (command, args, signal, timeout) => {
    try {
      const result = await exec('bash', ['--noprofile', '--norc', '-c', wrapper + '\n' + command, 'ok170-run', ...args],
        { env, signal, timeout, maxBuffer: 32 * 1024 * 1024 })
      return { ...result, status: 0 }
    } catch (error) {
      return { status: typeof error.code === 'number' ? error.code : null, stdout: error.stdout, stderr: error.stderr }
    }
  }
  const requireSuccess = (result) => {
    if (result.status !== 0 || result.stderr !== '') stop('run', 'read or gate failed') // guard: run-command-status
    return result.stdout
  }
  const read = (_, args, signal, command) => shell('k "$@"', args, signal, ((commandBound(command) ?? 30) + 30) * 1000)
  const gate = async (_, args, signal) => { requireSuccess(await shell('gate "$@"', args, signal, 180_000)) }
  const readObject = async (phase, args, signal, json = true, command) => {
    const stdout = requireSuccess(await read(phase, args, signal, command))
    return json ? JSON.parse(stdout) : stdout
  }
  const q1 = async (_, signal) => requireSuccess(await shell(COMMANDS.q1.text, [], signal, 60_000))
  const curl = async (_, path, signal) => {
    const address = isIP(config.ingressAddress) === 6 ? '[' + config.ingressAddress + ']' : config.ingressAddress
    const caPath = mkdtempSync(join(tmpdir(), 'ok170-run-curl-'))
    try {
      const result = await exec('curl', ['-q', '--silent', '--show-error', '--output', '/dev/null', '--write-out', '%{http_code}',
        '--resolve', host + ':443:' + address, '--cacert', config.ingressCaFile,
        '--capath', caPath, // guard: run-curl-capath
        'https://' + host + path],
      { env, signal, timeout: 15_000 })
      return Number(result.stdout)
    } finally { rmSync(caPath, { recursive: true, force: true }) }
  }

  let uiVerified = false
  async function makeSession(...args) {
    const session = await openSession(...args)
    return {
      close: session.close,
      async request(phase, message, options) {
        const withdrawn = message.action === 'probe' && message.expectation === 'withdrawn' && message.verifyUi !== false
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
      const names = requireSuccess(await shell('k "$@"', ['api-resources', '--verbs=list', ...flags, '-o', 'name'], signal, 60_000)).trim()
      if (!names) stop('run', 'empty inventory discovery') // guard: run-empty-discovery
      return names.split(/\s+/)
    }
    if (check === 'withdrawn-ui') {
      const verified = uiVerified
      uiVerified = false // Consume one successful browser proof.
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
    const kinds = {}
    // Procedure 4.2 attributed controller churn: child resource -> the one owner it may be attributed to.
    const children = new Map([['ciliumendpoints.cilium.io', { kind: 'Pod', api: (v) => v === 'v1', parent: 'pods' }],
      ['certificaterequests.cert-manager.io', { kind: 'Certificate', api: (v) => /^cert-manager\.io\/v[0-9a-z]+$/.test(v), parent: 'certificates.cert-manager.io' }]])
    const owners = new Map()
    for (const resource of discovery) {
      if (resource.split('.').slice(1).join('.') === 'metrics.k8s.io') continue // guard: run-inventory-metrics
      const kind = resource.split('.')[0]
      if (['events', 'leases', 'endpointslices'].includes(kind)) continue
      if (kind === 'secrets') {
        // Default table output is the procedure's metadata-only Secret read.
        const table = await readObject(phase, ['get', 'secrets', '--no-headers'], signal, false)
        inventory.secrets = table.trim().split('\n').filter(Boolean).map((line) => line.trim().split(/\s+/).slice(0, 3)).sort()
        continue
      }
      if (children.has(resource)) {
        // Owner references from JSON keep exact field values; the whitespace-split table below would not.
        const listed = (await get([resource])).items
        if (!Array.isArray(listed)) stop('run', 'inventory read without items') // guard: run-inventory-child-items
        const objects = listed ?? [] // without the guard a missing list would silently empty this kind
        const field = (refs, key) => refs.length ? refs.map((ref) => ref[key]).join(',') : '<none>'
        inventory[resource] = objects.map(({ metadata: { name, uid, ownerReferences: refs = [] } }) => {
          // A child without a name and UID is never attributed (no owners entry); its row stays in the comparison.
          if (typeof name === 'string' && name && typeof uid === 'string' && uid) owners.set(uid, refs)
          return [name, uid, field(refs, 'uid'), field(refs, 'kind'), field(refs, 'name')]
        })
        kinds[resource] = kind
        continue
      }
      const cols = 'NAME:.metadata.name,UID:.metadata.uid,OWNER:.metadata.ownerReferences[*].uid,OWNER_KIND:.metadata.ownerReferences[*].kind,OWNER_NAME:.metadata.ownerReferences[*].name'
      const args = ['get', resource, '-o', 'custom-columns=' + cols, '--no-headers']
      const result = await read(phase, args, signal)
      let accepted = false
      if (resource === 'endpoints' && result.stderr === endpointsWarning) accepted = true // guard: run-inventory-endpoints-warning
      const table = requireSuccess(accepted ? { ...result, stderr: '' } : result)
      if (accepted) acceptedReadWarning({ phase, read: args.slice(0, 2), sha256: sha256(result.stderr) })
      inventory[resource] = table.trim().split('\n').filter(Boolean).map((line) => line.trim().split(/\s+/))
      kinds[resource] = kind
    }
    // A new Pod gets a new CiliumEndpoint, and a Certificate renewal a new CertificateRequest. Exempt one only when it
    // has exactly one owner reference whose kind, API version, name and UID name a parent present in this same read;
    // a dangling, foreign, renamed, malformed or multi-owner reference stays in the comparison.
    const parents = new Map([...children.values()].map(({ parent }) =>
      [parent, new Map((inventory[parent] ?? []).map(([name, uid]) => [uid, name]))]))
    const attributed = (resource, uid) => {
      const child = children.get(resource)
      const refs = owners.get(uid)
      if (!child || !Array.isArray(refs) || refs.length !== 1) return false
      const [ref] = refs
      return ref?.kind === child.kind && typeof ref.apiVersion === 'string' && child.api(ref.apiVersion)
        && typeof ref.uid === 'string' && typeof ref.name === 'string' && ref.name !== ''
        && parents.get(child.parent).get(ref.uid) === ref.name
    }
    for (const [resource, rows] of Object.entries(inventory)) {
      const kind = kinds[resource]
      inventory[resource] = rows.filter(([, uid, ownerUid, ownerKind, ownerName]) => {
        if (kind === 'pods' && ownerUid !== '<none>') return false // guard: run-inventory-owned-pods
        if (attributed(resource, uid)) return false // guard: run-inventory-attributed-churn
        return !(kind === 'replicasets' && ownerKind === 'Deployment' && ['ok-console', 'observed-state-producer'].includes(ownerName))
      }).sort()
    }
    const rbac = (await get(['clusterrole,clusterrolebinding', 'ok-shared-observed-state-producer'])).items
    if (!Array.isArray(rbac) || rbac.length !== 2) stop('run', 'producer inventory missing') // guard: run-producer-inventory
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

function phaseDurations(output, withdrawalTimings) {
  const files = regularTree(output, 'run')
  const observations = files.get('phase-observations.json')
  const events = observations ? JSON.parse(observations).events : []
  const summaries = {}
  for (const { check, phase, procedureStep, ...timing } of events) {
    if (check !== 'withdraw' && check !== 'probe-timing') continue
    const summary = summaries[procedureStep ?? 'phase-' + phase] ??= {}
    const key = check === 'withdraw' ? 'withdrawals' : 'probes'
    summary[key] ??= []
    summary[key].push(timing)
  }
  const durations = Object.fromEntries([...files.entries()]
    .filter(([name]) => /^procedure\/phase-[a-z0-9-]+\/timings\.json$/.test(name))
    .map(([name, bytes]) => {
      const timing = JSON.parse(bytes)
      const phase = name.split('/')[1]
      const withdrawalProofFailure = withdrawalTimings.get(phase)
      if (withdrawalProofFailure) {
        timing.withdrawalProofFailure = withdrawalProofFailure
        writeFileSync(join(output, name), prettyJson(timing))
      }
      return [phase, {
        ...(withdrawalProofFailure && { withdrawalProofFailure }),
        elapsedMs: timing.elapsedMs, boundSeconds: timing.boundSeconds,
        steps: timing.steps.map(({ command, elapsedMs, boundSeconds }) => ({ command, elapsedMs, boundSeconds })),
      }]
    }))
  for (const [phase, summary] of Object.entries(summaries)) Object.assign(durations[phase] ??= {}, summary)
  return durations
}

export function finishRecord(output, config, record, reviewed) {
  const path = join(output, 'rehearsal-record.json')
  writePrivateJson(path, record)
  const skipped = scanSecrets(output, config, { runEvidence: true, reviewed }) // guard: run-final-scan
  if (reviewed) {
    record.reviewedPathSegmentsSkipped = skipped
    writeFileSync(path, prettyJson(record))
  }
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
  const withdrawalTimings = new Map()
  const acceptedReadWarning = (warning) => (record.acceptedReadWarnings ??= []).push(warning)
  let started = false, procedure, failure, abortPhase, reviewed
  try {
    validateRunSecrets(config)
    const prepared = prepare(config, output, pipeline, {
      nonce, onOutput: () => { started = true },
      preflightPackages(packages) {
        const artifacts = new Map([...reviewedRunArtifacts(packages)].map(([name, bytes]) => ['bootstrap-packages/' + name, bytes]))
        reviewed = validateRunSecrets(config, artifacts)
      },
      preflightFinal(packages, first, second) {
        const artifacts = new Map([
          ...[...reviewedRunArtifacts(packages)].map(([name, bytes]) => ['packages/' + name, bytes]),
          ...[...regularTree(first, 'pipeline')].map(([name, bytes]) => ['expectations-1/' + name, bytes]),
          ...[...regularTree(second, 'pipeline')].map(([name, bytes]) => ['expectations-2/' + name, bytes]),
        ])
        const validated = validateRunSecrets(config, artifacts)
        reviewed = new Map([...reviewed, ...validated])
      },
    })
    const pkg = readJson(join(prepared.packages, 'package-record.json'))
    record.packageHashes = pkg.packages
    record.toolHashes = Object.fromEntries(Object.entries(pkg.tools).map(([name, entry]) => [name, entry.sha256]))
    record.deviationProofSha256 = sha256(readFileSync(join(prepared.packages, 'deviation-proof.json')))
    const gateSha256 = record.toolHashes['ok170-gates.mjs']
    const io = dependencies(config, gateSha256, { acceptedReadWarning })
    record.versions = await io.versions()
    const seedRecord = readJson(join(output, 'seed', 'seed-record.json'))
    record.imageIDForms = seedRecord.imageIDs.map(({ role, form, approved }) => ({ role, form, approved }))
    const procedureDir = join(output, 'procedure')
    mkdirSync(procedureDir, { mode: 0o700 })
    procedure = makeProcedure({ reviewedCheckout: config.reviewedCheckout, gateSha256, kubeconfig: config.kubeconfig,
      outputDir: procedureDir, beforeApply: (signal, remainingMs) => checkTarget(config, { nonce, signal, remainingMs, retry: false }) })
    const outcome = await runPhases(config, prepared, { ...io, procedure, acceptedReadWarning, abort: async (details) => {
      abortPhase = details.phase
      record.originalStop = details.failure.message
      record.stoppedAtAttempt = details.lastAttempt
      await routeAbort(details, { procedure, read: io.readObject, gate: io.gate, q1: io.q1, record, config, withdrawalTimings })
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
      failure = new ProcedureStop(abortPhase, 'abort-state-uncertain') // guard: run-uncertain-stop
    } else if (error.code !== 'OK170_PHASE_STOP' && !procedure && started) {
      const message = error.message.replace(/^(STOP target setup object exists) .*/, '$1')
      failure = new Error(/^STOP [a-z][a-z0-9-]* [^\r\n]+$/.test(message) ? message : 'STOP run preparation failed')
    }
  }
  if (started) {
    try {
      record.phaseDurations = phaseDurations(output, withdrawalTimings)
      finishRecord(output, config, record, reviewed)
    } catch (error) {
      if (record.result !== 'STOP') {
        record.result = 'STOP'
        record.abortPath = 'evidence-rejected'
        try {
          writeFileSync(join(output, 'rehearsal-record.json'), prettyJson(record), { flag: 'w', mode: 0o600 })
        } catch { /* Keep the original evidence failure. */ }
      }
      if (!procedure && failure?.message === 'STOP config credential filename collides with rendered artifacts') throw failure // guard: run-preflight-stop-retained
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
  let processed = 0
  let remaining = existing.reduce((count, path) => count + (readJson(path)?.length ?? 0), 0)
  try {
    for (const path of existing) remove(config, path, nonce, undefined, (sent) => {
      if (sent) processed++
      remaining--
    })
  } catch (error) {
    if (processed) throw new ProcedureStop('cleanup', `partial delete (processed=${processed} remaining=${remaining})`) // guard: run-cleanup-partial
    throw error
  }
}
