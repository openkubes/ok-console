// Read-only checks to run inside a createProcedure caller check.
import { execFile, spawn } from 'node:child_process'
import { constants, openSync, closeSync, fstatSync, readFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { isIP } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify, isDeepStrictEqual } from 'node:util'
import { verifySums } from './binding.mjs'
import { bindingPlan, checkpointPlan, phasePackage } from './expectations.mjs'
import { packagePlan } from './packages.mjs'
import { COMMANDS, loadWrapper, ProcedureStop, PROCEDURE_MANAGER } from './procedure.mjs'
import { isRecord, refuseSymlinkAncestors, sha256, stop, writePrivateJson } from './common.mjs'

const execute = promisify(execFile)
const namespace = 'openkubes-console'
const host = 'console.ok-shared.internal'
const workloads = [
  ['Deployment/ok-console', 'console', 2, ['C0', 'C1', 'C1R']],
  ['Deployment/observed-state-producer', 'producer', 1, ['P0', 'P1']],
]
const header = 'NAME GEN OBS DESIRED UPDATED READY AVAILABLE IMAGE'
const digest = /^sha256:[a-f0-9]{64}$/
const positiveInteger = /^[1-9][0-9]*$/
const phaseStop = (phase, reason) => { throw new ProcedureStop(phase, reason) }
const verifierPackages = new Map([['p0', 'g0-pre-h'], ['p0b', 'g0-post-h'], ['g1', 'post-upgrade'], ['g3-rollback', 'rollback'], ['g3-forward', 'forward']])
const checkpointInputs = new Map(packagePlan.map(([name, , , inputs]) => [name, inputs]))

function regularBytes(path) {
  refuseSymlinkAncestors(path, 'checks')
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    if (!fstatSync(fd).isFile()) stop('checks', 'regular file required') // guard: checks-regular-file
    return readFileSync(fd)
  } finally { closeSync(fd) }
}

// Roles are ordered Console, producer. Callers select the prior Console and target
// producer between applies, or C1R/P1 for the bootstrap recovery state.
export function expectedImages(release, [consoleRole, producerRole]) {
  return Object.fromEntries(workloads.map(([id, container, , roles], index) => {
    const role = [consoleRole, producerRole][index]
    if (!roles.includes(role)) stop('checks', 'release role') // guard: checks-release-role
    const { image, platforms } = release[role] ?? {}
    return [id, { container, image, imageIDs: Object.values(platforms ?? {}) }]
  }))
}

export function checkExpectedImages(phase, expected, approved) {
  if (!isRecord(expected) || Object.keys(expected).length !== 2 || workloads.some(([id]) => !Object.hasOwn(expected, id))) phaseStop(phase, 'runtime-identity requires both Deployments') // guard: checks-runtime-pair
  for (const [id, container] of workloads) {
    const app = expected[id]
    if (!isRecord(app) || app.container !== container || !/^[^\s@]+@sha256:[a-f0-9]{64}$/.test(app.image ?? '') || !Array.isArray(app.imageIDs) || !app.imageIDs.length || app.imageIDs.some((value) => !digest.test(value))) phaseStop(phase, 'invalid runtime-identity image') // guard: checks-runtime-entry
    if (!isDeepStrictEqual(app, approved[id])) phaseStop(phase, 'runtime-identity release mismatch') // guard: checks-runtime-image
  }
}

export function checkQ1(phase, stdout, expected) {
  const [columns, ...rows] = stdout.trim().split(/\r?\n/).map((row) => row.trim().split(/\s+/))
  if (columns.join(' ') !== header || rows.length !== workloads.length || rows.some((row) => row.length !== columns.length)) phaseStop(phase, 'Q1 invalid columns or rows') // guard: checks-q1-columns
  for (const [id, , count] of workloads) {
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

// prepared is the return value of prepareRun. Pin the verified oracle bytes
// before beginning any phase and recheck each package artifact before use.
export function createChecks(config, prepared, { run = execute } = {}) {
  const wrapper = loadWrapper(config.reviewedCheckout)
  const original = (name) => verifySums(join(prepared.packages, 'packages', name))
  const manifest = JSON.parse(original('g0-post-h').get('manifest.json'))
  const { release, GATE_SHA256: gateSha256 } = manifest
  const recoveryStatus = manifest.recovery.status
  const plan = bindingPlan(recoveryStatus)
  const steps = new Map(checkpointPlan(recoveryStatus).map((step) => [step.phase, step]))
  const oracle = verifySums(join(prepared.expectations, 'expectations'))
  const inputs = verifySums(join(prepared.expectations, 'inputs'))
  const toolRecord = JSON.parse(regularBytes(join(prepared.packages, 'package-record.json'))).tools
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
    try { bytes = regularBytes(path) } catch { phaseStop(phase, 'unreadable Q3 artifact') } // guard: checks-artifact-read
    if (sha256(bytes) !== entry.sha256) phaseStop(phase, 'Q3 artifact hash mismatch') // guard: checks-artifact-hash
    return bytes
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

  return {
    q1: async (phase, roles, signal) => checkQ1(phase, await shell(phase, 'Q1 read failed', COMMANDS.q1.text, [], signal), expectedImages(release, roles)),
    health: (phase, signal) => privateScratch(async (dir) => {
      const ip = isIP(config.ingressAddress)
      if (!ip) phaseStop(phase, 'health ingress address') // guard: checks-health-address
      const address = ip === 6 ? '[' + config.ingressAddress + ']' : config.ingressAddress
      // An empty default config keeps the exact procedure argv and prevents local curl overrides.
      writeFileSync(join(dir, '.curlrc'), '', { flag: 'wx', mode: 0o600 })
      for (const endpoint of ['live', 'ready']) {
        const code = await capture(phase, 'health ' + endpoint + ' request failed', 'curl', [
          '--silent', '--show-error', '--output', '/dev/null', '--write-out', '%{http_code}\\n',
          '--resolve', host + ':443:' + address, '--cacert', config.ingressCaFile,
          'https://' + host + '/health/' + endpoint,
        ], signal, { CURL_HOME: dir, HOME: dir })
        if (code.trim() !== '204') phaseStop(phase, 'health ' + endpoint + ' expected 204') // guard: checks-health-status
      }
    }),
    runtimeIdentity(phase, roles, signal, expected = expectedImages(release, roles)) {
      return privateScratch(async (dir) => {
        checkExpectedImages(phase, expected, expectedImages(release, roles))
        const path = join(dir, 'expected-images.json')
        writePrivateJson(path, expected)
        await gate(phase, ['runtime-identity', '--expected', path], signal)
      })
    },
    // Use this for each Deployment apply. End-of-phase re-admissions are separate.
    intermediateQ3(phase, applied, signal) {
      return privateScratch(async (dir) => {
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
      })
    },
    // For completed checkpoints only. The verifier's output stays private and
    // is discarded; its stdout and stderr never enter rehearsal evidence.
    checkpointQ3(phase, signal) {
      return privateScratch(async (dir) => {
        const packageName = verifierPackages.get(phase)
        if (!packageName) phaseStop(phase, 'Q3 verifier requires a checkpoint') // guard: checks-q3-checkpoint
        const checkpoint = checkpointInputs.get(packageName)
        const files = original(packageName)
        for (const name of ['deltas.json', 'allowlist.json', 'expected-images.json']) {
          const bound = files.get(name)
          const input = inputs.get(checkpoint + '/' + name)
          const matching = name === 'expected-images.json' || (input && bound && (name === 'allowlist.json'
            ? bound.equals(input) : isDeepStrictEqual(JSON.parse(bound), JSON.parse(input))))
          if (!bound || !matching) phaseStop(phase, 'Q3 checkpoint input mismatch') // guard: checks-checkpoint-input
          writeFileSync(join(dir, name), bound, { flag: 'wx', mode: 0o600 })
        }
        const toolDir = join(config.reviewedCheckout, 'deploy/kubernetes')
        const verifier = 'verify-ok-shared-readonly.sh'
        if (sha256(regularBytes(join(toolDir, verifier))) !== toolRecord[verifier]?.sha256 || sha256(regularBytes(join(toolDir, 'ok170-gates.mjs'))) !== gateSha256) phaseStop(phase, 'Q3 verifier tool hash mismatch') // guard: checks-checkpoint-tool
        await capture(phase, 'Q3 verifier failed', 'bash', [join(toolDir, verifier), dir, join(dir, 'output')], signal, {
          OK170_OVERLAY: join(prepared.packages, 'overlay'),
        })
      })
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
