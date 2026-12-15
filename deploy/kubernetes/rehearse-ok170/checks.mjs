// Read-only checks to run inside a createProcedure caller check.
import { execFile, spawn, spawnSync } from 'node:child_process'
import { constants, openSync, closeSync, fstatSync, readFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { isIP } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify, isDeepStrictEqual } from 'node:util'
import { deploymentImage, runtimeImage } from '../recovery-image.mjs'
import { verifySums } from './binding.mjs'
import { bindingPlan, checkpointPlan, phasePackage } from './expectations.mjs'
import { packagePlan } from './packages.mjs'
import { targetEnvironment } from './target.mjs'
import { loadWrapper, observeProcedureStop, phaseStop, PROCEDURE_MANAGER } from './procedure.mjs'
import { isRecord, regularTree, refuseSymlinkAncestors, sha256, stop, writePrivateJson } from './common.mjs'

const execute = promisify(execFile)
const namespace = 'openkubes-console'
const host = 'console.ok-shared.internal'
export const workloads = [
  ['Deployment/ok-console', 'console', 2, ['C0', 'C1', 'C1R']],
  ['Deployment/observed-state-producer', 'producer', 1, ['P0', 'P1']],
]
const header = 'NAME GEN OBS DESIRED UPDATED READY AVAILABLE IMAGE'
const digest = /^sha256:[a-f0-9]{64}$/
const positiveInteger = /^[1-9][0-9]*$/
const verifierPackages = new Map([['p0', 'g0-pre-h'], ['p0b', 'g0-post-h'], ['g1', 'post-upgrade'], ['g3-rollback', 'rollback'], ['g3-forward', 'forward']])
// Mirrors the settled builder's checkpoints map.
const checkpointRoles = new Map([
  ['g0-pre-h', ['C0', 'P0']], // guard: checks-roles-p0
  ['g0-post-h', ['C0', 'P0']], // guard: checks-roles-p0b
  ['post-upgrade', ['C1', 'P1']], // guard: checks-roles-g1-console
  ['rollback', ['C0', 'P0']], // guard: checks-roles-g3-rollback-console
  ['forward', ['C1', 'P1']], // guard: checks-roles-g3-forward-console
])
// Procedure rows 1.2, 3.1 and 3.2, between the producer and Console applies.
const mixedRoles = new Map([
  ['g1', ['C0', 'P1']], // guard: checks-roles-g1-producer
  ['g3-rollback', ['C1', 'P0']], // guard: checks-roles-g3-rollback-producer
  ['g3-forward', ['C0', 'P1']], // guard: checks-roles-g3-forward-producer
])
const unchangedRoles = new Map([
  ['ph', ['C0', 'P0']], // guard: checks-roles-ph
  ['pu', ['C0', 'P0']], // guard: checks-roles-pu
  ['g2r', ['C1', 'P1']], // guard: checks-roles-g2r
  ['g3-withdraw', ['C1', 'P1']], // guard: checks-roles-g3-withdraw
  ['g3-restore', ['C1', 'P1']], // guard: checks-roles-g3-restore
])
const checkpointInputs = new Map(packagePlan.map(([name, , , inputs]) => [name, inputs]))

function regularBytes(path) {
  refuseSymlinkAncestors(path, 'checks')
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    if (!fstatSync(fd).isFile()) stop('checks', 'regular file required') // guard: checks-regular-file
    return readFileSync(fd)
  } finally { closeSync(fd) }
}

// Roles are ordered Console, producer. Use the same deploy and runtime identities as the builder.
export function expectedImages(release, [consoleRole, producerRole]) {
  return Object.fromEntries(workloads.map(([id, container, , roles], index) => {
    const role = [consoleRole, producerRole][index]
    if (!roles.includes(role)) stop('checks', 'release role') // guard: checks-release-role
    if (!isRecord(release[role])) stop('checks', 'missing release role ' + role) // guard: checks-release-entry
    return [id, runtimeImage(container, release[role])]
  }))
}

export function checkExpectedImages(phase, expected, approved) {
  if (!isRecord(expected) || Object.keys(expected).length !== 2 || workloads.some(([id]) => !Object.hasOwn(expected, id))) phaseStop(phase, 'runtime-identity requires both Deployments') // guard: checks-runtime-pair
  for (const [id, container] of workloads) {
    const app = expected[id]
    if (!isRecord(app) || app.container !== container || !/^[^\s@]+@sha256:[a-f0-9]{64}$/.test(app.image ?? '') || !Array.isArray(app.imageIDs) || !app.imageIDs.length || app.imageIDs.some((value) => !digest.test(value))) phaseStop(phase, 'invalid runtime-identity image') // guard: checks-runtime-entry
    if (!isDeepStrictEqual(app, approved?.[id])) phaseStop(phase, 'runtime-identity release mismatch') // guard: checks-runtime-image
  }
}

// The literal procedure columns can show 2/2 while an old Pod is still Ready
// and a new one is not. Every Q1 in M5d must be followed by Q2 runtime identity.
export function validateQ1(phase, stdout, expected, producerOnly = false) {
  const [columns, ...rows] = stdout.trim().split(/\r?\n/).map((row) => row.trim().split(/\s+/))
  if (columns.join(' ') !== header || rows.length !== workloads.length || rows.some((row) => row.length !== columns.length)) phaseStop(phase, 'Q1 invalid columns or rows') // guard: checks-q1-columns
  for (const [id, , count] of producerOnly ? workloads.slice(1) : workloads) {
    const row = rows.find(([name]) => name === id.split('/')[1])
    if (!row) phaseStop(phase, 'Q1 expected Deployments') // guard: checks-q1-pair
    const [, generation, observed, desired, updated, ready, available, image] = row ?? []
    if (!positiveInteger.test(generation ?? '') || observed !== generation) phaseStop(phase, 'Q1 generation not observed') // guard: checks-q1-generation
    if (![desired, updated, ready, available].every((value) => value === String(count))) phaseStop(phase, 'Q1 replicas not converged') // guard: checks-q1-replicas
    if (image !== expected[id].image) phaseStop(phase, 'Q1 image mismatch') // guard: checks-q1-image
  }
}

async function privateScratch(run) {
  const dir = mkdtempSync(join(tmpdir(), 'ok170-checks-'))
  try { return await run(dir) } finally { rmSync(dir, { recursive: true, force: true }) }
}

// prepared is the return value of prepareRun. Every observed helper latches on
// its first STOP. M5d must never poll or retry Q1, health, or session through
// these helpers, and supplies applied from the procedure step it just ran.
export function createChecks(config, prepared, { run = execute, latchStop, artifactBytes } = {}) {
  if (typeof latchStop !== 'function') stop('checks', 'procedure latch required') // guard: checks-latch-required
  const ip = isIP(config.ingressAddress)
  if (!ip) stop('checks', 'health ingress address') // guard: checks-health-address
  const address = ip === 6 ? '[' + config.ingressAddress + ']' : config.ingressAddress
  const wrapper = loadWrapper(config.reviewedCheckout)
  let stage
  try { stage = verifySums(prepared.packages, 'checks') } catch { /* Refuse without exposing paths. */ }
  if (!stage) stop('checks', 'package stage checksum mismatch') // guard: checks-stage-sums
  const recordBytes = stage?.get('package-record.json') ?? Buffer.alloc(0)
  if (!recordBytes.length || sha256(recordBytes) !== prepared.packageRecordSha256) stop('checks', 'package record pin mismatch') // guard: checks-stage-record-pin
  if (sha256(stage.get('SHA256SUMS')) !== prepared.packageStageSha256) stop('checks', 'package stage pin mismatch') // guard: checks-stage-sum-pin
  const record = JSON.parse(recordBytes)
  const overlay = join(prepared.packages, 'overlay')
  const rendered = spawnSync('kubectl', ['kustomize', overlay], { env: targetEnvironment(config), timeout: 180000, maxBuffer: 32 * 1024 * 1024 }) // guard: checks-overlay-env
  if (rendered.status !== 0 || !rendered.stdout?.length) stop('checks', 'Q3 overlay render failed') // guard: checks-overlay-render
  const pinnedOverlay = rendered.stdout
  if (sha256(pinnedOverlay) !== prepared.overlayRenderSha256) stop('checks', 'overlay render drift') // guard: checks-overlay-render-drift

  function original(name, phase) {
    const refuse = (reason) => phase ? phaseStop(phase, reason) : stop('checks', reason)
    const directory = join(prepared.packages, 'packages', name)
    let verified
    try { verified = verifySums(directory, 'checks') } catch { /* Handle absent or changed bytes uniformly. */ }
    if (!verified) refuse('Q3 package checksum drift') // guard: checks-package-sums
    const files = verified ?? regularTree(directory, 'checks')
    const pinned = record.packages?.[name]
    if (sha256(files.get('SHA256SUMS')) !== pinned?.sha256sums) refuse('Q3 package checksum drift') // guard: checks-package-sum-pin
    const manifest = files.get('manifest.json') ?? Buffer.alloc(0)
    if (sha256(manifest) !== pinned?.manifestSha256) refuse('Q3 package manifest drift') // guard: checks-package-manifest-pin
    return files
  }

  const manifest = JSON.parse(original('g0-post-h').get('manifest.json'))
  const { release, GATE_SHA256: gateSha256 } = manifest
  const recoveryStatus = manifest.recovery.status
  const plan = bindingPlan(recoveryStatus)
  const steps = new Map(checkpointPlan(recoveryStatus).map((step) => [step.phase, step]))
  const oracle = verifySums(join(prepared.expectations, 'expectations'))
  const inputs = verifySums(join(prepared.expectations, 'inputs'))
  const toolRecord = record.tools
  const env = {
    PATH: process.env.PATH, HOME: process.env.HOME, KUBECONFIG: config.kubeconfig,
    REVIEWED_CHECKOUT: config.reviewedCheckout, GATE_SHA256: gateSha256,
  }

  function readArtifact(phase, name) {
    const entry = prepared.bindings[phase]?.[name]
    const packageName = phasePackage(phase)
    if (plan[phase]?.[name] !== packageName || entry?.package !== packageName) phaseStop(phase, 'unbound Q3 artifact') // guard: checks-artifact-binding
    const path = join(prepared.packages, 'rehearsal-packages', packageName, name + '.json')
    let bytes
    try { bytes = artifactBytes ? artifactBytes(phase, name) : regularBytes(path) } catch { phaseStop(phase, 'unreadable Q3 artifact') } // guard: checks-artifact-read
    if (sha256(bytes) !== entry.sha256) phaseStop(phase, 'Q3 artifact hash mismatch') // guard: checks-artifact-hash
    return bytes
  }

  function artifactRole(phase, name, index) {
    const bytes = readArtifact(phase, name)
    let artifact
    try { artifact = JSON.parse(bytes) } catch { /* Invalid JSON cannot select a role. */ }
    const [id, container, , roles] = workloads[index]
    const containers = artifact?.spec?.template?.spec?.containers
    const images = Array.isArray(containers) ? containers.filter((entry) => entry?.name === container) : []
    const matching = roles.filter((role) => images[0]?.image && deploymentImage(release[role]) === images[0].image)
    const sameRelease = matching.every((role) => isDeepStrictEqual(release[role], release[matching[0]]))
    if (artifact?.kind + '/' + artifact?.metadata?.name !== id || images.length !== 1 || !matching.length || !sameRelease) phaseStop(phase, 'ambiguous runtime-identity artifact image') // guard: checks-recovery-role
    return matching[0]
  }

  function approvedImages(phase, applied, priorConsoleRole) {
    const checkpoint = verifierPackages.get(phase)
    const step = steps.get(phase)
    const deployments = step?.applies.filter((name) => !['WITHDRAW', 'WITHDRAW_RESTORE'].includes(name))
    if (!applied && mixedRoles.has(phase)) phaseStop(phase, 'runtime-identity applied step required') // guard: checks-runtime-applied
    if (checkpoint && (!applied || applied === 'checkpoint')) return expectedImages(release, checkpointRoles.get(checkpoint))
    if ((!applied || deployments?.includes(applied)) && unchangedRoles.has(phase)) return expectedImages(release, unchangedRoles.get(phase))
    if (applied && mixedRoles.has(phase) && deployments.includes(applied)) return expectedImages(release, applied === deployments[0] ? mixedRoles.get(phase) : checkpointRoles.get(checkpoint))
    // The caller identifies the Console already verified at Recovery E entry.
    if (phase === 're' && applied === 'EMERGENCY_P_MANIFEST' && priorConsoleRole) {
      return expectedImages(release, [priorConsoleRole, artifactRole(phase, applied, 1)])
    }
    if (phase === 're' && ['EMERGENCY_C_MANIFEST', 'EMERGENCY_C_RETRY'].includes(applied)) {
      // Retry is the same pinned pair, with the separately allocated ledger row.
      return expectedImages(release, [artifactRole(phase, 'EMERGENCY_C_MANIFEST', 0), artifactRole(phase, 'EMERGENCY_P_MANIFEST', 1)])
    }
    if (phase === 'rb' && deployments?.includes(applied)) {
      return expectedImages(release, [artifactRole(phase, applied, 0), artifactRole(phase, 'EMERGENCY_P_MANIFEST', 1)])
    }
    phaseStop(phase, 'ambiguous runtime-identity state') // guard: checks-runtime-state
  }

  async function capture(phase, reason, executable, args, signal, overrides) {
    try {
      const { stdout, stderr } = await run(executable, args, {
        env: { ...env, ...overrides }, signal, timeout: 180000, maxBuffer: 32 * 1024 * 1024,
      })
      if (stderr) phaseStop(phase, reason) // guard: checks-command-stderr
      return stdout
    } catch { phaseStop(phase, reason) }
  }

  const shellArgs = (script, args) => ['--noprofile', '--norc', '-c', wrapper + '\n' + script, 'ok170-check', ...args]
  const shell = (phase, reason, script, args, signal) =>
    capture(phase, reason, 'bash', shellArgs(script, args), signal)
  const k = (phase, args, signal) => shell(phase, 'kubectl failed', 'k "$@"', args, signal)
  const gate = (phase, args, signal) => shell(phase, 'gate ' + args[0] + ' failed', 'gate "$@"', args, signal)

  const observe = (phase, check) => observeProcedureStop(phase, latchStop, check)
  return {
    latchStop,
    // Wire this to the q1 procedure step's check(stdout, signal) callback.
    checkQ1: (phase, stdout, applied, priorConsoleRole, producerOnly) => observe(phase, () => validateQ1(phase, stdout, approvedImages(phase, applied, priorConsoleRole), producerOnly)),
    health: (phase, signal) => observe(phase, () => privateScratch(async (dir) => {
      // An empty default config keeps the exact procedure argv and prevents local curl overrides.
      writeFileSync(join(dir, '.curlrc'), '', { flag: 'wx', mode: 0o600 })
      const caPath = join(dir, 'ca')
      mkdirSync(caPath, { mode: 0o700 })
      for (const endpoint of ['live', 'ready']) {
        const code = await capture(phase, 'health ' + endpoint + ' request failed', 'curl', [
          '--silent', '--show-error', '--output', '/dev/null', '--write-out', '%{http_code}\\n',
          '--resolve', host + ':443:' + address, '--cacert', config.ingressCaFile,
          '--capath', caPath, // guard: checks-health-capath
          'https://' + host + '/health/' + endpoint,
        ], signal, { CURL_HOME: dir, HOME: dir })
        if (code.trim() !== '204') phaseStop(phase, 'health ' + endpoint + ' expected 204') // guard: checks-health-status
      }
    })),
    runtimeIdentity(phase, roles, signal, expected, applied, priorConsoleRole) {
      return observe(phase, () => privateScratch(async (dir) => {
        const approved = approvedImages(phase, applied, priorConsoleRole)
        const requested = roles === undefined ? approved : expectedImages(release, roles)
        checkExpectedImages(phase, requested, approved)
        const images = expected === undefined ? requested : expected
        if (images !== requested) checkExpectedImages(phase, images, approved)
        const path = join(dir, 'expected-images.json')
        writePrivateJson(path, images)
        await gate(phase, ['runtime-identity', '--expected', path], signal)
      }))
    },
    // Use this for each Deployment apply. End-of-phase re-admissions are separate.
    intermediateQ3(phase, applied, signal) {
      return observe(phase, () => privateScratch(async (dir) => {
        const bytes = readArtifact(phase, applied)
        const expectation = oracle.get(`${phase}/post-apply/deployment/${applied}.delta.json`)
        if (!expectation || !steps.get(phase)?.applies.includes(applied)) phaseStop(phase, 'missing post-apply Deployment delta') // guard: checks-q3-expectation
        const artifact = JSON.parse(bytes)
        const snapshot = await k(phase, ['get', 'Deployment/' + artifact.metadata.name, '--show-managed-fields', '-o', 'json'], signal)
        const allowlist = inputs.get(checkpointInputs.get(phasePackage(phase)) + '/allowlist.json')
        if (!allowlist) phaseStop(phase, 'missing checkpoint allowlist') // guard: checks-q3-allowlist
        const paths = Object.fromEntries(Object.entries({ artifact: bytes, snapshot, delta: expectation, allowlist }).map(([name, content]) => {
          const path = join(dir, name + '.json')
          writeFileSync(path, content, { flag: 'wx', mode: 0o600 })
          return [name, path]
        }))
        await gate(phase, ['admission', '--snapshot', paths.snapshot, '--artifact', paths.artifact, '--delta', paths.delta, '--manager', PROCEDURE_MANAGER], signal)
        await gate(phase, ['ownership-inventory', '--allowlist', paths.allowlist], signal)
      }))
    },
    // For completed checkpoints only. The verifier's output stays private and
    // is discarded; its stdout and stderr never enter rehearsal evidence.
    checkpointQ3(phase, signal) {
      return observe(phase, () => privateScratch(async (dir) => {
        const packageName = verifierPackages.get(phase)
        if (!packageName) phaseStop(phase, 'Q3 verifier requires a checkpoint') // guard: checks-q3-checkpoint
        const checkpoint = checkpointInputs.get(packageName)
        const files = original(packageName, phase)
        for (const name of ['deltas.json', 'allowlist.json', 'expected-images.json']) {
          const bound = files.get(name)
          const input = inputs.get(checkpoint + '/' + name)
          if (name === 'expected-images.json') {
            let images
            try { images = JSON.parse(bound) } catch { /* Missing or invalid JSON is a mismatch. */ }
            if (!isDeepStrictEqual(images, expectedImages(release, checkpointRoles.get(packageName)))) phaseStop(phase, 'Q3 checkpoint expected images mismatch') // guard: checks-checkpoint-images
          } else {
            const matching = input && bound && (name === 'allowlist.json' ? bound.equals(input) : isDeepStrictEqual(JSON.parse(bound), JSON.parse(input)))
            if (!matching) phaseStop(phase, 'Q3 checkpoint input mismatch') // guard: checks-checkpoint-input
          }
          writeFileSync(join(dir, name), bound, { flag: 'wx', mode: 0o600 })
        }
        const toolDir = join(config.reviewedCheckout, 'deploy/kubernetes')
        const verifier = 'verify-ok-shared-readonly.sh'
        if (sha256(regularBytes(join(toolDir, verifier))) !== toolRecord[verifier]?.sha256 || sha256(regularBytes(join(toolDir, 'ok170-gates.mjs'))) !== gateSha256) phaseStop(phase, 'Q3 verifier tool hash mismatch') // guard: checks-checkpoint-tool
        const privateOverlay = join(dir, 'overlay')
        mkdirSync(privateOverlay, { mode: 0o700 })
        writePrivateJson(join(privateOverlay, 'kustomization.yaml'), {
          apiVersion: 'kustomize.config.k8s.io/v1beta1', kind: 'Kustomization', resources: ['rendered.yaml'],
        })
        writeFileSync(join(privateOverlay, 'rendered.yaml'), pinnedOverlay, { flag: 'wx', mode: 0o600 }) // guard: checks-overlay-snapshot
        const output = await capture(phase, 'Q3 verifier failed', 'bash', [join(toolDir, verifier), dir, join(dir, 'output')], signal, {
          OK170_OVERLAY: privateOverlay, // guard: checks-overlay-private
        })
        if (!/^VERIFY_READONLY=PASS(?:[ \t]+[^\r\n]*)?$/m.test(output)) phaseStop(phase, 'Q3 verifier missing PASS') // guard: checks-verifier-pass
      }))
    },
    k,
    startPortForward(podName) {
      // The wrapper still sets context and namespace. Replace Bash with its
      // kubectl so the spawned PID is the port-forward PID.
      return spawn('bash', shellArgs('kubectl() { exec kubectl "$@"; }; k "$@"', [
        'port-forward', 'pod/' + podName, ':8787',
      ]), { env, stdio: ['ignore', 'pipe', 'ignore'] })
    },
    namespace,
  }
}
