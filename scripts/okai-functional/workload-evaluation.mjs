import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { isAbsolute, join } from 'node:path'
import { createInterface } from 'node:readline'
import { exportJWK, generateKeyPair, SignJWT } from 'jose'
import { digestSessionValue, readSessionCookie } from '../../bff/security/session.mjs'
import { createAdr021Client } from './adr021.mjs'
import { mapWorkloadReport } from '../../bff/investigations/workloadReport.mjs'

export { mapWorkloadReport }

const ISSUER = 'https://console.example.test/okai-local-evaluation'
const AUDIENCE = 'okai-workload-evaluation'
const NOTICE = Object.freeze({ code: 'SYNTHETIC_FIXTURE',
  message: 'Recorded synthetic evidence and replayed model decision. No live cluster or model was contacted.' })

export function createWorkloadEvaluation({ scenarios, investigate, issueToken }) {
  const registry = new Map(scenarios.map((item) => [item.id, Object.freeze({ ...item, evaluation: true, synthetic: true })]))
  let boundSession
  const allowed = (context) => Boolean(boundSession && context?.sessionId === boundSession
    && context.subject?.providerId === 'okai-fixture-issuer' && context.subject?.subjectId === 'fixture-operator')
  const admits = (id, context) => registry.has(id) && allowed(context)
  return Object.freeze({
    notice: NOTICE,
    bindSession(issued) {
      const session = readSessionCookie(issued.cookie)
      if (boundSession || !session) throw new Error('The local evaluation session is already bound or invalid.')
      boundSession = 'sha256:' + digestSessionValue(session)
    },
    list: (context) => allowed(context) ? [...registry.values()] : [],
    admits,
    async evaluate({ scenarioId, context, correlationId, deadline, signal }) {
      if (!admits(scenarioId, context)) return null
      const scenario = registry.get(scenarioId)
      const { target } = scenario
      const payload = {
        cluster: target.cluster, namespace: target.namespace, workload: target.workload.name, time_range: scenario.timeRange,
      }
      const bearer = await issueToken()
      signal.throwIfAborted()
      const report = await investigate({ payload, correlationId, deadline, signal, bearer })
      signal.throwIfAborted()
      if (Date.parse(report.effective_time_range.end) !== Date.parse(scenario.fixtureObservedAt)) {
        throw new Error('Evaluation response does not match the recorded capture time.')
      }
      return { scenario, target, report: mapWorkloadReport(report, payload), observedAt: report.effective_time_range.end }
    },
  })
}

export async function startRecordedWorkloadEvaluation(env = process.env) {
  if (env.OKAI_WP03_LOCAL_EVALUATION !== 'recorded') throw new Error('Explicit recorded evaluation opt-in is required.')
  const paths = ['OKAI_WP03_PYTHON', 'OKAI_WP03_FACADE_DIR', 'WP02_CAPTURE', 'WP02_CORE', 'WP03_RECORDED_REPORTS', 'OKAI_ADR021_OPENAPI']
  if (!paths.every((name) => env[name] && isAbsolute(env[name]))) throw new Error('Evaluation input paths must be absolute.')
  const facade = env.OKAI_WP03_FACADE_DIR
  const subject = 'wp03-' + randomUUID()
  const { publicKey, privateKey } = await generateKeyPair('RS256')
  const key = { ...await exportJWK(publicKey), kid: 'wp03', use: 'sig', alg: 'RS256' }
  const child = spawn(env.OKAI_WP03_PYTHON, ['-B', join(facade, 'tests/wp03_recorded_facade.py')], {
    stdio: ['pipe', 'pipe', 'ignore'],
    detached: true,
    env: Object.fromEntries([
      ['PATH', env.PATH], ['PYTHONPATH', facade], ['WP02_CAPTURE', env.WP02_CAPTURE],
      ['WP02_CORE', env.WP02_CORE], ['WP02_NODE', process.execPath], ['WP03_RECORDED_REPORTS', env.WP03_RECORDED_REPORTS],
    ]),
  })
  const exited = once(child, 'close')
  exited.catch(() => {})
  const lines = createInterface({ input: child.stdout })
  child.stdin.on('error', () => {})
  const signalGroup = (signal) => {
    try { process.kill(-child.pid, signal) } catch (error) {
      if (error.code !== 'ESRCH') throw error
    }
  }
  const stop = async () => {
    if (child.exitCode === null && child.signalCode === null && child.pid) {
      const drain = once(child, 'close', { signal: AbortSignal.timeout(3_000) })
      signalGroup('SIGTERM')
      await drain.catch(async (error) => {
        if (error.name !== 'AbortError') throw error
        const killed = once(child, 'close', { signal: AbortSignal.timeout(2_000) })
        signalGroup('SIGKILL')
        await killed
      })
    }
    await exited
  }
  try {
    const ready = once(lines, 'line', { signal: AbortSignal.timeout(8_000) })
    child.stdin.end(JSON.stringify({ issuer: ISSUER, audience: AUDIENCE, subject, key }) + '\n')
    const [line] = await Promise.race([ready, exited.then(() => { throw new Error('Evaluation facade exited before readiness.') })])
    const { port, scenarios } = JSON.parse(line)
    const investigate = await createAdr021Client({ origin: 'http://127.0.0.1:' + port, openapi: env.OKAI_ADR021_OPENAPI })
    const issueToken = () => new SignJWT({})
      .setProtectedHeader({ alg: 'RS256', kid: key.kid, typ: 'at+jwt' })
      .setIssuer(ISSUER).setAudience(AUDIENCE).setSubject(subject).setJti(randomUUID())
      .setIssuedAt().setExpirationTime('45s').sign(privateKey)
    return { evaluation: createWorkloadEvaluation({ scenarios, investigate, issueToken }), stop, exited }
  } catch (error) {
    await stop()
    throw error
  }
}
