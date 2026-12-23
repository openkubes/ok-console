// Dev-only client for the platform-owned Profile B loopback fixture.
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { request } from 'node:http'
import Ajv2020 from 'ajv/dist/2020.js'
import addFormats from 'ajv-formats'
import { load } from 'js-yaml'

const OPERATION = '/v1/investigate_workload'
const OPENAPI_1_1_0 = 'a8cff55430159bf54ef399566f8af821eaa295115134205af01c25fb01b026df'
const MAX_RESPONSE_BYTES = 64 * 1024
const PROFILE_B_EVIDENCE = new Set(['events', 'logs', 'describe'])

async function readProfileB(url, payload, correlationId, signal) {
  const response = await new Promise((resolve, reject) => {
    const body = JSON.stringify(payload)
    const outbound = request(url, {
      method: 'POST', agent: false, signal,
      headers: {
        Authorization: 'Bearer profile-b-offline-fixture',
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(body),
        'X-Request-Id': correlationId,
      },
    }, resolve)
    outbound.once('error', reject)
    outbound.end(body)
  })
  try {
    if (response.statusCode !== 200 || response.headers['content-type']?.split(';')[0].trim() !== 'application/json') {
      throw new Error('Profile B did not return a JSON workload investigation.')
    }
    const chunks = []
    let size = 0
    for await (const chunk of response) {
      size += chunk.length
      if (size > MAX_RESPONSE_BYTES) throw new Error('Profile B response exceeds the fixture limit.')
      chunks.push(chunk)
    }
    return { report: JSON.parse(Buffer.concat(chunks).toString('utf8')), invocationId: response.headers['x-invocation-id'] }
  } finally {
    response.destroy()
  }
}

function validEvidence(report, target) {
  const refs = new Map()
  const scope = [target.cluster, target.namespace, target.workload].map(encodeURIComponent).join('/')
  for (const ref of report.evidence) {
    if (refs.has(ref.id) || ref.source !== 'profile-b-runbook' || !PROFILE_B_EVIDENCE.has(ref.type)) return false
    const uri = 'evidence://profile-b/' + scope + '/' + ref.type
    if (ref.status === 'unavailable' ? ref.uri !== undefined : ref.uri !== uri) return false
    refs.set(ref.id, ref.status)
  }
  return report.probable_causes.length > 0 && report.probable_causes.every((cause) =>
    cause.evidence_refs.length > 0 && cause.evidence_refs.every((id) => refs.get(id) === 'available') &&
    cause.contradicting_evidence_refs.every((id) => refs.get(id) === 'available' && !cause.evidence_refs.includes(id)) &&
    (cause.counter_evidence_status === 'found') === (cause.contradicting_evidence_refs.length > 0))
}

export async function createProfileBInvestigation({ origin, openapi }) {
  if (!origin && !openapi) return undefined
  if (!/^http:\/\/127\.0\.0\.1:[1-9][0-9]{0,4}$/.test(origin ?? '') || !openapi) {
    throw new Error('Configure Profile B with an explicit HTTP loopback origin and the pinned OpenAPI file.')
  }
  const url = new URL(OPERATION, origin)
  const bytes = await readFile(openapi)
  if (createHash('sha256').update(bytes).digest('hex') !== OPENAPI_1_1_0) {
    throw new Error('Profile B requires the accepted ADR-021 OpenAPI 1.1.0 file.')
  }
  const document = load(bytes.toString('utf8'))
  const operation = document.paths[OPERATION].post
  const ajv = addFormats(new Ajv2020({ strictSchema: false, strictTypes: false }))
  const $defs = JSON.parse(JSON.stringify(document.components.schemas).replaceAll('#/components/schemas/', '#/$defs/'))
  const compile = ({ $ref }) => ajv.compile({ $ref: $ref.replace('#/components/schemas/', '#/$defs/'), $defs })
  const validInput = compile(operation.requestBody.content['application/json'].schema)
  const validReport = compile(operation.responses['200'].content['application/json'].schema)

  return async ({ target, correlationId, deadline, signal }) => {
    const payload = { cluster: target.cluster, namespace: target.namespace, workload: target.workload.name }
    const remaining = Math.ceil(deadline - performance.now())
    if (remaining <= 0 || !validInput(payload)) throw new Error('Profile B request could not be admitted.')
    const budget = AbortSignal.any([signal, AbortSignal.timeout(remaining)])
    budget.throwIfAborted()
    const { report, invocationId } = await readProfileB(url, payload, correlationId, budget)
    if (!validReport(report) || report.invocation_id !== invocationId ||
      !Object.entries(payload).every(([key, value]) => report[key] === value) ||
      Date.parse(report.effective_time_range.start) > Date.parse(report.effective_time_range.end) ||
      !validEvidence(report, payload)) {
      throw new Error('Profile B returned an invalid or insufficient workload investigation.')
    }
    budget.throwIfAborted()
    return 'ADR-021 Profile B (OpenAPI 1.1.0), invocation ' + invocationId
  }
}
