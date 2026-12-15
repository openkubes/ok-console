import { execFile, spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { closeSync, fstatSync, fsyncSync, lstatSync, mkdtempSync, openSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { isDeepStrictEqual, promisify } from 'node:util'
import { setTimeout as delay } from 'node:timers/promises'
import { isRecord, prettyJson, sha256, stop } from './common.mjs'
import { checkOperator, digest, loadLiveConfig, namespace, timestamp } from './live-config.mjs'
import { scanSecrets } from './packages.mjs'
import { startSession, withReplicas } from './session.mjs'

const exec = promisify(execFile)
const consoleName = 'ok-console'
const producer = 'observed-state-producer'
const service = producer + '-service'
const g0 = 'g0-post-h'
const upgraded = 'post-upgrade'
const prefix = '/api/console/v0'
const idleMs = 900000 // Procedure L240, L270: OIDC idle expiry.
const flowMs = 300000 // Procedure L242 and L308: parked transactions and closing TTL.
const withdrawMs = 30000 // Procedure L282: withdrawal convergence.
const restoreMs = 120000 // Procedure L285: restore convergence and view probes.
const restoreSpacingMs = 5000 // Procedure L285: minimum between view samples.
const rolloutMs = 180000 // Procedure L231, L244, L256, L268, L283–284.
const upgradeMs = 300000 // Procedure L256: C1_UPGRADE only.
const toolWatchdogMs = 480000 // Local hung-process watchdog, independent of procedure deadlines.
const requestTimeoutMs = 120000 // session.mjs request deadline.
const processDrainMs = 60000 // Bound the wait for non-zombie operator processes.
const terminateGraceMs = 10000 // Allow the operator executable's TERM cleanup to run.
const hUndo = 'Follow the H undo on abort if H released ownership.'
const bootstrapState = 'recovery/bootstrap-deployment'
const postRecoveryState = 'recovery/post-recovery-deployment'
const emergencyProducer = 'EMERGENCY_P_MANIFEST'

const stopLive = (reason) => stop('live', reason)
const requireLive = (value, reason) => { if (!value) stopLive(reason) }
const deployment = (name) => 'deployment/' + name
const selectorStates = ['ORIGINAL', 'WITHDRAW']
const abortRoutes = {
  G1: 'Stop and use Recovery E.',
  'G2-control': 'Stop dependent claims. Use Recovery E for service regression.',
  'G3-withdraw': 'Stop before rollback. Keep withdrawal if already applied and escalate.',
  'G3-rollback': 'Keep withdrawal. Run g3 --resume-forward only with all apply attempts resolved, the WITHDRAW selector, a healthy current pair verified by post-apply checks, and GO G3-forward. Otherwise use Recovery E.',
  'G3-forward': 'Keep withdrawal and use Recovery E.',
  'G3-restore': 'Escalate to Arash and the recovery owner. Use the reviewed WITHDRAW route if restoration failed.',
  RE: 'Recovery E failed. Keep or reestablish withdrawal through the reviewed operator procedure. Leaving withdrawal needs Arash’s explicit approval. Escalate to Arash and the recovery owner.',
}

const step = (pkg, object, state, last, next, ms) => ({ pkg, object, state, last, next, ms })
const withdraw = (pkg, state = 'ORIGINAL') => step(pkg, service, state, state === 'WITHDRAW' ? 'WITHDRAW' : '-', 'WITHDRAW', withdrawMs)
const restore = (pkg) => step(pkg, service, 'WITHDRAW', 'WITHDRAW', 'WITHDRAW_RESTORE', restoreMs)
const approved = {
  G1: [
    step(g0, producer, 'G0', '-', 'P1_MANIFEST', rolloutMs),
    step(g0, consoleName, 'G0', '-', 'C1_UPGRADE', upgradeMs),
  ],
  'G2-control': [
    step(upgraded, consoleName, 'C1_UPGRADE', 'C1_UPGRADE', 'SAME_EPOCH_CONTROL', rolloutMs),
    step(upgraded, consoleName, 'SAME_EPOCH_CONTROL', 'SAME_EPOCH_CONTROL', 'SAME_EPOCH_RESTORE', rolloutMs),
  ],
  'G3-withdraw': [withdraw(upgraded)],
  'G3-rollback': [
    step(upgraded, producer, 'P1_MANIFEST', 'P1_MANIFEST', 'P0_MANIFEST', rolloutMs),
    step(upgraded, consoleName, 'SAME_EPOCH_RESTORE', 'SAME_EPOCH_RESTORE', 'C0_ROLLBACK', rolloutMs),
  ],
  'G3-forward': [
    step('rollback', producer, 'P0_MANIFEST', 'P0_MANIFEST', 'P1_MANIFEST', rolloutMs),
    step('rollback', consoleName, 'C0_ROLLBACK', 'C0_ROLLBACK', 'C1_FORWARD', rolloutMs),
  ],
  'G3-restore': [restore('forward')],
}

const fingerprintFilter = '{spec, labels: .metadata.labels, annotations: ((.metadata.annotations // {}) | del(."deployment.kubernetes.io/revision"))}'
const configFilter = '{.current-context}{"\\n"}{.clusters[0].cluster.server}{"\\n"}{.clusters[0].cluster.insecure-skip-tls-verify}{"\\n"}{.clusters[0].cluster.proxy-url}{"\\n"}{.clusters[0].cluster.tls-server-name}{"\\n"}'
const kubernetesEnv = () => ({ ...process.env, KUBECTL_KUBERC: 'false' })
export async function capture(file, args, options) {
  const result = await exec(file, args, { timeout: 30000, maxBuffer: 8 << 20, ...options })
  // guard: live-capture-stderr
  requireLive(!result.stderr, 'read-only command returned a diagnostic')
  return result.stdout
}

function createReader({ command, forward, fingerprint = digestDeployment, config }) {
  const k = (args, signal, namespaced = true) => {
    const [verb, object] = args
    const resources = [deployment(consoleName), deployment(producer), 'service/' + producer, 'endpointslices', 'replicasets', 'pods']
    // guard: live-verb
    // guard: live-resources
    requireLive(verb === 'get' && (namespaced ? resources.includes(object) : object === 'namespace' && args[2] === 'kube-system'), 'read-only resource refused')
    const filters = args.slice(2, -2)
    const allowedSelector = (object === 'pods' || object === 'replicasets' || object === 'endpointslices')
      // guard: live-selector-syntax
      && filters.length === 2 && filters[0] === '-l' && /^[A-Za-z0-9._/=-]+(?:,[A-Za-z0-9._/=-]+)*$/.test(filters[1])
    // guard: live-read-format
    requireLive(args.at(-2) === '-o' && args.at(-1) === 'json'
      // guard: live-read-arguments
      && (namespaced ? filters.length === 0 || allowedSelector : filters.length === 1), 'read-only arguments refused')
    return command('kubectl', [
      '--context', config.context, ...(namespaced ? ['-n', namespace] : []), '--request-timeout=15s', ...args,
    ], { signal, env: kubernetesEnv() })
  }
  const get = async (...args) => JSON.parse(await k(['get', ...args, '-o', 'json']))
  return {
    async pin(config) {
      const [actualContext, server, insecure, proxy, tlsServerName] = (await command('kubectl', [
        'config', 'view', '--minify', '-o', 'jsonpath=' + configFilter,
      ], { env: kubernetesEnv() })).split('\n')
      // guard: live-context
      // guard: live-server
      // guard: live-tls-verification
      requireLive(actualContext === config.context && server === config.expectedServer && ['', 'false'].includes(insecure)
        // guard: live-tls-proxy
        // guard: live-tls-name
        && proxy === '' && tlsServerName === '', 'kubeconfig context, server or TLS mismatch')
      const ns = JSON.parse(await k(['get', 'namespace', 'kube-system', '-o', 'json'], undefined, false))
      // guard: live-namespace-kind
      // guard: live-namespace-name
      // guard: live-uid
      requireLive(ns.kind === 'Namespace' && ns.metadata?.name === 'kube-system' && ns.metadata.uid === config.kubeSystemUid, 'kube-system UID mismatch')
    },
    get, fingerprint,
    replicas(latchStop) {
      return {
        namespace, latchStop,
        k: (_gate, args, signal) => k(args, signal),
        startPortForward: (pod) => forward('kubectl', [
          '--context', config.context, '-n', namespace, 'port-forward', '--address', '127.0.0.1', 'pod/' + pod, ':8787',
        ], { env: kubernetesEnv(), stdio: ['ignore', 'pipe', 'ignore'] }),
      }
    },
  }
}

// Match jq's exact canonical bytes, including its trailing LF. Only the read-only
// Deployment GET response enters stdin. Neither a shell nor kubectl apply is involved.
function digestDeployment(raw) {
  return new Promise((resolve, reject) => {
    const child = spawn('jq', ['-S', fingerprintFilter], { stdio: ['pipe', 'pipe', 'ignore'] })
    const chunks = []
    child.stdout.on('data', (chunk) => chunks.push(chunk))
    child.on('error', reject)
    child.stdin.on('error', reject)
    child.on('close', (status) => status === 0 ? resolve(sha256(Buffer.concat(chunks))) : reject(new Error('fingerprint failed')))
    child.stdin.end(JSON.stringify(raw))
  })
}

function deploymentIndex(config, name) {
  const index = config.objects?.['Deployment/' + name]
  // guard: live-indexed-deployment
  requireLive(isRecord(index?.stateFingerprints) && typeof index.g0?.uid === 'string' && index.g0.uid, 'approved deployment index')
  return index
}

function checkPlan(config, steps) {
  for (const { pkg, object, state, last, next } of steps) {
    const artifacts = [last, next].filter((name) => name !== '-')
    const index = object === service ? undefined : deploymentIndex(config, object)
    if (index) {
      // guard: live-indexed-state
      requireLive([state, next].every((name) => typeof index.stateFingerprints[name] === 'string' && digest.test(index.stateFingerprints[name])), 'approved fingerprints absent')
    } else {
      requireLive(selectorStates.every((name) => isRecord(config.selectors?.[name]) && Object.keys(config.selectors[name]).length > 0)
        // guard: live-indexed-selector
        && !isDeepStrictEqual(config.selectors.ORIGINAL, config.selectors.WITHDRAW), 'approved selectors absent')
    }
    const normalized = (name) => name.replaceAll('/', '_')
    for (const artifact of artifacts) {
      // guard: live-artifact
      requireLive(config.files.has('packages/' + pkg + '/' + artifact + '.json'), 'checkpoint artifact absent')
      // guard: live-admission
      requireLive(config.files.has('admission-matrix/' + object + '/from-' + normalized(state) + '/to-' + normalized(artifact) + '.delta.json'), 'approved transition absent')
    }
  }
}

async function readDeployment(reader, config, name, ready) {
  const object = await reader.get(deployment(name))
  const index = deploymentIndex(config, name)
  const desired = name === consoleName ? 2 : 1
  // guard: live-deployment-identity
  requireLive(object.kind === 'Deployment' && object.metadata?.name === name && object.metadata.namespace === namespace
    // guard: live-deployment-uid
    && object.metadata.uid === index.g0.uid, 'deployment identity mismatch')
  if (ready) {
    // guard: live-deployment-generation
    requireLive(Number.isInteger(object.metadata.generation) && object.status?.observedGeneration === object.metadata.generation
      // guard: live-ready
      && object.spec?.replicas === desired && ['replicas', 'updatedReplicas', 'readyReplicas', 'availableReplicas'].every((key) => object.status?.[key] === desired),
    'deployment readiness mismatch')
  }
  return await reader.fingerprint(object)
}

async function readSelector(reader) {
  const object = await reader.get('service/' + producer)
  // guard: live-service-kind
  requireLive(object.kind === 'Service' && object.metadata?.name === producer && object.metadata.namespace === namespace, 'producer Service identity mismatch')
  return object.spec?.selector
}

async function enforceState(reader, config, object, state, ready = true) {
  if (object === service) {
    // guard: live-service
    requireLive(selectorStates.includes(state) && isDeepStrictEqual(await readSelector(reader), config.selectors[state]), 'producer Service selector mismatch')
  } else {
    const expected = deploymentIndex(config, object).stateFingerprints[state]
    // guard: live-expected-fingerprint
    requireLive(typeof expected === 'string' && digest.test(expected), 'missing approved fingerprint')
    // guard: live-fingerprint
    requireLive(await readDeployment(reader, config, object, ready) === expected, 'deployment fingerprint mismatch for ' + object + ' ' + state)
  }
}

// Only serialize fields with bounded types. Session handles and transport response
// bodies stay inside the coordinator and the private runner.
// guard: live-public-proof
export function publicProof(reply) {
  function record(value) {
    return Object.fromEntries(Object.entries(isRecord(value) ? value : {}).filter(([key, data]) =>
      (['status', 'protectedStatus', 'elapsedMs', 'slot'].includes(key) && Number.isFinite(data) && data >= 0)
      || (['cookieSent', 'transactionCookieSent', 'newSession', 'control', 'parked', 'codeIssued', 'producerDataPresent', 'permissionsReadOnly'].includes(key) && typeof data === 'boolean')
      || (key === 'podName' && typeof data === 'string' && /^[a-z0-9][a-z0-9.-]{0,252}$/.test(data))
      || (key === 'attribution' && ['ingress-tls', 'port-forward-http', 'keycloak-tls'].includes(data))
      || (key === 'route' && ['session', 'protected'].includes(data))
      || (key === 'view' && ['PlatformOverview', 'ClusterList', 'ClusterDetail', 'EvidenceReference'].includes(data))
      || (key === 'observedAt' && typeof data === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,9})?Z$/.test(data))
      || (key === 'producerClientIdentity' && data === 'not observable')))
  }
  return { ...record(reply), records: Array.isArray(reply.records) ? reply.records.map(record) : [] }
}

const binding = (config) => ({
  targetUid: config.kubeSystemUid, windowId: config.windowId, windowEndsAt: config.windowEndsAt,
  packageManifestSha256: config.packageManifestSha256,
})

function persist(directory, name, value, announce) {
  const file = join(directory, name)
  const temp = mkdtempSync(join(directory, '.pending-'))
  const pending = join(temp, 'record')
  const bytes = Buffer.from(prettyJson(value))
  try {
    const handle = openSync(pending, 'wx', 0o600)
    try {
      writeFileSync(handle, bytes)
      fsyncSync(handle)
    } finally { closeSync(handle) }
    renameSync(pending, file)
    const dir = openSync(directory, 'r')
    try { fsyncSync(dir) } finally { closeSync(dir) }
  } finally { rmSync(temp, { recursive: true, force: true }) }
  announce(name + ' sha256=' + sha256(bytes))
}

function journal(config, kind, mode) {
  return readdirSync(config.evidenceDirectory)
    .filter((name) => name.startsWith(kind + '-' + mode + '-') && name.endsWith('.json'))
    .map((name) => {
      const path = join(config.evidenceDirectory, name)
      requireLive(lstatSync(path).isFile(), 'journal record is not a regular file') // guard: live-journal-regular
      const value = JSON.parse(readFileSync(path, 'utf8'))
      // guard: live-journal-mode
      requireLive(isRecord(value) && value.version === 1 && value.kind === kind && value.mode === mode
        && typeof value.id === 'string' && /^[a-f0-9-]{36}$/.test(value.id), 'journal record schema') // guard: live-journal-schema
      // guard: live-journal-target
      // guard: live-journal-package
      // guard: live-journal-window-end
      requireLive(Object.entries(binding(config)).every(([key, pin]) => value[key] === pin),
        'journal record window, target or package mismatch') // guard: live-journal-binding
      if (kind === 'gate') {
        requireLive([...Object.keys(approved), 'RE'].includes(value.gate)
          && ['STOP', mode === 'apply' ? 'PASS' : 'DRY'].includes(value.outcome) // guard: live-journal-gate-outcome
          && typeof value.g1Started === 'boolean'
          && Number.isFinite(timestamp(value.startedAt)) // guard: live-journal-gate-start
          && Array.isArray(value.applies) && Array.isArray(value.checks)
          && (value.approval === undefined ? value.outcome === 'STOP' : validApproval(value.gate, value.approval)), // guard: live-journal-gate-approval
        'gate record schema') // guard: live-journal-gate
      }
      if (kind === 'attempt' || kind === 'result') {
        requireLive([...Object.keys(approved), 'RE'].includes(value.gate) // guard: live-journal-apply-gate
          && typeof value.artifact === 'string' // guard: live-journal-apply-artifact
          && value.g1Started === true // guard: live-journal-apply-started
          && validApproval(value.gate, value.approval), 'apply journal schema') // guard: live-journal-apply
        requireLive([consoleName, producer, service].includes(value.object) // guard: live-journal-provenance-object
          && typeof value.from === 'string' // guard: live-journal-provenance-from
          && typeof value.to === 'string' // guard: live-journal-provenance-to
          && Number.isSafeInteger(value.order) // guard: live-journal-provenance-integer
          && value.order > 0, 'apply provenance schema') // guard: live-journal-provenance
      }
      if (kind === 'attempt') requireLive(!Object.hasOwn(value, 'outcome'), 'attempt must not contain outcome') // guard: live-attempt-no-outcome
      return value
    })
}

function validApproval(gate, line) {
  return typeof line === 'string' && new RegExp('^GO ' + gate + ' [A-Za-z0-9][A-Za-z0-9._:/#@-]{0,255}$').test(line)
}

function applyJournal(config) {
  const results = journal(config, 'result', 'apply')
  const resolved = new Set(results.map(({ id }) => id))
  const attempts = journal(config, 'attempt', 'apply')
  const unresolved = attempts.filter(({ id }) => !resolved.has(id))
  return {
    records: [...results, ...attempts],
    history: [...results, ...unresolved].sort((a, b) => b.order - a.order),
    lastOrder: [...results, ...attempts].reduce((highest, entry) => Math.max(highest, entry.order), 0),
  }
}

export const deployBegan = ({ kind, outcome }) => kind === 'attempt' // guard: live-deploy-attempt
  || outcome !== 'REFUSED' // guard: live-deploy-refused
  && outcome !== 'NOT_INVOKED' // guard: live-deploy-not-invoked
const validGateOrder = (value) => Number.isSafeInteger(value) && value > 0

function recoveryAuthorized(records, history) {
  // guard: live-recovery-stop-outcome
  // guard: live-recovery-stop-approval
  const stops = records.filter((entry) => entry.outcome === 'STOP' && validApproval(entry.gate, entry.approval)
    && entry.executionStarted === true) // guard: live-recovery-execution
  if (stops.some((entry) => history.some((apply) => apply.order <= entry.appliedThrough && deployBegan(apply)))) return // guard: live-recovery-stop
  requireLive(history.some(({ kind }) => kind === 'attempt'),
    'Recovery E requires a recorded STOP or unresolved deploy attempt. ' + hUndo) // guard: live-recovery-attempt
}

const consolePackages = {
  G0: g0, C1_UPGRADE: upgraded, SAME_EPOCH_CONTROL: upgraded, SAME_EPOCH_RESTORE: upgraded,
  C0_ROLLBACK: 'rollback', C1_FORWARD: 'forward', EMERGENCY_C_MANIFEST: 'final', EMERGENCY_C_RETRY: 'final',
  [bootstrapState]: 'final', [postRecoveryState]: 'final',
}
const lastArtifact = (state) => state === 'G0' ? '-' : state

async function resolveDeployment(reader, config, history, name) {
  const actual = await readDeployment(reader, config, name, false)
  const index = deploymentIndex(config, name).stateFingerprints
  const latest = history.find(({ object }) => object === name)
  const states = !latest ? ['G0'] : latest.kind === 'result' ? [latest.to] : [latest.from, latest.to]
  const matches = states.filter((state) => index[state] === actual)
  if (name === producer && matches.length === 2) { // guard: live-equal-producer-attempt
    return { state: latest.from, undetermined: { action: 'resolve-producer-attempt', artifact: latest.to,
      attemptId: latest.id, from: latest.from, outcome: 'UNDETERMINED' } }
  }
  requireLive(matches.length === 1, 'Recovery E deployment provenance ambiguous or unrecognized for ' + name) // guard: live-recovery-state
  return { state: matches[0] ?? states[0] }
}

async function recoveryPlan(reader, config, mode, history, selector, checks) {
  const { state: p, undetermined } = await resolveDeployment(reader, config, history, producer)
  if (undetermined) checks.push(undetermined) // guard: live-recovery-undetermined
  const { state: c } = await resolveDeployment(reader, config, history, consoleName)
  requireLive(mode === 'bootstrap' || ![bootstrapState, postRecoveryState].includes(c),
    'Recovery E bootstrap state requires --bootstrap') // guard: live-recovery-bootstrap-mode
  requireLive(mode !== 'retry' || c === 'EMERGENCY_C_MANIFEST',
    'Recovery E retry requires the emergency Console state') // guard: live-recovery-retry-state
  const resumingBootstrap = [bootstrapState, postRecoveryState].includes(c)
  requireLive(!resumingBootstrap || (selector === 'WITHDRAW' && p === emergencyProducer),
    'Recovery E bootstrap re-entry requires withdrawal and emergency producer') // guard: live-recovery-bootstrap-entry
  const pkg = consolePackages[c]
  const list = []
  let consoleState = c
  const consoleStep = (next) => {
    list.push(step(pkg, consoleName, consoleState, lastArtifact(consoleState), next, rolloutMs))
    consoleState = next
  }
  if (p !== emergencyProducer) list.push(step(pkg, producer, p, lastArtifact(p), emergencyProducer, rolloutMs))
  if (mode === 'retry') consoleStep('EMERGENCY_C_RETRY')
  else if (!resumingBootstrap) {
    if (c !== 'EMERGENCY_C_MANIFEST' && c !== 'EMERGENCY_C_RETRY') consoleStep('EMERGENCY_C_MANIFEST') // guard: live-recovery-skip-console
    if (mode === 'bootstrap') consoleStep(bootstrapState)
  }
  if (mode === 'bootstrap' && consoleState === bootstrapState) consoleStep(postRecoveryState)
  return { steps: [...list, restore(pkg)], entry: [c, p, selector], consoleState }
}

export async function runOperator(file, args, { signal, env = {}, timeout = toolWatchdogMs, grace = terminateGraceMs,
  drain = processDrainMs, listProcesses = () => readdirSync('/proc'), readProcess = (pid) => readFileSync('/proc/' + pid + '/stat', 'utf8'),
  signalGroup = process.kill,
}) {
  signal?.throwIfAborted()
  const child = spawn(file, args, { detached: true, stdio: 'inherit', env: { ...process.env, ...env } })
  const exited = new Promise((resolve) => {
    child.once('error', () => resolve(null))
    child.once('close', (code) => resolve(code))
  })
  const group = (name) => {
    if (!child.pid) return false
    try { signalGroup(-child.pid, name); return true }
    catch (error) { if (error.code === 'ESRCH') return false; throw error } // guard: live-tool-signal-error
  }
  let interrupt
  const interrupted = new Promise((resolve) => { interrupt = () => resolve(null) })
  signal?.addEventListener('abort', interrupt, { once: true })
  const watchdog = setTimeout(interrupt, timeout) // guard: live-tool-watchdog
  try {
    const status = await Promise.race([exited, interrupted])
    if (status !== null && !signal?.aborted && !group(0)) return status // guard: live-tool-leader-exited
    group('SIGTERM') // guard: live-tool-group-term
    const end = performance.now() + grace
    while (group(0) && performance.now() < end) await delay(Math.min(100, Math.max(1, end - performance.now())))
    if (group(0)) group('SIGKILL') // guard: live-tool-group-kill
    // An adopted zombie cannot continue an apply. A live group member still can.
    const drainEnd = performance.now() + drain
    let stuck = []
    do {
      stuck = group(0) ? listProcesses().filter((pid) => {
        if (!/^\d+$/.test(pid)) return false
        let stat
        try { stat = readProcess(pid) }
        catch (error) { if (error.code === 'ENOENT' || error.code === 'ESRCH') return false; throw error } // guard: live-tool-proc-error
        const [state, , pgid] = stat.slice(stat.lastIndexOf(') ') + 2).split(' ')
        return Number(pgid) === child.pid && state !== 'Z' && state !== 'X'
      }) : []
      if (stuck.length) await delay(25)
    } while (stuck.length && performance.now() < drainEnd) // guard: live-tool-drain
    if (stuck.length) child.unref()
    requireLive(!stuck.length, 'operator process group did not exit; stuck PIDs: ' + stuck.join(', ')) // guard: live-tool-stuck
    return null
  } finally {
    clearTimeout(watchdog)
    signal?.removeEventListener('abort', interrupt)
  }
}

export function readStatus(path) {
  try {
    if (!lstatSync(path).isFile()) return undefined // guard: live-status-file
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch { return undefined }
}

export async function runLive(subcommand, config, options = {}) {
  const lockPath = join(config.evidenceDirectory, 'live.lock')
  let fd
  try {
    fd = openSync(lockPath, 'wx', 0o600) // guard: live-journal-lock
  } catch (error) {
    if (error.code !== 'EEXIST') stopLive('cannot acquire journal lock: ' + error.code) // guard: live-journal-lock-code
    stopLive('cannot acquire journal lock ' + lockPath + '; operator must check it and remove it by hand') // guard: live-journal-lock-error
  }
  try {
    writeFileSync(fd, prettyJson({ pid: process.pid, startedAt: new Date().toISOString() }))
    fsyncSync(fd)
    return await runLiveLocked(subcommand, config, options)
  } finally {
    const warn = (error) => (options.announce ?? console.log)('Live lock warning: ' + error.code)
    try {
      const ours = fstatSync(fd)
      const current = lstatSync(lockPath)
      if (ours.dev === current.dev && ours.ino === current.ino) { // guard: live-journal-lock-owner
        rmSync(lockPath) // guard: live-journal-unlock
      } else warn({ code: 'ownership changed; lock retained' })
    } catch (error) { warn(error) } // guard: live-journal-release-error
    try { closeSync(fd) } catch (error) { warn(error) } // guard: live-journal-close-error
  }
}

const canonical = (value) => Array.isArray(value) ? value.map(canonical)
  : isRecord(value) ? Object.fromEntries(Object.keys(value).sort().map((key) => [key, canonical(value[key])])) : value
const journalDigest = (records) => sha256(JSON.stringify(records.map(canonical).map(JSON.stringify).sort()))

async function runLiveLocked(subcommand, config, {
  noApply = false, resumeForward = false, recovery = 'emergency', command = capture, forward = spawn, fingerprint,
  operator = runOperator, sessionStart = startSession, replicas = withReplicas, ask, announce = console.log,
  now = () => performance.now(), wallNow = Date.now, sleep = delay, scan = scanSecrets, signal,
} = {}) {
  // guard: live-subcommand
  requireLive(['run', 'g1', 'g2', 'g3', 'recovery-e', 'close'].includes(subcommand)
    && ['emergency', 'retry', 'bootstrap'].includes(recovery) // guard: live-subcommand-recovery
    && (!resumeForward || subcommand === 'g3'), 'unknown command')
  // guard: live-approval-input
  requireLive(subcommand === 'close' || typeof ask === 'function', 'approval input required')
  const reader = createReader({ command, forward, fingerprint, config })
  const mode = noApply ? 'dry' : 'apply'
  const plans = { ...approved }
  const save = (kind, details, id = randomUUID()) => {
    const value = { version: 1, kind, mode, id, ...binding(config),
      applyCommandSha256: config.applyCommandSha256, verifyCommandSha256: config.verifyCommandSha256,
      ...(config.recoveryApprovalRef && { recoveryApprovalRef: config.recoveryApprovalRef, recoveryWindowEndsAt: config.recoveryWindowEndsAt }),
      ...details }
    scan(Buffer.from(prettyJson(value)), config, { liveIdentityEvidence: true }) // guard: live-scan-record
    persist(config.evidenceDirectory, kind + '-' + mode + '-' + id + '.json', value, announce)
    return id
  }
  announce('applyCommand sha256=' + config.applyCommandSha256 + ' verifyCommand sha256=' + config.verifyCommandSha256)
  async function closeWindow() {
    const done = new Map(journal(config, 'oidc-return', mode).map(({ id, at }) => [id, timestamp(at)]))
    const pending = journal(config, 'oidc', mode)
    const started = wallNow()
    const last = Math.max(-Infinity, ...pending.map(({ id, at }) => {
      const returned = done.get(id), requested = timestamp(at)
      requireLive((!Number.isFinite(requested) || requested <= started) && (!Number.isFinite(returned) || returned <= started),
        'OIDC journal time is in the future') // guard: live-oidc-future
      return Number.isFinite(returned) ? returned : Number.isFinite(requested) ? requested + requestTimeoutMs : started
    }))
    announce('4.3: Run Q1–Q9 with the closing verifier package and log out all task sessions.')
    announce('4.4: Use the reviewed exit-state closing package. Keep the freeze if closing fails.')
    if (last === -Infinity) return
    const remaining = () => Math.max(0, last + flowMs - wallNow())
    try {
      signal?.throwIfAborted()
      await sleep(remaining(), undefined, { signal })
      signal?.throwIfAborted()
    } catch (error) {
      if (!signal?.aborted) throw error // guard: live-close-error
      save('close', { step: '4.3', outcome: 'PENDING', remainingMs: remaining() })
      announce('4.3 PENDING. Remaining flow TTL: ' + remaining() + ' ms. Re-run close.')
      if (subcommand === 'close') stopLive('4.3 flow TTL wait interrupted') // guard: live-close-pending
      return
    }
    requireLive(wallNow() - last >= flowMs, 'final flow TTL wait incomplete') // guard: live-close-ttl
    save('close', { step: '4.3', outcome: 'PASS' })
  }
  if (subcommand === 'close') return closeWindow()
  const selected = {
    run: Object.keys(approved), g1: ['G1'], g2: ['G2-control'],
    g3: resumeForward ? ['G3-forward', 'G3-restore'] : ['G3-withdraw', 'G3-rollback', 'G3-forward', 'G3-restore'], 'recovery-e': ['RE'],
  }[subcommand]
  let repair, repairRefusal, forwardEntry, originalError
  const recoveryChecks = []
  const plannedChecks = (gate) => gate === 'RE' ? [...recoveryChecks] : []
  let order = 0
  let journalKnown = false
  let gateOrder = 0
  const saveGate = (details) => save('gate', { ...details, gateOrder: ++gateOrder })
  const suffix = randomUUID()
  const routes = [prefix + '/overview', prefix + '/clusters', prefix + '/clusters/' + config.clusterId, prefix + '/evidence/' + config.evidenceId]
  let session, record, gateStart, expiry, active, expectedState, g1Started = false
  const liveHandles = new Set()
  const latch = (error) => error
  async function request(gate, message) {
    session ??= await sessionStart(config, gate, { signal, latchStop: latch })
    const started = now()
    const entry = { action: message.action, offsetMs: started - gateStart, ...(message.scenario && { scenario: message.scenario }), ...(message.expectation && { expectation: message.expectation }) }
    const transaction = ['live-tls', 'fresh-login', 'park', 'live-isolated'].includes(message.action)
    const transactionId = transaction ? save('oidc', { at: new Date(wallNow()).toISOString() }) : undefined // guard: live-oidc-pending
    let observed
    let reply
    try { reply = await session.request(gate, message, { signal, onReply: (value) => { observed = value } }) }
    catch (error) {
      record.checks.push({ ...entry, outcome: observed?.outcome === 'inconclusive' ? 'INCONCLUSIVE' : 'STOP', durationMs: now() - started, ...(observed && publicProof(observed)) })
      throw error // guard: live-request-error
    } finally {
      if (transactionId && observed && !signal?.aborted) save('oidc-return', { at: new Date(wallNow()).toISOString() }, transactionId)
    }
    // guard: live-action-result
    requireLive(reply?.ok === true && reply.outcome === 'pass', 'session action failed')
    record.checks.push({ ...entry, outcome: 'PASS', durationMs: now() - started, ...publicProof(reply) })
    return reply
  }
  async function login(gate, retainBrowser = false) {
    const session = await request(gate, { action: 'fresh-login', identity: config.mapped, ...(retainBrowser && { retainBrowser }) })
    // guard: live-login-proof
    requireLive(typeof session.handle === 'string' // guard: live-login-handle
      && session.cookieSent === true
      && session.status === 200, // guard: live-login-status
      'fresh login proof')
    liveHandles.add(session.handle)
    return session.handle
  }
  const action = (gate, action, fields = {}) => request(gate, { action, ...fields })
  const probe = (gate, handle, expectation, verifyUi = false) => replicas(reader.replicas(latch), gate,
    (channels) => request(gate, { action: 'probe', handle, expectation, replicas: channels, routes, verifyUi, freshIngress: expectation === 'withdrawn' }), signal)
  async function park(gate) {
    const started = now()
    const result = await action(gate, 'park', { identity: config.mapped })
    // guard: live-park-code
    requireLive(result.parked === true // guard: live-park-parked
      && result.codeIssued === false && typeof result.handle === 'string', // guard: live-park-handle
      'flow was not parked before code issuance')
    return { handle: result.handle, started }
  }
  async function resume(gate, parked, control = false) {
    // guard: live-park-before
    requireLive(now() - parked.started < flowMs, 'parked flow expired before callback')
    const result = await action(gate, control ? 'resume-control' : 'resume', { handle: parked.handle, ...(control && { retainSession: true }) })
    // guard: live-park-after
    // guard: live-park-finite
    requireLive(now() - parked.started < flowMs && Number.isFinite(result.elapsedMs) && result.elapsedMs >= 0 && result.elapsedMs < flowMs,
      'parked flow expired before evidence')
    // guard: live-transaction-proof
    requireLive(result.transactionCookieSent === true && (control
      ? result.status === 303 && result.control === true
      // guard: live-resume-verdict
      : result.status === 401 && result.protectedStatus === 403 && result.newSession === false), 'parked flow verdict')
    if (control) liveHandles.add(parked.handle)
  }
  const state = (object, state, ready) => enforceState(reader, config, object, state, ready)
  const pair = async (c, p, selector) => {
    await state(consoleName, c) // guard: live-pair-console
    await state(producer, p) // guard: live-pair-producer
    await state(service, selector) // guard: live-pair-service
  }
  const health = (gate) => action(gate, 'live-health')
  function argv(gate, item, index) {
    return [item.pkg, item.object, item.state, item.last, item.next, gate.toLowerCase() + '-' + (index + 1) + '-' + suffix,
      // guard: live-dry-flag
      ...(!noApply ? ['--apply'] : [])]
  }
  async function tool(key, args, envKey, beforeLaunch) {
    const dir = mkdtempSync(join(config.evidenceDirectory, '.tool-'))
    const path = join(dir, 'status.json')
    try {
      checkOperator(config, key) // guard: live-tool-recheck
      const invocationId = randomUUID()
      await beforeLaunch?.()
      const startedAt = wallNow()
      const started = now()
      const status = await operator(config[key], args, { signal, env: { [envKey]: path, OK170_INVOCATION_ID: invocationId } })
      const elapsedMs = now() - started
      return { status, proof: readStatus(path), invocationId, startedAt, elapsedMs }

    } finally { rmSync(dir, { recursive: true, force: true }) }
  }

  async function verify(gate, item, index, checkSet) {
    const keys = checkSet === 'post-apply' ? ['Q1', 'Q2', 'Q3'] : ['Q1', 'Q2', 'Q3', 'Q4', 'Q5', 'Q6']
    const [c, p, selector] = expectedState
    const [tag] = argv(gate, item, index).slice(5)
    let passed = false
    try {
      const { status, proof, invocationId } = await tool('verifyCommand', [item.pkg, c, p, selector, checkSet, tag], 'OK170_VERIFY_STATUS_FILE')
      passed = status === 0 // guard: live-verify-exit
        && isRecord(proof) // guard: live-verify-present
        && proof.invocationId === invocationId // guard: live-verify-invocation
        && proof.outcome === 'PASS' && proof.checkSet === checkSet // guard: live-verify-status
        && isRecord(proof.checks) && Object.keys(proof.checks).length === keys.length
        && keys.every((key) => proof.checks[key] === 'PASS') // guard: live-verify-checks
    } catch (error) {
      if (signal?.aborted) throw error // guard: live-verify-abort
    }
    record.checks.push({ action: checkSet, artifact: item.next, outcome: passed ? 'PASS' : 'FAIL' })
    signal?.throwIfAborted()
    if (!passed && (gate !== 'RE' || checkSet === 'pre-restore')) stopLive('verification failed for ' + item.next
      + (resumeForward && !record.approval ? '. Use Recovery E.' : '')) // guard: live-verify-route
    return passed
  }

  async function reportInterrupted(message = 'Operator outcome unknown. Read-only state after process termination:') {
    announce(message)
    const reads = await Promise.allSettled([
      readDeployment(reader, config, consoleName, false), readDeployment(reader, config, producer, false), readSelector(reader),
    ])
    return Object.fromEntries([consoleName, producer, service].map((name, index) => {
      const value = reads[index].status === 'fulfilled' ? reads[index].value : 'unknown'
      announce(name + ' ' + JSON.stringify(value))
      return [name, value]
    }))
  }

  function applyProof({ proof, startedAt, elapsedMs }, identityValid) {
    const applied = timestamp(proof?.applyStartedAt), converged = timestamp(proof?.convergedAt)
    const valid = proof?.outcome === 'PASS' && identityValid // guard: live-apply-status
      && /\.\d{3}Z$/.test(proof.applyStartedAt) && /\.\d{3}Z$/.test(proof.convergedAt) // guard: live-apply-milliseconds
      && startedAt <= applied // guard: live-apply-start
      && applied < converged // guard: live-apply-positive
      && converged <= wallNow() // guard: live-apply-future
      && converged - applied <= elapsedMs // guard: live-apply-elapsed
    return { valid, convergenceMs: converged - applied }
  }

  async function invoke(gate, index, before, after) {
    const item = plans[gate][index]
    if (!noApply) await state(item.object, item.state, gate !== 'RE') // guard: live-pre-apply
    if (before) await before()
    signal?.throwIfAborted()
    const started = now()
    let attempt, attemptId
    let launchReached = false
    let outcome
    let result
    let identityValid
    let refused
    try {
      result = await tool('applyCommand', argv(gate, item, index), 'OK170_APPLY_STATUS_FILE', async () => {
        await applyWindow(gate, item, false) // guard: live-window-before-invocation
        if (noApply) return
        attempt = { gate, artifact: item.next, g1Started: true, approval: record.approval,
          startedAt: new Date(wallNow()).toISOString(), object: item.object, from: item.state,
          to: item.next === 'WITHDRAW_RESTORE' ? 'ORIGINAL' : item.next, order: ++order }
        attemptId = save('attempt', attempt) // guard: live-durable-attempt
        await applyWindow(gate, item, { attempt, id: attemptId }) // guard: live-window-at-launch
        launchReached = true
      })
      const { proof, invocationId } = result
      refused = proof?.outcome === 'REFUSED'
      identityValid = proof?.invocationId === invocationId // guard: live-apply-invocation
        && proof.artifact === item.next // guard: live-apply-artifact
      if (refused && identityValid) { // guard: live-refusal-persist
        if (attempt) save('result', { ...attempt, order: ++order, to: item.state, outcome: 'REFUSED' }, attemptId)
        outcome = 'REFUSED'
      }
    } finally {
      if (launchReached && deployBegan({ outcome })) g1Started = true
    }
    const { status, elapsedMs } = result
    const evidence = { artifact: item.next, status: Number.isInteger(status) ? status : null, elapsedMs }
    record.applies.push(evidence)
    if (status === null || signal?.aborted) await reportInterrupted() // guard: live-interrupt-readback
    signal?.throwIfAborted()
    const next = item.next === 'WITHDRAW_RESTORE' ? 'ORIGINAL' : item.next
    if (refused) {
      requireLive(identityValid, 'invalid apply status for ' + item.next) // guard: live-refusal-identity
      stopLive('operator admission refused for ' + item.next) // guard: live-admission-refused
    }
    const { valid, convergenceMs } = applyProof(result, identityValid)
    const recoveryRepair = gate === 'RE' && !noApply && item.next !== 'WITHDRAW_RESTORE' // guard: live-recovery-repair-only
    if (status !== 0 && recoveryRepair) {
      record.serviceRecovery = 'FAIL'
      evidence.observed = item.object === service ? await readSelector(reader) : await readDeployment(reader, config, item.object, false)
      announce('Operator outcome unknown for ' + item.next + '. Observed ' + JSON.stringify(evidence.observed))
      const states = item.object === service ? config.selectors : deploymentIndex(config, item.object).stateFingerprints
      requireLive(isDeepStrictEqual(evidence.observed, states[next]) // guard: live-recovery-unknown-readback
        && !isDeepStrictEqual(states[item.state], states[next]), 'operator outcome unresolved for ' + item.next) // guard: live-recovery-unknown
    } else {
      requireLive(status === 0, 'operator command failed for ' + item.next) // guard: live-operator-status
      if (valid) evidence.convergenceMs = convergenceMs
      const problem = !valid ? 'invalid apply status for ' : !noApply && evidence.convergenceMs > item.ms ? 'apply budget exceeded for ' : undefined // guard: live-apply-budget
      if (problem) {
        if (gate === 'RE') record.serviceRecovery = 'FAIL'
        evidence.outcome = 'FAIL'
        if (!recoveryRepair) stopLive(problem + item.next) // guard: live-apply-status-route
        announce(problem + item.next)
      }
    }
    if (noApply) return
    await state(item.object, next, gate !== 'RE') // guard: live-post-apply
    expectedState[[consoleName, producer, service].indexOf(item.object)] = next
    if (valid) save('result', { ...attempt, order: ++order }, attemptId) // guard: live-resolve-valid-status
    if (after) await after()
    if (item.object !== service) {
      const passed = await verify(gate, item, index, 'post-apply') // guard: live-post-verify
      if (gate === 'RE' && !passed) record.serviceRecovery = 'FAIL'
      if (gate !== 'RE') await health(gate) // guard: live-post-apply-health
    }
    return started
  }

  async function noReadyBackends() {
    const started = now()
    while (now() - started <= withdrawMs) {
      const slices = await reader.get('endpointslices', '-l', 'kubernetes.io/service-name=' + producer)
      requireLive(Array.isArray(slices.items) && slices.items.every((slice) => isRecord(slice)
        && Array.isArray(slice.endpoints ?? []) && (slice.endpoints ?? []).every((endpoint) => isRecord(endpoint)
          && typeof endpoint.conditions?.ready === 'boolean')), 'invalid producer backend inventory') // guard: live-withdrawal-inventory
      if (slices.items.every((slice) => (slice.endpoints ?? []).every((endpoint) => endpoint.conditions.ready === false))) return
      await sleep(1000, undefined, { signal })
    }
    stopLive('withdrawal did not converge within 30 seconds') // guard: live-withdraw-convergence
  }

  function reportSelector(observed) {
    const selector = observed[service]
    announce(isDeepStrictEqual(selector, config.selectors.WITHDRAW) // guard: live-report-withdraw-kept
      ? 'WITHDRAW kept' : 'Observed selector: ' + (selector === 'unknown' ? selector : JSON.stringify(selector)))
  }

  async function restoreViews(gate, index, c, p, verified = false) {
    await pair(c, p, 'WITHDRAW') // guard: live-restore-withdrawn-state
    if (!verified) await verify(gate, plans[gate][index], index, 'pre-restore') // guard: live-pre-restore-verify
    const started = await invoke(gate, index)
    await pair(c, p, 'ORIGINAL') // guard: live-restore-original-state
    const first = now()
    await probe(gate, active, 'valid')
    await sleep(restoreSpacingMs, undefined, { signal })
    requireLive(now() - first >= restoreSpacingMs, 'restore probes less than 5 seconds apart') // guard: live-restore-spacing
    await probe(gate, active, 'valid')
    requireLive(now() - started <= restoreMs, 'restore exceeded 120 seconds') // guard: live-restore-budget
  }

  const startExpiry = async (gate) => ({ handle: await login(gate), started: now() }) // guard: live-expiry-login
  async function finish(gate) {
    await health(gate) // guard: live-finish-health
    await probe(gate, active, 'valid')
    for (const handle of liveHandles) await action(gate, 'live-logout', { handle, negatives: false })
    await action(gate, 'live-unauthenticated')
  }

  function rejectedEvidence(error, checkStart) {
    const checks = record.checks.slice(checkStart)
    return checks.some((check) => check.outcome === 'INCONCLUSIVE')
      || /^STOP live parked flow expired/.test(error.message) ? 'INCONCLUSIVE' : 'FAIL'
  }

  async function recover(gate) {
    let parked, before, parkedVerdict, beforeWithdrawn
    const end = plans.RE.length - 1
    record.serviceRecovery = 'PENDING'
    if (plans.RE[0]?.next === 'WITHDRAW') {
      await invoke(gate, 0)
      await noReadyBackends() // guard: live-recovery-withdraw-backends
    } else await noReadyBackends() // guard: live-recovery-entry-backends
    if (repairRefusal) throw repairRefusal // guard: live-recovery-plan-refusal
    for (const [index, item] of plans.RE.slice(0, end).entries()) {
      if (item.next === 'WITHDRAW') continue
      await invoke(gate, index, item.object === consoleName && !before && ['EMERGENCY_C_MANIFEST', 'EMERGENCY_C_RETRY'].includes(item.next)
        ? async () => {
            try { await state(consoleName, item.state) } // guard: live-recovery-capture-ready
            catch { return }
            try {
              before = await login(gate) // guard: live-recovery-capture-login
              await probe(gate, before, 'withdrawn') // guard: live-recovery-withdraw-check
              beforeWithdrawn = true
            } catch { /* Browser capture is optional before an emergency apply. */ }
            if (recovery !== 'bootstrap') {
              try {
                const control = await park(gate)
                await resume(gate, control, true)
                parked = await park(gate)
              }
              catch { /* An unready Console may not open a transaction. */ }
            }
          }
        : undefined, async () => {
          if (!parked) return
          const checkStart = record.checks.length
          try { await resume(gate, parked); parkedVerdict = 'PASS' }
          catch (error) { parkedVerdict = rejectedEvidence(error, checkStart) }
        })
    }
    record.applyOutcome = 'PASS'
    const c = repair.consoleState
    let oldVerdict = 'INCONCLUSIVE'
    if (before) {
      const checkStart = record.checks.length
      try {
        await probe(gate, before, 'rejected') // guard: live-recovery-old-context
        if (beforeWithdrawn) oldVerdict = 'PASS' // guard: live-recovery-old-withdrawn
      } catch (error) { oldVerdict = rejectedEvidence(error, checkStart) }
    }
    const parkAccepted = recovery === 'bootstrap' || parkedVerdict === 'PASS' // guard: live-recovery-park-required
    record.epochRejectionEvidence = parkedVerdict === 'FAIL' || oldVerdict === 'FAIL' ? 'FAIL' // guard: live-recovery-park-verdict
      : parkAccepted && oldVerdict === 'PASS' ? 'PASS' : 'INCONCLUSIVE' // guard: live-recovery-old-required
    liveHandles.clear()
    let acceptanceFailed = false
    for (const [action, validate] of [
      ['pair-withdrawn', async () => { await pair(c, emergencyProducer, 'WITHDRAW') }], // guard: live-recovery-pre-restore-pair
      ['health', async () => { await health(gate) }], // guard: live-recovery-pre-restore-health
      ['fresh-login', async () => { active = await login(gate) }], // guard: live-recovery-pre-restore-login
      ['verify', async () => { await verify(gate, plans.RE[end], end, 'pre-restore') }], // guard: live-recovery-pre-restore-verify
    ]) {
      try {
        await validate()
        record.checks.push({ action: 'pre-restore-' + action, outcome: 'PASS' })
      } catch {
        record.checks.push({ action: 'pre-restore-' + action, outcome: 'FAIL' })
        acceptanceFailed = true
      }
    }
    record.serviceRecovery = record.serviceRecovery === 'FAIL' || acceptanceFailed ? 'FAIL' : 'PASS'
    // guard: live-recovery-service-verdict
    requireLive(record.serviceRecovery === 'PASS' && record.epochRejectionEvidence === 'PASS',
      'Recovery E remains withdrawn') // guard: live-recovery-restore
    try { await restoreViews(gate, end, c, emergencyProducer, true) }
    catch (error) {
      record.applyOutcome = 'FAIL'
      record.serviceRecovery = 'FAIL'
      record.observed = await reportInterrupted('Read-only state after Recovery E restore stopped:') // guard: live-recovery-restore-readback
      reportSelector(record.observed)
      throw error // guard: live-restore-error
    }
    await finish(gate)
  }

  async function executeGate(gate) {
    switch (gate) {
      case 'G1': {
        await action(gate, 'live-tls')
        expiry = await startExpiry(gate)
        active = await login(gate) // guard: live-g1-login
        await probe(gate, active, 'valid')
        await invoke(gate, 0)
        await invoke(gate, 1)
        await pair('C1_UPGRADE', 'P1_MANIFEST', 'ORIGINAL') // guard: live-g1-complete-pair
        await health(gate) // guard: live-g1-health
        await probe(gate, active, 'valid')
        await action(gate, 'live-unauthenticated')
        if (subcommand === 'g1') await finish(gate)
        break
      }
      case 'G2-control': {
        expiry ??= await startExpiry(gate)
        const current = await login(gate, true) // guard: live-g2-current-login
        await action(gate, 'live-browser', { handle: current })
        await probe(gate, current, 'valid')
        for (const index of [0, 1]) {
          await invoke(gate, index)
          await probe(gate, current, 'valid')
        }
        await action(gate, 'live-logout', { handle: current, negatives: true })
        await probe(gate, current, 'rejected') // guard: live-logout-old-context
        liveHandles.delete(current)
        const replacement = await login(gate) // guard: live-g2-replacement-login
        await action(gate, 'live-logout', { handle: replacement, negatives: false })
        liveHandles.delete(replacement)
        for (const scenario of ['unmapped', 'state-mismatch', 'transaction-replay']) await action(gate, 'live-isolated', { scenario })
        const remaining = Math.max(0, idleMs + 1 - (now() - expiry.started))
        if (remaining) announce('Waiting for the isolated session idle lifetime before 2.4 expiry evidence.')
        await sleep(remaining, undefined, { signal })
        requireLive(now() - expiry.started > idleMs, 'isolated session idle wait incomplete') // guard: live-idle-wait
        await action(gate, 'live-expired', { handle: expiry.handle })
        liveHandles.delete(expiry.handle)
        active = await login(gate) // guard: live-g2-views-login
        await action(gate, 'live-views', { handle: active, clusterId: config.clusterId, evidenceId: config.evidenceId })
        if (subcommand === 'g2') await finish(gate)
        break
      }
      case 'G3-withdraw': {
        active = await login(gate) // guard: live-g3-withdraw-login
        const control = await park(gate)
        await resume(gate, control, true)
        await probe(gate, control.handle, 'valid')
        await invoke(gate, 0)
        await state(producer, 'P1_MANIFEST') // guard: live-withdraw-producer-state
        await noReadyBackends() // guard: live-g3-withdraw-backends
        await probe(gate, active, 'withdrawn', true) // guard: live-withdraw-session
        break
      }
      case 'G3-rollback':
      case 'G3-forward': {
        const rollback = gate === 'G3-rollback'
        const before = await login(gate) // guard: live-transition-before-login
        await probe(gate, before, 'withdrawn') // guard: live-transition-withdrawn-before
        for (const [index, item] of plans[gate].entries()) {
          let parked
          if (item.object === consoleName) await invoke(gate, index, async () => { parked = await park(gate) }, () => resume(gate, parked))
          else await invoke(gate, index)
        }
        const consoleState = rollback ? 'C0_ROLLBACK' : 'C1_FORWARD'
        await pair(consoleState, rollback ? 'P0_MANIFEST' : 'P1_MANIFEST', 'WITHDRAW') // guard: live-transition-pair
        await probe(gate, before, 'rejected') // guard: live-transition-old-context
        liveHandles.clear()
        active = await login(gate) // guard: live-transition-fresh-login
        await probe(gate, active, 'withdrawn', rollback) // guard: live-transition-withdrawn-after
        break
      }
      case 'G3-restore':
        active = await login(gate) // guard: live-g3-restore-login
        await restoreViews(gate, 0, 'C1_FORWARD', 'P1_MANIFEST')
        await finish(gate)
        break
      case 'RE':
        await recover(gate)
        break
    }
  }

  const entryState = {
    G1: ['G0', 'G0', 'ORIGINAL'],
    'G2-control': ['C1_UPGRADE', 'P1_MANIFEST', 'ORIGINAL'],
    'G3-withdraw': ['SAME_EPOCH_RESTORE', 'P1_MANIFEST', 'ORIGINAL'],
    'G3-rollback': ['SAME_EPOCH_RESTORE', 'P1_MANIFEST', 'WITHDRAW'],
    'G3-forward': ['C0_ROLLBACK', 'P0_MANIFEST', 'WITHDRAW'],
    'G3-restore': ['C1_FORWARD', 'P1_MANIFEST', 'WITHDRAW'],
  }
  async function verifyEntry(gate) {
    if (gate !== 'RE') return pair(...(gate === 'G3-forward' && forwardEntry ? forwardEntry : entryState[gate]))
    await state(service, expectedState[2]) // guard: live-recovery-entry-service
  }

  const withinWindow = () => wallNow() < timestamp(config.windowEndsAt)
  const startedInWindow = () => requireLive(withinWindow(), 'approved window has ended') // guard: live-window-deadline
  async function applyWindow(gate, item, journaled) {
    if (withinWindow() || (gate === 'RE' && item.next === 'WITHDRAW')) return // guard: live-withdraw-after-window
    if (gate === 'RE' && config.recoveryApprovalRef && wallNow() < timestamp(config.recoveryWindowEndsAt)) return // guard: live-recovery-extension
    if (journaled) save('result', { ...journaled.attempt, order: ++order, to: item.state, outcome: 'NOT_INVOKED' }, journaled.id)
    if (gate === 'RE') {
      const observed = await reportInterrupted()
      record.observed = observed
      reportSelector(observed)
    }
    stopLive('approved window has ended') // guard: live-window-stop
  }
  function readWindowJournal() {
    g1Started = true // guard: live-journal-unknown
    journalKnown = false
    const records = journal(config, 'gate', 'apply')
    const windowGates = [...records, ...journal(config, 'gate', 'dry')] // guard: live-window-dry-gates
    gateOrder = windowGates.reduce((highest, entry) => validGateOrder(entry.gateOrder) ? Math.max(highest, entry.gateOrder) : highest, 0) // guard: live-preflight-gate-order
    const applies = applyJournal(config)
    order = applies.lastOrder
    g1Started = applies.history.some(deployBegan)
    journalKnown = true
    return { records, windowGates, history: applies.history, digest: journalDigest([...windowGates, ...applies.records]) }
  }
  async function validateResume(records, windowGates, history) {
    const rollback = records.filter((entry) => entry.gate === 'G3-rollback' && entry.outcome === 'STOP'
      && validApproval(entry.gate, entry.approval) && entry.executionStarted === true)
      .sort((a, b) => (b.gateOrder ?? 0) - (a.gateOrder ?? 0))[0]
    const resumeRoute = 'resume requires a same-window G3-rollback execution STOP as the latest gate. Use Recovery E.'
    requireLive(!noApply && rollback, resumeRoute) // guard: live-forward-stop
    const gateOrders = windowGates.map((entry) => entry.gateOrder)
    requireLive(gateOrders.every(validGateOrder), resumeRoute) // guard: live-forward-gate-order
    requireLive(new Set(gateOrders).size === gateOrders.length, resumeRoute) // guard: live-forward-gate-tie
    requireLive(rollback.gateOrder === gateOrder, resumeRoute) // guard: live-forward-latest
    requireLive(Number.isSafeInteger(rollback.appliedThrough) && rollback.appliedThrough >= 0,
      'resume requires a valid appliedThrough on the G3-rollback STOP. Use Recovery E.') // guard: live-forward-applied-through
    requireLive(order <= rollback.appliedThrough,
      'resume has a newer apply journal entry. Use Recovery E.') // guard: live-forward-apply-order
    requireLive(!history.some(({ kind }) => kind === 'attempt'),
      'resume has an unresolved apply attempt. Use Recovery E.') // guard: live-forward-unresolved
    requireLive(isDeepStrictEqual(await readSelector(reader), config.selectors.WITHDRAW),
      'resume requires withdrawal. Use Recovery E.') // guard: live-forward-withdrawn
    const { state: c } = await resolveDeployment(reader, config, history, consoleName)
    const { state: p } = await resolveDeployment(reader, config, history, producer)
    const pkg = consolePackages[c]
    forwardEntry = [c, p, 'WITHDRAW']
    plans['G3-forward'] = [
      step(pkg, producer, p, lastArtifact(p), 'P1_MANIFEST', rolloutMs),
      step(pkg, consoleName, c, lastArtifact(c), 'C1_FORWARD', rolloutMs),
    ].filter((item) => item.state !== item.next)
  }
  try {
    const { records, windowGates, history, digest } = readWindowJournal()
    requireLive(subcommand === 'recovery-e' || resumeForward || !history.some((entry) => entry.kind === 'attempt'),
      'an unresolved apply attempt exists, use Recovery E') // guard: live-gate-unresolved
    let approvalDigest = digest
    requireLive(Number.isSafeInteger(gateOrder + selected.length), 'gate journal order exhausted') // guard: live-gate-order-exhausted
    if (subcommand !== 'recovery-e') startedInWindow() // guard: live-window-start
    await reader.pin(config)
    if (subcommand === 'g2' || subcommand === 'g3') {
      const prior = subcommand === 'g2' ? 'G1' : 'G2-control'
      requireLive(records.some((entry) => entry.gate === prior && entry.outcome === 'PASS'),
        'requires the same-window apply PASS for ' + prior) // guard: live-predecessor
    }
    if (subcommand === 'recovery-e') {
      recoveryAuthorized(records, history) // guard: live-recovery-authorized
      const actual = await readSelector(reader)
      const selector = selectorStates.find((key) => isDeepStrictEqual(config.selectors?.[key], actual))
      requireLive(selector, 'Recovery E Service selector unrecognized') // guard: live-recovery-selector
      const consoleEntry = history.find(({ object }) => object === consoleName)
      const checkpoint = consolePackages[(consoleEntry?.kind === 'result' ? consoleEntry.to : consoleEntry?.from) ?? 'G0']
        ?? g0
      try { repair = await recoveryPlan(reader, config, recovery, history, selector, recoveryChecks) }
      catch (error) { repairRefusal = error }
      if (repairRefusal && selector === 'WITHDRAW') throw repairRefusal // guard: live-recovery-already-withdrawn
      const withdrawal = selector === 'WITHDRAW' ? [] : [withdraw(checkpoint)]
      plans.RE = [...withdrawal, ...(repair?.steps ?? [])]
      expectedState = repair?.entry ?? [undefined, undefined, selector]
    }
    if (resumeForward) await validateResume(records, windowGates, history)
    checkPlan(config, selected.flatMap((gate) => plans[gate]))
    for (const gate of selected) {
      const started = now()
      gateStart = started
      record = {
        gate, startedAt: new Date(wallNow()).toISOString(), applies: [],
        checks: plannedChecks(gate),
        ...(gate === 'RE' && { applyOutcome: 'FAIL', serviceRecovery: 'FAIL', epochRejectionEvidence: 'INCONCLUSIVE' }),
      }
      try {
        requireLive(!journal(config, 'gate', mode).some((entry) => entry.gate === gate && ['PASS', 'DRY'].includes(entry.outcome)),
          'gate evidence already exists') // guard: live-record-exclusive
        await reader.pin(config)
        await verifyEntry(gate) // guard: live-verify-entry
        if (gate !== 'RE') expectedState = [...(gate === 'G3-forward' && forwardEntry ? forwardEntry : entryState[gate])]
        if (gate === 'G3-forward' && resumeForward) {
          await verify(gate, plans[gate][0] ?? { ...approved[gate][1], pkg: consolePackages[forwardEntry[0]] }, 0, 'post-apply') // guard: live-forward-verify
        }
        for (const [index, item] of plans[gate].entries()) announce(JSON.stringify([config.applyCommand, ...argv(gate, item, index)])) // guard: live-print-plan
        announce('Enter GO ' + gate + ' <approval-ref> to relay Arash’s approval.')
        const beforeApproval = approvalDigest
        const line = await ask(gate) // guard: live-go-before-browser
        signal?.throwIfAborted()
        requireLive(validApproval(gate, line), 'approval absent or invalid') // guard: live-approval
        scan(Buffer.from(prettyJson({ approval: line })), config, { liveIdentityEvidence: true }) // guard: live-scan-approval
        const fresh = readWindowJournal()
        requireLive(fresh.digest === beforeApproval, 'journal changed during approval; re-run') // guard: live-journal-after-go
        // Keep the pre-GO plan and forwardEntry for verifyEntry below.
        // guard: live-approved-forward-plan
        record.approval = line
        if (gate !== 'RE') startedInWindow() // guard: live-window-after-go
        await reader.pin(config)
        await verifyEntry(gate) // guard: live-entry-after-go
        record.executionStarted = true
        if (noApply) {
          // The external command checks inter-apply dependencies during dry admission.
          for (const [index] of plans[gate].entries()) await invoke(gate, index)
        } else await executeGate(gate)
        record.outcome = noApply ? 'DRY' : 'PASS'
      } catch (error) {
        record.outcome = 'STOP'
        if (record.serviceRecovery === 'PENDING') record.serviceRecovery = 'FAIL'
        announce('STOP ' + gate + '. ' + (g1Started || resumeForward ? abortRoutes[gate] : hUndo))
        throw error // guard: live-gate-error
      } finally {
        record.g1Started = !noApply && g1Started
        record.appliedThrough = order
        record.elapsedMs = now() - started
        saveGate(record) // guard: live-gate-persist
        approvalDigest = readWindowJournal().digest
      }
    }
  } catch (error) {
    originalError = error
    if (!record && Number.isSafeInteger(gateOrder + 1)) {
      const gate = selected[0]
      announce('STOP ' + gate + '. ' + (g1Started || resumeForward ? abortRoutes[gate] : hUndo))
      saveGate({
        gate, outcome: 'STOP', startedAt: new Date(wallNow()).toISOString(),
        g1Started: !journalKnown || (!noApply && g1Started),
        ...(!journalKnown && { g1StartedBasis: 'unknown-treated-as-true' }),
        appliedThrough: order, checks: plannedChecks(gate), applies: [],
      }) // guard: live-preflight-refusal
    }
  } finally {
    for (const cleanup of [
      async () => { if (session) await session.close('live') },
      async () => { if (subcommand === 'run') await closeWindow() },
    ]) {
      try { await cleanup() }
      catch (error) {
        if (!originalError) originalError = error
        else announce('Live cleanup stopped. Re-run close to finish 4.3.')
      }
    }
    if (originalError) throw originalError // guard: live-cleanup-error
  }
}

async function main() {
  const [subcommand, configPath, ...flags] = process.argv.slice(2)
  const validFlag = ['--no-apply', '--retry', '--bootstrap', '--resume-forward']
  requireLive(configPath && flags.every((flag) => validFlag.includes(flag)) && new Set(flags).size === flags.length
    && !(flags.includes('--retry') && flags.includes('--bootstrap'))
    && flags.every((flag) => flag === '--no-apply' || (flag === '--resume-forward' ? subcommand === 'g3' : subcommand === 'recovery-e')),
  'usage: live.mjs <run|g1|g2|g3|recovery-e|close> <live-config.json> [--no-apply] [--retry|--bootstrap|--resume-forward]') // guard: live-cli-flags
  const config = loadLiveConfig(configPath)
  const controller = new AbortController()
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity })
  let closed = false
  lines.once('close', () => { closed = true })
  const ask = () => new Promise((resolve) => {
    if (closed) { resolve(undefined); return }
    const answer = (line) => {
      lines.off('close', expired)
      lines.off('line', answer)
      resolve(line)
    }
    const expired = () => answer(undefined)
    lines.once('line', answer)
    lines.once('close', expired)
  })
  const abort = () => { controller.abort(); lines.close() }
  process.on('SIGINT', abort)
  process.on('SIGTERM', abort)
  try {
    await runLive(subcommand, config, {
      noApply: flags.includes('--no-apply'), resumeForward: flags.includes('--resume-forward'), recovery: flags.includes('--retry') ? 'retry' : flags.includes('--bootstrap') ? 'bootstrap' : 'emergency',
      ask, signal: controller.signal,
    })
  } finally {
    lines.close()
    process.stdin.pause()
    process.off('SIGINT', abort)
    process.off('SIGTERM', abort)
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  main().catch((error) => {
    console.error(/^STOP (?:live|live-config) /.test(error?.message ?? '') ? error.message : 'STOP live command or session failed')
    process.exitCode = 2
  })
}
