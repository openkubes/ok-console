// @vitest-environment node
import { Readable } from 'node:stream'
import { afterEach, expect, it, vi } from 'vitest'
import { replay } from '../../scripts/skills-replay.mjs'
import { apiVersion } from '../../contracts/skills/v0alpha1'
import { fixtureDependencies } from './fixture.mjs'

const token = 'a'.repeat(48)
let lab: Awaited<ReturnType<typeof replay>>
afterEach(async () => { await lab?.close() })
async function call(body?: unknown, headers = {}) {
  const request = Object.assign(Readable.from(body ? [JSON.stringify(body)] : []), {
    method: body ? 'POST' : 'GET', url: '/api/console/v0/skills/' + (body ? 'runs' : 'catalog'),
    headers: { cookie: 'ok270_fixture_owner=' + token, 'content-type': 'application/json',
      origin: 'http://127.0.0.1:5294', 'x-csrf-token': token, ...headers },
  })
  let status = 0
  let data
  await lab.handler(request, { writeHead(code: number) { status = code }, end(text: string) { data = JSON.parse(text) } })
  return { status, data }
}
async function setup() {
  lab = await replay()
  const { status, data } = await call()
  expect(status).toBe(200)
  expect(data.pin.git.commit).toBe(lab.q.commit)
  expect(JSON.stringify(data)).not.toContain(lab.repo.url)
  expect(lab.reads).toHaveLength(0)
  lab.reviews.length = 0
  return { apiVersion, origin: 'manual', skill: data.pin, target: data.targets[0] }
}
it('resolves real Git and checks IAM and exact LSARs before and after a bounded Producer read', async () => {
  const operation = await setup()
  const result = await call(operation)
  expect(result).toMatchObject({ status: 200, data: { operation, outcome: 'mismatch', evidence: { available: 1, desired: 3, uid: lab.q.uid } } })
  expect(lab.reads).toEqual([expect.objectContaining({ 'x-openkubes-workload-inventory': 'v1' })])
  const base = { group: 'apps', resource: 'deployments', namespace: 'team-a' }
  const pair = [{ ...base, verb: 'list' }, { ...base, verb: 'get', name: 'web' }]
  expect(lab.reviews.map(({ query }) => query.body.spec.resourceAttributes)).toEqual([...pair, ...pair])
  expect(lab.reviews.every(({ query }) => query.body.spec.uid === lab.assignment.principal.uid)).toBe(true)
  lab.row.availableReplicas = 3
  expect(await call(operation)).toMatchObject({ data: { outcome: 'matched' } })
})
it.each(['platform.read', 'clusters.read', 'evidence.read'])('denies without %s before Git', async permission => {
  lab = await replay()
  lab.context.permissions = lab.context.permissions.filter((p: string) => p !== permission)
  expect(await call()).toEqual({ status: 403, data: { error: { code: 'FORBIDDEN', correlationId: null } } })
  expect(lab.git.requests).toHaveLength(0)
})
it('denies missing session, CSRF, wrong namespace, wrong principal and ambiguous assignments', async () => {
  const op = await setup()
  for (const header of [{ cookie: '' }, { origin: 'https://other.invalid' }, { 'x-csrf-token': '' }]) {
    expect((await call(op, header)).status).toBe(403)
  }
  expect((await call({ ...op, target: { ...op.target, namespace: 'other' } })).status).toBe(403)
  lab.access.assignments = async () => [lab.assignment, lab.assignment]
  expect((await call(op)).status).toBe(403)
  lab.access.assignments = async () => [{ ...lab.assignment, identityId: 'other' }]
  expect((await call(op)).status).toBe(403)
  expect(lab.reads).toHaveLength(0)
})
it.each([1, 2, 4])('withholds all facts when review %i denies', async denied => {
  const op = await setup()
  const review = lab.access.review
  lab.access.review = async (...args) => {
    const response = await review(...args)
    response.json.status.allowed = lab.reviews.length !== denied
    return response
  }
  expect(await call(op)).toEqual({ status: 403, data: { error: { code: 'FORBIDDEN', correlationId: null } } })
  expect(lab.reads.length).toBe(denied === 4 ? 1 : 0)
})
it('rejects changed pins, a branch or commit as default ref (C3), a changed revision and a removed source', async () => {
  const op = await setup()
  for (const key of Object.keys(op.skill.git)) {
    const git = { ...op.skill.git, [key]: 'changed' }
    expect((await call({ ...op, skill: { ...op.skill, git } })).status).toBe(409)
  }
  lab.repo.defaultRef = 'main'
  expect((await call(op)).status).toBe(409)
  expect(lab.logs.at(-1)).toMatchObject({ code: 'QUALIFICATION_CHANGED', stage: 'git' })
  lab.repo.defaultRef = lab.q.commit
  expect((await call(op)).status).toBe(409)
  lab.repo.defaultRef = 'skills-v0.1.0'
  expect((await call(op)).status).toBe(200)
  lab.reads.length = 0
  lab.repo.revision = 'changed'
  expect((await call(op)).status).toBe(409)
  lab.store.get = async () => null
  expect((await call(op)).status).toBe(409)
  expect(lab.reads.length).toBe(0)
})
it('checks Git availability again despite warm cache', async () => {
  const op = await setup()
  await lab.git.close()
  expect(await call(op)).toEqual({ status: 503, data: { error: { code: 'UNAVAILABLE', correlationId: null } } })
  expect(lab.reads.length).toBe(0)
})
it('rejects unsupported Git definitions even with matching digest', async () => {
  lab = await replay({ bytes: JSON.stringify({ ...JSON.parse(fixtureDependencies().source.bytes), steps: ['unsupported'] }) })
  expect(await call()).toEqual({ status: 409, data: { error: { code: 'QUALIFICATION_CHANGED', correlationId: null } } })
})
it('withholds stale or replaced inventory and rejects a different cluster identity', async () => {
  const op = await setup()
  lab.payload.data.workloadInventory.observedAt = '2026-10-22T11:00:00Z'
  expect(await call(op)).toMatchObject({ data: { outcome: 'unknown', evidence: null } })
  lab.payload.data.workloadInventory.observedAt = lab.payload.metadata.observedAt
  lab.row.uid = 'different'
  expect(await call(op)).toMatchObject({ data: { outcome: 'unknown', evidence: null } })
  lab.payload.data.clusterIdentity.kubeSystemUid = 'wrong'
  expect(await call(op)).toEqual({ status: 503, data: { error: { code: 'UNAVAILABLE', correlationId: null } } })
})
it('rechecks the session revision before disclosure', async () => {
  const op = await setup()
  const read = lab.source.readSnapshot.bind(lab.source)
  vi.spyOn(lab.source, 'readSnapshot').mockImplementation(async options => {
    lab.context.authorizationRevision = 'new'
    return read(options)
  })
  expect(await call(op)).toEqual({ status: 403, data: { error: { code: 'FORBIDDEN', correlationId: null } } })
})
it('disables discovery without qualification, native access or the pinned Producer', async () => {
  const { createSkillsRuntime } = await import('./runtime.mjs')
  await setup()
  const env = { OK_CONSOLE_SKILL_QUALIFICATION: JSON.stringify(lab.q), OK_CONSOLE_OBSERVED_STATE_MODE: 'openkubes',
    OK_CONSOLE_OBSERVED_STATE_CLUSTER_UID: lab.q.clusterUid }
  const sessionRuntime = { expectedOrigin: 'https://console.invalid', skillAccess: lab.access, appCatalog: {} }
  const options = { env, sessionRuntime, store: lab.store, source: lab.source }
  expect(createSkillsRuntime({ ...options, env: {} })).toBeNull()
  expect(createSkillsRuntime({ ...options, sessionRuntime: { ...sessionRuntime, skillAccess: null } })).toBeNull()
  expect(createSkillsRuntime({ ...options, env: { ...env, OK_CONSOLE_OBSERVED_STATE_MODE: 'fixture' } })).toBeNull()
  expect(createSkillsRuntime({ ...options, env: { ...env, OK_CONSOLE_OBSERVED_STATE_CLUSTER_UID: 'other' } })).toBeNull()
  expect(() => createSkillsRuntime({ ...options, env: { ...env, OK_CONSOLE_SKILL_QUALIFICATION: '{}' } })).toThrow()
})
it('C2: records one server line per run and per denial with actor, session handle, target, pin and outcome', async () => {
  const op = await setup()
  lab.logs.length = 0
  const result = await call(op)
  const line = lab.logs.at(-1)
  expect(lab.logs).toHaveLength(1)
  expect(line).toMatchObject({ event: 'SKILL_RUN_RECORDED', runId: result.data.runId, outcome: 'mismatch', reason: 'replicas', clientReportedOrigin: 'manual',
    actor: lab.context.subject.id, method: lab.context.subject.method, target: 'cluster-ok-shared/team-a/deployments/web',
    commit: lab.q.commit, digest: lab.q.digest, skill: op.skill.id + '@' + op.skill.version, evidence: { uid: lab.q.uid } })
  expect(line.session).toMatch(/^[a-f0-9]{16}$/)
  expect(JSON.stringify(line)).not.toContain(lab.context.sessionId)
  expect(line.evidence).not.toHaveProperty('available')
  lab.access.assignments = async () => []
  expect((await call(op)).status).toBe(403)
  expect(lab.logs.at(-1)).toMatchObject({ event: 'SKILL_REQUEST_REFUSED', route: 'run', status: 403, code: 'FORBIDDEN', stage: 'authorize',
    actor: lab.context.subject.id, commit: lab.q.commit })
  expect((await call(op, { cookie: '' })).status).toBe(403)
  expect(lab.logs.at(-1)).toMatchObject({ event: 'SKILL_REQUEST_REFUSED', stage: 'session' })
  expect(lab.logs.at(-1)).not.toHaveProperty('actor')
})
it('C1: a server failure answers with a correlation ID, logs the stage and a safe cause, never a URL or message', async () => {
  const op = await setup()
  await lab.git.close()
  const request = Object.assign(Readable.from([JSON.stringify(op)]), { method: 'POST', url: '/api/console/v0/skills/runs',
    headers: { cookie: 'ok270_fixture_owner=' + token, 'content-type': 'application/json', origin: 'http://127.0.0.1:5294', 'x-csrf-token': token } })
  let status = 0
  let headers: Record<string, string> = {}
  let body = ''
  await lab.handler(request, { writeHead(code: number, h: Record<string, string>) { status = code; headers = h }, end(text: string) { body = text } }, 'corr-1')
  expect(status).toBe(503)
  expect(headers['X-Correlation-ID']).toBe('corr-1')
  expect(JSON.parse(body)).toEqual({ error: { code: 'UNAVAILABLE', correlationId: 'corr-1' } })
  const line = lab.logs.at(-1)
  expect(line).toMatchObject({ event: 'SKILL_REQUEST_FAILED', correlationId: 'corr-1', route: 'run', status: 503, stage: 'git' })
  expect(JSON.stringify(lab.logs)).not.toContain(lab.repo.url)
  expect(Object.keys(line)).not.toContain('message')
})
it('R3: catalog loads share one recent tag resolution; concurrent requests share one; runs always resolve again', async () => {
  let at = 1_000_000
  lab = await replay({ clock: () => at })
  expect((await call()).status).toBe(200)
  const posts = () => lab.git.requests.filter(r => r.method === 'POST').length
  const before = posts()
  expect((await Promise.all([call(), call(), call()])).map(r => r.status)).toEqual([200, 200, 200])
  expect(posts()).toBe(before)
  at += 5_001
  expect((await Promise.all([call(), call(), call()])).map(r => r.status)).toEqual([200, 200, 200])
  expect(posts()).toBe(before + 1)
  const { data } = await call()
  const op = { apiVersion, origin: 'manual', skill: data.pin, target: data.targets[0] }
  await call(op)
  await call(op)
  expect(posts()).toBe(before + 3)
})
it('C1: ignores a non-string third argument (a middleware next) as correlation ID', async () => {
  lab = await replay()
  let headers: Record<string, string> = {}
  const request = Object.assign(Readable.from([]), { method: 'GET', url: '/api/console/v0/skills/other', headers: {} })
  await lab.handler(request, { writeHead(_: number, h: Record<string, string>) { headers = h }, end() {} }, (() => {}) as unknown as string)
  expect(headers).not.toHaveProperty('X-Correlation-ID')
  expect(lab.logs.at(-1)).toMatchObject({ status: 404, correlationId: null })
})
