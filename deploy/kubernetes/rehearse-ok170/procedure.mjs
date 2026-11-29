import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  closeSync, fchmodSync, lstatSync, mkdirSync, openSync,
  readFileSync, writeFileSync,
} from 'node:fs'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { kubeconfigPath } from './config.mjs'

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
export const PHASE_BOUNDS = Object.freeze({ handover: command(195, 'H', { bound: 600 }), 'handover-undo': command(214, 'Undo H', { bound: 600 }) })

const tracked = [
  'Deployment/ok-console', 'Deployment/observed-state-producer', 'Service/observed-state-producer',
  'ConfigMap/observed-state-producer-cluster-observations', 'Ingress/ok-console',
]
const variableNames = (text) => [...new Set([...text.matchAll(/"\$([A-Z][A-Z_0-9]*)"/g)].map((match) => match[1]))]
const outputPathNames = (text) => [...text.matchAll(/>"\$([A-Z][A-Z_0-9]*)"/g)].map((match) => match[1])
const validId = (id) => typeof id === 'string' && /^[a-z][a-z0-9-]*$/.test(id)
const json = (value) => JSON.stringify(value, null, 2) + '\n'

export class ProcedureStop extends Error {
  constructor(phase, reason) {
    super(`STOP ${phase} ${reason}`)
    this.code = 'OK170_PHASE_STOP'
  }
}

const stop = (phase, reason) => { throw new ProcedureStop(phase, reason) }
class ProcedureRefusal extends Error {}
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
  if (!fence || createHash('sha256').update(fence).digest('hex') !== WRAPPER_SHA256) refusal('procedure', 'wrapper-drift', changeAttempted) // guard: procedure-wrapper
  return fence
}

function refuseOutput(path, phase, changed, evidence) {
  for (let p = path; ; p = dirname(p)) {
    const stat = lstatSync(p, { throwIfNoEntry: false })
    if (stat?.isSymbolicLink()) refusal(phase, 'symlink output', changed) // guard: procedure-output-link
    if (evidence && p === path && stat) refusal(phase, 'output exists', changed) // guard: procedure-output-exists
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

function planSteps(phase, steps, env, changed) {
  if (!Array.isArray(steps) || steps.length === 0) refusal(phase, 'steps required', changed) // guard: procedure-steps
  const planned = steps.map(({ command: id, check }) => {
    if (typeof id !== 'string' || !Object.hasOwn(COMMANDS, id)) refusal(phase, 'unreviewed command', changed) // guard: procedure-command
    const entry = COMMANDS[id]
    return { id, entry, check, names: variableNames(entry.text) }
  })
  const required = new Set(planned.flatMap(({ names }) => names))
  if ([...required].some((name) => !Object.hasOwn(env, name) || typeof env[name] !== 'string' || !env[name].trim())) refusal(phase, 'missing procedure environment', changed) // guard: procedure-env-missing
  if (Object.keys(env).some((name) => !required.has(name))) refusal(phase, 'extra procedure environment', changed) // guard: procedure-env-extra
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

// /status identifies the status writer for both Apply and Update. Kubernetes
// 1.34's Deployment controller also writes the rollout revision via UpdateStatus.
// Attribute that one annotation only to kube-controller-manager's /status Update.
function ownsControllerRevision(kind, entry) {
  return kind === 'Deployment' && entry.subresource === 'status'
    && entry.manager === 'kube-controller-manager' && entry.operation === 'Update'
    && Object.hasOwn(entry.fieldsV1?.['f:metadata']?.['f:annotations'] ?? {}, 'f:' + revisionKey) // guard: procedure-controller-writer
}

function mainOwnership(entry, ownsRevision) {
  if (entry.subresource !== 'status') return entry // guard: procedure-status-writer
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
  const { time: _time, ...owner } = entry
  return Object.keys(fieldsV1).length ? { ...owner, fieldsV1 } : null
}

const isMainApply = (entry, manager) => entry.manager === manager && entry.operation === 'Apply' && !entry.subresource
const handoverManager = 'ok-173-breakglass'

function versions(document) {
  const objects = document.kind === 'List' ? document.items : [document]
  const entries = new Map()
  for (const { kind, metadata, status = null, ...body } of objects) {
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
      const ownsRevision = ownsControllerRevision(kind, entry)
      controllerOwnsRevision ||= ownsRevision
      const ownership = mainOwnership(entry, ownsRevision)
      if (ownership) main.push(ownership)
      if (entry.subresource === 'status') controllerEntries.push(entry)
    }
    const revision = controllerOwnsRevision ? stableMetadata.annotations?.[revisionKey] : undefined
    if (revision !== undefined) {
      stableMetadata.annotations = { ...stableMetadata.annotations }
      delete stableMetadata.annotations[revisionKey]
      if (!Object.keys(stableMetadata.annotations).length) delete stableMetadata.annotations
    }
    // Only versions are public. Keep value and ownership fingerprints in memory.
    entries.set(id, {
      uid, generation, resourceVersion,
      stable: stateDigest({ ...body, metadata: stableMetadata }),
      controller: stateDigest([status, revision, orderEntries(controllerEntries)]),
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
    if ((prior.generation === null) !== (next.generation === null) || delta < 0 || delta > (manager === PROCEDURE_MANAGER ? 1 : 0)) stop(phase, 'unexplained apply generation ' + id) // guard: procedure-apply-generation
    const foreignKey = manager === handoverManager ? 'handoverForeign' : 'foreign'
    // A write using the approved procedure manager name cannot be distinguished
    // from the approved apply by managedFields alone.
    if (prior[foreignKey] !== next[foreignKey]) stop(phase, 'foreign apply movement ' + id) // guard: procedure-foreign-owner
    if ((manager !== PROCEDURE_MANAGER && prior.stable !== next.stable)
      || (!manager && prior.ownership !== next.ownership)
      || (prior.ownership === next.ownership && prior.controller === next.controller)
      || (prior.stable !== next.stable && prior.ownership === next.ownership)) stop(phase, 'unattributed apply movement ' + id) // guard: procedure-attribution
    attributed.set(id, next)
  }
  return publicVersions(attributed)
}

function openPhaseShell(wrapper, env, phase) {
  const child = spawn('bash', ['--noprofile', '--norc', '-s'], {
    env, stdio: ['pipe', 'pipe', 'ignore'],
  })
  let pending
  let buffer = ''
  let broken = false
  const fail = () => {
    broken = true
    pending?.reject(new ProcedureStop(phase, 'phase shell failed'))
  }
  child.on('error', fail)
  child.stdin.on('error', fail)
  child.on('close', fail)
  child.stdout.setEncoding('utf8').on('data', (chunk) => {
    buffer += chunk
    if (buffer.length > 32 * 1024 * 1024) return fail()
    const endStatus = buffer.indexOf('\0')
    const endOutput = buffer.indexOf('\0', endStatus + 1)
    if (endStatus >= 0 && endOutput > endStatus) {
      const result = { status: Number(buffer.slice(0, endStatus)), stdout: buffer.slice(endStatus + 1, endOutput) }
      buffer = buffer.slice(endOutput + 1)
      pending?.accept(result)
    }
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

async function runCheck(check, timeout, phase) {
  const controller = new AbortController()
  if (timeout === Infinity) return check(controller.signal)
  let timer
  try {
    return await Promise.race([
      Promise.resolve().then(() => check(controller.signal)),
      new Promise((_, reject) => {
        const expire = () => {
          reject(new ProcedureStop(phase, 'phase check timed out'))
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
  writePrivate(join(phaseDir, 'exit-codes.json'), json(exits))
  writePrivate(join(phaseDir, 'timings.json'), json(timings))
  writePrivate(join(phaseDir, 'outputs', 'continuity.json'), json(output))
}

/**
 * One runner per execution. A phase uses one Bash child and a fixed environment.
 * Optional checks receive in-memory stdout and an AbortSignal. Before every
 * change the caller must recheck the target and its marker.
 *
 * The returned function exposes rebaseline(reason) for abort routing. A
 * failed read leaves the previous baseline intact and the STOP records it.
 */
export function createProcedure({ reviewedCheckout, gateSha256, kubeconfig, outputDir, beforeApply }) {
  kubeconfigPath(kubeconfig) // guard: procedure-kubeconfig
  const claimed = new Set()
  let baseline, trustedWrapper, trustedEnv
  let active = false
  let postUndo = false
  let changeAttempted = false

  function shellEnv() {
    return {
      PATH: process.env.PATH, HOME: process.env.HOME, KUBECONFIG: kubeconfig,
      REVIEWED_CHECKOUT: reviewedCheckout, GATE_SHA256: gateSha256,
    }
  }

  async function refresh(reason, shell) {
    const record = { derived: CONTINUITY_READ.line, rebaseline: true, reason }
    let reader
    try {
      reader = shell?.usable ? shell : openPhaseShell(trustedWrapper, trustedEnv, 'procedure')
      baseline = await checkpoint(reader, 'procedure')
      record.versions = publicVersions(baseline)
    } catch {
      record.rebaseline = false
    } finally {
      if (reader !== shell) reader?.close()
    }
    return record
  }

  async function runPhase(id, steps, env = {}, { kind } = {}) {
    if (active) refusal('procedure', 'phase active', changeAttempted) // guard: procedure-phase-active
    active = true
    let phaseDir, shell, planned, permittedNames, failure
    const commands = [], exits = [], output = []
    const timings = { boundSeconds: Object.hasOwn(PHASE_BOUNDS, kind) ? PHASE_BOUNDS[kind].bound : null, steps: [] } // guard: procedure-phase-kind
    const start = performance.now()
    const elapsed = () => Math.ceil(performance.now() - start)
    const phaseBudget = () => timings.boundSeconds === null ? Infinity : timings.boundSeconds * 1000 - elapsed()
    try {
      if (!validId(id)) refusal('procedure', 'invalid phase id', changeAttempted) // guard: procedure-phase-id
      if (claimed.has(id)) refusal(id, 'phase id reused', changeAttempted) // guard: procedure-phase-reuse
      if (id === 'ph2' && !postUndo) refusal(id, 'fresh post-pu baseline required', changeAttempted) // guard: procedure-ph2
      postUndo = false

      const wrapper = loadWrapper(reviewedCheckout, changeAttempted)
      env = { ...env }
      planned = planSteps(id, steps, env, changeAttempted)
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
      for (const { id: commandId, entry, check, names } of planned) {
        const stepStart = elapsed()
        const bound = entry.bound ?? timings.boundSeconds
        const budget = () => Math.min(phaseBudget(), bound === null ? Infinity : bound * 1000 - (elapsed() - stepStart))
        const record = { command: commandId, line: entry.line, derived: CONTINUITY_READ.line }
        output.push(record)
        try {
          if (entry.changes.length) {
            if (typeof beforeApply !== 'function') refusal(id, 'target check required', changeAttempted) // guard: procedure-target
            try { await runCheck((signal) => beforeApply?.(signal), budget(), id) } catch (error) {
              if (error instanceof ProcedureStop) throw error
              if (changeAttempted) stop(id, 'target recheck failed') // guard: procedure-target-stop-code
              refusal('target', 'phase recheck failed') // guard: procedure-target-after-change
            }
          }
          shell ??= openPhaseShell(wrapper, phaseEnvironment, id)
          const before = await checkpoint(shell, id)
          record.before = publicVersions(before)
          if (baseline) movement(baseline, before, id) // guard: procedure-open-baseline
          if (budget() <= 0) stop(id, 'time bound exceeded before command') // guard: procedure-start-bound
          const { text, prefix } = shellCommand(entry)
          commands.push(names)
          const exit = { command: commandId, status: null }
          exits.push(exit)
          if (entry.changes.length) changeAttempted = true
          // Bounds govern convergence. A change request may already have landed,
          // so always wait for it to return and record the closing read.
          const result = await shell.run(text, prefix)
          exit.status = result.status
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
            }
            const remaining = budget()
            if (result.status === 0 && check && remaining > 0) {
              await runCheck((signal) => check(result.stdout, signal), remaining, id)
            }
          } catch (error) {
            stepFailure = error instanceof ProcedureStop ? error : new ProcedureStop(id, 'step check failed ' + commandId)
          }
          const exceeded = budget() <= 0
          let after
          try { after = await checkpoint(shell, id) }
          catch (error) { throw stepFailure ?? error }
          record.after = publicVersions(after)
          if (result.status !== 0) stop(id, 'command failed ' + commandId) // guard: procedure-command-status
          if (stepFailure) throw stepFailure // guard: procedure-step-check
          record.attributed = movement(returned, after, id, entry.changes)
          if (exceeded) stop(id, 'time bound exceeded') // guard: procedure-time-bound
          baseline = after
        } finally {
          timings.steps.push({ command: commandId, line: entry.line, elapsedMs: elapsed() - stepStart, boundSeconds: bound })
        }
      }
      postUndo = id === 'pu' && planned.some(({ id }) => id === 'adopt')
    } catch (error) {
      failure = error instanceof ProcedureRefusal || error instanceof ProcedureStop ? error
        : new ProcedureStop(validId(id) ? id : 'procedure', 'operation failed')
    } finally {
      try {
        if (failure && (shell || changeAttempted)) { // guard: procedure-abort-read
          const record = await refresh(failure.message, shell)
          output.push(record)
          failure.abortBaseline = record // guard: procedure-abort-record
        }
        if (phaseDir) writePhase(phaseDir, commands, permittedNames, exits, { ...timings, elapsedMs: elapsed() }, output)
      } catch {
        if (!failure) {
          failure = new ProcedureStop(id, 'write failed')
          failure.abortBaseline = await refresh(failure.message, shell)
        }
      } finally {
        shell?.close()
        active = false
      }
    }
    if (failure) {
      if (changeAttempted) throw failure
      const error = new ProcedureRefusal(failure.message)
      error.abortBaseline = failure.abortBaseline
      throw error
    }
    return output
  }

  runPhase.rebaseline = async (reason) => {
    if (active || !trustedWrapper) refusal('procedure', 'rebaseline unavailable', changeAttempted) // guard: procedure-rebaseline
    active = true
    try { return await refresh(reason) }
    finally { active = false }
  }
  return runPhase
}
