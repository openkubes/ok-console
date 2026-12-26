import { ConsoleBffError, responseMeta, successResponse } from '../contract.mjs'
import { sessionEnded } from '../security/authorization.mjs'
import { validateCsrf } from '../security/session.mjs'

export const INVESTIGATIONS_PATH = '/api/console/v0/investigations'
const SCENARIOS_PATH = `${INVESTIGATIONS_PATH}/scenarios`
const RESULT_PATH = /^\/api\/console\/v0\/investigations\/(inv-[0-9a-f-]{36})$/
const EVIDENCE_PATH = /^\/api\/console\/v0\/investigations\/(inv-[0-9a-f-]{36})\/evidence\/([a-z0-9][a-z0-9-]{0,62})$/
const MAX_START_BODY_BYTES = 4 * 1024
const MAX_RESPONSE_BYTES = 1024 * 1024
const REQUEST_TIMEOUT_MS = 5_000

export const isInvestigationPath = (pathname) => pathname === INVESTIGATIONS_PATH || pathname.startsWith(`${INVESTIGATIONS_PATH}/`)

const FIXTURE_WARNING = Object.freeze({ code: 'SYNTHETIC_FIXTURE', message: 'Synthetic fixture investigation with recorded analysis. No cluster or model was contacted; observedAt is the fixture time, not a live observation.' })

const TYPED_RESULT_SCHEMA = 'openkubes.console.investigation-result/v1alpha2'
const DIRECT_RESULT_SCHEMA = 'openkubes.console.investigation-result/v1alpha3'

const TYPED_WARNING = Object.freeze({ code: 'SYNTHETIC_FIXTURE', message: 'Synthetic fixture investigation with deterministic analysis. No cluster or model was contacted; observedAt is the fixture time, not a live observation.' })

const MOCK_WARNING = Object.freeze({ code: 'SYNTHETIC_FIXTURE', message: 'Synthetic fixture with mock-provider analysis. The Console verified the proposed claims. No cluster or real model was contacted.' })
const LOCAL_WARNING = Object.freeze({ code: 'SYNTHETIC_FIXTURE', message: 'Synthetic fixture with local model-assisted analysis. The Console verified the proposed claims. No cluster was contacted.' })
const LIST_WARNING = Object.freeze({ code: 'SYNTHETIC_FIXTURE', message: 'Only synthetic investigation fixtures are available.' })

const readStartRequest = async (request, observed = false) => {
  if (request.headers['content-type']?.split(';')[0].trim() !== 'application/json') {
    throw new ConsoleBffError(415, 'VALIDATION_FAILED', 'An investigation start request must be application/json.')
  }
  const chunks = []
  let size = 0
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    size += chunk.length
    if (size > MAX_START_BODY_BYTES) throw new ConsoleBffError(413, 'VALIDATION_FAILED', 'The investigation start request is too large.')
    chunks.push(chunk)
  }
  let input
  try { input = JSON.parse(Buffer.concat(chunks).toString('utf8')) } catch { throw new ConsoleBffError(400, 'VALIDATION_FAILED', 'The investigation start request must be valid JSON.') }
  if (observed && input && typeof input === 'object' && !Array.isArray(input)) return input
  if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).some((key) => key !== 'scenarioId') || typeof input.scenarioId !== 'string' || !/^[a-z0-9][a-z0-9-]{0,62}$/.test(input.scenarioId)) {
    throw new ConsoleBffError(400, 'VALIDATION_FAILED', 'The investigation start request accepts exactly one field: scenarioId.')
  }
  return input
}

const unavailable = (detail) => new ConsoleBffError(503, 'SOURCE_UNAVAILABLE', 'The fixture investigation is unavailable.',
  !detail, detail ? { details: [{ reason: 'REASONING_UNAVAILABLE', ...detail }] } : {})
const forbidden = () => new ConsoleBffError(403, 'FORBIDDEN', 'This identity cannot use fixture investigations.')

const operatorResult = (result) => {
  if (result.source.kind !== 'adr021-live-synthetic') return result
  const analysis = { ...result.analysis }
  delete analysis.producer
  return { ...result, analysis }
}

const ownerFor = ({ context, decision }, service) => {
  const subject = context?.subject
  const scope = decision?.scope
  if (decision?.allowed !== true || (service.observed ? !subject || !service.eligible(context) : subject?.method !== 'OIDC') || !Array.isArray(scope?.tenantIds) || !scope.tenantIds.length) throw forbidden()
  const fields = [subject.id, subject.providerId, subject.subjectId, subject.method, context.sessionId, context.deploymentEpoch, scope.environmentId]
  if (!fields.every((field) => typeof field === 'string' && field.length > 0)) throw forbidden()
  if (service.observed) fields.push(context.authorizationRevision)
  return JSON.stringify([...fields, [...scope.tenantIds].sort()])
}

export const handleInvestigationHttp = async ({
  request, response, pathname, correlationId, service, authorizeContext, expectedOrigin,
  send, markAuthorized, timeoutMs,
}) => {
  const turn = service.observed && pathname.endsWith('/turn') && RESULT_PATH.exec(pathname.slice(0,-5))
  const starting = pathname === INVESTIGATIONS_PATH || Boolean(turn)
  if (request.method !== (starting ? 'POST' : 'GET')) {
    throw new ConsoleBffError(405, 'FORBIDDEN', 'This investigation method is not supported.')
  }

  const presentation = service.presentation
  const failure = (state) => starting ? presentation?.failureDetail?.(state) : undefined
  const budget = (starting ? presentation?.startTimeoutMs : undefined) ?? timeoutMs ?? REQUEST_TIMEOUT_MS
  const release = service.begin()
  if (!release) throw unavailable(failure('busy'))
  const deadline = performance.now() + budget
  const controller = new AbortController()
  const { signal } = controller
  const checkActive = () => {
    if (signal.aborted || response.destroyed) throw unavailable()
    if (performance.now() >= deadline) throw unavailable(failure('timeout'))
  }
  let timer, closed
  const limit = new Promise((_, reject) => {
    const stop = (error) => {
      reject(error)
      controller.abort(error)
    }
    closed = () => stop(unavailable())
    timer = setTimeout(() => {
      if (!request.complete) response.once('finish', () => request.destroy())
      stop(unavailable(failure('timeout')))
    }, budget)
    response.once('close', closed)
  })
  const boundedResponse = (kind, data, observedAt, schema = data.schema) => {
    const warning = kind === 'InvestigationScenarioList' ? LIST_WARNING
      : presentation?.noticeBySchema?.[schema] ?? (schema === 'openkubes.console.investigation-result/v1alpha4' ? LOCAL_WARNING
        : schema === DIRECT_RESULT_SCHEMA ? MOCK_WARNING
        : schema === TYPED_RESULT_SCHEMA ? TYPED_WARNING : (presentation?.fixtureNotice ?? FIXTURE_WARNING))
    const payload = successResponse(kind, data, responseMeta({ correlationId, observedAt, freshness: 'Unknown', warnings: [warning] }))
    if (Buffer.byteLength(JSON.stringify(payload)) > MAX_RESPONSE_BYTES) throw unavailable()
    checkActive()
    return payload
  }
  const authorize = async () => {
    checkActive()
    const validation = await authorizeContext({ request, starting: starting || Boolean(service.observed) })
    checkActive()
    markAuthorized()
    if (service.observed && validation.decision?.allowed !== true && sessionEnded(validation.decision?.reason)) {
      throw new ConsoleBffError(401, 'UNAUTHENTICATED', 'Session ended.')
    }
    const owner = ownerFor(validation, service)
    const { environmentId, tenantIds } = validation.decision.scope
    const { providerId, subjectId } = validation.context.subject
    return { owner, scopeObject: validation.decision.scope, context: validation.context, scope: JSON.stringify([environmentId, [...tenantIds].sort()]),
      subject: JSON.stringify([providerId, subjectId]) }
  }

  const run = async () => {
    const admitted = await authorize()
    if (starting) {
      if (!validateCsrf({
        method: request.method,
        origin: request.headers.origin,
        expectedOrigin,
        token: request.headers['x-csrf-token'],
        context: admitted.context,
      })) throw forbidden()

    }
    if (service.observed) {
      const list = pathname === SCENARIOS_PATH
      const match = turn || RESULT_PATH.exec(pathname) || EVIDENCE_PATH.exec(pathname)
      if (!starting && !list && !match) throw new ConsoleBffError(404, 'NOT_FOUND', 'Unknown investigation.')
      const input = starting ? await readStartRequest(request, true) : null
      const data = await service.observed({ admitted, authorize, signal, deadline, checkActive, input,
        path: { list, turn: Boolean(turn), id: match?.[1], evidence: match?.[2] } })
      checkActive()
      send(starting && !turn ? 201 : 200, successResponse(list ? 'InvestigationScenarioList' : 'InvestigationResult', data,
        responseMeta({ correlationId, observedAt: data.observedAt, freshness: 'Unknown', warnings: [] })))
      return
    }
    if (starting) {
      const { scenarioId } = await readStartRequest(request)
      const ready = await authorize()
      if (ready.owner !== admitted.owner) throw forbidden()
      if (service.admitStart && !service.admitStart(scenarioId, ready.context)) throw forbidden()
      checkActive()
      const evaluated = await service.evaluate({
        scenarioId, correlationId, scope: ready.scope, subject: ready.subject, context: ready.context, deadline, signal,
      })
      if (!evaluated) throw new ConsoleBffError(404, 'NOT_FOUND', 'No synthetic investigation scenario exists with this id.')
      const current = await authorize()
      if (current.owner !== admitted.owner) throw forbidden()
      if (service.recheckStart && !service.recheckStart(scenarioId, current.context)) throw forbidden()

      const { result } = evaluated
      const payload = boundedResponse('InvestigationResult', operatorResult(result), result.source.observedAt)
      if (!service.commit(evaluated, current.owner, current.context.session.absoluteExpiresAt, current.scope)) throw unavailable()
      send(201, payload)
      return
    }

    if (pathname === SCENARIOS_PATH) {
      const scenarios = service.listScenarios(admitted.scope, admitted.context)
      send(200, boundedResponse('InvestigationScenarioList', { scenarios }, scenarios.map((scenario) => scenario.fixtureObservedAt).sort().at(-1)))
      return
    }
    const resultMatch = RESULT_PATH.exec(pathname)
    if (resultMatch) {
      const result = service.get(resultMatch[1], admitted.owner, admitted.scope)
      if (!result) throw new ConsoleBffError(404, 'NOT_FOUND', 'The requested investigation was not found.')
      send(200, boundedResponse('InvestigationResult', operatorResult(result), result.source.observedAt))
      return
    }
    const evidenceMatch = EVIDENCE_PATH.exec(pathname)
    if (evidenceMatch) {
      const evidence = service.evidence(evidenceMatch[1], evidenceMatch[2], admitted.owner, true, admitted.scope)
      if (!evidence) throw new ConsoleBffError(404, 'NOT_FOUND', 'The requested investigation evidence was not found.')
      send(200, boundedResponse('InvestigationEvidence', evidence.data, evidence.data.collectedAt, evidence.resultSchema))
      return
    }
    throw new ConsoleBffError(404, 'NOT_FOUND', 'No investigation resource exists at this path.')
  }

  // A timed-out request frees its HTTP slot. The reasoning budget still counts unfinished adapter work.
  try {
    await Promise.race([run(), limit])
  } finally {
    clearTimeout(timer)
    response.removeListener('close', closed)
    controller.abort()
    release()
  }
}
