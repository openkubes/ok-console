import { spawn } from 'node:child_process'
import { mkdtempSync, readdirSync, readFileSync, rmdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createConnection } from 'node:net'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import { once } from 'node:events'
import { isDeepStrictEqual } from 'node:util'
import { isRecord, phaseStop, prettyJson, refuseSymlinkAncestors, stop, writePrivateJson } from './common.mjs'
import { observeProcedureStop } from './procedure-observe.mjs'
import { scanSecrets } from './packages.mjs'

const runnerPath = fileURLToPath(new URL('./session-runner/runner.mjs', import.meta.url))
const reasonCodes = new Set([
  'IDLE_MARGIN', 'PARK_EXPIRED', 'RUNNER_INVALID', 'RUNNER_CLOSED', 'FLOW_INVALID',
  'REDIRECT_INVALID', 'REQUEST_TIMEOUT', 'TRANSPORT_OR_INPUT_FAILED', 'LIVE_UNAVAILABLE',
])
const podName = /^[a-z0-9][a-z0-9.-]{0,252}$/
const healthyPort = (port) => Number.isInteger(port) && port > 0 && port <= 65535

function firstLine(stream, select, signal) {
  return new Promise((resolve, reject) => {
    const reader = createInterface({ input: stream, crlfDelay: Infinity })
    const closed = () => finish(reject, new Error('stream closed'))
    const aborted = () => finish(reject, signal.reason)
    function finish(callback, value) {
      signal.removeEventListener('abort', aborted)
      reader.off('error', closed)
      reader.off('close', closed)
      reader.close()
      callback(value)
    }
    reader.on('line', (line) => {
      const value = select(line)
      if (value !== undefined) finish(resolve, value)
    })
    reader.once('error', closed)
    reader.once('close', closed)
    signal.addEventListener('abort', aborted, { once: true })
    if (signal.aborted) aborted() // guard: session-aborted
  })
}

const alive = (child) => child.pid !== undefined && child.exitCode === null && child.signalCode === null
const OWNED_GRACE_MS = 2000
async function terminate(child, graceMs = OWNED_GRACE_MS) {
  if (!alive(child)) return
  const exited = once(child, 'exit').catch(() => {})
  async function waitForExit(ms) {
    const controller = new AbortController()
    try { await Promise.race([exited, delay(ms, undefined, { signal: controller.signal, ref: false })]) }
    finally { controller.abort() }
  }
  child.kill('SIGTERM')
  await waitForExit(graceMs)
  if (alive(child)) {
    child.kill('SIGKILL')
    await waitForExit(OWNED_GRACE_MS) // guard: session-termination-deadline
    return true
  }
  return false
}

// SIGTERM cleanup queues behind the active command (browser launch, flow and
// transport timeouts) and retries teardown. Port-forwards have no such queue.
const RUNNER_GRACE_MS = 180000
const runnerMarker = 'OK170_OWNED_SESSION_ROOT'
function ownedProcesses(root) {
  const needle = Buffer.from(runnerMarker + '=' + root + '\0')
  return readdirSync('/proc').filter((pid) => {
    if (!/^[1-9][0-9]*$/.test(pid)) return false
    try {
      const environment = readFileSync(join('/proc', pid, 'environ'))
      const offset = environment.indexOf(needle)
      return offset === 0 || offset > 0 && environment[offset - 1] === 0
    } catch (error) {
      // Processes may disappear during the scan, and other users' processes
      // may be unreadable. Unexpected failures must stop cleanup verification.
      if (!['ENOENT', 'ESRCH', 'EACCES', 'EPERM'].includes(error.code)) throw error // guard: session-process-scan
      return false
    }
  })
}

async function terminateRunner(child, root, phase, graceMs) {
  const killed = await terminate(child, graceMs)
  const entries = readdirSync(root)
  const processes = ownedProcesses(root)
  if (!killed && entries.length === 0 && processes.length === 0) { // guard: session-cleanup-owned
    rmdirSync(root)
    return
  }
  const browsers = entries.filter((name) => name.startsWith('ok170-browser-')).length
  const sockets = entries.filter((name) => name.startsWith('ok170-session-')).length
  phaseStop(phase, 'session-runner cleanup incomplete (browser dirs=' + browsers + ', socket dirs=' + sockets + ', processes=' + (processes.join(',') || 'none') + ')') // guard: session-runner-cleanup
}

const deadline = (signal, ms) => AbortSignal.any([AbortSignal.timeout(ms), ...(signal ? [signal] : [])])
const revision = (object) => object?.metadata?.annotations?.['deployment.kubernetes.io/revision']
function ownedBy(object, kind, uid) {
  const references = object?.metadata?.ownerReferences
  const owners = Array.isArray(references) ? references.filter((owner) => owner?.controller === true) : []
  return owners?.length === 1 && owners[0].kind === kind && owners[0].uid === uid
}

async function readyConsolePods(checks, phase, signal, allowPrevious) {
  const get = async (...args) => {
    try { return JSON.parse(await checks.k(phase, ['get', ...args, '-o', 'json'], signal)) }
    catch { phaseStop(phase, 'session-console-inventory') } // guard: session-inventory
  }
  const deployment = await get('deployment/ok-console')
  const selector = deployment?.spec?.selector
  if (deployment?.kind !== 'Deployment' || deployment.metadata?.name !== 'ok-console' || deployment.metadata.namespace !== checks.namespace || !deployment.metadata.uid || !/^\d+$/.test(revision(deployment) ?? '') || !isRecord(selector?.matchLabels) || Object.keys(selector).length !== 1 || Object.keys(selector.matchLabels).length === 0) phaseStop(phase, 'session-console-deployment') // guard: session-deployment
  const labels = Object.entries(selector?.matchLabels ?? {}).map(([key, value]) => key + '=' + value).join(',')
  const sets = (await get('replicasets', '-l', labels))?.items
  const owned = Array.isArray(sets) && sets.filter((rs) => ownedBy(rs, 'Deployment', deployment?.metadata?.uid))
  const current = owned && owned.filter((rs) => revision(rs) === revision(deployment))
  if (current?.length !== 1 || !current[0].metadata?.uid) phaseStop(phase, 'session-console-replicaset') // guard: session-replicaset
  const candidates = (await get('pods', '-l', labels))?.items
  const readySets = allowPrevious && owned ? owned.map((rs) => rs.metadata?.uid).filter(Boolean) : [current?.[0]?.metadata?.uid]
  const ready = (pod) => pod?.kind === 'Pod' && pod.metadata?.namespace === checks.namespace
    && typeof pod.metadata.name === 'string' && podName.test(pod.metadata.name) && typeof pod.metadata.uid === 'string' && pod.metadata.uid
    && pod.metadata.deletionTimestamp === undefined && readySets.some((uid) => uid && ownedBy(pod, 'ReplicaSet', uid))
    && pod.status?.phase === 'Running' && Array.isArray(pod.status.conditions)
    && pod.status.conditions.some((condition) => condition?.type === 'Ready' && condition.status === 'True')
  // Abort withdrawal can prove the two Ready serving Pods during a stuck rollout.
  const pods = allowPrevious && Array.isArray(candidates) ? candidates.filter(ready) : candidates
  if (!Array.isArray(pods) || pods.length !== 2 || !pods.every(ready)) phaseStop(phase, 'session-console-ready-pods') // guard: session-ready-pods
  const names = pods.map((pod) => pod.metadata.name).sort()
  if (new Set(names).size !== 2 || new Set(pods.map((pod) => pod.metadata.uid)).size !== 2) phaseStop(phase, 'session-duplicate-pod') // guard: session-duplicate-pod
  return {
    deployment: { uid: deployment.metadata.uid, resourceVersion: deployment.metadata.resourceVersion, revision: revision(deployment) },
    replicaSet: { name: current[0].metadata.name, uid: current[0].metadata.uid },
    pods: names.map((name) => {
      const { uid, ownerReferences } = pods.find((pod) => pod.metadata.name === name).metadata
      const { kind, name: ownerName, uid: ownerUid } = ownerReferences.find((owner) => owner?.controller === true)
      return { name, uid, owner: { kind, name: ownerName, uid: ownerUid } }
    }),
  }
}

// Scope the two forwards to a single operation. Each call rereads the current
// Deployment/ReplicaSet/Pods. A replacement pair inherits slots in name order.
export function withReplicas(checks, phase, use, signal, allowPrevious = false, timing) {
  return observeProcedureStop(phase, checks.latchStop, async () => {
    const forwards = await openReplicaForwards(checks, phase, signal, allowPrevious, { ...timing, holdForApply: false })
    try { return await forwards.use(use, signal) }
    finally { await forwards.close() }
  })
}

export async function openReplicaForwards(checks, phase, signal, allowPrevious = false, {
  now = () => performance.now(), forwardSetupMs = [], withdrawalTiming, holdForApply = true,
} = {}) {
  const children = []
  const requireAlive = (reason) => {
    if (children.some((child) => !alive(child))) phaseStop(phase, reason) // guard: session-forward-before-use
  }
  const close = async () => {
    const started = now()
    try { await Promise.all(children.map((child) => terminate(child))) }
    finally { if (withdrawalTiming) withdrawalTiming.forwardTeardownMs = now() - started }
    const remaining = children.flatMap((child, slot) => alive(child) ? [slot] : [])
    if (holdForApply && remaining.length) phaseStop(phase, 'session-port-forward cleanup incomplete (slots=' + remaining.join(',') + ')') // guard: session-forward-cleanup
  }
  try {
    const started = now()
    let inventory
    try { inventory = await readyConsolePods(checks, phase, signal, allowPrevious) }
    finally { if (withdrawalTiming) withdrawalTiming.preApplyInventoryMs = now() - started }
    const replicas = []
    for (const [slot, { name: podName }] of inventory.pods.entries()) {
      const started = now()
      const child = checks.startPortForward(podName)
      children.push(child)
      child.on('error', () => {})
      let port
      try {
        port = await firstLine(child.stdout, (line) => {
          const match = /^Forwarding from 127\.0\.0\.1:([1-9][0-9]*) -> 8787$/.exec(line)
          return match ? Number(match[1]) : undefined
        }, deadline(signal, 15000))
      } catch { /* A closed stream, missing announcement, or abort fails the readiness guard. */ }
      finally { forwardSetupMs[slot] = now() - started }
      child.stdout.resume() // guard: session-forward-drain
      if (!alive(child) || !healthyPort(port)) phaseStop(phase, 'session-port-forward-unavailable') // guard: session-forward-ready
      replicas.push(Object.freeze({ slot, podName, port }))
    }
    if (replicas[0].port === replicas[1].port) phaseStop(phase, 'session-duplicate-port') // guard: session-duplicate-port
    if (holdForApply) requireAlive('session-port-forward-exited')
    Object.freeze(replicas)
    const drift = 'session-withdraw-replica-drift'
    return {
      close,
      async reverify(signal) {
        let current
        try { current = await readyConsolePods(checks, phase, signal, allowPrevious) }
        catch { /* Invalid post-apply inventory cannot match the opening inventory. */ }
        const resourceVersion = inventory.deployment.resourceVersion
        if (typeof resourceVersion !== 'string' || !resourceVersion || !isDeepStrictEqual(inventory, current)) phaseStop(phase, drift) // guard: session-withdraw-replica-drift
      },
      async use(use, signal) {
        const reason = holdForApply ? drift : 'session-port-forward-exited'
        requireAlive(reason)
        let completed = false
        try {
          const result = await use(replicas, signal)
          completed = true
          return result
        } finally {
          if ((holdForApply || completed) && children.some((child) => !alive(child))) phaseStop(phase, reason) // guard: session-forward-exit
        }
      },
    }
  } catch (error) {
    await close()
    throw error
  }
}

export function checkSessionOutcome(phase, action, response) {
  const reason = reasonCodes.has(response?.reason) ? response.reason : 'RUNNER_INVALID'
  if (response?.ok !== true) phaseStop(phase, 'session-' + reason) // guard: session-not-ok
  if (response?.outcome !== 'pass') phaseStop(phase, 'session-' + reason) // guard: session-outcome
  // The M4 runner tests prove the probe outcome semantics. For negative resume
  // M4 checks OIDC_TRANSACTION_INVALID and FORBIDDEN in the response bodies.
  if (action === 'resume' && (response.status !== 401 || response.protectedStatus !== 403 || response.newSession !== false || response.transactionCookieSent !== true || response.control === true)) phaseStop(phase, 'session-negative-resume-proof') // guard: session-negative-resume
  return response
}

const probeMilestones = new Set(['firstRecordMs', 'lastRecordMs', 'uiContextOpenMs', 'uiLoadDoneMs', 'uiTextFoundMs', 'uiVerdictMs'])

const publicActions = ['login', 'fresh-login', 'park', 'probe', 'resume-control', 'resume', 'resume-protected', 'close']

function publicResult(action, response) {
  const record = (value) => ({
    ...Object.fromEntries(['status', 'protectedStatus', 'elapsedMs', 'slot'].filter((key) =>
      Number.isFinite(value[key])).map((key) => [key, value[key]])),
    ...Object.fromEntries(['newSession', 'transactionCookieSent', 'cookieSent', 'control', 'parked', 'codeIssued'].filter((key) =>
      typeof value[key] === 'boolean').map((key) => [key, value[key]])),
    action: publicActions.includes(value.action) ? value.action : undefined,
    podName: typeof value.podName === 'string' && podName.test(value.podName) ? value.podName : undefined,
    attribution: ['ingress-tls', 'port-forward-http'].includes(value.attribution) ? value.attribution : undefined,
    route: ['session', 'protected'].includes(value.route) ? value.route : undefined,
  })
  return { outcome: 'pass', ...record(response), action: publicActions.includes(action) ? action : undefined, records: (response.records ?? []).map(record) }
}

function recordSession(phase, path, action, response, config) {
  try { scanSecrets(Buffer.from(prettyJson(response)), config, { sessionEvidence: true }) }
  catch { phaseStop(phase, 'session-evidence-rejected') } // guard: session-evidence
  refuseSymlinkAncestors(path, phase)
  writePrivateJson(path, publicResult(action, response))
}

// Own one private runner across the control and negative resume, and use a
// short-lived socket connection for each request. Handles stay in memory.
// Observed session calls latch on their first STOP. M5d must never poll or
// retry them, and must route WITHDRAW before awaiting close() (request timeout
// plus termination grace, including the bounded SIGKILL wait).
export function startSession(config, phase, { signal, launch = spawn, latchStop, runnerGraceMs = RUNNER_GRACE_MS } = {}) {
  if (typeof latchStop !== 'function') stop('session', 'procedure latch required') // guard: session-latch-required
  const observe = (phase, check) => observeProcedureStop(phase, latchStop, check)
  return observe(phase, () => openSession(config, phase, signal, launch, runnerGraceMs, observe))
}

async function openSession(config, phase, signal, launch, runnerGraceMs, observe) {
  const root = mkdtempSync(join(tmpdir(), 'ok170-owned-'))
  let child
  try {
    child = launch(process.execPath, [runnerPath, '--socket'], {
      stdio: ['ignore', 'pipe', 'ignore'], env: { ...process.env, TMPDIR: root, [runnerMarker]: root },
    })
  } catch {
    rmdirSync(root)
    phaseStop(phase, 'session-runner-start')
  }
  child.on('error', () => {})
  let socket
  try {
    const line = await firstLine(child.stdout, (value) => value, deadline(signal, 15000))
    socket = JSON.parse(line).socket
  } catch { /* Missing announcement is a startup failure. */ }
  child.stdout.resume() // guard: session-runner-drain
  if (!alive(child) || typeof socket !== 'string' || !socket.startsWith('/')) { // guard: session-runner-start
    await terminateRunner(child, root, phase, runnerGraceMs)
    phaseStop(phase, 'session-runner-start')
  }
  const runnerConfig = {
    ingressAddress: config.ingressAddress, ingressCaFile: config.ingressCaFile,
    ...(config.live === true && { live: true, ingressPort: config.ingressPort }),
    oidc: { caFile: config.oidc.caFile, testIdentitiesFile: config.oidc.testIdentitiesFile },
  }
  async function request(phase, message, { signal, evidenceFile, onSent, onProgress, onReturn, onReply } = {}) {
    const connection = createConnection(socket)
    // The firstLine listener covers pending reads. Keep late socket errors
    // silent as they may contain the local socket pathname.
    connection.on('error', () => {})
    let response
    try {
      const line = firstLine(connection, (value) => {
        if (!onProgress) return value
        let frame
        try { frame = JSON.parse(value) } catch { return value }
        if (!Object.hasOwn(frame ?? {}, 'probeTiming')) return value
        const { milestone, elapsedMs } = frame.probeTiming ?? {}
        if (probeMilestones.has(milestone) && Number.isFinite(elapsedMs) && elapsedMs >= 0) onProgress(milestone, elapsedMs) // guard: session-probe-progress
        return undefined
      }, deadline(signal, 120000))
      connection.write(JSON.stringify({ ...message, config: runnerConfig, ...(onProgress && { reportProbeTiming: true }) }) + '\n')
      onSent?.()
      const reply = await line
      onReturn?.()
      response = JSON.parse(reply)
    } catch { phaseStop(phase, 'session-transport') } // guard: session-transport
    finally { connection.destroy() }
    onReply?.(response)
    const result = checkSessionOutcome(phase, message.action, response)
    if (evidenceFile) recordSession(phase, evidenceFile, message.action, result, config)
    return result
  }
  let closing
  return {
    request: (phase, message, options) => observe(phase, () => request(phase, message, options)),
    close(phase, options) {
      closing ??= observe(phase, async () => {
        try { await request(phase, { action: 'close' }, options) }
        finally { await terminateRunner(child, root, phase, runnerGraceMs) }
      })
      return closing
    },
  }
}
