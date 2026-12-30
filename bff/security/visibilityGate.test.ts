// @vitest-environment node
// Console v1.2.7 visibility.all: the private ClusterList gate in the session runtime (A1, A4, A7, A8, A11).

import { performance } from 'node:perf_hooks'
import { describe, expect, it, vi } from 'vitest'
import { createSessionRuntime } from './runtime.mjs'

const ISSUER = 'https://identity.example/'
const MAPPINGS = '/run/secrets/oidc-subjects'
const key = Buffer.alloc(32, 7).toString('base64')
const baseEnv = {
  OK_CONSOLE_SESSION_STORE_MODE: 'postgres',
  OK_CONSOLE_OBSERVED_STATE_MODE: 'openkubes',
  OK_CONSOLE_ORIGIN: 'https://console.openkubes.example',
  OK_CONSOLE_ENVIRONMENT_ID: 'community-preview',
  OK_CONSOLE_TENANT_ID: 'platform',
  OK_CONSOLE_SESSION_EPOCH: 'epoch-2026-08',
  OK_CONSOLE_AUTHORIZATION_REVISION: 'rbac-42',
  OK_CONSOLE_POSTGRES_URL_FILE: '/run/secrets/postgres-url',
  OK_CONSOLE_POSTGRES_CA_FILE: '/run/secrets/postgres-ca',
  OK_CONSOLE_SESSION_ENVELOPE_PRIMARY_KEY_ID: 'key-2026-08',
  OK_CONSOLE_SESSION_ENVELOPE_KEYS_FILE: '/run/secrets/envelope-keys',
  OK_CONSOLE_OIDC_ENABLED: 'true',
  OK_CONSOLE_OIDC_PROVIDER_ID: 'provider-1',
  OK_CONSOLE_OIDC_ISSUER: ISSUER,
  OK_CONSOLE_OIDC_CLIENT_ID: 'ok-console',
  OK_CONSOLE_OIDC_CLIENT_SECRET_FILE: '/run/secrets/oidc-client-secret',
  OK_CONSOLE_OIDC_SUBJECT_MAPPINGS_FILE: MAPPINGS,
  OK_CONSOLE_LOCAL_ACCESS_PEPPER_FILE: '/run/secrets/local-pepper',
}

type Mapping = { providerSubject: string; identityId: string; displayName: string; assurance: string[]; tenantIds: string[]; permissions: string[] }
const viewer = (extra: Partial<Mapping> = {}): Mapping => ({ providerSubject: 'sub-viewer', identityId: 'user-viewer', displayName: 'Viewer',
  assurance: ['Federated'], tenantIds: ['platform'], permissions: ['platform.read', 'clusters.read', 'visibility.all'], ...extra })
const mappingFile = (subjects: Mapping[]) => JSON.stringify({ version: 'v1', subjects })

type Context = { sessionId: string; subject: Record<string, unknown>; scope: Record<string, unknown>; permissions: string[]; authenticatedIssuer?: unknown }
const oidcContext = (extra: Partial<Context> = {}, subject: Record<string, unknown> = {}): Context => ({
  sessionId: 'sha256:session-1',
  subject: { id: 'user-viewer', providerId: 'provider-1', subjectId: 'sub-viewer', displayName: 'Viewer', method: 'OIDC', assurance: ['Federated'], ...subject },
  scope: { environmentId: 'community-preview', tenantIds: ['platform'] },
  permissions: ['platform.read', 'clusters.read', 'visibility.all'],
  authenticatedIssuer: ISSUER,
  ...extra,
})

const setup = async ({ subjects = [viewer()], env = {} }: { subjects?: Mapping[]; env?: Record<string, string> } = {}) => {
  const files: Record<string, string> = {
    '/run/secrets/postgres-url': 'postgresql://console:secret@127.0.0.1:5432/console',
    '/run/secrets/postgres-ca': 'test-ca',
    '/run/secrets/envelope-keys': JSON.stringify({ 'key-2026-08': key }),
    '/run/secrets/oidc-client-secret': 'client-secret',
    '/run/secrets/local-pepper': Buffer.alloc(32, 9).toString('base64'),
    [MAPPINGS]: mappingFile(subjects),
  }
  let mappingReads = 0
  const fileReader = async (filename: string) => {
    if (filename === MAPPINGS) mappingReads += 1
    const value = files[filename]
    if (value === undefined) throw new Error('missing')
    return Buffer.from(value)
  }
  let context: Context | null = oidcContext()
  let allowed = true
  const decisionFor = () => allowed && context
    ? { allowed: true, identity: { id: context.subject.id, permissions: context.permissions }, scope: { environmentId: 'community-preview', tenantIds: ['platform'] } }
    : { allowed: false, reason: 'UNAUTHENTICATED' }
  const authorizeContext = vi.fn(async (_cookie: string, input: { permission: string }, options: { additionalPermissions?: string[] } = {}) => {
    const required = [input.permission, ...(options.additionalPermissions ?? [])]
    const decision = decisionFor()
    if (decision.allowed && !required.every(permission => context!.permissions.includes(permission))) return { decision: { allowed: false, reason: 'PERMISSION_DENIED' }, context }
    return { decision, context: decision.allowed ? context : null }
  })
  const authorize = vi.fn(async (cookie: string, input: { permission: string }) => (await authorizeContext(cookie, input)).decision)
  const runtime = await createSessionRuntime({
    env: { ...baseEnv, ...env },
    fileReader,
    poolFactory: () => ({ end: async () => {} }),
    storeFactory: () => ({ authorize, authorizeContext, create: vi.fn() }),
    transactionStoreFactory: () => ({ create: vi.fn(), consume: vi.fn() }),
    oidcProtocolFactory: async () => ({}),
    authenticationAuditFactory: () => ({ record: vi.fn() }),
  })
  // Reads at startup (the sign-in mapping) are not request-path reads.
  mappingReads = 0
  const request = { headers: { cookie: 'ok_console_session=opaque' } }
  return {
    runtime, authorize, authorizeContext,
    list: () => runtime.authorizer({ request, pathname: '/api/console/v0/clusters', permission: 'clusters.read', visibility: true }),
    other: () => runtime.authorizer({ request, pathname: '/api/console/v0/overview', permission: 'platform.read' }),
    setMapping: (value: string | undefined) => { if (value === undefined) delete files[MAPPINGS]; else files[MAPPINGS] = value },
    setContext: (value: Context | null) => { context = value },
    deny: () => { allowed = false },
    reads: () => mappingReads,
    request,
  }
}

describe('visibility.all gate: bypass cohorts and authorizeContext parity (A1, A11)', () => {
  it('makes exactly the authorize() call on ClusterList and adds only the gate result', async () => {
    const t = await setup()
    try {
      const gated = await t.list()
      expect(t.authorizeContext).toHaveBeenCalledExactlyOnceWith('ok_console_session=opaque',
        { permission: 'clusters.read', environmentId: 'community-preview', tenantId: 'platform' }, { touch: true })
      expect(t.authorize).not.toHaveBeenCalled()
      const plain = await t.authorize('ok_console_session=opaque', { permission: 'clusters.read' })
      const { visibility, ...decision } = gated as Record<string, unknown>
      expect(decision).toEqual(plain)
      expect(visibility).toEqual({ status: 'available' })
      expect(t.reads()).toBe(1)
    } finally { await t.runtime.close() }
  })

  it.each([
    ['a Local session holding visibility.all', oidcContext({}, { method: 'Local', providerId: 'installation-local' })],
    ['an OIDC session without visibility.all', oidcContext({ permissions: ['platform.read', 'clusters.read'] })],
    ['an OIDC session with inventory.all (precedence)', oidcContext({ permissions: ['platform.read', 'clusters.read', 'visibility.all', 'inventory.all'] })],
  ])('reads no mapping and adds no block for %s', async (_label, context) => {
    const t = await setup()
    try {
      t.setContext(context)
      const result = await t.list() as Record<string, unknown>
      expect(result.allowed).toBe(true)
      expect(result).not.toHaveProperty('visibility')
      expect(t.reads()).toBe(0)
    } finally { await t.runtime.close() }
  })

  it('leaves other routes, denied decisions and the kubeconfig touch path unchanged', async () => {
    const t = await setup()
    try {
      const other = await t.other() as Record<string, unknown>
      expect(other).not.toHaveProperty('visibility')
      expect(t.authorize).toHaveBeenCalledOnce()
      const touched = await t.runtime.authorizer({ request: t.request, pathname: '/api/console/v0/clusters', permission: 'clusters.read', visibility: true, touch: true }) as Record<string, unknown>
      expect(touched).not.toHaveProperty('visibility')
      expect(touched.sessionId).toBe('sha256:session-1')
      t.deny()
      expect(await t.list()).toEqual({ allowed: false, reason: 'UNAUTHENTICATED' })
      expect(t.reads()).toBe(0)
    } finally { await t.runtime.close() }
  })
})

describe('visibility.all gate: issuer binding (A7)', () => {
  it.each([
    ['a legacy session without a recorded issuer', oidcContext({ authenticatedIssuer: undefined })],
    ['a different issuer with identical sub and identity', oidcContext({ authenticatedIssuer: 'https://other-identity.example/' })],
    ['an issuer differing only by trailing slash', oidcContext({ authenticatedIssuer: 'https://identity.example' })],
    ['a non-string issuer', oidcContext({ authenticatedIssuer: { href: ISSUER } })],
    ['a session of another provider', oidcContext({}, { providerId: 'provider-2' })],
  ])('withholds rows (signInRequired) for %s and keeps the ordinary session', async (_label, context) => {
    const t = await setup()
    try {
      t.setContext(context)
      const result = await t.list() as Record<string, unknown>
      expect(result).toMatchObject({ allowed: true, visibility: { status: 'unavailable', reason: 'signInRequired' } })
      expect(JSON.stringify(result.visibility)).not.toContain('identity.example')
      expect(t.reads()).toBe(0)
    } finally { await t.runtime.close() }
  })
})

describe('visibility.all gate: tenant and identity (A4)', () => {
  it('requires the installation tenant in the current mapping and the same identity', async () => {
    const t = await setup({ subjects: [viewer({ tenantIds: ['platform', 'other'] })] })
    try {
      expect(await t.list()).toMatchObject({ visibility: { status: 'available' } })
      t.setMapping(mappingFile([viewer({ tenantIds: ['other'] })]))
      expect(await t.list()).toMatchObject({ allowed: true, visibility: { status: 'unavailable', reason: 'notAuthorized' } })
      t.setMapping(mappingFile([viewer({ identityId: 'user-remapped' })]))
      expect(await t.list()).toMatchObject({ visibility: { status: 'unavailable', reason: 'notAuthorized' } })
      t.setMapping(mappingFile([viewer({ providerSubject: 'sub-other' })]))
      expect(await t.list()).toMatchObject({ visibility: { status: 'unavailable', reason: 'notAuthorized' } })
    } finally { await t.runtime.close() }
  })
})

describe('visibility.all gate: withdrawal and restore through the mounted mapping (A8)', () => {
  it('denies on the first request after the projected mapping changes, and every request reads it', async () => {
    const t = await setup()
    try {
      expect(await t.list()).toMatchObject({ visibility: { status: 'available' } })
      const cases: Array<[string, string | undefined]> = [
        ['grant withdrawn', mappingFile([viewer({ permissions: ['platform.read', 'clusters.read'] })])],
        ['prerequisite clusters.read lost', mappingFile([viewer({ permissions: ['platform.read', 'visibility.all'] })])],
        ['subject removed', mappingFile([viewer({ providerSubject: 'sub-someone-else' })])],
        ['malformed', '{"version":"v1","subjects":['],
        ['wrong version', JSON.stringify({ version: 'v2', subjects: [viewer()] })],
        ['empty', ''],
        ['oversized', ' '.repeat(64 * 1024 + 1)],
        ['unreadable', undefined],
      ]
      for (const [label, file] of cases) {
        t.setMapping(file)
        expect(await t.list(), label).toMatchObject({ allowed: true, visibility: { status: 'unavailable', reason: 'notAuthorized' } })
        t.setMapping(mappingFile([viewer()]))
        // Re-adding the grant restores visibility to a still-valid session (documented; urgent withdrawal also fences).
        expect(await t.list(), `${label} restored`).toMatchObject({ visibility: { status: 'available' } })
      }
      expect(t.reads()).toBe(1 + cases.length * 2)
    } finally { await t.runtime.close() }
  })

  it('never uses the startup copy and never elevates a session that signed in without the grant', async () => {
    const t = await setup()
    try {
      t.setMapping(mappingFile([viewer({ permissions: ['platform.read', 'clusters.read'] })]))
      expect(await t.list()).toMatchObject({ visibility: { status: 'unavailable', reason: 'notAuthorized' } })
      t.setContext(oidcContext({ permissions: ['platform.read', 'clusters.read'] }))
      t.setMapping(mappingFile([viewer()]))
      expect(await t.list()).not.toHaveProperty('visibility')
    } finally { await t.runtime.close() }
  })

  it('keeps each replica on its own projected copy until that copy changes', async () => {
    const [a, b] = await Promise.all([setup(), setup()])
    try {
      a.setMapping(mappingFile([viewer({ permissions: ['platform.read', 'clusters.read'] })]))
      expect(await a.list()).toMatchObject({ visibility: { status: 'unavailable' } })
      expect(await b.list()).toMatchObject({ visibility: { status: 'available' } })
      b.setMapping(mappingFile([viewer({ permissions: ['platform.read', 'clusters.read'] })]))
      expect(await b.list()).toMatchObject({ visibility: { status: 'unavailable' } })
    } finally { await Promise.all([a.runtime.close(), b.runtime.close()]) }
  })
})

describe('visibility.all with OKAI: the existing recheck is preserved (Codex §2.2 correction)', () => {
  it('fails the OKAI recheck of a mixed session after visibility.all is withdrawn, as for any withdrawn permission', async () => {
    const permissions = ['platform.read', 'clusters.read', 'evidence.read', 'inventory.all', 'visibility.all']
    const t = await setup({ subjects: [viewer({ permissions })], env: { OK_CONSOLE_OKAI_ENABLED: 'true' } })
    try {
      t.setContext(oidcContext({ permissions }))
      const investigation = () => t.runtime.investigationAuthorizer({ request: t.request, starting: true })
      expect((await investigation()).decision).toMatchObject({ allowed: true })
      // inventory.all takes precedence: no visibility block and no gate read on ClusterList.
      const before = t.reads()
      expect(await t.list()).not.toHaveProperty('visibility')
      expect(t.reads()).toBe(before)
      t.setMapping(mappingFile([viewer({ permissions: permissions.filter(item => item !== 'visibility.all') })]))
      expect((await investigation()).decision).toEqual({ allowed: false, reason: 'PERMISSION_DENIED' })
    } finally { await t.runtime.close() }
  })

  it('denies both the gate and the OKAI recheck when a session holding both loses visibility.all, and restores both on re-add', async () => {
    const permissions = ['platform.read', 'clusters.read', 'evidence.read', 'inventory.all', 'visibility.all']
    const t = await setup({ subjects: [viewer({ permissions })], env: { OK_CONSOLE_OKAI_ENABLED: 'true' } })
    try {
      const gatePermissions = ['platform.read', 'clusters.read', 'evidence.read', 'visibility.all']
      t.setContext(oidcContext({ permissions: gatePermissions }))
      expect(await t.list()).toMatchObject({ visibility: { status: 'available' } })
      t.setMapping(mappingFile([viewer({ permissions: gatePermissions.filter(item => item !== 'visibility.all') })]))
      expect(await t.list()).toMatchObject({ visibility: { status: 'unavailable', reason: 'notAuthorized' } })
      const recheck = await t.runtime.investigationAuthorizer({ request: t.request, starting: false })
      expect(recheck.decision).toMatchObject({ allowed: false })
      t.setMapping(mappingFile([viewer({ permissions: gatePermissions })]))
      expect(await t.list()).toMatchObject({ visibility: { status: 'available' } })
    } finally { await t.runtime.close() }
  })
})

describe('visibility.all gate: mapping parse cost at the binding size limit (A8)', () => {
  it('stays bounded per request with the largest mapping the 64 KiB secret limit admits', async () => {
    // The parser admits up to 10,000 subjects, but the mounted file is capped at 64 KiB, which binds first.
    const filler = (index: number): Mapping => ({ providerSubject: `s${index}`, identityId: `i${index}`, displayName: 'u', assurance: [], tenantIds: ['platform'], permissions: ['a'] })
    const subjects = [viewer()]
    while (mappingFile([...subjects, filler(subjects.length)]).length <= 64 * 1024) subjects.push(filler(subjects.length))
    const t = await setup({ subjects })
    try {
      expect(await t.list()).toMatchObject({ visibility: { status: 'available' } })
      const samples: number[] = []
      for (let index = 0; index < 200; index += 1) {
        const start = performance.now()
        await t.list()
        samples.push(performance.now() - start)
      }
      samples.sort((left, right) => left - right)
      const median = samples[100], p99 = samples[197]
      console.info(`V127_MAPPING_PARSE subjects=${subjects.length} bytes=${mappingFile(subjects).length} median_ms=${median.toFixed(3)} p99_ms=${p99.toFixed(3)}`)
      expect(median).toBeLessThan(25)
    } finally { await t.runtime.close() }
  })
})
