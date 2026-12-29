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
  expect(await call()).toEqual({ status: 403, data: {} })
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
  expect(await call(op)).toEqual({ status: 403, data: {} })
  expect(lab.reads.length).toBe(denied === 4 ? 1 : 0)
})
it('rejects changed source, deployment and commit pins and a removed source', async () => {
  const op = await setup()
  for (const key of Object.keys(op.skill.git)) {
    const git = { ...op.skill.git, [key]: 'changed' }
    expect((await call({ ...op, skill: { ...op.skill, git } })).status).toBe(409)
  }
  lab.repo.revision = 'changed'
  expect((await call(op)).status).toBe(409)
  lab.store.get = async () => null
  expect((await call(op)).status).toBe(409)
  expect(lab.reads.length).toBe(0)
})
it('checks Git availability again despite warm cache', async () => {
  const op = await setup()
  await lab.git.close()
  expect(await call(op)).toEqual({ status: 503, data: {} })
  expect(lab.reads.length).toBe(0)
})
it('rejects unsupported Git definitions even with matching digest', async () => {
  lab = await replay({ bytes: JSON.stringify({ ...JSON.parse(fixtureDependencies().source.bytes), steps: ['unsupported'] }) })
  expect(await call()).toEqual({ status: 409, data: {} })
})
it('withholds stale or replaced inventory and rejects a different cluster identity', async () => {
  const op = await setup()
  lab.payload.data.workloadInventory.observedAt = '2026-10-22T11:00:00Z'
  expect(await call(op)).toMatchObject({ data: { outcome: 'unknown', evidence: null } })
  lab.payload.data.workloadInventory.observedAt = lab.payload.metadata.observedAt
  lab.row.uid = 'different'
  expect(await call(op)).toMatchObject({ data: { outcome: 'unknown', evidence: null } })
  lab.payload.data.clusterIdentity.kubeSystemUid = 'wrong'
  expect(await call(op)).toEqual({ status: 503, data: {} })
})
it('rechecks the session revision before disclosure', async () => {
  const op = await setup()
  const read = lab.source.readSnapshot.bind(lab.source)
  vi.spyOn(lab.source, 'readSnapshot').mockImplementation(async options => {
    lab.context.authorizationRevision = 'new'
    return read(options)
  })
  expect(await call(op)).toEqual({ status: 403, data: {} })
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
