import { Refusal } from './governance.ts'

// Response codes only: a refusal never tells the caller which check failed or what exists.
const CODES = { 400: 'VALIDATION_FAILED', 403: 'FORBIDDEN', 404: 'NOT_FOUND', 409: 'QUALIFICATION_CHANGED', 413: 'VALIDATION_FAILED',
  415: 'VALIDATION_FAILED', 503: 'UNAVAILABLE' }
const SAFE_CODE = /^[A-Z][A-Z0-9_]{0,63}$/

const defaultLog = entry => console.error(JSON.stringify(entry))

/**
 * `resolve(request, trail)` composes the skill for one request; the runtime fills `trail` (stage, actor, session handle,
 * target, pin) as checks pass, so every refusal and every run leaves one structured server line (review C1, C2).
 * Lines carry identifiers and outcomes only: no credential, URL, token, error message or observed count.
 */
export function skillsHttp(resolve, prefix = '', { log = defaultLog } = {}) {
  return async (request, response, correlation) => {
    // The BFF passes its request correlation ID; middleware hosts (the local demonstration) pass `next` instead.
    const correlationId = typeof correlation === 'string' && /^[A-Za-z0-9._:-]{1,128}$/.test(correlation) ? correlation : null
    const trail = { stage: 'request' }
    let route = 'unknown'
    const reply = (status, data) => {
      response.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff',
        ...(correlationId && { 'X-Correlation-ID': correlationId }) })
      response.end(JSON.stringify(data))
    }
    const who = () => ({ ...(trail.actor && { actor: trail.actor, method: trail.method, session: trail.session }),
      ...(trail.target && { target: trail.target }), ...(trail.pin && { commit: trail.pin.commit, digest: trail.pin.digest }) })
    const refuse = (status, error) => {
      const code = CODES[status] ?? 'UNAVAILABLE'
      const cause = error && typeof error === 'object' && typeof error.code === 'string' && SAFE_CODE.test(error.code) ? error.code : null
      log({ event: status === 503 ? 'SKILL_REQUEST_FAILED' : 'SKILL_REQUEST_REFUSED', correlationId, route, status, code,
        stage: trail.stage, ...(status === 503 && cause && { cause }), ...who() })
      return reply(status, { error: { code, correlationId } })
    }
    try {
      if (request.method === 'GET' && request.url === prefix + '/catalog') {
        route = 'catalog'
        return reply(200, await (await resolve(request, trail)).catalog())
      }
      if (request.method !== 'POST' || request.url !== prefix + '/runs') return refuse(404)
      route = 'run'
      if (request.headers['content-type'] !== 'application/json') return refuse(415)
      let body = ''
      request.setEncoding('utf8')
      for await (const chunk of request) {
        body += chunk
        if (body.length > 4096) return refuse(413)
      }
      let operation
      try { operation = JSON.parse(body) } catch { return refuse(400) }
      const skill = await resolve(request, trail)
      trail.stage = 'run'
      const result = await skill.run(operation)
      const { skill: pin, origin } = result.operation
      log({ event: 'SKILL_RUN_RECORDED', correlationId, runId: result.runId, outcome: result.outcome, reason: result.reason,
        // Navigation context as the browser reported it (manual or from an Ask recommendation link); not proof of AI authorship.
        clientReportedOrigin: origin,
        evaluatedAt: result.evaluatedAt, ...who(), skill: pin.id + '@' + pin.version, commit: pin.git?.commit ?? null, digest: pin.digest,
        evidence: result.evidence ? { uid: result.evidence.uid, ref: result.evidence.ref, observedAt: result.evidence.observedAt } : null })
      return reply(200, result)
    } catch (error) {
      return refuse(error instanceof Refusal ? error.status : 503, error)
    }
  }
}
