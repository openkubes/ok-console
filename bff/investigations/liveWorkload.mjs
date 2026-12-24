import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { request } from 'node:https'
import { isAbsolute } from 'node:path'
import { importPKCS8, SignJWT } from 'jose'
import { ConsoleBffError } from '../contract.mjs'
import { mapWorkloadReport } from './workloadReport.mjs'

const AUDIENCE = 'okai-wp04b'
const CLUSTER = 'ok-shared'
const NAMESPACE = 'okai-diagnostics-synthetic'
const HOUR = 60 * 60_000
const HISTORY = 730 * 24 * HOUR
const MAX_RESPONSE_BYTES = 64 * 1024
const RELEASE_CLOSED = 'MODEL_RELEASE_CLOSED'
const SCENARIOS = buildScenarios(CLUSTER, [
  ['wp01-healthy', 'Healthy Deployment', 'Deployment', 'wp01-healthy', 'PT1H'],
  ['wp01-crash', 'CrashLoopBackOff', 'Deployment', 'wp01-crash', 'PT1H'],
  ['wp01-image', 'ImagePullBackOff', 'Deployment', 'wp01-image', 'PT1H'],
  ['wp01-no-endpoints', 'Service without endpoints', 'Service', 'wp01-no-endpoints', 'PT1H'],
  ['wp01-healthy-history', 'Insufficient diagnostic evidence', 'Deployment', 'wp01-healthy', 'P730D'],
])
const OK_MGMT_SCENARIOS = buildScenarios('ok-mgmt', [
  ['ok-mgmt-synthetic-deployment', 'OK Mgmt synthetic Deployment', 'Deployment', 'wp01-healthy', 'PT1H'],
])

const KIND_SCENARIOS = [
  ...buildScenarios('okai-wp06-a', [
    ['kind-a-workload', 'Synthetic workload', 'Deployment', 'wp01-healthy', 'PT1H'],
    ['kind-a-image', 'Image pull', 'Deployment', 'wp06-image', 'PT1H'],
  ]),
  ...buildScenarios('okai-wp06-b', [
    ['kind-b-workload', 'Synthetic workload', 'Deployment', 'wp01-healthy', 'PT1H'],
    ['kind-b-service', 'Service endpoints', 'Service', 'wp06-service', 'PT1H'],
    ['kind-b-history', 'Historical evidence', 'Deployment', 'wp01-healthy', 'P730D'],
  ]),
]

function buildScenarios(cluster, entries) {
  return entries.map(([id, title, kind, name, timeRange]) => Object.freeze({
    id, title, timeRange, synthetic: true, evaluation: true, evidenceMode: 'live',
    target: Object.freeze({ cluster, namespace: NAMESPACE, workload: Object.freeze({ kind, name }) }),
  }))
}

const NOTICE = Object.freeze({ code: 'SYNTHETIC_FIXTURE',
  message: 'Live results use a point-in-time synthetic snapshot. The Console checked the scope of facade-verified evidence.' })

function invoke({ origin, payload, bearer, ca, signal, correlationId }) {
  const bytes = JSON.stringify(payload)
  return new Promise((resolve, reject) => {
    const req = request(origin + '/v1/investigate_workload', {
      method: 'POST', ca, rejectUnauthorized: true, agent: false, signal, minVersion: 'TLSv1.2',
      headers: { Authorization: 'Bearer ' + bearer, 'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(bytes), 'X-Request-Id': correlationId },
    }, (response) => {
      if (![200, 403].includes(response.statusCode) || response.headers['content-type']?.split(';')[0] !== 'application/json') {
        response.destroy()
        reject(new Error('Private diagnostics provider rejected the request'))
        return
      }
      const chunks = []
      let size = 0
      response.on('error', reject)
      response.on('aborted', () => reject(new Error('Private diagnostics provider disconnected')))
      response.on('data', (chunk) => {
        size += chunk.length
        if (size > MAX_RESPONSE_BYTES) {
          response.destroy()
          reject(new Error('Private diagnostics response exceeds its limit'))
        } else chunks.push(chunk)
      })
      response.on('end', () => {
        try {
          const report = JSON.parse(Buffer.concat(chunks).toString('utf8'))
          if (report.invocation_id !== response.headers['x-invocation-id']
            || !/^inv-[0-9a-f]{32}$/.test(report.invocation_id)) throw new Error('Invalid diagnostics invocation identity')
          if (response.statusCode === 403) {
            if (report.code === 'model_release_closed') {
              throw new ConsoleBffError(503, 'SOURCE_UNAVAILABLE', 'Hosted model data release is closed.',
                false, { details: [{ reason: RELEASE_CLOSED }] })
            }
            throw new ConsoleBffError(403, 'FORBIDDEN', 'The synthetic evaluation is not authorized.')
          }
          resolve(report)
        } catch (error) { reject(error) }
      })
    })
    req.on('error', reject)
    req.end(bytes)
  })
}

export function createLiveWorkloadEvaluation({
  pilot, investigate, issueToken, now = Date.now, isolatedKind = false, okMgmtSyntheticEvaluation = false,
}) {
  const scenarios = isolatedKind ? KIND_SCENARIOS
    : okMgmtSyntheticEvaluation ? [...SCENARIOS, ...OK_MGMT_SCENARIOS] : SCENARIOS
  const registry = new Map(scenarios.map(scenario => [scenario.id, scenario]))
  const eligible = (context) => context?.subject?.method === 'OIDC'
    && context.subject.providerId === pilot.providerId && context.subject.subjectId === pilot.subjectId
    && context.deploymentEpoch === pilot.deploymentEpoch && typeof context.sessionId === 'string'
  const admits = (id, context) => registry.has(id) && eligible(context)
  return Object.freeze({
    notice: NOTICE, live: true, admits,
    list: context => eligible(context) ? scenarios : [],
    async evaluate({ scenarioId, context, correlationId, deadline, signal }) {
      if (!admits(scenarioId, context)) return null
      const started = now()
      const scenario = registry.get(scenarioId)
      const { target } = scenario
      const payload = { cluster: target.cluster, namespace: target.namespace, workload: target.workload.name,
        time_range: scenario.timeRange }
      const bearer = await issueToken()
      signal.throwIfAborted()
      if (performance.now() >= deadline) throw new Error('Workload evaluation deadline elapsed')
      const report = await investigate({ payload, correlationId, signal, bearer })
      signal.throwIfAborted()
      const observedAt = report.effective_time_range?.end
      const end = Date.parse(observedAt)
      const start = Date.parse(report.effective_time_range?.start)
      const generated = Date.parse(report.generated_at)
      const range = scenario.timeRange === 'PT1H' ? HOUR : HISTORY
      if (report.cluster !== payload.cluster || report.namespace !== payload.namespace || report.workload !== payload.workload
        || ![start, end, generated].every(Number.isFinite) || Math.abs(end - start - range) > 1_000
        || end < started - 10_000 || generated < end || generated > now() + 10_000) {
        throw new Error('Private diagnostics returned an unbound or stale result')
      }
      const mapped = mapWorkloadReport(report, payload, { live: true })
      const coverageOnly = mapped.workloadOutcome === 'abstained'
        && mapped.evidence.length === 1 && mapped.evidence[0].type === 'coverage'
      if (scenario.timeRange === 'P730D' && !coverageOnly) {
        throw new Error('The historical result used observations outside its coverage')
      }
      return { scenario, target, report: mapped, observedAt, liveModel: !coverageOnly }
    },
  })
}

export async function loadLiveWorkloadEvaluation(env) {
  const configPath = env.OK_CONSOLE_WP04B_CONFIG_FILE
  if (configPath === undefined) return null
  const consoleOrigin = URL.parse(env.OK_CONSOLE_ORIGIN ?? '')
  if (!(isAbsolute(configPath) && consoleOrigin?.protocol === 'https:' && consoleOrigin.origin === env.OK_CONSOLE_ORIGIN
    && env.OK_CONSOLE_PROFILE === 'ok-kubernetes-dev'
    && env.OK_CONSOLE_OBSERVED_STATE_MODE === 'openkubes' && env.OK_CONSOLE_SESSION_STORE_MODE === 'postgres'
    && env.OK_CONSOLE_OIDC_ENABLED === 'true' && env.OK_CONSOLE_DEV_PROTOTYPE_ENABLED !== 'true'
    && env.OK_CONSOLE_BFF_ENABLE_FAILURE_INJECTION !== 'true')) {
    throw new Error('WP04b requires the authenticated OK Shared Dev observed-state entry point')
  }
  const config = JSON.parse(await readFile(configPath, 'utf8'))
  const { providerId, subjectId, deploymentEpoch, privateKeyFile, caFile, facadeOrigin,
    okMgmtSyntheticEvaluation = false } = config
  const peer = URL.parse(facadeOrigin ?? '')
  const isolatedKind = env.OK_CONSOLE_WP06_KIND_EVALUATION === 'true'
  if (typeof okMgmtSyntheticEvaluation !== 'boolean' || (okMgmtSyntheticEvaluation && isolatedKind)) {
    throw new Error('Invalid OK Mgmt synthetic evaluation configuration')
  }
  const authorizedPeer = isolatedKind
    ? consoleOrigin.hostname === '127.0.0.1' && peer?.hostname === '127.0.0.1' && Boolean(peer.port)
    : peer?.port === '8080' && /^[a-z0-9-]+\.okai-diagnostics-eval\.svc\.cluster\.local$/.test(peer.hostname)
  if (![providerId, subjectId, deploymentEpoch].every(v => typeof v === 'string' && v.length > 0 && v.length <= 256)
    || providerId !== env.OK_CONSOLE_OIDC_PROVIDER_ID || deploymentEpoch !== env.OK_CONSOLE_SESSION_EPOCH
    || !isAbsolute(privateKeyFile) || !isAbsolute(caFile)
    || !peer || peer.origin !== facadeOrigin || peer.protocol !== 'https:' || !authorizedPeer) {
    throw new Error('Invalid WP04b pilot identity or credential reference')
  }
  const ca = await readFile(caFile)
  const key = await importPKCS8(await readFile(privateKeyFile, 'utf8'), 'RS256')
  const issueToken = () => new SignJWT({})
    .setProtectedHeader({ alg: 'RS256', kid: 'wp04b', typ: 'at+jwt' }).setIssuer(consoleOrigin.origin + '/okai/wp04b')
    .setAudience(AUDIENCE).setSubject('console-wp04b').setJti(randomUUID())
    .setIssuedAt().setExpirationTime('45s').sign(key)
  return createLiveWorkloadEvaluation({
    pilot: { providerId, subjectId, deploymentEpoch }, issueToken, isolatedKind, okMgmtSyntheticEvaluation,
    investigate: args => invoke({ ...args, origin: facadeOrigin, ca }),
  })
}
