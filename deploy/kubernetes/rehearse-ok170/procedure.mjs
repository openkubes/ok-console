import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  chmodSync, closeSync, fchmodSync, lstatSync, mkdirSync, mkdtempSync, openSync,
  readFileSync, rmSync, writeFileSync,
} from 'node:fs'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { referencePartial } from './seed.mjs'
import { kubeconfigPath } from './config.mjs'
import { prettyJson, sha256 } from './common.mjs'

// Exact bytes of lines 121–132 including their final LF, inside the Bash fence.
export const WRAPPER_SHA256 = '6359225b980d519eb52f8b2e0435e41305b97ceef4b8747972fdc6eb2354ecf5'
const procedurePath = 'docs/evidence/ok-170/maintenance-procedure.md'
const command = (line, text, { changes = [], bound = null } = {}) =>
  Object.freeze({ line, text, changes: Object.freeze(changes), bound })

export const DEFAULT_APPLY = command(96, 'k apply --server-side --field-manager="$PROCEDURE_MANAGER" -f "$ARTIFACT"')
export const PROCEDURE_MANAGER = 'ok-172-live' // L98
// Rollout, producer and route bounds come from L231–L234 and the anchored step rows.
// The full commands at L244/256/268/282 are inline code checked against those
// rows. The -f fragments use the verbatim default command at L96.
export const COMMANDS = Object.freeze({
  q1: command(141, `k get deployment ok-console observed-state-producer -o custom-columns='NAME:.metadata.name,GEN:.metadata.generation,OBS:.status.observedGeneration,DESIRED:.spec.replicas,UPDATED:.status.updatedReplicas,READY:.status.readyReplicas,AVAILABLE:.status.availableReplicas,IMAGE:.spec.template.spec.containers[*].image'`),
  'g0-service-snapshot': command(186, 'k get service observed-state-producer --show-managed-fields -o json >"$G0_SERVICE_SNAPSHOT"'),
  'g0-undo-dry-run': command(187, String.raw`k apply --server-side --dry-run=server --field-manager=ok-173-breakglass \
  -f "$HANDOVER_UNDO_ARTIFACT" --show-managed-fields -o json >"$UNDO_DRY_RUN"`),
  'pre-h-inventory': command(200, 'gate ownership-inventory --allowlist "$PRE_H_ALLOWLIST"'),
  'pre-h-snapshot': command(201, 'k get service observed-state-producer --show-managed-fields -o json >"$PRE_H_SNAPSHOT"'),
  'release-dry-run': command(207, 'gate ownership-release --snapshot "$PRE_H_SNAPSHOT" --selected "$RELEASE_SELECTED" --artifact "$HANDOVER_ARTIFACT" --manager ok-173-breakglass'),
  'release': command(208, 'gate ownership-release --snapshot "$PRE_H_SNAPSHOT" --selected "$RELEASE_SELECTED" --artifact "$HANDOVER_ARTIFACT" --manager ok-173-breakglass --apply', { changes: ['Service/observed-state-producer'] }),
  'post-h-inventory': command(209, 'gate ownership-inventory --allowlist "$POST_H_ALLOWLIST" --forbid-manager ok-173-breakglass'),
  'undo-snapshot': command(217, 'k get service observed-state-producer --show-managed-fields -o json >"$UNDO_SNAPSHOT"'),
  'adopt-dry-run': command(218, 'gate ownership-adopt --snapshot "$UNDO_SNAPSHOT" --selected "$UNDO_SELECTED" --artifact "$HANDOVER_UNDO_ARTIFACT" --manager ok-173-breakglass'),
  'adopt': command(219, 'gate ownership-adopt --snapshot "$UNDO_SNAPSHOT" --selected "$UNDO_SELECTED" --artifact "$HANDOVER_UNDO_ARTIFACT" --manager ok-173-breakglass --apply', { changes: ['Service/observed-state-producer'] }),
  'restored-inventory': command(220, 'gate ownership-inventory --allowlist "$PRE_H_ALLOWLIST"'),
  'initial-producer': command(256, 'k apply --server-side --field-manager=ok-172-live -f "$P1_MANIFEST"', { changes: ['Deployment/observed-state-producer'], bound: 180 }),
  // The approved C1_UPGRADE artifact is Deployment-only. The separate
  // ConfigMap artifact is unscheduled, so it has no apply attribution window.
  'initial-console': command(256, 'then -f "$C1_UPGRADE"', { changes: ['Deployment/ok-console'], bound: 300 }),
  'same-epoch-control': command(268, 'k apply --server-side --field-manager=ok-172-live -f "$SAME_EPOCH_CONTROL"', { changes: ['Deployment/ok-console'], bound: 180 }),
  'same-epoch-restore': command(268, 'later -f "$SAME_EPOCH_RESTORE"', { changes: ['Deployment/ok-console'], bound: 180 }),
  'withdraw': command(282, 'k apply --server-side --field-manager=ok-172-live -f "$WITHDRAW"', { changes: ['Service/observed-state-producer'], bound: 30 }),
  'rollback-producer': command(283, '-f "$P0_MANIFEST"', { changes: ['Deployment/observed-state-producer'], bound: 180 }),
  'rollback-console': command(283, '-f "$C0_ROLLBACK"', { changes: ['Deployment/ok-console'], bound: 180 }),
  'forward-producer': command(284, '-f "$P1_MANIFEST"', { changes: ['Deployment/observed-state-producer'], bound: 180 }),
  'forward-console': command(284, '-f "$C1_FORWARD"', { changes: ['Deployment/ok-console'], bound: 180 }),
  'restore': command(285, '-f "$WITHDRAW_RESTORE"', { changes: ['Service/observed-state-producer'], bound: 120 }),
  'emergency-producer': command(244, 'k apply --server-side --field-manager=ok-172-live -f "$EMERGENCY_P_MANIFEST"', { changes: ['Deployment/observed-state-producer'], bound: 180 }),
  'emergency-console': command(244, '-f "$EMERGENCY_C_MANIFEST"', { changes: ['Deployment/ok-console'], bound: 180 }),
})

// L225 is prose. This derived read-only command is separate from the procedure
// commands and obtains each named object with its own resourceVersion.
export const CONTINUITY_READ = command(225, 'k get deployment/ok-console deployment/observed-state-producer service/observed-state-producer configmap/observed-state-producer-cluster-observations ingress/ok-console --show-managed-fields -o json')
// Derived L225 check envelope and L244 per-Deployment recovery extracts.
// phases.mjs orders bootstrap before post-recovery and binds each extract.
export const derivedCommands = Object.freeze({
  'emergency-console-retry': command(108, '-f "$EMERGENCY_C_RETRY"', { changes: ['Deployment/ok-console'], bound: 180 }),
  inspect: command(CONTINUITY_READ.line, ''),
  'recovery-bootstrap': command(244, '-f "$ARTIFACT"', { changes: ['Deployment/ok-console'], bound: 180 }),
  'recovery-post': command(244, '-f "$ARTIFACT"', { changes: ['Deployment/ok-console'], bound: 180 }),
})
export const PHASE_BOUNDS = Object.freeze({ handover: command(195, 'H', { bound: 600 }), 'handover-undo': command(214, 'Undo H', { bound: 600 }) })

const abortCommands = new Set(['withdraw', 'undo-snapshot', 'adopt-dry-run', 'adopt', 'restored-inventory',
  'emergency-producer', 'emergency-console', 'emergency-console-retry', 'restore'])

const tracked = [
  'Deployment/ok-console', 'Deployment/observed-state-producer', 'Service/observed-state-producer',
  'ConfigMap/observed-state-producer-cluster-observations', 'Ingress/ok-console',
]
const variableNames = (text) => [...new Set([...text.matchAll(/"\$([A-Z][A-Z_0-9]*)"/g)].map((match) => match[1]))]
const outputPathNames = (text) => [...text.matchAll(/>"\$([A-Z][A-Z_0-9]*)"/g)].map((match) => match[1])
const artifactInputName = (text) => /(?:-f |--artifact )"\$([A-Z][A-Z_0-9]*)"/.exec(text)?.[1]
const gateInputNames = (text) =>
  [...text.matchAll(/--(?:allowlist|selected|snapshot) "\$([A-Z][A-Z_0-9]*)"/g)].map((match) => match[1])
const shellQuote = (value) => "'" + value.replaceAll("'", "'\"'\"'") + "'"
const validId = (id) => typeof id === 'string' && /^[a-z][a-z0-9-]*$/.test(id)

export class ProcedureStop extends Error {
  constructor(phase, reason) {
    super(`STOP ${phase} ${reason}`)
    this.code = 'OK170_PHASE_STOP'
  }
}

export class AbortRoutingStop extends ProcedureStop {}

export function phaseStop(phase, reason) { throw new ProcedureStop(phase, reason) }
const stop = phaseStop

/** Keep the first STOP available to the procedure when a check runs outside runPhase. */
export async function observeProcedureStop(phase, latchStop, run) {
  try { return await run() }
  catch (error) {
    let failure = new ProcedureStop(phase, 'check failed') // guard: procedure-observe-foreign
    if (error instanceof ProcedureStop) failure = error // guard: procedure-observe-keep-stop
    else if (error instanceof Error && error.message.startsWith('STOP ')) failure.message = error.message // guard: procedure-observe-stop-text
    const latched = latchStop(failure)
    if (latched != null && !(latched instanceof Error)) refusal('procedure', 'invalid latch result') // guard: procedure-observe-latch-result
    throw latched ?? failure // guard: procedure-observe-stop
  }
}
export class ProcedureRefusal extends Error {}
function refusal(phase, reason, changed = false) {
  if (changed) stop(phase, reason)
  throw new ProcedureRefusal(`STOP ${phase} ${reason}`)
}

export function loadWrapper(reviewedCheckout, changeAttempted = false) {
  let fence
  try {
    // The reviewed fence also contains two standalone commands after k().
    // Split without trimming so even a line ending change invalidates the hash.
    const doc = readFileSync(join(reviewedCheckout, procedurePath), 'utf8')
    fence = /^```bash\r?\n(export KUBECTL_KUBERC[^\n]*\n[\s\S]*?)^kubectl version -o json\r?\nkubectl config current-context\r?\n```\r?$/m.exec(doc)?.[1]
  } catch { /* A missing procedure is wrapper drift too. */ }
  if (!fence || sha256(fence) !== WRAPPER_SHA256) refusal('procedure', 'wrapper-drift', changeAttempted) // guard: procedure-wrapper
  return fence
}

function refuseOutput(path, phase, changed, evidence, { existing = false } = {}) {
  for (let p = path; ; p = dirname(p)) {
    const stat = lstatSync(p, { throwIfNoEntry: false })
    if (stat?.isSymbolicLink()) refusal(phase, 'symlink output', changed) // guard: procedure-output-link
    if (evidence && p === path && stat && !existing) refusal(phase, 'output exists', changed) // guard: procedure-output-exists
    if (stat && evidence && stat.dev === evidence.dev && stat.ino === evidence.ino) refusal(phase, 'private output inside evidence', changed) // guard: procedure-private-evidence
    if (p === dirname(p)) break
  }
}

function writePrivate(path, data) {
  const fd = openSync(path, 'wx', 0o600) // guard: procedure-output-exclusive
  try {
    writeFileSync(fd, data)
    fchmodSync(fd, 0o600)
  } finally { closeSync(fd) }
}

function validateInput(path, phase, changed, type) {
  if (!isAbsolute(path)) refusal(phase, type + ' must be absolute', changed) // guard: procedure-artifact-absolute
  if (!lstatSync(path, { throwIfNoEntry: false })?.isFile()) refusal(phase, type + ' must be a regular file', changed) // guard: procedure-artifact-file
  for (let parent = dirname(path); parent !== dirname(parent); parent = dirname(parent)) {
    if (lstatSync(parent).isSymbolicLink()) refusal(phase, type + ' has a symlink parent', changed) // guard: procedure-input-parent
  }
}

function validateInputs(step, env, phase, changed, generated) {
  if (step.artifact) validateInput(env[step.artifact], phase, changed, 'artifact')
  for (const name of step.gateInputs) {
    if (!generated?.has(name)) validateInput(env[name], phase, changed, 'gate input')
  }
}

function planSteps(phase, steps, env, changed) {
  if (!Array.isArray(steps) || steps.length === 0) refusal(phase, 'steps required', changed) // guard: procedure-steps
  const planned = steps.map(({ command: id, check, onAttempt, rollout }) => {
    if (typeof id !== 'string' || (!Object.hasOwn(COMMANDS, id) && !Object.hasOwn(derivedCommands, id))) refusal(phase, 'unreviewed command', changed) // guard: procedure-command
    const entry = (Object.hasOwn(COMMANDS, id) ? COMMANDS : derivedCommands)[id]
    return {
      id, entry, check, onAttempt, rollout, names: variableNames(entry.text),
      artifact: artifactInputName(entry.text), gateInputs: gateInputNames(entry.text),
    }
  })
  const required = new Set(planned.flatMap(({ names }) => names))
  if ([...required].some((name) => !Object.hasOwn(env, name) || typeof env[name] !== 'string' || !env[name].trim())) refusal(phase, 'missing procedure environment', changed) // guard: procedure-env-missing
  if (Object.keys(env).some((name) => !required.has(name))) refusal(phase, 'extra procedure environment', changed) // guard: procedure-env-extra
  const generated = new Set()
  for (const step of planned) {
    validateInputs(step, env, phase, changed, generated) // guard: procedure-artifact-plan
    for (const name of outputPathNames(step.entry.text)) generated.add(name)
  }
  return planned
}

function shellCommand(entry) {
  if (!/^(?:(?:then|later) )?-f /.test(entry.text)) return { text: entry.text }
  const [variable] = variableNames(entry.text)
  return { text: DEFAULT_APPLY.text, prefix: `export ARTIFACT="$${variable}"\n` }
}

const stateDigest = (value) => createHash('sha256').update(JSON.stringify(value, (_key, child) =>
  child && typeof child === 'object' && !Array.isArray(child)
    ? Object.fromEntries(Object.keys(child).sort().map((name) => [name, child[name]]))
    : child)).digest('hex')

const revisionKey = 'deployment.kubernetes.io/revision'

const orderEntries = (entries) => entries.map(stateDigest).sort()

function isControllerStatus(kind, entry) {
  if (entry.subresource !== 'status') return false // guard: procedure-status-subresource
  if (kind !== 'Deployment') return false // guard: procedure-status-kind
  if (entry.manager !== 'kube-controller-manager') return false // guard: procedure-status-manager
  if (entry.operation !== 'Update') return false // guard: procedure-status-operation
  return true
}

// Kubernetes 1.34's Deployment controller also writes the rollout revision via UpdateStatus.
function ownsControllerRevision(controllerStatus, entry) {
  if (!controllerStatus) return false // guard: procedure-controller-revision-owner
  return Object.hasOwn(entry.fieldsV1?.['f:metadata']?.['f:annotations'] ?? {}, 'f:' + revisionKey) // guard: procedure-controller-writer
}

function mainOwnership(entry, controllerStatus, ownsRevision) {
  if (!controllerStatus) return entry // guard: procedure-status-writer
  const fieldsV1 = structuredClone(entry.fieldsV1 ?? {})
  delete fieldsV1['f:status']
  if (ownsRevision) {
    const metadata = fieldsV1['f:metadata']
    const annotations = metadata['f:annotations']
    delete annotations['f:' + revisionKey]
    if (Object.keys(annotations).every((key) => key === '.')) delete metadata['f:annotations']
    if (!Object.keys(metadata).length) delete fieldsV1['f:metadata']
  }
  // A status update changes its timestamp even if its other owned paths are
  // unchanged. Compare those paths separately from status ownership.
  const { time: _time, ...owner } = entry // guard: procedure-status-time
  return Object.keys(fieldsV1).length ? { ...owner, fieldsV1 } : null
}

const isMainApply = (entry, manager) => entry.manager === manager && entry.operation === 'Apply' && !entry.subresource
const handoverManager = 'ok-173-breakglass'

function versions(document) {
  const objects = document.kind === 'List' ? document.items : [document]
  const entries = new Map()
  for (const object of objects) {
    const { kind, metadata, status = null, ...body } = object
    const id = `${kind}/${metadata.name}`
    const { uid, resourceVersion, generation = null } = metadata
    if (!tracked.includes(id) || metadata.namespace !== 'openkubes-console' || entries.has(id)) throw new Error('unexpected version object') // guard: procedure-version-identity
    if (typeof uid !== 'string' || !uid || typeof resourceVersion !== 'string' || !resourceVersion.trim()
      || (generation !== null && (!Number.isSafeInteger(generation) || generation < 0))
      || ((kind === 'Deployment' || kind === 'Ingress') && generation === null)) throw new Error('invalid version metadata') // guard: procedure-version-metadata
    const stableMetadata = { ...metadata }
    delete stableMetadata.resourceVersion
    delete stableMetadata.managedFields
    const managed = metadata.managedFields ?? []
    const main = [], controllerEntries = []
    let controllerOwnsRevision = false
    for (const entry of managed) {
      const controllerStatus = isControllerStatus(kind, entry)
      const ownsRevision = ownsControllerRevision(controllerStatus, entry)
      controllerOwnsRevision ||= ownsRevision
      const ownership = mainOwnership(entry, controllerStatus, ownsRevision)
      if (ownership) main.push(ownership)
      if (controllerStatus) controllerEntries.push(entry)
    }
    const revision = controllerOwnsRevision ? stableMetadata.annotations?.[revisionKey] : undefined
    if (revision !== undefined) {
      stableMetadata.annotations = { ...stableMetadata.annotations }
      delete stableMetadata.annotations[revisionKey]
      if (!Object.keys(stableMetadata.annotations).length) delete stableMetadata.annotations
    }
    // Only versions are public. The replay and movement checks use in-memory objects and fingerprints.
    entries.set(id, {
      uid, generation, resourceVersion, object,
      status: stateDigest(status), hasStatusController: controllerEntries.length > 0,
      stable: stateDigest({ ...body, metadata: stableMetadata }),
      controller: stateDigest([
        status,
        revision, // guard: procedure-controller-revision-digest
        orderEntries(controllerEntries), // guard: procedure-controller-entries-digest
      ]),
      ownership: stateDigest(orderEntries(main)),
      foreign: stateDigest(orderEntries(main.filter((entry) => !isMainApply(entry, PROCEDURE_MANAGER)))),
      handoverForeign: stateDigest(orderEntries(main.filter((entry) => !isMainApply(entry, handoverManager)))),
    })
  }
  return entries
}

function publicVersions(entries) {
  return Object.fromEntries([...entries].map(([id, { generation, resourceVersion }]) => [id, { generation, resourceVersion }]))
}

function sameVersion(a, b) {
  return a.uid === b.uid && a.generation === b.generation && a.resourceVersion === b.resourceVersion
}

function movement(before, after, phase, applied = [], manager) {
  const attributed = new Map()
  for (const [id, next] of after) {
    const prior = before.get(id)
    if (sameVersion(prior, next)) continue // guard: procedure-same-version
    if (!applied.includes(id) || prior.uid !== next.uid) stop(phase, 'continuity movement ' + id) // guard: procedure-movement
    const delta = next.generation - prior.generation
    if ((prior.generation === null) !== (next.generation === null)) stop(phase, 'unexplained apply generation ' + id) // guard: procedure-apply-generation-null
    if (delta < 0) stop(phase, 'unexplained apply generation ' + id) // guard: procedure-apply-generation-backwards
    if (delta > (manager === PROCEDURE_MANAGER ? 1 : 0)) stop(phase, 'unexplained apply generation ' + id) // guard: procedure-apply-generation
    const foreignKey = manager === handoverManager ? 'handoverForeign' : 'foreign'
    // Same-name writes and same-second rewrites by a foreign owner already in the
    // baseline can hide in managedFields; the dry-run checks the applied paths.
    // A foreign write before the apply commits that the apply overwrites is an accepted residual.
    if (prior.status !== next.status && !next.hasStatusController) stop(phase, 'foreign status movement ' + id) // guard: procedure-status-unowned
    if (prior[foreignKey] !== next[foreignKey]) stop(phase, 'foreign apply movement ' + id) // guard: procedure-foreign-owner
    if (manager && manager !== PROCEDURE_MANAGER && prior.stable !== next.stable) stop(phase, 'unattributed apply movement ' + id) // guard: procedure-attribution-handover-value
    if (!manager && prior.ownership !== next.ownership) stop(phase, 'unattributed apply movement ' + id) // guard: procedure-attribution-closing-ownership
    if (prior.ownership === next.ownership && prior.controller === next.controller) stop(phase, 'unattributed apply movement ' + id) // guard: procedure-attribution
    if (prior.stable !== next.stable && prior.ownership === next.ownership) stop(phase, 'unattributed apply movement ' + id) // guard: procedure-attribution-value
    attributed.set(id, next)
  }
  return publicVersions(attributed)
}

function openPhaseShell(wrapper, env, phase) {
  const child = spawn('bash', ['--noprofile', '--norc', '-s'], {
    env, stdio: ['pipe', 'pipe', 'pipe'],
  })
  let pending
  let stdout = '', stderr = ''
  let broken = false
  const fail = () => {
    broken = true
    pending?.reject(new ProcedureStop(phase, 'phase shell failed'))
  }
  const receive = () => {
    // Output beyond 32 MiB marks the shell broken without killing it.
    if (stdout.length + stderr.length > 32 * 1024 * 1024) return fail()
    const endStatus = stdout.indexOf('\0')
    const endOutput = stdout.indexOf('\0', endStatus + 1)
    const endError = stderr.indexOf('\0')
    if (endStatus < 0 || endOutput <= endStatus || endError < 0) return
    const result = {
      status: Number(stdout.slice(0, endStatus)),
      stdout: stdout.slice(endStatus + 1, endOutput),
      stderr: stderr.slice(0, endError),
    }
    stdout = stdout.slice(endOutput + 1)
    stderr = stderr.slice(endError + 1)
    pending?.accept(result)
  }
  child.on('error', fail)
  child.stdin.on('error', fail)
  child.on('close', fail)
  child.stdout.setEncoding('utf8').on('data', (chunk) => {
    stdout += chunk
    receive()
  })
  child.stderr.setEncoding('utf8').on('data', (chunk) => {
    stderr += chunk
    receive()
  })
  // These shell options wrap the extracted fence. The fence defines gate() and k().
  child.stdin.write('set -Euo pipefail; set -C; umask 077\n' + wrapper)
  return {
    get usable() { return !broken },
    async run(text, prefix = '') {
      if (broken) stop(phase, 'phase shell failed')
      try {
        return await new Promise((accept, reject) => {
          pending = { accept, reject }
          child.stdin.write(`REHEARSAL_RC=0
REHEARSAL_OUTPUT=$(
  REHEARSAL_COMMAND_RC=0
  (
${prefix}${text}
  ) || REHEARSAL_COMMAND_RC=$?
  printf '.'
  exit "$REHEARSAL_COMMAND_RC"
) || REHEARSAL_RC=$?
printf '%s\\0%s\\0' "$REHEARSAL_RC" "${'$'}{REHEARSAL_OUTPUT%.}"
printf '\\0' >&2
`)
        })
      } finally {
        pending = undefined
      }
    },
    close() { child.stdin.end() },
  }
}

async function checkpoint(shell, phase) {
  const { status, stdout } = await shell.run(CONTINUITY_READ.text)
  if (status !== 0) stop(phase, 'continuity read failed') // guard: procedure-read-status
  let found
  try { found = versions(JSON.parse(stdout)) } catch { stop(phase, 'invalid continuity response') } // guard: procedure-read-format
  if (found.size !== tracked.length) stop(phase, 'incomplete continuity response') // guard: procedure-read-complete
  return found
}

// L225 derives a read-only SSA replay from the reviewed apply. H/undo's
// gate supplies the resourceVersion from its snapshot and explicitly disables force.
const APPLIED_CONFIGURATION_READ = 'apply --server-side --dry-run=server'
// Confirm the wrapped form against real kubectl 1.34 output in the M5 live run.
const conflict = /^(?:Error from server \(Conflict\):|error: (?:Apply failed with \d+ conflicts?:|Operation cannot be fulfilled on [\w./-]+ "[^"\r\n]+": the object has been modified))/m
const applyEntry = (object, manager) => object.metadata.managedFields?.find((entry) => isMainApply(entry, manager))
const drift = (phase) => stop(phase, 'applied configuration drift')

// The M5 live run must confirm the fixture's replay behaviour on the packaged artifacts.
async function verifyApplied(shell, phase, artifact, id, live, manager, record, evidence) {
  const request = JSON.parse(readFileSync(artifact, 'utf8')) // The reviewed package emits JSON.
  const handover = manager === handoverManager
  let scratch
  try {
    let input = artifact
    if (handover || Object.hasOwn(request.metadata, 'resourceVersion')) { // guard: procedure-replay-versioned
      const root = tmpdir()
      if (!isAbsolute(root)) refusal(phase, 'private output must be absolute', true) // guard: procedure-replay-private-path
      refuseOutput(root, phase, true, evidence, { existing: true }) // guard: procedure-replay-private-root
      scratch = mkdtempSync(join(root, 'ok170-procedure-replay-'))
      chmodSync(scratch, 0o700)
      input = join(scratch, 'request.json')
      request.metadata.resourceVersion = live.resourceVersion
      writePrivate(input, prettyJson(request))
    }
    record.appliedConfiguration = { derived: CONTINUITY_READ.line, object: id }
    const { status, stdout, stderr } = await shell.run(
      `k --request-timeout=10s ${APPLIED_CONFIGURATION_READ}${handover ? ' --force-conflicts=false' : ''} --field-manager=${manager} -f ${shellQuote(input)} --show-managed-fields -o json`, // guard: procedure-replay-timeout
    )
    record.appliedConfiguration.status = status
    if (status !== 0 && conflict.test(stderr)) drift(phase) // guard: procedure-replay-conflict
    if (status !== 0) stop(phase, 'applied configuration read failed') // guard: procedure-replay-status
    let replay
    try {
      const found = versions(JSON.parse(stdout))
      if (found.size === 1) replay = found.get(id) // guard: procedure-replay-size
    } catch { /* Invalid server result. */ }
    if (!replay || !Array.isArray(replay.object.metadata.managedFields)) stop(phase, 'invalid applied configuration response') // guard: procedure-replay-identity
    if (replay.uid !== live.uid) stop(phase, 'invalid applied configuration response') // guard: procedure-replay-uid
    // Release has no Apply entry on either side. Its handover movement check covers value drift.
    const actual = applyEntry(live.object, manager)
    const expected = applyEntry(replay.object, manager)
    if (stateDigest(actual?.fieldsV1 ?? null) !== stateDigest(expected?.fieldsV1 ?? null)) drift(phase) // guard: procedure-replay-fields
    if (expected) {
      const liveValues = stateDigest(referencePartial(live.object, {}, expected.fieldsV1, []))
      const replayValues = stateDigest(referencePartial(replay.object, {}, expected.fieldsV1, []))
      if (liveValues !== replayValues) drift(phase) // guard: procedure-replay-values
    }
  } finally {
    if (scratch) rmSync(scratch, { recursive: true, force: true })
  }
}

// Checks must honour the AbortSignal (M5c); a check that ignores it can keep running.
async function runCheck(check, timeout, phase, timeoutReason = 'phase check timed out') {
  const controller = new AbortController()
  if (timeout === Infinity) return check(controller.signal)
  let timer
  try {
    return await Promise.race([
      Promise.resolve().then(() => check(controller.signal)),
      new Promise((_, reject) => {
        const expire = () => {
          reject(new ProcedureStop(phase, timeoutReason))
          controller.abort()
        }
        timer = setTimeout(expire, timeout) // guard: procedure-check-timeout
      }),
    ])
  } finally { clearTimeout(timer) }
}

export function writeCommands(phaseDir, commands, permittedNames) {
  if (commands.some((names) => names.some((name) => typeof name !== 'string' || !/^[A-Z][A-Z_0-9]*$/.test(name) || !permittedNames.has(name)))) throw new Error('invalid commands.txt entry') // guard: procedure-command-evidence
  writePrivate(join(phaseDir, 'commands.txt'), commands.map((names) => names.join(' ')).join('\n') + '\n')
}

function writePhase(phaseDir, commands, permittedNames, exits, timings, output) {
  writeCommands(phaseDir, commands, permittedNames)
  writePrivate(join(phaseDir, 'exit-codes.json'), prettyJson(exits))
  writePrivate(join(phaseDir, 'timings.json'), prettyJson(timings))
  writePrivate(join(phaseDir, 'outputs', 'continuity.json'), prettyJson(output))
}

/**
 * One runner per execution. A phase uses one Bash child and a fixed environment.
 * Optional checks receive private stdout, an AbortSignal and private step metadata.
 * beforeApply rechecks the target and marker. onAttempt runs immediately before
 * sending a change request, including requests whose response is later lost.
 *
 * Pass the returned latchStop hook to checks and sessions used outside runPhase.
 * The returned function exposes rebaseline(reason) for abort routing. A
 * failed read leaves the previous baseline intact and the STOP records it.
 */
export function createProcedure({ reviewedCheckout, gateSha256, kubeconfig, outputDir, beforeApply }) {
  kubeconfigPath(kubeconfig) // guard: procedure-kubeconfig
  const claimed = new Set()
  let baseline, trustedWrapper, trustedEnv
  let active = false
  let postUndo = false
  // Continuity and the exit-class split are per runner; M5d/M5e share it
  // across all phases. M5d owns continuity from seed to the first opening read.
  let changeAttempted = false
  let latchedStop = false, latchReason, rebaselineOrdinal = 0

  function shellEnv() {
    return {
      PATH: process.env.PATH, HOME: process.env.HOME, KUBECONFIG: kubeconfig,
      REVIEWED_CHECKOUT: reviewedCheckout, GATE_SHA256: gateSha256,
    }
  }

  // Reading after a failure records a candidate. Only rebaseline commits it.
  async function refresh(reason, shell) {
    const record = { derived: CONTINUITY_READ.line, rebaseline: true, reason }
    let reader
    try {
      reader = shell?.usable ? shell : openPhaseShell(trustedWrapper, trustedEnv, 'procedure')
      const found = await checkpoint(reader, 'procedure')
      record.versions = publicVersions(found)
      return { record, found }
    } catch {
      record.rebaseline = false
    } finally {
      if (reader !== shell) reader?.close()
    }
    return { record }
  }

  async function runPhase(id, steps, env = {}, options = {}) {
    let kind, optionsFailure
    try { kind = options.kind } catch { optionsFailure = new ProcedureStop('procedure', 'invalid phase options') }
    if (latchedStop && kind !== 'abort') refusal('procedure', 'abort phase required', changeAttempted) // guard: procedure-stop-latch
    if (active) { // guard: procedure-phase-active
      latchedStop = true // guard: procedure-latch-active
      latchReason ??= 'STOP procedure phase active'
      refusal('procedure', 'phase active', changeAttempted)
    }
    const priorLatch = latchedStop
    const checkConcurrentFailure = () => {
      if (!priorLatch && latchedStop) stop('procedure', 'phase active') // guard: procedure-concurrent-step
    }
    active = true
    let phaseDir, shell, planned, permittedNames, failure
    let callerCheckFailed = false
    const commands = [], exits = [], output = []
    const timings = { boundSeconds: null, steps: [] }
    const start = performance.now()
    const elapsed = () => Math.ceil(performance.now() - start)
    const phaseBudget = () => timings.boundSeconds === null ? Infinity : timings.boundSeconds * 1000 - elapsed()
    try {
      if (optionsFailure) throw optionsFailure // guard: procedure-phase-options
      const knownKind = typeof kind === 'string' && Object.hasOwn(PHASE_BOUNDS, kind)
      if (kind !== undefined && kind !== 'abort' && !knownKind) refusal('procedure', 'unknown phase kind', changeAttempted) // guard: procedure-unknown-kind
      timings.boundSeconds = knownKind ? PHASE_BOUNDS[kind].bound : null // guard: procedure-phase-kind
      if (!validId(id)) refusal('procedure', 'invalid phase id', changeAttempted) // guard: procedure-phase-id
      if (claimed.has(id)) refusal(id, 'phase id reused', changeAttempted) // guard: procedure-phase-reuse
      if (id === 'ph2' && !postUndo) refusal(id, 'fresh post-pu baseline required', changeAttempted) // guard: procedure-ph2
      postUndo = false

      const wrapper = loadWrapper(reviewedCheckout, changeAttempted)
      env = { ...env }
      planned = planSteps(id, steps, env, changeAttempted)
      if (kind === 'abort' && planned.some(({ id }) => !abortCommands.has(id))) refusal(id, 'command forbidden in abort', changeAttempted) // guard: run-abort-command
      if (planned.some(({ entry }) => entry.changes.length) && typeof beforeApply !== 'function') refusal(id, 'target check required', changeAttempted) // guard: procedure-target
      const handover = planned.find(({ id }) => id === 'release' || id === 'adopt')
      timings.boundSeconds ??= handover ? PHASE_BOUNDS[handover.id === 'release' ? 'handover' : 'handover-undo'].bound : null
      permittedNames = new Set(planned.flatMap(({ names }) => names))
      const dir = resolve(outputDir, 'phase-' + id)
      refuseOutput(dir, id, changeAttempted)
      const evidence = lstatSync(dirname(dir))
      for (const { entry } of planned) {
        for (const name of outputPathNames(entry.text)) {
          if (!isAbsolute(env[name])) refusal(id, 'private output must be absolute', changeAttempted) // guard: procedure-private-path
          refuseOutput(env[name], id, changeAttempted, evidence)
        }
      }
      try { mkdirSync(dir, { mode: 0o700 }) }
      catch (error) {
        if (error.code === 'EEXIST') refusal(id, 'output exists', changeAttempted)
        throw error
      }
      phaseDir = dir
      claimed.add(id)
      mkdirSync(join(dir, 'outputs'), { mode: 0o700 })
      trustedWrapper = wrapper
      trustedEnv = shellEnv()

      const phaseEnvironment = { ...trustedEnv, ...env }
      if (planned.some(({ entry }) => shellCommand(entry).prefix)) phaseEnvironment.PROCEDURE_MANAGER = PROCEDURE_MANAGER
      for (const step of planned) {
        const { id: commandId, entry, check, onAttempt, rollout, names, artifact } = step
        const stepStart = elapsed()
        const bound = entry.bound ?? timings.boundSeconds
        const budget = () => Math.min(phaseBudget(), bound === null ? Infinity : bound * 1000 - (elapsed() - stepStart))
        const record = { command: commandId, line: entry.line, derived: CONTINUITY_READ.line }
        output.push(record)
        try {
          checkConcurrentFailure()
          if (entry.changes.length) {
            try { await runCheck((signal) => beforeApply?.(signal, budget), budget(), id) } catch (error) {
              if (error instanceof ProcedureStop || error instanceof ProcedureRefusal) throw error
              const phase = changeAttempted ? id : 'target'
              const reason = changeAttempted ? 'target recheck failed' : 'phase recheck failed'
              refusal(phase, reason, changeAttempted) // guard: procedure-target-after-change
            }
          }
          validateInputs(step, env, id, changeAttempted) // guard: procedure-artifact-phase
          shell ??= openPhaseShell(wrapper, phaseEnvironment, id)
          const before = await checkpoint(shell, id)
          record.before = publicVersions(before)
          if (priorLatch && !baseline) stop(id, 'abort rebaseline required') // guard: procedure-abort-no-baseline
          if (baseline) movement(baseline, before, id) // guard: procedure-open-baseline
          baseline = before
          if (budget() <= 0) stop(id, 'time bound exceeded before command') // guard: procedure-start-bound
          checkConcurrentFailure()
          const { text, prefix } = shellCommand(entry)
          commands.push(names)
          const exit = text ? { command: commandId, status: null } : { command: commandId, derived: entry.line }
          exits.push(exit)
          if (entry.changes.length) {
            onAttempt?.()
            changeAttempted = true
          }
          // Bounds govern convergence. A change request may already have landed,
          // so always wait for it to return and record the closing read.
          const result = text ? await shell.run(text, prefix) : { stdout: '', stderr: '' }
          const stderrNonEmpty = result.stderr.length !== 0
          if (text) Object.assign(exit, { status: result.status, stderrNonEmpty })
          let returned = before
          let stepFailure
          try {
            if (entry.changes.length) {
              returned = await checkpoint(shell, id)
              record.returned = publicVersions(returned)
              const manager = commandId === 'release' || commandId === 'adopt' ? handoverManager : PROCEDURE_MANAGER
              // H and undo use the manager explicitly named by the reviewed gate.
              // Its ownership exception ends with this read.
              record.duringApply = movement(before, returned, id, entry.changes, manager)
              if (result.status === 0) {
                for (const object of entry.changes) await verifyApplied(shell, id, env[artifact], object, returned.get(object), manager, record, evidence)
              }
            }
            const remaining = budget()
            const checkAllowed = (!text || result.status === 0) && check
            if (checkAllowed && rollout && remaining < 16_000) stop(id, 'rollout budget exhausted') // guard: procedure-rollout-budget
            if (checkAllowed && remaining > 0) {
              let timeoutReason
              if (rollout) timeoutReason = 'read or gate failed' // guard: run-rollout-check-timeout
              const metadata = { stderrNonEmpty, before: record.before, ...(rollout && { remainingMs: remaining }) }
              try { await runCheck((signal) => check(result.stdout, signal, metadata), remaining, id, timeoutReason) }
              catch (error) {
                callerCheckFailed = true
                if (!(error instanceof ProcedureStop || error instanceof ProcedureRefusal)) stop(id, 'step check failed ' + commandId) // guard: procedure-caller-check-stop
                throw error
              }
            }
          } catch (error) {
            stepFailure = callerCheckFailed || error instanceof ProcedureStop ? error : new ProcedureStop(id, 'step check failed ' + commandId)
          }
          const exceeded = budget() <= 0
          let after
          try { after = await checkpoint(shell, id) }
          catch (error) { throw stepFailure ?? error }
          record.after = publicVersions(after)
          if (text && result.status !== 0) stop(id, 'command failed ' + commandId) // guard: procedure-command-status
          if (stepFailure) throw stepFailure // guard: procedure-step-check
          record.attributed = movement(returned, after, id, entry.changes)
          if (exceeded) stop(id, 'time bound exceeded') // guard: procedure-time-bound
          baseline = after
        } finally {
          timings.steps.push({ command: commandId, line: entry.line, elapsedMs: elapsed() - stepStart, boundSeconds: bound })
        }
      }
      checkConcurrentFailure()
      postUndo = id === 'pu' && planned.some(({ id }) => id === 'adopt')
    } catch (error) {
      failure = error instanceof ProcedureRefusal || error instanceof ProcedureStop ? error
        : new ProcedureStop(validId(id) ? id : 'procedure', 'operation failed')
    } finally {
      try {
        const hasAbortReader = Boolean(shell) // guard: procedure-abort-read-shell
        const hadChange = changeAttempted // guard: procedure-abort-read-change
        if (failure && (hasAbortReader || hadChange)) { // guard: procedure-abort-read
          const { record } = await refresh(failure.message, shell)
          output.push(record)
          failure.abortBaseline = record // guard: procedure-abort-record
        }
        if (phaseDir) writePhase(phaseDir, commands, permittedNames, exits, { ...timings, elapsedMs: elapsed() }, output)
      } catch {
        if (failure) {
          failure = Object.assign(new ProcedureStop(id, 'evidence write failed after ' + failure.message), {
            cause: failure, abortBaseline: failure.abortBaseline,
          })
        } else {
          failure = new ProcedureStop(id, 'write failed')
          failure.abortBaseline = (await refresh(failure.message, shell)).record
        }
      } finally {
        shell?.close()
        active = false
      }
    }
    if (failure) {
      latchedStop = true // guard: procedure-latch-stop
      latchReason = failure.message
      if (changeAttempted) throw Object.assign(failure, { code: 'OK170_PHASE_STOP' }) // guard: procedure-post-change-exit
      const error = new ProcedureRefusal(failure.message, { cause: failure.cause }) // guard: procedure-stop-exit-class
      error.abortBaseline = failure.abortBaseline
      throw error
    }
    return output
  }

  runPhase.latchStop = (error) => {
    latchedStop = true // guard: procedure-external-latch
    latchReason ??= error.message
    if (!changeAttempted) return new ProcedureRefusal(error.message) // guard: procedure-external-exit-class
    return error
  }
  runPhase.changeAttempted = () => changeAttempted
  runPhase.rebaseline = async (reason) => {
    if (!latchedStop || !trustedWrapper) refusal('procedure', 'rebaseline unavailable', changeAttempted) // guard: procedure-rebaseline
    if (active) refusal('procedure', 'phase active', changeAttempted) // guard: procedure-rebaseline-active
    if (typeof reason !== 'string' || !reason.trim()) refusal('procedure', 'rebaseline reason required', changeAttempted) // guard: procedure-rebaseline-reason
    active = true
    const previous = baseline
    try {
      const { record: refreshed, found } = await refresh(reason)
      if (!found) stop('procedure', 'rebaseline read failed') // guard: procedure-rebaseline-read
      const record = {
        ...refreshed, stop: latchReason,
        before: previous ? publicVersions(previous) : null,
        after: refreshed.versions,
      }
      const path = resolve(outputDir, `rebaseline-${rebaselineOrdinal + 1}.json`)
      try {
        refuseOutput(path, 'procedure', changeAttempted) // guard: procedure-rebaseline-output
        writePrivate(path, prettyJson(record)) // guard: procedure-rebaseline-write-order
      } catch {
        stop('procedure', 'rebaseline evidence write failed')
      }
      baseline = found
      rebaselineOrdinal++
      return record
    } finally { active = false }
  }
  return runPhase
}
