// @vitest-environment node
import assert from 'node:assert/strict'
import { execFile, execFileSync } from 'node:child_process'
import { once } from 'node:events'
import { readFileSync, rmSync, readdirSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:https'
import { join } from 'node:path'
import { scryptSync } from 'node:crypto'
import type { TLSSocket } from 'node:tls'
import { describe, it, expect } from 'vitest'
import { modules, fixture } from './fixtures/ok170-rehearsal/guards.mjs'
import { seedCases, liveSeedCases, seedFixture, seedReleaseWithArm64, assertPrivateOutput } from './fixtures/ok170-rehearsal/seed-cases.mjs'
import { defaultSeedSetup, requestTimeoutCase } from './fixtures/ok170-rehearsal/default-runner.mjs'
import { createSessionRuntime } from '../../bff/security/runtime.mjs'
import { createLocalAccessVerifier } from '../../bff/security/localAccess.mjs'
import { createKdf } from '../../bff/security/kdf.mjs'
const m = await modules()
const withFixture = async (fn: (f: ReturnType<typeof fixture>) => unknown) => {
  const f = fixture(m)
  try { await fn(f) } finally { rmSync(f.dir, { recursive: true, force: true }) }
}
describe('M3 seed guards', () => {
  for (const row of [...seedCases, ...liveSeedCases]) it(row.id, () => withFixture((f) => row.fn(m, f)), row.timeout)
})
it('seeds in order; records every UID; cleans up the complete record with marker last; outputs contain no supplied values', () => withFixture((f) => {
  const s = seedFixture(m, f), record = s.execute()
  const creates = s.calls.filter((c) => ['apply', 'create'].includes(c.args[0])).map((c) => JSON.parse(c.input))
  expect(creates.slice(0, 3).map((o) => o.kind)).toEqual(['ConfigMap', 'Namespace', 'Pod'])
  const probeDelete = s.calls.findIndex((c) => c.args[0] === 'delete' && c.args.includes('pod/ok170-keycloak-probe'))
  const nextWrite = s.calls.findIndex((c) => c.args[0] === 'apply' && JSON.parse(c.input).kind === 'Secret')
  expect(probeDelete).toBeLessThan(nextWrite)
  for (const secret of creates.filter((o) => o.kind === 'Secret')) expect(m.secretClasses['controller-issued']).not.toContain(secret.metadata.name)
  expect(s.calls.filter((c) => ['wait', 'rollout', 'delete'].includes(c.args[0])).every((c) => c.args.some((a) => a.startsWith('--timeout=')))).toBe(true)
  expect(s.calls.some((c) => c.args.includes('--force-conflicts'))).toBe(false)
  for (const c of s.calls.filter((c) => c.args[0] === 'exec')) {
    expect(c.args.join(' ')).not.toContain('planted-')
    expect(c.args.join(' ')).toContain('rejectUnauthorized:true')
  }
  const records = JSON.parse(readFileSync(join(s.out, 'created-objects.json'), 'utf8'))
  expect(records.every((r) => typeof r.uid === 'string' && r.uid.length)).toBe(true)
  expect(records.length).toBe(2 + s.render.length + 4 + 5)
  expect(record.waits.every((r) => r.withinBudget)).toBe(true)
  expect(record.imageIDs).toHaveLength(3)
  expect(record.imageIDs.every((r) => r.approved && r.form === 'platform-child')).toBe(true)
  expect(Object.values(JSON.parse(readFileSync(join(s.out, 'fidelity.json'), 'utf8'))).every((d: { entries: unknown[] }) => d.entries.length === 0)).toBe(true)
  assertPrivateOutput(m, f, s)
  expect(readdirSync(s.out).sort()).toEqual(['created-objects.json', 'fidelity.json', 'seed-inventory.txt', 'seed-record.json'])
  m.deleteCreatedObjects(f.config, join(s.out, 'created-objects.json'), 'nonce', s.run)
  expect(s.state.size).toBe(0)
  const last = s.calls.filter((c) => c.args[0] === 'delete').at(-1)
  expect(last.args.join(' ')).toContain('/configmaps/ok170-rehearsal-marker')
}))
it('removes and restores both env memberships and the annotations map, then submits complete Apply partials', () => withFixture((f) => {
  const s = seedFixture(m, f), record = s.execute()
  const patches = s.calls.filter((c) => c.args[0] === 'patch')
  expect(patches).toHaveLength(6)
  expect(patches.filter((c) => c.args.includes('--field-manager=kubectl-set'))).toHaveLength(4)
  expect(patches.filter((c) => c.args.includes('--field-manager=kubectl-rollout'))).toHaveLength(2)
  for (let i = 0; i < patches.length; i += 2) {
    expect(JSON.parse(patches[i].input).at(-1).op).toBe('remove')
    expect(JSON.parse(patches[i + 1].input).at(-1).op).toBe('add')
  }
  expect(record.temporary).toHaveLength(3)
  for (const temp of record.temporary) { expect(temp.sha256).toMatch(/^[a-f0-9]{64}$/); expect(temp).not.toHaveProperty('value') }
  const inventory = readFileSync(join(s.out, 'seed-inventory.txt'), 'utf8')
  expect(inventory).toContain('kubectl.kubernetes.io/restartedAt')
  expect(inventory).not.toContain('2026-11-26T00:00:00Z')
  const final = s.state.get('Deployment/ok-console')
  expect(final.spec.template.metadata.annotations['kubectl.kubernetes.io/restartedAt']).toBe('2026-11-26T00:00:00Z')
  for (const manager of ['ok-170-preview', 'ok-173-breakglass', 'ok-172-live']) {
    const calls = s.calls.filter((c) => c.args[0] === 'apply' && c.args.includes('--field-manager=' + manager) && JSON.parse(c.input).kind === 'Deployment' && JSON.parse(c.input).metadata.name === 'ok-console')
    const partial = JSON.parse(calls.at(-1).input)
    expect(partial.metadata.labels).toEqual({ 'app.kubernetes.io/name': 'ok-console' })
    expect(partial).not.toHaveProperty('spec')
  }
}))
for (const prerequisite of ['CustomResourceDefinition/clusters.postgresql.cnpg.io', 'CustomResourceDefinition/certificates.cert-manager.io', 'CustomResourceDefinition/ciliumnetworkpolicies.cilium.io', 'ClusterIssuer/ok-shared-internal-ca', 'StorageClass/local-path', 'IngressClass/ok-ingress']) it('STOP names absent ' + prerequisite, () => withFixture((f) => {
  const s = seedFixture(m, f); s.settings.missing = prerequisite
  expect(s.execute).toThrow('STOP seed prerequisite ' + prerequisite)
}))
it('TCP/TLS probe failure names Keycloak and deletes the recorded Pod', () => withFixture((f) => {
  const s = seedFixture(m, f); s.settings.keycloakFailure = true
  expect(s.execute).toThrow('STOP seed prerequisite keycloak.ok-shared.internal 192.168.100.207:443 TLS oidc.caFile')
  expect(s.state.has('Pod/ok170-keycloak-probe')).toBe(false)
}))
it('Ingress timeout is recorded with its budget', () => withFixture((f) => {
  const s = seedFixture(m, f); s.settings.ingressFailure = true
  expect(s.execute).toThrow('STOP seed Ingress admitted')
  const record = JSON.parse(readFileSync(join(s.out, 'seed-record.json'), 'utf8'))
  expect(record.waits.at(-1)).toMatchObject({ name: 'Ingress admitted', budgetSeconds: 180, durationMs: 180000, withinBudget: true })
}))
it('Ingress probe requires HTTP 204 over verified TLS', () => withFixture(async (f) => {
  const { ingressProbeScript } = process.env.OK170_SEED_PROBE_MUTANT ? await modules(process.env.OK170_SEED_PROBE_MUTANT) : m
  const host = 'console.ok-shared.internal'
  const openssl = (...args: string[]) => execFileSync('openssl', args, { cwd: f.dir, stdio: 'ignore' })
  for (const name of ['trusted', 'wrong']) {
    openssl('req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', `${name}.key`, '-out', `${name}.pem`, '-days', '1', '-subj', `/CN=${name} rehearsal CA`)
  }
  openssl('req', '-newkey', 'rsa:2048', '-nodes', '-keyout', 'server.key', '-out', 'server.csr', '-subj', `/CN=${host}`)
  writeFileSync(join(f.dir, 'extensions'), `subjectAltName=DNS:${host}\nextendedKeyUsage=serverAuth\n`)
  openssl('x509', '-req', '-in', 'server.csr', '-CA', 'trusted.pem', '-CAkey', 'trusted.key', '-CAcreateserial', '-out', 'server.pem', '-days', '1', '-extfile', 'extensions')

  let status = 204
  const requests: unknown[] = []
  const server = createServer({ key: readFileSync(join(f.dir, 'server.key')), cert: readFileSync(join(f.dir, 'server.pem')) }, (request, response) => {
    requests.push([request.method, request.url, request.headers.host, (request.socket as TLSSocket).servername])
    response.writeHead(status).end()
  })
  try {
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const address = server.address()
    assert(address && typeof address === 'object')
    const script = ingressProbeScript('127.0.0.1', address.port)
    const probe = (ca: string) => new Promise((resolve) => {
      const child = execFile(process.execPath, ['-e', script], { timeout: 12000 }, (error) => resolve(error ? error.code : 0))
      child.stdin!.end(readFileSync(join(f.dir, ca)))
    })
    for (const [responseStatus, ca, exitCode] of [[204, 'trusted.pem', 0], [200, 'trusted.pem', 2], [503, 'trusted.pem', 2], [204, 'wrong.pem', 2]] as const) {
      status = responseStatus
      expect(await probe(ca), `Ingress probe exit for HTTP ${status} with ${ca}`).toBe(exitCode)
    }
    const expectedRequest = ['GET', '/health/live', host, host]
    expect(requests).toEqual([expectedRequest, expectedRequest, expectedRequest])
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
}))
it('one extra path produces exact fidelity STOP and retained paths after the settle budget', () => withFixture((f) => {
  const s = seedFixture(m, f); s.settings.badFidelity = true
  expect(s.execute).toThrow('STOP seed fidelity Service/observed-state-producer')
  const diff = JSON.parse(readFileSync(join(s.out, 'fidelity.json'), 'utf8'))['Service/observed-state-producer']
  expect(diff.entries[0].extra).toEqual(['["f:spec","f:selector","f:one-path"]'])
}))
it.each([
  ['same release, wrong platform', 'platform-child', 'arm64'],
  ['foreign digest', 'platform-child', 'foreign'],
  ['bare digest', 'bare-digest', 'bare'],
] as const)('records and refuses an imageID with %s', (_name, form, kind) => withFixture((f) => {
  const release = seedReleaseWithArm64(f), s = seedFixture(m, f)
  const [repository] = release.C0.image.split('@')
  s.settings.badImage = {
    arm64: repository + '@' + release.C0.platforms['linux/arm64'],
    foreign: repository + '@sha256:' + 'f'.repeat(64),
    bare: release.C0.platforms['linux/amd64'],
  }[kind]
  expect(s.execute).toThrow('STOP seed imageID-form')
  const record = JSON.parse(readFileSync(join(s.out, 'seed-record.json'), 'utf8'))
  expect(record.imageIDs[0]).toMatchObject({ form, approved: false })
}))
it('compares entry identity, manager set, membership and k:/v:/i: paths, ignoring time only', () => {
  const fields = { 'f:spec': { 'f:list': { 'k:{"name":"x"}': { '.': {}, 'f:name': {} }, 'v:"y"': {}, 'i:0': {} } } }
  const expected = [{ manager: 'm', operation: 'Apply', fieldsV1: fields, time: 'old' }]
  expect(m.fidelityDiff(expected, [{ ...expected[0], time: 'new' }]).entries).toEqual([])
  for (const field of ['manager', 'operation', 'subresource']) expect(m.fidelityDiff(expected, [{ ...expected[0], [field]: 'other' }]).entries.length).toBe(2)
  const missing = structuredClone(expected); delete missing[0].fieldsV1['f:spec']['f:list']['k:{"name":"x"}']['.']
  expect(m.fidelityDiff(expected, missing).entries[0].missing).toEqual(['["f:spec","f:list","k:{\\"name\\":\\"x\\"}","."]'])
})
it('projects atomic/map/list fields and captured state without overwriting rendered values', () => {
  const paths = [], fields = { 'f:spec': { 'f:items': { 'k:{"name":"c"}': { '.': {}, 'f:name': {}, 'f:value': {} } }, 'f:annotation': {}, 'f:atomic': {} } }
  const partial = m.referencePartial({ spec: { items: [{ name: 'c', value: 'rendered' }], atomic: { a: 1 } } }, { spec: { items: [{ name: 'c', value: 'captured' }], annotation: 'state' } }, fields, paths)
  expect(partial).toEqual({ spec: { items: [{ name: 'c', value: 'rendered' }], atomic: { a: 1 }, annotation: 'state' } })
  expect(paths).toEqual(['["f:spec","f:annotation"]'])
})
it('generated credentials load through createSessionRuntime, encrypt/decrypt and verify with real scrypt', async () => {
  const g = m.generatedSecrets('ok-shared', 'platform', 'session-key-v1')
  const files = { '/keys': g.secrets['ok-console-session']['keys.json'], '/accounts': g.secrets['ok-console-local-access']['accounts.json'], '/pepper': g.secrets['ok-console-local-access'].pepper, '/url': 'postgresql://console:fake@127.0.0.1:5432/console', '/ca': 'fixture-ca', '/client': 'fixture-client', '/subjects': JSON.stringify({ version: 'v1', subjects: [{ providerSubject: 'subject-1', identityId: 'user-1', displayName: 'User', assurance: ['Federated'], tenantIds: ['platform'], permissions: ['platform.read'] }] }) }
  let codec
  const env = { OK_CONSOLE_SESSION_STORE_MODE: 'postgres', OK_CONSOLE_OBSERVED_STATE_MODE: 'openkubes', OK_CONSOLE_ORIGIN: 'https://console.ok-shared.internal', OK_CONSOLE_ENVIRONMENT_ID: 'ok-shared', OK_CONSOLE_TENANT_ID: 'platform', OK_CONSOLE_SESSION_EPOCH: 'epoch', OK_CONSOLE_AUTHORIZATION_REVISION: 'revision', OK_CONSOLE_SESSION_ENVELOPE_PRIMARY_KEY_ID: 'session-key-v1', OK_CONSOLE_SESSION_ENVELOPE_KEYS_FILE: '/keys', OK_CONSOLE_POSTGRES_URL_FILE: '/url', OK_CONSOLE_POSTGRES_CA_FILE: '/ca', OK_CONSOLE_LOCAL_ACCESS_MODE: 'breakglass', OK_CONSOLE_LOCAL_ACCESS_ACCOUNTS_FILE: '/accounts', OK_CONSOLE_LOCAL_ACCESS_PEPPER_FILE: '/pepper', OK_CONSOLE_OIDC_ENABLED: 'true', OK_CONSOLE_OIDC_PROVIDER_ID: 'keycloak', OK_CONSOLE_OIDC_ISSUER: 'https://keycloak.ok-shared.internal/realms/openkubes', OK_CONSOLE_OIDC_CLIENT_ID: 'rehearsal', OK_CONSOLE_OIDC_CLIENT_SECRET_FILE: '/client', OK_CONSOLE_OIDC_SUBJECT_MAPPINGS_FILE: '/subjects' }
  const runtime = await createSessionRuntime({ env, fileReader: async (name: string) => files[name], poolFactory: () => ({ end: async () => {} }), storeFactory: (options) => { codec = options.codec; return { create: async () => ({ cookie: 'runtime-fixture' }) } }, transactionStoreFactory: () => ({}), oidcProtocolFactory: async () => ({}), throttleFactory: () => ({}), auditFactory: () => ({}), authenticationAuditFactory: () => ({}) })
  const kdf = createKdf({ slots: 1 })
  try {
    expect(codec.decrypt(codec.encrypt({ token: 'fixture' }))).toEqual({ token: 'fixture' })
    const accounts = JSON.parse(files['/accounts']).accounts
    expect(scryptSync(g.password, Buffer.from(accounts[0].salt, 'base64'), 32, { N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 }).toString('base64')).toBe(accounts[0].verifier)
    const verifier = createLocalAccessVerifier({ mode: 'BreakGlass', accounts, authorizationRevision: 'revision', kdf, throttle: { reserve: async () => ({ blocked: false }), success: async () => {} }, sessionStore: { create: async () => ({ cookie: 'fixture-session' }) }, audit: async () => {} })
    await expect(verifier({ username: accounts[0].username, password: 'wrong', reason: 'Rehearsal invalid password' })).rejects.toThrow()
    await expect(verifier({ username: accounts[0].username, password: g.password, reason: 'Rehearsal recovery verification' })).resolves.toMatchObject({ cookie: 'fixture-session' })
  } finally { await kdf.close(); await runtime.close() }
  const other = m.generatedSecrets('ok-shared', 'platform', 'session-key-v1')
  assert.notDeepEqual(g.secrets, other.secrets)
})

it('every default-runner kubectl subprocess has one request timeout before its separator', () => withFixture((f) => { requestTimeoutCase(m, f) }))
it('seed default runner reaches marker creation and first apply without an unchecked kubeconfig', () => withFixture((f) => { defaultSeedSetup(m, f) }))

// Live seed run 7: fieldsV1 keys are stored sorted, and building Apply partials in that order made SSA reorder the
// producer env alphabetically while live keeps render order. Partials must follow the rendered list order.
it('reference partials keep the rendered list order, not sorted fieldsV1 key order', () => {
  const env = (...names: string[]) => names.map((name) => ({ name, value: name.toLowerCase() }))
  const tree = { 'f:env': Object.fromEntries(['A_FIRST', 'B_SECOND', 'C_STATE'].map((n) => [`k:{"name":"${n}"}`, { '.': {}, 'f:name': {}, 'f:value': {} }])) }
  const rendered = { env: env('B_SECOND', 'A_FIRST') }
  const captured = { env: env('B_SECOND', 'C_STATE', 'A_FIRST') }
  const statePaths: string[] = []
  const partial = m.referencePartial(rendered, captured, tree, statePaths)
  // Rendered items first in rendered order, then seed-state items in captured order.
  expect(partial.env.map((e: { name: string }) => e.name)).toEqual(['B_SECOND', 'A_FIRST', 'C_STATE'])
  expect(statePaths).toContain(JSON.stringify(['f:env', 'k:{"name":"C_STATE"}', '.']))
})
