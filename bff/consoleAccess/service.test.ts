// UAM-1 M1 (ADR-Platform-052): Console access service: input validation, opaque user keys, the per-request grant lookup and
// the OIDC sign-in mapper (directory entry with no access by default; configuration-mapped subjects unchanged).
import { describe, expect, it, vi } from 'vitest'
import { claimText, CONSOLE_ACCESS_PERMISSIONS, createConsoleAccess, displayNameFromClaims, emailFromClaims, parseGrantInput } from './service.mjs'

const PROVIDER = 'keycloak'
const UUID_A = '11111111-1111-4111-8111-111111111111'
const UUID_L = '22222222-2222-4222-8222-222222222222'
const row = (overrides = {}) => ({ id: UUID_A, provider_id: PROVIDER, subject_id: 'sub-alice', display_name: 'Alice', email: null, state: 'Active',
  first_sign_in_at: '2026-12-30T00:00:00Z', last_sign_in_at: '2026-12-30T01:00:00Z', ...overrides })
const grantRow = (overrides = {}) => ({ id: '33333333-3333-4333-8333-333333333333', method: 'OIDC', provider_id: PROVIDER, subject_id: 'sub-alice',
  cluster_id: 'cluster-a', namespace_scope: 'All', namespaces: [], level: 'Viewer', state: 'Active', created_by: 'admin', created_at: '2026-12-30T02:00:00Z',
  revoked_by: null, revoked_at: null, ...overrides })
const fakeStore = (overrides = {}) => ({
  recordSignIn: vi.fn(async ({ subjectId, displayName }) => row({ subject_id: subjectId, display_name: displayName })),
  federatedUsers: vi.fn(async () => [row()]),
  activeFor: vi.fn(async () => []),
  fence: vi.fn(async () => ({ paused: false, differences: [], recordedAt: null, recordedBy: 'migration' })),
  resume: vi.fn(async () => true),
  list: vi.fn(async () => []),
  listOptions: vi.fn(async () => []),
  optionsFor: vi.fn(async () => undefined),
  setSeeAllClusters: vi.fn(async () => true),
  grant: vi.fn(async (input) => input.clusterIds.map((clusterId: string) => grantRow({ cluster_id: clusterId }))),
  revoke: vi.fn(async () => grantRow({ state: 'Revoked', revoked_at: '2026-12-30T03:00:00Z' })),
  ...overrides,
})
const configured = [{ identityId: 'operator', displayName: 'Operator', providerId: PROVIDER, subjectId: 'sub-operator', permissions: ['platform.read'], environmentId: 'dev', tenantIds: ['operators'] }]
const service = (store = fakeStore()) => createConsoleAccess({ store, providerId: PROVIDER, configured: () => configured,
  localAccounts: async () => [{ id: UUID_L, username: 'admin', enabled: true }] })
const actor = { id: 'admin-id', current: async () => true }

describe('grant input', () => {
  it('accepts the primary use case and normalizes clusters and namespaces', () => {
    expect(parseGrantInput({ user: 'oidc:x', clusterIds: ['cluster-b', 'cluster-a', 'cluster-a'], namespaceScope: 'Selected', namespaces: ['b', 'a', 'a'], level: 'Viewer' }))
      .toEqual({ user: 'oidc:x', clusterIds: ['cluster-a', 'cluster-b'], namespaceScope: 'Selected', namespaces: ['a', 'b'], level: 'Viewer' })
    expect(parseGrantInput({ user: 'u', clusterIds: ['cluster-a'], namespaceScope: 'All', level: 'Viewer' }).namespaces).toEqual([])
  })

  it.each([
    [{ clusterIds: ['cluster-a'], namespaceScope: 'All', level: 'Viewer' }, 'ACCESS_USER_INVALID'],
    [{ user: 'u', clusterIds: [], namespaceScope: 'All', level: 'Viewer' }, 'ACCESS_CLUSTER_INVALID'],
    [{ user: 'u', clusterIds: ['Cluster A'], namespaceScope: 'All', level: 'Viewer' }, 'ACCESS_CLUSTER_INVALID'],
    [{ user: 'u', clusterIds: Array.from({ length: 51 }, (_, i) => `cluster-${i}`), namespaceScope: 'All', level: 'Viewer' }, 'ACCESS_CLUSTER_INVALID'],
    [{ user: 'u', clusterIds: ['cluster-a'], namespaceScope: 'All', level: 'Editor' }, 'ACCESS_LEVEL_INVALID'],
    [{ user: 'u', clusterIds: ['cluster-a'], namespaceScope: 'All', namespaces: ['x'], level: 'Viewer' }, 'ACCESS_NAMESPACE_INVALID'],
    [{ user: 'u', clusterIds: ['cluster-a'], namespaceScope: 'Selected', namespaces: [], level: 'Viewer' }, 'ACCESS_NAMESPACE_INVALID'],
    [{ user: 'u', clusterIds: ['cluster-a'], namespaceScope: 'Selected', namespaces: ['Bad_NS'], level: 'Viewer' }, 'ACCESS_NAMESPACE_INVALID'],
    [{ user: 'u', clusterIds: ['cluster-a'], level: 'Viewer' }, 'ACCESS_NAMESPACE_INVALID'],
    [{ user: 'u', clusterIds: ['*'], namespaceScope: 'All', level: 'Viewer' }, 'ACCESS_CLUSTER_INVALID'],
    [{ user: 'u', allClusters: true, clusterIds: ['cluster-a'], namespaceScope: 'All', level: 'Viewer' }, 'ACCESS_CLUSTER_INVALID'],
    [{ user: 'u', allClusters: 'yes', namespaceScope: 'All', level: 'Viewer' }, 'ACCESS_CLUSTER_INVALID'],
    [{ user: 'u', allClusters: false, namespaceScope: 'All', level: 'Viewer' }, 'ACCESS_CLUSTER_INVALID'],
  ])('refuses %o with %s', (input, code) => {
    expect(() => parseGrantInput(input)).toThrow(expect.objectContaining({ status: 400, code }))
  })
})

describe('All clusters and See all clusters (UAM-1 M2)', () => {
  it('stores All clusters as the single cluster "*"; a client cannot name "*" itself', async () => {
    expect(parseGrantInput({ user: 'u', allClusters: true, namespaceScope: 'Selected', namespaces: ['a'], level: 'Viewer' }).clusterIds).toEqual(['*'])
    expect(parseGrantInput({ user: 'u', allClusters: true, clusterIds: [], namespaceScope: 'All', level: 'Viewer' }).clusterIds).toEqual(['*'])
    const store = fakeStore()
    await service(store).grant(actor, { user: `oidc:${UUID_A}`, allClusters: true, namespaceScope: 'All', level: 'Viewer' }, 'corr')
    expect(store.grant).toHaveBeenCalledWith(expect.objectContaining({ clusterIds: ['*'], subjectId: 'sub-alice' }), expect.anything())
  })

  it('switches See all clusters only on a real change, and shows it per user', async () => {
    const store = fakeStore({ listOptions: vi.fn(async () => [{ method: 'OIDC', provider_id: PROVIDER, subject_id: 'sub-alice', see_all_clusters: true }]) })
    const result = await service(store).setSeeAllClusters(actor, { user: `oidc:${UUID_A}`, enabled: true }, 'corr')
    expect(store.setSeeAllClusters).toHaveBeenCalledWith({ method: 'OIDC', providerId: PROVIDER, subjectId: 'sub-alice', enabled: true },
      expect.objectContaining({ actorId: 'admin-id', correlationId: 'corr' }))
    expect(result.changed).toBe(true)
    expect(result.users.find((user: { key: string }) => user.key === `oidc:${UUID_A}`)).toMatchObject({ seeAllClusters: true })
    expect(result.users.find((user: { key: string }) => user.key === `local:${UUID_L}`)).toMatchObject({ seeAllClusters: false })
    const unchanged = fakeStore({ optionsFor: vi.fn(async () => ({ see_all_clusters: true })) })
    expect((await service(unchanged).setSeeAllClusters(actor, { user: `oidc:${UUID_A}`, enabled: true }, 'corr')).changed).toBe(false)
    expect(unchanged.setSeeAllClusters).not.toHaveBeenCalled()
  })

  it.each([
    [{ user: 'oidc:x', enabled: 'yes' }, 400, 'ACCESS_OPTION_INVALID'],
    [{ enabled: true }, 400, 'ACCESS_USER_INVALID'],
    [{ user: `oidc:${UUID_L}`, enabled: true }, 404, 'ACCESS_USER_UNKNOWN'],
  ])('refuses the option change %o', async (input, status, code) => {
    await expect(service().setSeeAllClusters(actor, input, 'corr')).rejects.toMatchObject({ status, code })
  })

  it('answers See all clusters per request: only an active option of this provider, and never while paused', async () => {
    const on = { optionsFor: vi.fn(async () => ({ see_all_clusters: true })) }
    const oidc = { method: 'OIDC', providerId: PROVIDER, subjectId: 'sub-alice' }
    expect(await service(fakeStore(on)).seeAllClustersFor(oidc)).toBe(true)
    expect(await service(fakeStore(on)).seeAllClustersFor({ method: 'Local', providerId: 'installation-local', subjectId: UUID_L })).toBe(true)
    expect(await service(fakeStore(on)).seeAllClustersFor({ ...oidc, providerId: 'other' })).toBe(false)
    expect(await service(fakeStore(on)).seeAllClustersFor({ method: 'Local', providerId: PROVIDER, subjectId: UUID_L })).toBe(false)
    expect(await service(fakeStore({ optionsFor: vi.fn(async () => ({ see_all_clusters: false })) })).seeAllClustersFor(oidc)).toBe(false)
    expect(await service(fakeStore()).seeAllClustersFor(oidc)).toBe(false)
    expect(await service(fakeStore({ ...on, fence: vi.fn(async () => ({ paused: true, differences: ['database'], recordedAt: null, recordedBy: 'x' })) }))
      .seeAllClustersFor(oidc)).toBe(false)
  })
})

describe('claims', () => {
  it('derives a bounded, printable display name and a plausible email', () => {
    expect(claimText(' A\u0000li\u2028ce ')).toBe('Alice')
    expect(claimText('x'.repeat(300))).toHaveLength(255)
    expect(displayNameFromClaims({ sub: 's', preferred_username: 'alice' })).toBe('alice')
    expect(displayNameFromClaims({ sub: 's' })).toBe('Federated user')
    expect(emailFromClaims({ email: 'alice@example.test' })).toBe('alice@example.test')
    expect(emailFromClaims({ email: 'not an email' })).toBeNull()
  })
})

describe('Console access service', () => {
  it('lists Local, configuration and signed-in users by opaque keys, merging one subject; raw subjects never leave the server', async () => {
    const store = fakeStore({ federatedUsers: vi.fn(async () => [row(), row({ id: '44444444-4444-4444-8444-444444444444', subject_id: 'sub-operator', display_name: 'operator.k' })]),
      list: vi.fn(async () => [grantRow()]) })
    const view = await service(store).view()
    expect(view.users.map(user => [user.key, user.displayName, user.source, user.origins])).toEqual([
      [`local:${UUID_L}`, 'admin', 'Local', ['local']],
      ['oidc:44444444-4444-4444-8444-444444444444', 'Operator', 'Federated', ['configuration', 'signed-in']],
      [`oidc:${UUID_A}`, 'Alice', 'Federated', ['signed-in']],
    ])
    // M4: the Cluster access identity survives the merge with a signed-in entry; an unmapped user has none.
    expect(view.users.map(user => user.nativeIdentity)).toEqual([{ method: 'Local', identityId: UUID_L }, { method: 'OIDC', identityId: 'operator' }, undefined])
    expect(view.grants).toEqual([expect.objectContaining({ user: `oidc:${UUID_A}`, displayName: 'Alice', clusterId: 'cluster-a', namespaceScope: 'All' })])
    expect(JSON.stringify(view)).not.toMatch(/sub-alice|sub-operator|keycloak/)
  })

  it('grants by resolving the opaque key to provider and subject, with the actor recheck', async () => {
    const store = fakeStore()
    await service(store).grant(actor, { user: `oidc:${UUID_A}`, clusterIds: ['cluster-a', 'cluster-b'], namespaceScope: 'All', level: 'Viewer' }, 'corr')
    expect(store.grant).toHaveBeenCalledWith({ method: 'OIDC', providerId: PROVIDER, subjectId: 'sub-alice', clusterIds: ['cluster-a', 'cluster-b'],
      namespaceScope: 'All', namespaces: [], level: 'Viewer' }, { actorId: 'admin-id', correlationId: 'corr', authorize: actor.current })
    await service(store).grant(actor, { user: 'config:operator', clusterIds: ['cluster-a'], namespaceScope: 'All', level: 'Viewer' }, 'corr')
    expect(store.grant).toHaveBeenLastCalledWith(expect.objectContaining({ subjectId: 'sub-operator' }), expect.anything())
    await service(store).grant(actor, { user: `local:${UUID_L}`, clusterIds: ['cluster-a'], namespaceScope: 'All', level: 'Viewer' }, 'corr')
    expect(store.grant).toHaveBeenLastCalledWith(expect.objectContaining({ method: 'Local', providerId: 'installation-local', subjectId: UUID_L }), expect.anything())
  })

  it('refuses unknown users and unknown grants', async () => {
    const store = fakeStore({ revoke: vi.fn(async () => undefined) })
    for (const user of ['oidc:55555555-5555-4555-8555-555555555555', 'config:nobody', 'local:66666666-6666-4666-8666-666666666666', 'sub-alice']) {
      await expect(service(store).grant(actor, { user, clusterIds: ['cluster-a'], namespaceScope: 'All', level: 'Viewer' }, 'c'))
        .rejects.toMatchObject({ status: 404, code: 'ACCESS_USER_UNKNOWN' })
    }
    expect(store.grant).not.toHaveBeenCalled()
    await expect(service(store).revoke(actor, '33333333-3333-4333-8333-333333333333', 'c')).rejects.toMatchObject({ status: 404, code: 'ACCESS_GRANT_UNKNOWN' })
    await expect(service(store).revoke(actor, 'x', 'c')).rejects.toMatchObject({ status: 400 })
  })

  it('reads the grants of a session subject only for its own provider', async () => {
    const store = fakeStore({ activeFor: vi.fn(async () => [grantRow({ namespace_scope: 'Selected', namespaces: ['demo'] })]) })
    expect(await service(store).grantsFor({ method: 'OIDC', providerId: PROVIDER, subjectId: 'sub-alice' }))
      .toEqual([{ clusterId: 'cluster-a', namespaceScope: 'Selected', namespaces: ['demo'], level: 'Viewer' }])
    expect(await service(store).grantsFor({ method: 'OIDC', providerId: 'other', subjectId: 'sub-alice' })).toEqual([])
    expect(await service(store).grantsFor({ method: 'Local', providerId: 'local', subjectId: 'x' })).toEqual([])
    expect(await service(store).grantsFor({ method: 'BreakGlass', providerId: PROVIDER, subjectId: 'x' })).toEqual([])
    expect(store.activeFor).toHaveBeenCalledTimes(1)
    expect(CONSOLE_ACCESS_PERMISSIONS).not.toContain('inventory.all')
  })

  it('grants nothing while the database is paused after a recovery, and shows the pause to the Super Admin', async () => {
    const paused = vi.fn(async () => ({ paused: true, differences: ['database'], recordedAt: new Date('2026-12-30T01:00:00Z'), recordedBy: 'migration' }))
    const store = fakeStore({ activeFor: vi.fn(async () => [grantRow()]), fence: paused })
    expect(await service(store).grantsFor({ method: 'OIDC', providerId: PROVIDER, subjectId: 'sub-alice' })).toEqual([])
    expect((await service(store).view()).paused).toEqual({ differences: ['database'], recordedAt: '2026-12-30T01:00:00.000Z' })
    await service(store).resume(actor, 'c')
    expect(store.resume).toHaveBeenCalledWith({ actorId: actor.id, correlationId: 'c', authorize: actor.current })
    // An unpaused database has nothing to resume; a user without grants never reads the fence.
    await expect(service(fakeStore()).resume(actor, 'c')).rejects.toMatchObject({ status: 409, code: 'ACCESS_NOT_PAUSED' })
    const empty = fakeStore()
    expect(await service(empty).grantsFor({ method: 'OIDC', providerId: PROVIDER, subjectId: 'sub-alice' })).toEqual([])
    expect(empty.fence).not.toHaveBeenCalled()
    expect((await service(fakeStore()).view()).paused).toBeUndefined()
  })
})

describe('OIDC sign-in mapper', () => {
  const mapped = vi.fn(async (claims: { sub: string }) => claims.sub === 'sub-operator'
    ? { subject: { id: 'operator', method: 'OIDC' }, permissions: ['platform.read'] } : null)
  const mapper = (store = fakeStore(), log = vi.fn()) => service(store).signInMapper({ mapped, environmentId: 'dev', tenantId: 'operators', authorizationRevision: 'rev-1', log })

  it('keeps configuration-mapped subjects exactly as before and records their sign-in', async () => {
    const store = fakeStore()
    expect(await mapper(store)({ sub: 'sub-operator', name: 'Operator' })).toEqual({ subject: { id: 'operator', method: 'OIDC' }, permissions: ['platform.read'] })
    expect(store.recordSignIn).toHaveBeenCalledWith({ providerId: PROVIDER, subjectId: 'sub-operator', displayName: 'Operator', email: null })
    expect(store.activeFor).not.toHaveBeenCalled()
  })

  it('records any other subject with no access and refuses the session until access is granted', async () => {
    const store = fakeStore()
    expect(await mapper(store)({ sub: 'sub-alice', name: 'Alice' })).toEqual({ denied: 'ACCESS_PENDING' })
    expect(store.recordSignIn).toHaveBeenCalledTimes(1)
  })

  it('keeps a granted but unmapped subject pending while the database is paused after a recovery', async () => {
    const store = fakeStore({ activeFor: vi.fn(async () => [grantRow()]), fence: vi.fn(async () => ({ paused: true, differences: ['instance'] })) })
    expect(await mapper(store)({ sub: 'sub-alice', name: 'Alice' })).toEqual({ denied: 'ACCESS_PENDING' })
  })

  it('signs a granted subject in with no stored permissions (derived per request)', async () => {
    const store = fakeStore({ activeFor: vi.fn(async () => [grantRow()]) })
    expect(await mapper(store)({ sub: 'sub-alice', name: 'Alice' })).toEqual({
      subject: { id: `oidc-user-${UUID_A}`, providerId: PROVIDER, subjectId: 'sub-alice', displayName: 'Alice', method: 'OIDC', assurance: ['OIDC'] },
      scope: { environmentId: 'dev', tenantIds: ['operators'] }, permissions: [], authorizationRevision: 'rev-1' })
  })

  it('refuses a disabled or retired directory entry even with grants', async () => {
    const store = fakeStore({ recordSignIn: vi.fn(async () => row({ state: 'Disabled' })), activeFor: vi.fn(async () => [grantRow()]) })
    expect(await mapper(store)({ sub: 'sub-alice' })).toBeNull()
  })

  it('a failed directory write keeps mapped sign-ins working and refuses unmapped ones', async () => {
    const failing = fakeStore({ recordSignIn: vi.fn(async () => { throw new Error('db down') }) })
    const log = vi.fn()
    expect(await mapper(failing, log)({ sub: 'sub-operator' })).toMatchObject({ subject: { id: 'operator' } })
    await expect(mapper(failing, log)({ sub: 'sub-alice' })).rejects.toThrow('db down')
    expect(log).toHaveBeenCalledTimes(2)
  })
})
