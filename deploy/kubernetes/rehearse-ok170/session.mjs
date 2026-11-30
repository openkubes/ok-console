import { spawn } from 'node:child_process'
import { createConnection } from 'node:net'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import { once } from 'node:events'
import { ProcedureStop } from './procedure.mjs'
import { isRecord, prettyJson, refuseSymlinkAncestors, writePrivateJson } from './common.mjs'
import { scanSecrets } from './packages.mjs'

const runnerPath = fileURLToPath(new URL('./session-runner/runner.mjs', import.meta.url))
const reasonCodes = new Set([
  'IDLE_MARGIN', 'PARK_EXPIRED', 'RUNNER_INVALID', 'RUNNER_CLOSED', 'FLOW_INVALID',
  'REDIRECT_INVALID', 'REQUEST_TIMEOUT', 'TRANSPORT_OR_INPUT_FAILED',
])
const podName = /^[a-z0-9][a-z0-9.-]{0,252}$/
const healthyPort = (port) => Number.isInteger(port) && port > 0 && port <= 65535
const stop = (phase, reason) => { throw new ProcedureStop(phase, reason) }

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
async function terminate(child) {
  if (!alive(child)) return
  const exited = once(child, 'exit').catch(() => {})
  child.kill('SIGTERM')
  const controller = new AbortController()
  try { await Promise.race([exited, delay(OWNED_GRACE_MS, undefined, { signal: controller.signal, ref: false })]) }
  finally { controller.abort() }
  if (alive(child)) {
    child.kill('SIGKILL')
    await exited
  }
}

const deadline = (signal, ms) => AbortSignal.any([AbortSignal.timeout(ms), ...(signal ? [signal] : [])])
const revision = (object) => object?.metadata?.annotations?.['deployment.kubernetes.io/revision']
function ownedBy(object, kind, uid) {
  const references = object?.metadata?.ownerReferences
  const owners = Array.isArray(references) ? references.filter((owner) => owner?.controller === true) : []
  return owners?.length === 1 && owners[0].kind === kind && owners[0].uid === uid
}

async function readyConsolePods(checks, phase, signal) {
  const get = async (...args) => {
    try { return JSON.parse(await checks.k(phase, ['get', ...args, '-o', 'json'], signal)) }
    catch { stop(phase, 'session-console-inventory') } // guard: session-inventory
  }
  const deployment = await get('deployment/ok-console')
  const selector = deployment?.spec?.selector
  if (deployment?.kind !== 'Deployment' || deployment.metadata?.name !== 'ok-console' || deployment.metadata.namespace !== checks.namespace || !deployment.metadata.uid || !/^\d+$/.test(revision(deployment) ?? '') || !isRecord(selector?.matchLabels) || Object.keys(selector).length !== 1 || Object.keys(selector.matchLabels).length === 0) stop(phase, 'session-console-deployment') // guard: session-deployment
  const labels = Object.entries(selector?.matchLabels ?? {}).map(([key, value]) => key + '=' + value).join(',')
  const sets = (await get('replicasets', '-l', labels))?.items
  const current = Array.isArray(sets) && sets.filter((rs) => ownedBy(rs, 'Deployment', deployment?.metadata?.uid) && revision(rs) === revision(deployment))
  if (current?.length !== 1 || !current[0].metadata?.uid) stop(phase, 'session-console-replicaset') // guard: session-replicaset
  const pods = (await get('pods', '-l', labels))?.items
  const ready = (pod) => pod?.kind === 'Pod' && pod.metadata?.namespace === checks.namespace
    && typeof pod.metadata.name === 'string' && podName.test(pod.metadata.name) && typeof pod.metadata.uid === 'string' && pod.metadata.uid
    && pod.metadata.deletionTimestamp === undefined && ownedBy(pod, 'ReplicaSet', current?.[0]?.metadata?.uid)
    && pod.status?.phase === 'Running' && Array.isArray(pod.status.conditions)
    && pod.status.conditions.some((condition) => condition?.type === 'Ready' && condition.status === 'True')
  if (!Array.isArray(pods) || pods.length !== 2 || !pods.every(ready)) stop(phase, 'session-console-ready-pods') // guard: session-ready-pods
  const names = pods.map((pod) => pod.metadata.name).sort()
  if (new Set(names).size !== 2 || new Set(pods.map((pod) => pod.metadata.uid)).size !== 2) stop(phase, 'session-duplicate-pod') // guard: session-duplicate-pod
  return names
}

// Scope the two forwards to a single operation. Each call rereads the current
// Deployment/ReplicaSet/Pods. A replacement pair inherits slots in name order.
export async function withReplicas(checks, phase, use, signal) {
  const children = []
  try {
    const pods = await readyConsolePods(checks, phase, signal)
    const replicas = []
    for (const [slot, podName] of pods.entries()) {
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
      if (!alive(child) || !healthyPort(port)) stop(phase, 'session-port-forward-unavailable') // guard: session-forward-ready
      replicas.push({ slot, podName, port })
    }
    if (replicas[0].port === replicas[1].port) stop(phase, 'session-duplicate-port') // guard: session-duplicate-port
    const result = await use(replicas, signal)
    if (children.some((child) => !alive(child))) stop(phase, 'session-port-forward-exited') // guard: session-forward-exit
    return result
  } finally {
    await Promise.all(children.map(terminate))
  }
}

export function checkSessionOutcome(phase, action, response) {
  const reason = reasonCodes.has(response?.reason) ? response.reason : 'RUNNER_INVALID'
  if (response?.ok !== true) stop(phase, 'session-' + reason) // guard: session-not-ok
  if (response?.outcome !== 'pass') stop(phase, 'session-' + reason) // guard: session-outcome
  // M4 emits pass for resume only after checking OIDC_TRANSACTION_INVALID
  // and FORBIDDEN in the bodies. Verify the explicit wire fields as well.
  if (action === 'resume' && (response.status !== 401 || response.protectedStatus !== 403 || response.newSession !== false || response.transactionCookieSent !== true)) stop(phase, 'session-negative-resume-proof') // guard: session-negative-resume
  return response
}

function publicResult(response) {
  const record = (value) => ({
    ...Object.fromEntries(['status', 'protectedStatus', 'elapsedMs', 'slot'].filter((key) =>
      Number.isFinite(value[key])).map((key) => [key, value[key]])),
    ...Object.fromEntries(['newSession', 'transactionCookieSent', 'cookieSent'].filter((key) =>
      typeof value[key] === 'boolean').map((key) => [key, value[key]])),
    podName: typeof value.podName === 'string' && podName.test(value.podName) ? value.podName : undefined,
    attribution: ['ingress-tls', 'port-forward-http'].includes(value.attribution) ? value.attribution : undefined,
    route: ['session', 'protected'].includes(value.route) ? value.route : undefined,
  })
  return { outcome: 'pass', ...record(response), records: (response.records ?? []).map(record) }
}

function recordSession(phase, path, response, config) {
  const evidence = publicResult(response)
  try { scanSecrets(Buffer.from(prettyJson(response)), config, { sessionEvidence: true }) }
  catch { stop(phase, 'session-evidence-rejected') } // guard: session-evidence
  refuseSymlinkAncestors(path, phase)
  writePrivateJson(path, evidence)
}

// Own one private runner across the control and negative resume, and use a
// short-lived socket connection for each request. Handles stay in memory.
export async function startSession(config, phase, { signal, launch = spawn } = {}) {
  const child = launch(process.execPath, [runnerPath, '--socket'], { stdio: ['ignore', 'pipe', 'ignore'] })
  child.on('error', () => {})
  let socket
  try {
    const line = await firstLine(child.stdout, (value) => value, deadline(signal, 15000))
    socket = JSON.parse(line).socket
  } catch { /* Missing announcement is a startup failure. */ }
  if (!alive(child) || typeof socket !== 'string' || !socket.startsWith('/')) { // guard: session-runner-start
    await terminate(child)
    stop(phase, 'session-runner-start')
  }
  const runnerConfig = {
    ingressAddress: config.ingressAddress, ingressCaFile: config.ingressCaFile,
    oidc: { caFile: config.oidc.caFile, testIdentitiesFile: config.oidc.testIdentitiesFile },
  }
  async function request(phase, message, { signal, evidenceFile } = {}) {
    const connection = createConnection(socket)
    // The firstLine listener covers pending reads. Keep late socket errors
    // silent as they may contain the local socket pathname.
    connection.on('error', () => {})
    let response
    try {
      const line = firstLine(connection, (value) => value, deadline(signal, 120000))
      connection.write(JSON.stringify({ ...message, config: runnerConfig }) + '\n')
      response = JSON.parse(await line)
    } catch { stop(phase, 'session-transport') } // guard: session-transport
    finally { connection.destroy() }
    const result = checkSessionOutcome(phase, message.action, response)
    if (evidenceFile) recordSession(phase, evidenceFile, result, config)
    return result
  }
  return {
    request,
    async close(phase, options) {
      try { await request(phase, { action: 'close' }, options) }
      finally { await terminate(child) }
    },
  }
}
