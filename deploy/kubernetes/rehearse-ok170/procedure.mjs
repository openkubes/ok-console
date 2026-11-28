import { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  closeSync, fchmodSync, lstatSync, mkdirSync, mkdtempSync, openSync,
  readFileSync, rmSync, writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { kubeconfigPath } from './config.mjs'

// Exact bytes of lines 121–132 including their final LF, inside the Bash fence.
export const WRAPPER_SHA256 = '6359225b980d519eb52f8b2e0435e41305b97ceef4b8747972fdc6eb2354ecf5'
const procedurePath = 'docs/evidence/ok-170/maintenance-procedure.md'
const command = (line, text, { changes = [], bound = null } = {}) =>
  Object.freeze({ line, text, changes: Object.freeze(changes), bound })

export const DEFAULT_APPLY = command(96, 'k apply --server-side --field-manager="$PROCEDURE_MANAGER" -f "$ARTIFACT"')
export const PROCEDURE_MANAGER = 'ok-172-live' // L98
// Rollout, producer and route bounds come from L231–L234 and the anchored step rows.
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
  'initial-console': command(256, 'then -f "$C1_UPGRADE"', { changes: ['Deployment/ok-console', 'ConfigMap/observed-state-producer-cluster-observations'], bound: 300 }),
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

// L225 names all five continuity objects. kubectl returns a List of the named
// GETs in one invocation (each item retains its own resourceVersion).
export const CONTINUITY_READ = command(225, 'k get deployment/ok-console deployment/observed-state-producer service/observed-state-producer configmap/observed-state-producer-cluster-observations ingress/ok-console --show-managed-fields -o json')
export const PHASE_BOUNDS = Object.freeze({ ph1: command(195, 'H', { bound: 600 }), pu: command(214, 'Undo H', { bound: 600 }), ph2: command(195, 'H', { bound: 600 }) })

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
const wrapperDrift = (changeAttempted) => changeAttempted
  ? new ProcedureStop('procedure', 'wrapper-drift')
  : new ProcedureRefusal('STOP procedure wrapper-drift')

export function loadWrapper(reviewedCheckout, changeAttempted = false) {
  let fence
  try {
    // The reviewed fence also contains two standalone commands after k().
    // Split without trimming so even a line ending change invalidates the hash.
    const doc = readFileSync(join(reviewedCheckout, procedurePath), 'utf8')
    fence = /^```bash\r?\n(export KUBECTL_KUBERC[^\n]*\n[\s\S]*?)^kubectl version -o json\r?\nkubectl config current-context\r?\n```\r?$/m.exec(doc)?.[1]
  } catch { /* A missing procedure is wrapper drift too. */ }
  if (!fence || createHash('sha256').update(fence).digest('hex') !== WRAPPER_SHA256) throw wrapperDrift(changeAttempted) // guard: procedure-wrapper
  return fence
}

function refuseOutput(path, phase, evidence) {
  for (let p = path; ; p = dirname(p)) {
    const stat = lstatSync(p, { throwIfNoEntry: false })
    if (stat?.isSymbolicLink()) stop(phase, 'symlink output') // guard: procedure-output-link
    if (p === path && stat) stop(phase, 'output exists') // guard: procedure-output-exists
    if (stat && evidence && stat.dev === evidence.dev && stat.ino === evidence.ino) stop(phase, 'private output inside evidence') // guard: procedure-private-evidence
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

function planSteps(phase, steps, env) {
  if (!Array.isArray(steps) || steps.length === 0) stop(phase, 'steps required') // guard: procedure-steps
  const planned = steps.map(({ command: id, check }) => {
    if (typeof id !== 'string' || !Object.hasOwn(COMMANDS, id)) stop(phase, 'unreviewed command') // guard: procedure-command
    const entry = COMMANDS[id]
    return { id, entry, check, names: variableNames(entry.text) }
  })
  const required = new Set(planned.flatMap(({ names }) => names))
  if ([...required].some((name) => !Object.hasOwn(env, name) || typeof env[name] !== 'string' || !env[name].trim())) stop(phase, 'missing procedure environment') // guard: procedure-env-missing
  if (Object.keys(env).some((name) => !required.has(name))) stop(phase, 'extra procedure environment') // guard: procedure-env-extra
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

function mainOwnership(kind, entry) {
  if (entry.subresource === 'status') return []
  if (kind !== 'Deployment' || entry.manager !== 'kube-controller-manager' || entry.operation !== 'Update') return [entry]
  const main = structuredClone(entry)
  delete main.time
  const metadata = main.fieldsV1?.['f:metadata']
  const annotations = metadata?.['f:annotations']
  if (annotations && Object.hasOwn(annotations, 'f:' + revisionKey)) {
    delete annotations['f:' + revisionKey]
    if (!Object.keys(annotations).length) delete metadata['f:annotations']
    if (!Object.keys(metadata).length) delete main.fieldsV1['f:metadata']
    if (!Object.keys(main.fieldsV1).length) return []
  }
  return [main]
}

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
    // Keep private fingerprints so an unrelated spec, data or metadata write
    // cannot use an apply's status window. Neither fingerprint enters evidence.
    const stableMetadata = { ...metadata }
    delete stableMetadata.resourceVersion
    const managedFields = metadata.managedFields ?? []
    stableMetadata.managedFields = managedFields.flatMap((entry) => mainOwnership(kind, entry))
    const revision = kind === 'Deployment' ? stableMetadata.annotations?.[revisionKey] : undefined
    if (revision !== undefined) {
      stableMetadata.annotations = { ...stableMetadata.annotations }
      delete stableMetadata.annotations[revisionKey]
      if (!Object.keys(stableMetadata.annotations).length) delete stableMetadata.annotations
    }
    entries.set(id, {
      uid, generation, resourceVersion,
      stable: stateDigest({ ...body, metadata: stableMetadata }),
      controller: stateDigest([status, revision, managedFields.filter((entry) => entry.subresource === 'status')]),
    })
  }
  return entries
}

function publicVersions(entries) {
  return Object.fromEntries([...entries].map(([id, { generation, resourceVersion }]) => [id, { generation, resourceVersion }]))
}

function movement(before, after, allowed, phase) {
  const attributed = new Map()
  for (const [id, next] of after) {
    const prior = before.get(id)
    if (prior.uid === next.uid && prior.generation === next.generation && prior.resourceVersion === next.resourceVersion) continue
    if (!allowed.has(id) || prior.uid !== next.uid || prior.generation !== next.generation) stop(phase, 'continuity movement ' + id) // guard: procedure-movement
    if (prior.stable !== next.stable || prior.controller === next.controller) stop(phase, 'unattributed apply movement ' + id) // guard: procedure-attribution
    attributed.set(id, next)
  }
  return publicVersions(attributed)
}

// The gate consumes the full apply response itself. For the documented
// human-readable applies, request JSON at the kubectl boundary to obtain that
// same response. This changes only output formatting, never the reviewed
// shell text, target, field manager, or request artifact.
function captureKubectl(args) {
  const { OK170_REAL_PATH, OK170_RETURNED_VERSIONS, ...env } = process.env
  const applying = args.includes('apply') && !args.some((arg) => arg.startsWith('--dry-run'))
  const formatJson = applying && !args.includes('-o')
  const result = spawnSync('kubectl', formatJson ? [...args, '--show-managed-fields', '-o', 'json'] : args, {
    env: { ...env, PATH: OK170_REAL_PATH }, stdio: ['inherit', 'pipe', 'pipe'], // guard: procedure-kubectl-stdin
    encoding: 'utf8', maxBuffer: 32 * 1024 * 1024,
  })
  let status = result.status ?? 1
  if (status === 0 && result.stderr) status = 1 // guard: procedure-kubectl-stderr
  if (applying && result.stdout) {
    try {
      const returned = versions(JSON.parse(result.stdout))
      writePrivate(OK170_RETURNED_VERSIONS, json(Object.fromEntries(returned)))
    } catch { if (status === 0) status = 1 }
  }
  if (result.stdout) process.stdout.write(result.stdout)
  if (result.stderr) process.stderr.write(result.stderr)
  process.exitCode = status
}

if (process.argv[1] === fileURLToPath(import.meta.url) && process.argv[2] === '--capture-kubectl') {
  captureKubectl(process.argv.slice(3))
}

function openPhaseShell(wrapper, env, phase) {
  const child = spawn('bash', ['--noprofile', '--norc', '-s'], {
    env, detached: true, stdio: ['pipe', 'pipe', 'ignore'],
  })
  let pending
  let buffer = ''
  const fail = () => pending?.reject(new ProcedureStop(phase, 'phase shell failed'))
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
  child.stdin.write('set -Euo pipefail\nset -C\numask 077\n' + wrapper)
  return {
    async run(text, timeout, prefix = '') {
      let timer
      try {
        return await new Promise((accept, reject) => {
          pending = { accept, reject }
          timer = setTimeout(() => reject(new ProcedureStop(phase, 'phase shell timed out')), timeout)
          child.stdin.write(`${prefix}REHEARSAL_RC=0
REHEARSAL_OUTPUT=$(
${text}
) || REHEARSAL_RC=$?
printf '%s\\0%s\\0' "$REHEARSAL_RC" "$REHEARSAL_OUTPUT"
`)
        })
      } finally {
        clearTimeout(timer)
        pending = undefined
      }
    },
    close() {
      child.stdin.end()
      // Stop descendants too, including a kubectl that exceeded its budget.
      if (child.pid) {
        try { process.kill(-child.pid, 'SIGKILL') } catch { /* already exited */ }
      }
    },
  }
}

async function checkpoint(shell, phase, timeout) {
  const { status, stdout } = await shell.run(CONTINUITY_READ.text, timeout)
  if (status !== 0) stop(phase, 'continuity read failed') // guard: procedure-read-status
  let found
  try { found = versions(JSON.parse(stdout)) } catch { stop(phase, 'invalid continuity response') }
  if (found.size !== tracked.length) stop(phase, 'incomplete continuity response') // guard: procedure-read-complete
  return found
}

function returnedVersions(path, phase, entry, before) {
  let returned = new Map()
  try { returned = new Map(Object.entries(JSON.parse(readFileSync(path, 'utf8')))) } catch {
    stop(phase, 'missing apply response versions') // guard: procedure-apply-missing
  }
  if (!returned.has(entry.changes[0]) || [...returned].some(([id, value]) => !entry.changes.includes(id) || value.uid !== before.get(id).uid)) stop(phase, 'unexpected apply response identity') // guard: procedure-apply-identity
  if ([...returned].some(([id, { generation }]) => generation !== null && before.get(id).generation !== null
    && (generation < before.get(id).generation || generation > before.get(id).generation + 1))) stop(phase, 'unexplained apply generation') // guard: procedure-apply-generation
  return returned
}

async function runCheck(check, timeout, phase) {
  const controller = new AbortController()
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

function writePhase(phaseDir, commands, exits, timings, output) {
  writePrivate(join(phaseDir, 'commands.txt'), commands.map(({ names }) => names.join(' ')).join('\n') + '\n')
  writePrivate(join(phaseDir, 'exit-codes.json'), json(exits))
  writePrivate(join(phaseDir, 'timings.json'), json(timings))
  writePrivate(join(phaseDir, 'outputs', 'continuity.json'), json(output))
}

/**
 * One runner per execution. Each phase is a fixed command plan with a single
 * environment. Optional step checks receive in-memory stdout and may throw to
 * stop the phase. Async checks receive a cancellation signal.
 * The caller supplies the target/marker check for each apply.
 */
export function createProcedure({ reviewedCheckout, gateSha256, kubeconfig, outputDir, beforeApply, path = process.env.PATH }) {
  kubeconfigPath(kubeconfig) // guard: procedure-kubeconfig
  const claimed = new Set()
  let previous
  let active = false
  let postUndo = false
  let changeAttempted = false

  return async function runPhase(id, steps, env = {}) {
    if (!validId(id)) stop('procedure', 'invalid phase id') // guard: procedure-phase-id
    if (active || claimed.has(id)) stop(id, 'phase id reused or phase active') // guard: procedure-phase-reuse
    if (id === 'ph2' && !postUndo) stop(id, 'fresh post-pu baseline required') // guard: procedure-ph2
    active = true
    postUndo = false

    let phaseDir, scratch, shell, planned
    const commands = [], exits = [], timings = { boundSeconds: PHASE_BOUNDS[id]?.bound ?? null, steps: [] }, output = []
    let failure
    const start = performance.now()
    const elapsed = () => Math.ceil(performance.now() - start)
    const phaseRemaining = () => timings.boundSeconds === null ? Infinity : timings.boundSeconds * 1000 - elapsed()
    try {
      const wrapper = loadWrapper(reviewedCheckout, changeAttempted)
      env = { ...env }
      planned = planSteps(id, steps, env)
      const dir = resolve(outputDir, 'phase-' + id)
      refuseOutput(dir, id)
      const evidence = lstatSync(dirname(dir))
      mkdirSync(dir, { mode: 0o700 })
      phaseDir = dir
      claimed.add(id)
      mkdirSync(join(dir, 'outputs'), { mode: 0o700 })

      scratch = mkdtempSync(join(tmpdir(), 'ok170-procedure-'))
      const responsePath = join(scratch, 'returned.json')
      // Avoid placing path values in the transported Bash program or argv.
      writeFileSync(join(scratch, 'kubectl'), '#!/bin/sh\nexec "$OK170_NODE" "$OK170_PROCEDURE_MODULE" --capture-kubectl "$@"\n', { flag: 'wx', mode: 0o700 })
      shell = openPhaseShell(wrapper, {
        ...env,
        PATH: scratch + ':' + path, HOME: process.env.HOME, KUBECONFIG: kubeconfig,
        REVIEWED_CHECKOUT: reviewedCheckout, GATE_SHA256: gateSha256,
        PROCEDURE_MANAGER,
        OK170_NODE: process.execPath, OK170_PROCEDURE_MODULE: fileURLToPath(import.meta.url),
        OK170_REAL_PATH: path, OK170_RETURNED_VERSIONS: responsePath,
      }, id)
      for (const { id: commandId, entry, check, names } of planned) {
        const stepStart = elapsed()
        const bound = entry.bound ?? timings.boundSeconds
        const remaining = () => {
          const budget = Math.min(phaseRemaining(), bound === null ? 60_000 : bound * 1000 - (elapsed() - stepStart))
          if (budget <= 0) stop(id, 'time bound exceeded') // guard: procedure-time-bound
          return budget
        }
        const record = { command: commandId, line: entry.line }
        output.push(record)
        try {
          if (entry.changes.length) {
            if (typeof beforeApply !== 'function') stop(id, 'target check required') // guard: procedure-target
            try { await runCheck(beforeApply, remaining(), id) } catch (error) {
              if (error instanceof ProcedureStop) throw error
              if (changeAttempted) stop(id, 'target recheck failed') // guard: procedure-target-after-change
              throw new ProcedureRefusal('STOP target phase recheck failed')
            }
          }
          const before = await checkpoint(shell, id, remaining())
          record.before = publicVersions(before)
          if (previous) record.sincePrevious = movement(previous.after, before, previous.allowed, id)
          previous = { after: before, allowed: new Map() } // guard: procedure-open-baseline
          for (const name of outputPathNames(entry.text)) {
            if (!isAbsolute(env[name])) stop(id, 'private output must be absolute') // guard: procedure-private-path
            refuseOutput(env[name], id, evidence)
          }
          rmSync(responsePath, { force: true })
          const { text, prefix } = shellCommand(entry)
          const timeout = remaining()
          commands.push({ names })
          const exit = { command: commandId, status: null }
          exits.push(exit)
          if (entry.changes.length) changeAttempted = true
          const result = await shell.run(text, timeout, prefix)
          exit.status = result.status
          let returned = new Map()
          let responseFailure
          if (entry.changes.length) {
            try { returned = returnedVersions(responsePath, id, entry, before) }
            catch (error) { responseFailure = error }
          }
          record.returned = publicVersions(returned)
          let checkFailure
          if (result.status === 0 && !responseFailure && check) {
            try { await runCheck((signal) => check(result.stdout, signal), remaining(), id) } catch (error) {
              checkFailure = error instanceof ProcedureStop ? error : new ProcedureStop(id, 'step check failed ' + commandId)
            }
          }
          let after
          try { after = await checkpoint(shell, id, remaining()) }
          catch (error) { throw checkFailure ?? responseFailure ?? error }
          record.after = publicVersions(after)
          if (result.status !== 0) stop(id, 'command failed ' + commandId) // guard: procedure-command-status
          if (responseFailure) throw responseFailure
          const expected = new Map([...before, ...returned])
          record.attributed = movement(expected, after, returned, id)
          if (checkFailure) throw checkFailure // guard: procedure-step-check
          remaining()
          previous = { after, allowed: returned }
        } finally {
          timings.steps.push({ command: commandId, line: entry.line, elapsedMs: elapsed() - stepStart, boundSeconds: bound })
        }
      }
    } catch (error) {
      failure = error instanceof ProcedureRefusal || error instanceof ProcedureStop ? error : new ProcedureStop(id, 'operation failed')
    } finally {
      shell?.close()
      try {
        if (phaseDir) writePhase(phaseDir, commands, exits, { ...timings, elapsedMs: elapsed() }, output)
      } catch { failure ??= new ProcedureStop(id, 'write failed') }
      try { if (scratch) rmSync(scratch, { recursive: true, force: true }) }
      catch { failure ??= new ProcedureStop(id, 'scratch cleanup failed') }
      active = false
    }
    if (failure) throw failure
    postUndo = id === 'pu' && planned.some(({ id }) => id === 'adopt')
    return output
  }
}
