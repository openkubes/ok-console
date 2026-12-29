// @vitest-environment node

import { spawn } from 'node:child_process'
import { createServer } from 'node:http'
import { startErrorCode } from '../diagnostics.mjs'
import { readFile } from 'node:fs/promises'
import pg from 'pg'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { SessionEnvelopeCodec } from './envelope.mjs'
import { PostgresOidcTransactionStore } from './oidcTransactionStore.mjs'
import { createLocalAccessVerifier, PostgresLocalAccessAudit, PostgresLocalAccessThrottle } from './localAccess.mjs'
import { PostgresSessionStore, SessionStoreError } from './postgresSessionStore.mjs'
import { createLocalAccessHttpHandler } from './localAccessHttp.mjs'
import { readSessionCookie } from './session.mjs'
import { createStaticOidcIdentityMapper } from './oidc.mjs'
import { AMR_LIMIT, sessionMeetsRequiredAmr } from './session.mjs'
import { loadSecurityPolicy, securityLifetimesFor, securityPolicyAllows } from './securityPolicy.mjs'
import { createSecurityPolicyStore } from './securityPolicyStore.mjs'
import { createNativeAccess } from '../nativeAccess/service.mjs'

const connectionString = process.env.OK_CONSOLE_TEST_POSTGRES_URL
const subject = {
  id: 'subject-01K34',
  providerId: 'openkubes-identity',
  subjectId: 'issuer-subject-opaque-9f2',
  displayName: 'Arash Kaffamanesh',
  method: 'OIDC',
  assurance: ['pwd', 'mfa'],
}
const scope = { environmentId: 'community-preview', tenantIds: ['tenant-platform'] }
const permissions = ['platform.read', 'clusters.read', 'evidence.read']
const keyOne = Buffer.alloc(32, 11)
const keyTwo = Buffer.alloc(32, 22)

const suite = connectionString ? describe : describe.skip

suite('ADR-038 PostgreSQL Session Store conformance', () => {
  let pool: pg.Pool
  let codec: SessionEnvelopeCodec
  let store: PostgresSessionStore

  beforeAll(async () => {
    pool = new pg.Pool({ connectionString, max: 8 })
    const migration = await readFile(new URL('./postgres/001_console_sessions.sql', import.meta.url), 'utf8')
    await pool.query(migration)
    const oidcMigration = await readFile(new URL('./postgres/002_oidc_transactions.sql', import.meta.url), 'utf8')
    await pool.query(oidcMigration)
    const localAccessMigration = await readFile(new URL('./postgres/003_local_access_throttle.sql', import.meta.url), 'utf8')
    await pool.query(localAccessMigration)
    const localAuditMigration = await readFile(new URL('./postgres/004_local_access_audit.sql', import.meta.url), 'utf8')
    await pool.query(localAuditMigration)
    // 005 admits the Local method, so the Local cases do not depend on test-file order.
    const localIdentityMigration = await readFile(new URL('./postgres/005_local_identity.sql', import.meta.url), 'utf8')
    await pool.query(localIdentityMigration)
    await pool.query(await readFile(new URL('./postgres/027_security_settings.sql', import.meta.url), 'utf8'))
  })

  beforeEach(async () => {
    await pool.query('TRUNCATE ok_console.sessions, ok_console.oidc_transactions, ok_console.local_access_throttle, ok_console.local_access_audit, ok_console.security_settings, ok_console.security_settings_audit')
    codec = new SessionEnvelopeCodec({ primaryKeyId: 'key-1', keys: { 'key-1': keyOne } })
    store = new PostgresSessionStore({ allowedMethods: ['OIDC', 'BreakGlass', 'Bootstrap', 'Local'], pool, codec, deploymentEpoch: 'epoch-test-1' })
  })

  afterAll(async () => {
    await pool?.end()
  })

  const issue = () => store.create({
    subject,
    scope,
    permissions,
    authorizationRevision: 'mapping-revision-7',
  })

  it('pins the starting Local TOTP policy once: fresh Disabled, initialized Required, a stored choice kept', async () => {
    const floor = loadSecurityPolicy({ OK_CONSOLE_SESSION_STORE_MODE: 'postgres', OK_CONSOLE_LOCAL_IDENTITY_ENABLED: 'true',
      OK_CONSOLE_PROFILE: 'standalone', OK_CONSOLE_SECURITY_MANAGEMENT: 'console', OK_CONSOLE_SECURITY_PROFILE: 'production',
      OK_CONSOLE_SECURITY_LOCAL_TOTP: 'disabled' },
    { ordinaryLocal: true, requiredAmr: [] })!
    const options = { floor, pool, environmentId: scope.environmentId, tenantId: scope.tenantIds[0], deploymentEpoch: 'initial-totp-epoch' }
    const fresh = createSecurityPolicyStore(options)
    expect((await fresh.current())!.localTotp).toBe('required')
    await fresh.initialize({ initialized: async () => false })
    expect(await fresh.current()).toMatchObject({ localTotp: 'disabled', idleMinutes: floor.idleMinutes, maximumMinutes: floor.maximumMinutes })
    await fresh.initialize({ initialized: async () => true })
    expect((await fresh.current())!.localTotp).toBe('disabled')
    expect((await pool.query('SELECT count(*)::int AS n FROM ok_console.security_settings')).rows[0].n).toBe(1)
    await pool.query('TRUNCATE ok_console.security_settings')
    await createSecurityPolicyStore(options).initialize({ initialized: async () => true })
    expect((await createSecurityPolicyStore(options).current())!.localTotp).toBe('required')
  })

  it('commits Security policy, audit and session revocation together and preserves them across migration replay', async () => {
    const floor = loadSecurityPolicy({
      OK_CONSOLE_SESSION_STORE_MODE: 'postgres', OK_CONSOLE_OIDC_ENABLED: 'true',
      OK_CONSOLE_SECURITY_MANAGEMENT: 'console', OK_CONSOLE_SECURITY_PROFILE: 'shared-dev',
      OK_CONSOLE_SECURITY_MAXIMUM_MINUTES: '120',
    }, { ordinaryLocal: false, requiredAmr: ['pwd', 'otp'] })!
    const deploymentEpoch = 'security-settings-integration-epoch'
    const options = { floor, pool, environmentId: scope.environmentId, tenantId: scope.tenantIds[0], deploymentEpoch }
    const security = createSecurityPolicyStore(options)
    const sessions = new PostgresSessionStore({
      pool, codec, deploymentEpoch, allowedMethods: ['OIDC', 'BreakGlass'],
      getSecurityPolicy: security.current,
      lifetimesFor: (method, revision, policy) => securityLifetimesFor(policy, method, revision),
      contextValidator: async context => securityPolicyAllows(await security.current(), context),
    })
    const active = await sessions.create({ subject, scope, permissions,
      authorizationRevision: 'mapping-1', verifiedAmr: ['pwd', 'otp'] })
    const exception = await sessions.create({ subject: { ...subject, method: 'BreakGlass' }, scope, permissions,
      authorizationRevision: 'mapping-1' })
    const actor = (await sessions.resolve(active.cookie, { touch: false }))!
    const expectedRevision = (await security.current())!.revision
    expect(Date.parse(actor.session.idleExpiresAt) - Date.parse(actor.session.issuedAt)).toBe(60 * 60_000)
    const command = { expectedRevision, draft: { localTotp: 'required', idleMinutes: 30, maximumMinutes: 90 },
      actor, identity: null, recheck: async () => {} }
    // A failure in the audit write must leave policy and session state unchanged.
    await expect(security.apply({ ...command, correlationId: null })).rejects.toMatchObject({ code: '23502' })
    expect((await security.current())!.revision).toBe(expectedRevision)
    expect(await sessions.resolve(active.cookie, { touch: false })).not.toBeNull()
    const changed = await security.apply({ ...command, correlationId: 'corr-security-integration' })
    expect(changed).toMatchObject({ localTotp: 'required', idleMinutes: 30, maximumMinutes: 90 })
    const first = await pool.query('SELECT revision, previous, effective FROM ok_console.security_settings_audit')
    expect(first.rows).toHaveLength(1)
    expect(first.rows[0].previous.revision).toBe(expectedRevision)
    expect(first.rows[0].effective.revision).toBe(changed.revision)
    expect(await sessions.resolve(active.cookie, { touch: false })).toBeNull()
    expect(await sessions.rotate(active.cookie)).toBeNull()
    expect(await sessions.resolve(exception.cookie, { touch: false })).not.toBeNull()
    await expect(sessions.create({ subject, scope, permissions, authorizationRevision: 'mapping-1',
      verifiedAmr: ['pwd', 'otp'], expectedSecurityPolicyRevision: expectedRevision })).rejects.toMatchObject({ code: 'INVALID_INPUT' })
    await pool.query(await readFile(new URL('./postgres/027_security_settings.sql', import.meta.url), 'utf8'))
    expect(await createSecurityPolicyStore(options).current()).toEqual(changed)
    expect((await pool.query('SELECT revision, previous, effective FROM ok_console.security_settings_audit')).rows).toEqual(first.rows)
    const fresh = await sessions.create({ subject, scope, permissions, authorizationRevision: 'mapping-1', verifiedAmr: ['pwd', 'otp'] })
    const freshContext = (await sessions.resolve(fresh.cookie, { touch: false }))!
    expect(Date.parse(freshContext.session.idleExpiresAt) - Date.parse(freshContext.session.issuedAt)).toBe(30 * 60_000)
    expect(Date.parse(freshContext.session.absoluteExpiresAt) - Date.parse(freshContext.session.issuedAt)).toBe(90 * 60_000)
    await pool.query("UPDATE ok_console.sessions SET idle_expires_at = clock_timestamp() + interval '10 seconds' WHERE deployment_epoch=$1 AND revoked_at IS NULL AND authentication_method='OIDC'", [deploymentEpoch])
    const passive = (await sessions.resolve(fresh.cookie))!
    expect(Date.parse(passive.session.idleExpiresAt)).toBeLessThan(Date.now() + 15_000)
    const activeAgain = (await sessions.resolve(fresh.cookie, { activity: true }))!
    expect(Date.parse(activeAgain.session.idleExpiresAt)).toBeGreaterThan(Date.now() + 60_000)
    expect(activeAgain.session.absoluteExpiresAt).toBe(freshContext.session.absoluteExpiresAt)
  })

  // RC.49 Increment 3: OK_CONSOLE_OIDC_REQUIRED_AMR applies to persisted sessions, only through verified amr recorded at
  // sign-in, never through assurance labels.
  it('denies persisted OIDC sessions without the required verified amr, also for rotation and native issuance', async () => {
    const mapper = (assurance: string[]) => createStaticOidcIdentityMapper({ providerId: 'keycloak', environmentId: scope.environmentId,
      authorizationRevision: 'mapping-revision-7',
      subjects: [{ providerSubject: 'dev-1', identityId: 'dev-1', displayName: 'Developer', assurance, tenantIds: scope.tenantIds, permissions }] })
    const signIn = async (verifiedAmr?: string[], assurance = ['Federated']) =>
      store.create({ ...await mapper(assurance)({ sub: 'dev-1' }) as never, ...(verifiedAmr ? { verifiedAmr } : {}) })
    const legacy = await signIn()
    const staticLabels = await signIn(undefined, ['Federated', 'amr:pwd', 'amr:otp', 'pwd', 'otp'])
    const passwordOnly = await signIn(['pwd'])
    const mfa = await signIn(['otp', 'pwd'])
    const local = await store.create({ subject: { ...subject, method: 'Local', providerId: 'installation-local' }, scope, permissions, authorizationRevision: 'local:subject-01K34:1' })
    expect((await store.resolve(mfa.cookie, { touch: false }))).toMatchObject({ verifiedAmr: ['otp', 'pwd'], subject: { assurance: ['Federated'] } })
    expect((await store.resolve(legacy.cookie, { touch: false }))?.verifiedAmr).toEqual([])
    // Create applies the same normalization and limits as the callback; only OIDC sessions carry verified amr.
    for (const verifiedAmr of [Array.from({ length: AMR_LIMIT + 1 }, (_, index) => `m${index}`), ['x'.repeat(33)], ['pwd', 'pwd'], ['pwd otp']]) {
      await expect(signIn(verifiedAmr)).rejects.toMatchObject({ code: 'INVALID_INPUT' })
    }
    await expect(store.create({ subject: { ...subject, method: 'Local' }, scope, permissions, authorizationRevision: 'r', verifiedAmr: ['otp'] } as never))
      .rejects.toMatchObject({ code: 'INVALID_INPUT' })
    const policy = (requiredAmr: string[]) => new PostgresSessionStore({ allowedMethods: ['OIDC', 'BreakGlass', 'Bootstrap', 'Local'], pool, codec,
      deploymentEpoch: 'epoch-test-1', authorizationRevisionValidator: async () => true,
      contextValidator: async (context: Parameters<typeof sessionMeetsRequiredAmr>[0]) => sessionMeetsRequiredAmr(context, requiredAmr) })
    const resolved = async (enforcing: PostgresSessionStore, issued: { cookie: string }) => Boolean(await enforcing.resolve(issued.cookie, { touch: false }))
    // Disabled (default): every session keeps working.
    const disabled = policy([])
    for (const issued of [legacy, staticLabels, passwordOnly, mfa, local]) expect(await resolved(disabled, issued)).toBe(true)
    // Enabled or tightened: legacy, static-label and insufficient OIDC sessions are denied.
    const enabled = policy(['pwd', 'otp'])
    expect(await Promise.all([legacy, staticLabels, passwordOnly, mfa, local].map(issued => resolved(enabled, issued))))
      .toEqual([false, false, false, true, true])
    const request = { permission: 'clusters.read', environmentId: scope.environmentId, tenantId: 'tenant-platform' }
    expect((await enabled.authorizeContext(staticLabels.cookie, request)).decision).toMatchObject({ allowed: false, reason: 'INVALID_CONTEXT' })
    expect((await enabled.authorizeContext(mfa.cookie, request)).decision).toMatchObject({ allowed: true })
    // Rotation refuses a non-compliant session and carries the verified amr of a compliant one.
    expect(await enabled.rotate(staticLabels.cookie)).toBeNull()
    const rotated = await enabled.rotate(mfa.cookie)
    expect(await enabled.resolve(rotated!.cookie, { touch: false })).toMatchObject({ verifiedAmr: ['otp', 'pwd'] })
    // Native issuance authorizes through the same session store: a non-compliant session is refused (403) before any
    // target lookup; a compliant one passes the session check (404: no native profile in this fixture).
    const native = createNativeAccess({ profiles: new Map(), registry: { get: () => undefined, clusters: () => [] }, store: {},
      kubeconfig: null, readCatalogue: async () => ({}), authorize: async () => ({ allowed: false }), sessions: enabled,
      expectedOrigin: 'https://console.invalid', environmentId: scope.environmentId, tenantId: 'tenant-platform' } as never)
    const availability = async (issued: { cookie: string }) => {
      let status = 0
      await native.handler({ request: { method: 'GET', url: '/api/console/v0/clusters/cluster-a/native-kubeconfig-availability', socket: {},
        headers: { cookie: issued.cookie.split(';')[0] } }, response: { headersSent: false, writeHead: (code: number) => { status = code }, end: () => {} } } as never)
      return status
    }
    expect([await availability(legacy), await availability(staticLabels), await availability(passwordOnly), await availability(rotated!)])
      .toEqual([403, 403, 403, 404])
  })

  // Console v1.2.7 visibility.all (A7/A9): the validated ID token issuer is recorded inside the encrypted context only,
  // carried by rotation, and an absent or unusable value keeps the session valid for ordinary access.
  it('records the authenticated issuer of an OIDC session, carries it on rotation and tolerates absent or unusable values', async () => {
    const oidc = { ...subject, method: 'OIDC', providerId: 'keycloak' }
    const issuer = 'https://identity.example/realms/openkubes'
    const request = { permission: 'clusters.read', environmentId: scope.environmentId, tenantId: 'tenant-platform' }
    const validated = new PostgresSessionStore({ allowedMethods: ['OIDC', 'BreakGlass', 'Bootstrap', 'Local'], pool, codec,
      deploymentEpoch: 'epoch-test-1', authorizationRevisionValidator: async () => true })
    const issued = await store.create({ subject: oidc, scope, permissions, authorizationRevision: 'r', authenticatedIssuer: issuer } as never)
    expect(await store.resolve(issued.cookie, { touch: false })).toMatchObject({ authenticatedIssuer: issuer })
    // The touched context (the one the runtime gate reads) keeps it too.
    const { context } = await validated.authorizeContext(issued.cookie, request, { touch: true })
    expect(context).toMatchObject({ authenticatedIssuer: issuer })
    const rotated = await store.rotate(issued.cookie)
    expect(await store.resolve(rotated!.cookie, { touch: false })).toMatchObject({ authenticatedIssuer: issuer })
    // Never in the database columns: only the encrypted envelope holds it.
    const columns = await pool.query('SELECT * FROM ok_console.sessions')
    expect(JSON.stringify(columns.rows.map(row => ({ ...row, context_envelope: undefined })))).not.toContain(issuer)
    // Legacy and other methods: no issuer, ordinary access unchanged.
    const legacy = await store.create({ subject: oidc, scope, permissions, authorizationRevision: 'r' } as never)
    const legacyContext = await store.resolve(legacy.cookie, { touch: false })
    expect(legacyContext).toBeTruthy()
    expect(legacyContext).not.toHaveProperty('authenticatedIssuer')
    expect((await validated.authorizeContext(legacy.cookie, request)).decision).toMatchObject({ allowed: true })
    // Create rejects an unusable issuer and an issuer on a non-OIDC session; 512 characters is the limit.
    for (const authenticatedIssuer of ['', 'x'.repeat(513), 7, null]) {
      await expect(store.create({ subject: oidc, scope, permissions, authorizationRevision: 'r', authenticatedIssuer } as never))
        .rejects.toMatchObject({ code: 'INVALID_INPUT' })
    }
    expect(await store.create({ subject: oidc, scope, permissions, authorizationRevision: 'r', authenticatedIssuer: 'x'.repeat(512) } as never)).toBeTruthy()
    await expect(store.create({ subject: { ...subject, method: 'Local', providerId: 'installation-local' }, scope, permissions,
      authorizationRevision: 'r', authenticatedIssuer: issuer } as never)).rejects.toMatchObject({ code: 'INVALID_INPUT' })
    // A stored but unusable value (or one on a Local envelope) is ignored, not trusted, and the session stays readable.
    const reseal = async (cookie: string, change: (payload: Record<string, unknown>) => Record<string, unknown>) => {
      const { rows: [row] } = await pool.query('SELECT session_digest, key_id, context_envelope FROM ok_console.sessions ORDER BY issued_at DESC LIMIT 1')
      const payload = codec.decrypt({ keyId: row.key_id, ciphertext: row.context_envelope }) as Record<string, unknown>
      const sealed = codec.encrypt(change(payload))
      await pool.query('UPDATE ok_console.sessions SET context_envelope = $1, key_id = $2 WHERE session_digest = $3', [sealed.ciphertext, sealed.keyId, row.session_digest])
      return cookie
    }
    for (const authenticatedIssuer of ['', 'x'.repeat(513), 7, { href: issuer }, [issuer]]) {
      const cookie = await reseal((await store.create({ subject: oidc, scope, permissions, authorizationRevision: 'r' } as never)).cookie,
        payload => ({ ...payload, authenticatedIssuer }))
      const resolved = await store.resolve(cookie, { touch: false })
      expect(resolved).toBeTruthy()
      expect(resolved).not.toHaveProperty('authenticatedIssuer')
    }
    const localCookie = await reseal((await store.create({ subject: { ...subject, method: 'Local', providerId: 'installation-local' }, scope, permissions,
      authorizationRevision: 'r' } as never)).cookie, payload => ({ ...payload, authenticatedIssuer: issuer }))
    expect(await store.resolve(localCookie, { touch: false })).not.toHaveProperty('authenticatedIssuer')
  })

  // RC.49 Increment 7A: the read boundary rejects a decrypted envelope whose verifiedAmr is present but malformed, as it
  // rejects any other invalid context; legacy envelopes without the field stay readable and fail only the policy.
  it('fails closed on a stored envelope with present but malformed verifiedAmr', async () => {
    const oidc = { ...subject, method: 'OIDC', providerId: 'keycloak' }
    const reseal = async (issued: { cookie: string }, change: (payload: Record<string, unknown>) => Record<string, unknown>) => {
      const { rows: [row] } = await pool.query('SELECT session_digest, key_id, context_envelope FROM ok_console.sessions ORDER BY issued_at DESC LIMIT 1')
      const payload = codec.decrypt({ keyId: row.key_id, ciphertext: row.context_envelope }) as Record<string, unknown>
      const sealed = codec.encrypt(change(payload))
      await pool.query('UPDATE ok_console.sessions SET context_envelope = $1, key_id = $2 WHERE session_digest = $3', [sealed.ciphertext, sealed.keyId, row.session_digest])
      return issued
    }
    const enforcing = new PostgresSessionStore({ allowedMethods: ['OIDC', 'BreakGlass', 'Bootstrap', 'Local'], pool, codec,
      deploymentEpoch: 'epoch-test-1', authorizationRevisionValidator: async () => true,
      contextValidator: async (context: Parameters<typeof sessionMeetsRequiredAmr>[0]) => sessionMeetsRequiredAmr(context, ['pwd', 'otp']) })
    const request = { permission: 'clusters.read', environmentId: scope.environmentId, tenantId: 'tenant-platform' }
    for (const verifiedAmr of [{}, 1, true, null, '', 'pwd,otp', { includes: () => true, length: 2 }, [], ['pwd', 'pwd', 'otp'],
      ['x'.repeat(33)], ['pwd otp'], ['pwd', 1], Array.from({ length: AMR_LIMIT + 1 }, (_, index) => `m${index}`)]) {
      const label = JSON.stringify(verifiedAmr) ?? String(verifiedAmr)
      const issued = await reseal(await store.create({ subject: oidc, scope, permissions, authorizationRevision: 'r', verifiedAmr: ['otp', 'pwd'] } as never),
        payload => ({ ...payload, verifiedAmr }))
      await expect(store.resolve(issued.cookie, { touch: false }), label).rejects.toMatchObject({ code: 'DECRYPT_FAILED' })
      await expect(enforcing.rotate(issued.cookie), label).rejects.toMatchObject({ code: 'DECRYPT_FAILED' })
      await expect(enforcing.authorizeContext(issued.cookie, request), label).rejects.toMatchObject({ code: 'DECRYPT_FAILED' })
    }
    // A non-OIDC envelope never records amr.
    const local = await reseal(await store.create({ subject: { ...subject, method: 'Local', providerId: 'installation-local' }, scope, permissions,
      authorizationRevision: 'r' } as never), payload => ({ ...payload, verifiedAmr: ['pwd', 'otp'] }))
    await expect(store.resolve(local.cookie, { touch: false })).rejects.toMatchObject({ code: 'DECRYPT_FAILED' })
    // Legacy: the field absent stays compatible; it resolves to [] and only an active policy denies it.
    const legacy = await reseal(await store.create({ subject: oidc, scope, permissions, authorizationRevision: 'r', verifiedAmr: ['otp', 'pwd'] } as never),
      payload => { delete payload.verifiedAmr; return payload })
    expect((await store.resolve(legacy.cookie, { touch: false }))?.verifiedAmr).toEqual([])
    expect(await enforcing.resolve(legacy.cookie, { touch: false })).toBeNull()
    expect(await enforcing.rotate(legacy.cookie)).toBeNull()
    // Valid signed amr is read back exactly and survives rotation twice.
    const valid = await store.create({ subject: oidc, scope, permissions, authorizationRevision: 'r', verifiedAmr: ['otp', 'pwd'] } as never)
    const once = await enforcing.rotate(valid.cookie)
    const twice = await enforcing.rotate(once!.cookie)
    expect(await enforcing.resolve(twice!.cookie, { touch: false })).toMatchObject({ verifiedAmr: ['otp', 'pwd'] })
    expect((await enforcing.authorizeContext(twice!.cookie, request)).decision).toMatchObject({ allowed: true })
  })

  it('stores only a digest key, CSRF digest and encrypted context', async () => {
    const issued = await issue()
    const rawSession = readSessionCookie(issued.cookie)
    const stored = await pool.query('SELECT * FROM ok_console.sessions')
    const row = stored.rows[0]

    expect(stored.rowCount).toBe(1)
    expect(row.session_digest).not.toBe(rawSession)
    expect(row.csrf_digest).not.toBe(issued.csrfToken)
    expect(row.context_envelope).not.toContain(subject.subjectId)
    expect(JSON.stringify(row)).not.toContain(issued.csrfToken)
    expect(await store.resolve(issued.cookie, { touch: false })).toMatchObject({
      authorizationRevision: 'mapping-revision-7',
      deploymentEpoch: 'epoch-test-1',
      subject: { id: subject.id },
    })
  })

  it('allows exactly one concurrent rotation and preserves one active reference', async () => {
    const issued = await issue()
    const rotations = await Promise.all([store.rotate(issued.cookie), store.rotate(issued.cookie)])
    const successful = rotations.filter((item) => item !== null)
    const active = await pool.query(`
      SELECT count(*)::int AS count
      FROM ok_console.sessions
      WHERE revoked_at IS NULL`)

    expect(successful).toHaveLength(1)
    expect(await store.resolve(issued.cookie, { touch: false })).toBeNull()
    expect(await store.resolve(successful[0]?.cookie, { touch: false })).not.toBeNull()
    expect(active.rows[0].count).toBe(1)
  })

  it('propagates revocation across independent BFF store instances', async () => {
    const issued = await issue()
    const secondReplica = new PostgresSessionStore({ allowedMethods: ['OIDC', 'BreakGlass', 'Bootstrap', 'Local'], pool, codec, deploymentEpoch: 'epoch-test-1' })

    expect(await secondReplica.resolve(issued.cookie, { touch: false })).not.toBeNull()
    expect(await store.revoke(issued.cookie, 'ADMIN_REVOKE')).toBe(true)
    expect(await secondReplica.resolve(issued.cookie, { touch: false })).toBeNull()
  })

  it('revokes the entire session family during a concurrent rotate/logout race', async () => {
    const issued = await issue()
    const [rotated] = await Promise.all([
      store.rotate(issued.cookie),
      store.revoke(issued.cookie, 'LOGOUT'),
    ])
    const active = await pool.query(`
      SELECT count(*)::int AS count
      FROM ok_console.sessions
      WHERE revoked_at IS NULL`)

    expect(active.rows[0].count).toBe(0)
    expect(await store.resolve(issued.cookie, { touch: false })).toBeNull()
    if (rotated) expect(await store.resolve(rotated.cookie, { touch: false })).toBeNull()
  })

  // Wait on the effect, not a host-clock interval: under CPU contention or a host
  // clock step a fixed sleep can end before PostgreSQL's clock passes the deadline.
  // The deadline query must return exactly one non-null timestamp, and the deadline must
  // pass within 3 s (seeded deadlines are at most 400 ms away); otherwise this throws so
  // the caller's cleanup releases its locks instead of polling past the test timeout.
  const waitForDatabaseTimePast = async (sql: string, params: unknown[] = [], client: Pick<pg.PoolClient, 'query'> = pool) => {
    const giveUpAt = performance.now() + 3000
    for (;;) {
      const { rows } = await client.query(`SELECT clock_timestamp() > deadline AS past FROM (${sql}) AS seeded(deadline)`, params)
      expect(rows).toHaveLength(1)
      expect(typeof rows[0].past).toBe('boolean')
      if (rows[0].past) return
      if (performance.now() > giveUpAt) throw new Error('Database clock did not pass the seeded deadline within 3 s.')
      await new Promise(resolve => setTimeout(resolve, 10))
    }
  }

  it('uses database-time expiry and bounded terminal-row cleanup', async () => {
    const shortStore = new PostgresSessionStore({
      allowedMethods: ['OIDC', 'BreakGlass', 'Bootstrap', 'Local'],
      pool,
      codec,
      deploymentEpoch: 'epoch-test-1',
      lifetimesFor: () => ({ idleMs: 80, absoluteMs: 250 }),
    })
    const issued = await shortStore.create({ subject, scope, permissions, authorizationRevision: 'mapping-revision-7' })
    await waitForDatabaseTimePast('SELECT idle_expires_at FROM ok_console.sessions WHERE revoked_at IS NULL')

    expect(await shortStore.resolve(issued.cookie, { touch: false })).toBeNull()
    expect(await shortStore.purgeExpired(1)).toBe(1)
    expect((await pool.query('SELECT count(*)::int AS count FROM ok_console.sessions')).rows[0].count).toBe(0)
  })

  it('invalidates sessions across deployment epochs', async () => {
    const issued = await issue()
    const recoveredDeployment = new PostgresSessionStore({ allowedMethods: ['OIDC', 'BreakGlass', 'Bootstrap', 'Local'], pool, codec, deploymentEpoch: 'epoch-after-restore' })

    expect(await recoveredDeployment.resolve(issued.cookie, { touch: false })).toBeNull()
  })

  const storeFor = (allowedMethods: string[]) => new PostgresSessionStore({
    allowedMethods,
    pool,
    codec,
    deploymentEpoch: 'epoch-test-1',
    authorizationRevisionValidator: async () => true,
  })
  const issueAs = (method: string) => store.create({
    subject: { ...subject, id: `subject-${method}`, method },
    scope,
    permissions,
    authorizationRevision: 'mapping-revision-7',
  })
  const request = { permission: 'platform.read', environmentId: scope.environmentId }

  it('fails closed for an OIDC session after a switch to bootstrap-only without an epoch change', async () => {
    const issued = await issue()
    const bootstrapOnly = storeFor(['Bootstrap'])
    const before = await pool.query('SELECT idle_expires_at FROM ok_console.sessions')
    await waitForDatabaseTimePast('SELECT issued_at FROM ok_console.sessions')

    expect(await bootstrapOnly.resolve(issued.cookie, { touch: false })).toBeNull()
    expect(await bootstrapOnly.resolve(issued.cookie)).toBeNull()
    expect(await bootstrapOnly.authorize(issued.cookie, request)).toMatchObject({ allowed: false, reason: 'INVALID_CONTEXT' })
    expect(await bootstrapOnly.rotate(issued.cookie)).toBeNull()

    const after = await pool.query('SELECT idle_expires_at, revoked_at, deployment_epoch FROM ok_console.sessions')
    expect(after.rowCount).toBe(1)
    expect(after.rows[0].idle_expires_at.getTime()).toBe(before.rows[0].idle_expires_at.getTime())
    expect(after.rows[0].revoked_at).toBeNull()
    expect(after.rows[0].deployment_epoch).toBe('epoch-test-1')
    // Positive control: the same row still resolves where OIDC is enabled, so only the method rule rejected it.
    expect(await storeFor(['OIDC', 'BreakGlass']).resolve(issued.cookie, { touch: false })).toMatchObject({ subject: { method: 'OIDC' } })
  })

  it.each([
    ['bootstrap-only', ['Bootstrap'], { Bootstrap: true, BreakGlass: false, OIDC: false }],
    ['OIDC with break-glass', ['OIDC', 'BreakGlass'], { Bootstrap: false, BreakGlass: true, OIDC: true }],
    ['OIDC only', ['OIDC'], { Bootstrap: false, BreakGlass: false, OIDC: true }],
  ])('honours exactly the methods the %s mode enables', async (_mode, allowed, expected) => {
    const modeStore = storeFor(allowed)
    for (const [method, accepted] of Object.entries(expected)) {
      const issued = await issueAs(method)
      const resolved = await modeStore.resolve(issued.cookie, { touch: false })
      const decision = await modeStore.authorize(issued.cookie, request)
      if (accepted) {
        expect(resolved, method).toMatchObject({ subject: { method } })
        expect(decision.allowed, method).toBe(true)
        const rotated = await modeStore.rotate(issued.cookie)
        expect(rotated, method).not.toBeNull()
        expect(await modeStore.resolve(rotated!.cookie, { touch: false }), method).toMatchObject({ subject: { method } })
      } else {
        expect(resolved, method).toBeNull()
        expect(decision, method).toMatchObject({ allowed: false, reason: 'INVALID_CONTEXT' })
        expect(await modeStore.rotate(issued.cookie), method).toBeNull()
      }
    }
  })

  it.each([[{ touch: false }], [{ touch: true }]])('revokes a row whose recorded method disagrees with its encrypted context (%j)', async (options) => {
    const issued = await issue()
    await pool.query("UPDATE ok_console.sessions SET authentication_method = 'Bootstrap'")
    const bootstrapOnly = storeFor(['Bootstrap'])

    await expect(bootstrapOnly.resolve(issued.cookie, options))
      .rejects.toMatchObject<Partial<SessionStoreError>>({ code: 'SESSION_METHOD_MISMATCH' })
    const row = await pool.query('SELECT revoked_at, revoke_reason FROM ok_console.sessions')
    expect(row.rows[0].revoked_at).not.toBeNull()
    expect(row.rows[0].revoke_reason).toBe('METHOD_MISMATCH')
    expect(await bootstrapOnly.resolve(issued.cookie, options)).toBeNull()
    expect(await bootstrapOnly.rotate(issued.cookie)).toBeNull()
  })

  it('revokes a mismatched row when rotation is the first read', async () => {
    const issued = await issue()
    await pool.query("UPDATE ok_console.sessions SET authentication_method = 'Bootstrap'")
    const bootstrapOnly = storeFor(['Bootstrap'])

    await expect(bootstrapOnly.rotate(issued.cookie)).rejects.toMatchObject<Partial<SessionStoreError>>({ code: 'SESSION_METHOD_MISMATCH' })
    const row = await pool.query('SELECT revoked_at, revoke_reason FROM ok_console.sessions')
    expect(row.rowCount).toBe(1)
    expect(row.rows[0].revoked_at).not.toBeNull()
    expect(row.rows[0].revoke_reason).toBe('METHOD_MISMATCH')
  })

  it.each([
    ['rejects a restored Local session when Local is disabled', [], 'Local', false],
    ['keeps a restored Local session when Local is enabled', ['Local'], 'Local', true],
    ['rejects a restored OIDC session under an empty method set', [], 'OIDC', false],
  ])('%s', async (_case, allowed, method, accepted) => {
    const issued = await issueAs(method as string)
    const modeStore = storeFor(allowed as string[])
    const resolved = await modeStore.resolve(issued.cookie, { touch: false })
    const decision = await modeStore.authorize(issued.cookie, request)
    const rotated = await modeStore.rotate(issued.cookie)
    if (accepted) {
      expect(resolved).toMatchObject({ subject: { method } })
      expect(decision.allowed).toBe(true)
      expect(rotated).not.toBeNull()
    } else {
      expect(resolved).toBeNull()
      expect(decision).toMatchObject({ allowed: false, reason: 'INVALID_CONTEXT' })
      expect(rotated).toBeNull()
    }
  })

  it('refuses to issue a session for a method the mode does not enable', async () => {
    await expect(storeFor(['Bootstrap']).create({ subject, scope, permissions, authorizationRevision: 'mapping-revision-7' }))
      .rejects.toMatchObject<Partial<SessionStoreError>>({ code: 'INVALID_INPUT' })
    expect((await pool.query('SELECT count(*)::int AS count FROM ok_console.sessions')).rows[0].count).toBe(0)
  })

  it('fails closed when the envelope key is unavailable', async () => {
    const issued = await issue()
    const wrongCodec = new SessionEnvelopeCodec({ primaryKeyId: 'key-2', keys: { 'key-2': keyTwo } })
    const wrongKeyStore = new PostgresSessionStore({ allowedMethods: ['OIDC', 'BreakGlass', 'Bootstrap', 'Local'], pool, codec: wrongCodec, deploymentEpoch: 'epoch-test-1' })

    await expect(wrongKeyStore.resolve(issued.cookie, { touch: false })).rejects.toMatchObject<Partial<SessionStoreError>>({
      code: 'DECRYPT_FAILED',
    })
  })

  it('requires a current authorization revision and touches only allowed requests', async () => {
    const issued = await issue()
    const before = await pool.query('SELECT idle_expires_at FROM ok_console.sessions WHERE revoked_at IS NULL')
    await waitForDatabaseTimePast('SELECT issued_at FROM ok_console.sessions WHERE revoked_at IS NULL')

    const unverified = await store.authorize(issued.cookie, {
      permission: 'platform.read',
      environmentId: scope.environmentId,
    })
    const staleStore = new PostgresSessionStore({
      allowedMethods: ['OIDC', 'BreakGlass', 'Bootstrap', 'Local'],
      pool,
      codec,
      deploymentEpoch: 'epoch-test-1',
      authorizationRevisionValidator: async () => false,
    })
    const stale = await staleStore.authorize(issued.cookie, {
      permission: 'platform.read',
      environmentId: scope.environmentId,
    })
    const currentStore = new PostgresSessionStore({
      allowedMethods: ['OIDC', 'BreakGlass', 'Bootstrap', 'Local'],
      pool,
      codec,
      deploymentEpoch: 'epoch-test-1',
      authorizationRevisionValidator: async ({ revision }) => revision === 'mapping-revision-7',
    })
    const allowed = await currentStore.authorize(issued.cookie, {
      permission: 'platform.read',
      environmentId: scope.environmentId,
    })
    const after = await pool.query('SELECT idle_expires_at FROM ok_console.sessions WHERE revoked_at IS NULL')

    expect(unverified.reason).toBe('AUTHORIZATION_REVISION_UNVERIFIED')
    expect(stale.reason).toBe('AUTHORIZATION_REVISION_STALE')
    expect(allowed.allowed).toBe(true)
    expect(after.rows[0].idle_expires_at.getTime()).toBeGreaterThan(before.rows[0].idle_expires_at.getTime())
  })

  describe('authorizeContext', () => {
    const read = { permission: 'evidence.read', environmentId: scope.environmentId, tenantId: scope.tenantIds[0] }
    const start = { additionalPermissions: ['clusters.read'] }
    const denied = (reason: string) => ({ decision: { allowed: false, reason, identity: null } })

    beforeEach(() => {
      store = storeFor(['OIDC'])
    })

    it('returns the validated session and scoped decision without extending idle expiry by default', async () => {
      const issued = await issue()
      await pool.query("UPDATE ok_console.sessions SET idle_expires_at = clock_timestamp() + interval '1 minute'")
      const before = await store.resolve(issued.cookie, { touch: false })
      const result = await store.authorizeContext(issued.cookie, read, start)
      expect(result.decision).toMatchObject({ allowed: true, scope })
      expect(result.context).toEqual(before)
      expect(result.context).toMatchObject({
        kind: 'AuthorizationContext', subject, scope, permissions,
        sessionId: expect.stringMatching(/^sha256:/), deploymentEpoch: 'epoch-test-1',
        authorizationRevision: 'mapping-revision-7',
      })
      expect(await store.resolve(issued.cookie, { touch: false })).toEqual(before)
    })

    it.each(['evidence.read', 'clusters.read'])('requires both start permissions when only %s is granted', async (permission) => {
      const partial = await store.create({
        subject, scope, permissions: [permission], authorizationRevision: 'mapping-revision-7',
      })
      expect(await store.authorizeContext(partial.cookie, read, start)).toEqual(denied('PERMISSION_DENIED'))
    })

    it('withholds context for missing, malformed or out-of-scope sessions', async () => {
      const issued = await issue()
      expect(await store.authorizeContext(undefined, read)).toEqual(denied('INVALID_CONTEXT'))
      expect(await store.authorizeContext('__Host-ok_console_session=malformed', read)).toEqual(denied('INVALID_CONTEXT'))
      expect(await store.authorizeContext(issued.cookie, { ...read, tenantId: 'other-tenant' })).toEqual(denied('CROSS_TENANT'))
    })

    it('withholds context for a revoked session', async () => {
      const issued = await issue()
      expect(await store.revoke(issued.cookie)).toBe(true)
      expect(await store.authorizeContext(issued.cookie, read)).toEqual(denied('INVALID_CONTEXT'))
    })

    it.each(['idle', 'absolute'])('withholds context after %s expiry at the database', async (expiry) => {
      const issued = await issue()
      if (expiry === 'idle') {
        await pool.query("UPDATE ok_console.sessions SET idle_expires_at = clock_timestamp() - interval '1 second'")
      } else {
        await pool.query(`UPDATE ok_console.sessions
          SET issued_at = clock_timestamp() - interval '3 seconds',
              idle_expires_at = clock_timestamp() - interval '2 seconds',
              absolute_expires_at = clock_timestamp() - interval '1 second'`)
      }
      expect(await store.authorizeContext(issued.cookie, read)).toEqual(denied('INVALID_CONTEXT'))
    })

    it('rejects the retired cookie after rotation and returns the replacement session identity', async () => {
      const issued = await issue()
      const original = await store.authorizeContext(issued.cookie, read)
      const rotated = await store.rotate(issued.cookie)
      expect(rotated).not.toBeNull()
      expect(await store.authorizeContext(issued.cookie, read)).toEqual(denied('INVALID_CONTEXT'))
      const replacement = await store.authorizeContext(rotated!.cookie, read)
      expect(replacement.decision.allowed).toBe(true)
      expect(replacement.context?.sessionId).not.toBe(original.context?.sessionId)
      expect(replacement.context?.subject).toEqual(subject)
    })

    it.each([
      ['AUTHORIZATION_REVISION_UNVERIFIED', null],
      ['AUTHORIZATION_REVISION_STALE', async () => false],
      ['AUTHORIZATION_REVISION_UNAVAILABLE', async () => { throw new Error('validator unavailable') }],
    ] as const)('returns %s without releasing context or touching the session', async (reason, validator) => {
      const issued = await issue()
      await pool.query("UPDATE ok_console.sessions SET idle_expires_at = clock_timestamp() + interval '1 minute'")
      const before = await store.resolve(issued.cookie, { touch: false })
      store.authorizationRevisionValidator = validator
      expect(await store.authorizeContext(issued.cookie, read, { touch: true })).toEqual(denied(reason))
      expect(await store.resolve(issued.cookie, { touch: false })).toEqual(before)
    })

    it('withholds context when the session changes before an explicitly requested touch', async () => {
      const issued = await issue()
      store.authorizationRevisionValidator = () => store.revoke(issued.cookie)
      expect(await store.authorizeContext(issued.cookie, read, { touch: true })).toEqual(denied('SESSION_CHANGED'))
    })
  })

  it('consumes encrypted OIDC transaction state exactly once across replicas', async () => {
    const firstReplica = new PostgresOidcTransactionStore({ pool, codec, deploymentEpoch: 'epoch-test-1' })
    const secondReplica = new PostgresOidcTransactionStore({ pool, codec, deploymentEpoch: 'epoch-test-1' })
    const transaction = { codeVerifier: 'pkce-verifier', state: 'oauth-state', nonce: 'oidc-nonce' }
    const issued = await firstReplica.create(transaction)
    const stored = await pool.query('SELECT * FROM ok_console.oidc_transactions')

    expect(stored.rowCount).toBe(1)
    expect(JSON.stringify(stored.rows[0])).not.toContain(transaction.codeVerifier)
    expect(JSON.stringify(stored.rows[0])).not.toContain(transaction.state)
    expect(await secondReplica.consume(issued.cookie)).toEqual(transaction)
    expect(await firstReplica.consume(issued.cookie)).toBeNull()
  })

  it('rejects expired OIDC transactions and purges them with a bound', async () => {
    const transactions = new PostgresOidcTransactionStore({ pool, codec, deploymentEpoch: 'epoch-test-1' })
    const issued = await transactions.create({ codeVerifier: 'pkce-verifier', state: 'oauth-state', nonce: 'oidc-nonce' })
    await pool.query(`
      UPDATE ok_console.oidc_transactions
      SET created_at = clock_timestamp() - interval '2 seconds',
          expires_at = clock_timestamp() - interval '1 second'`)

    expect(await transactions.consume(issued.cookie)).toBeNull()
    expect(await transactions.purgeExpired(1)).toBe(1)
  })

  it('shares exceptional-access throttling across replicas without storing usernames', async () => {
    const first = new PostgresLocalAccessThrottle({ pool, pepper: Buffer.alloc(32, 5) })
    const second = new PostgresLocalAccessThrottle({ pool, pepper: Buffer.alloc(32, 5) })
    for (let attempt = 0; attempt < 5; attempt += 1) expect((await first.reserve('recovery-admin')).blocked).toBe(false)
    const before = (await pool.query('SELECT * FROM ok_console.local_access_throttle ORDER BY principal_digest')).rows
    expect(await second.reserve('recovery-admin')).toEqual({ blocked: true })
    expect((await pool.query('SELECT * FROM ok_console.local_access_throttle ORDER BY principal_digest')).rows).toEqual(before)
    expect(JSON.stringify(before)).not.toContain('recovery-admin')
    for (let attempt = 5; attempt < 50; attempt += 1) expect((await first.reserve(`rotating-principal-${attempt}`)).blocked).toBe(false)
    const globalBefore = (await pool.query('SELECT * FROM ok_console.local_access_throttle ORDER BY principal_digest')).rows
    expect(await second.reserve('previously-unseen-principal')).toEqual({ blocked: true })
    expect((await pool.query('SELECT * FROM ok_console.local_access_throttle ORDER BY principal_digest')).rows).toEqual(globalBefore)
  })

  const localAccount = {
    username: 'recovery-admin', enabled: true, salt: Buffer.alloc(16, 1).toString('base64'),
    verifier: Buffer.alloc(32, 2).toString('base64'), identityId: 'local-1', displayName: 'Recovery Admin',
    environmentId: 'prod', tenantIds: ['platform'], permissions: ['platform.read'],
  }
  const localInput = (password = 'wrong') => ({ username: 'recovery-admin', password, reason: 'Emergency recovery attempt' })
  const localVerifier = (throttle: PostgresLocalAccessThrottle) => {
    const derive = vi.fn(async (password: string) => Buffer.alloc(32, password === 'correct' ? 2 : 3))
    const create = vi.fn(() => issue())
    const audit = vi.fn(async () => {})
    return { derive, create, audit, verify: createLocalAccessVerifier({
      mode: 'BreakGlass', accounts: [localAccount], throttle, sessionStore: { create }, derive, audit,
      authorizationRevision: 'revision',
    }) }
  }

  it('releasing one reservation lifts a block only when the remaining failures fall below the limit, once', async () => {
    const throttle = new PostgresLocalAccessThrottle({ pool, pepper: Buffer.alloc(32, 7) })
    const principal = async () => (await pool.query('SELECT failures, blocked_until FROM ok_console.local_access_throttle WHERE principal_digest = $1', [throttle.digest('race-admin')])).rows[0]
    for (let i = 0; i < 3; i++) await throttle.reserve('race-admin')
    const first = await throttle.reserve('race-admin')
    const second = await throttle.reserve('race-admin')
    expect((await principal()).blocked_until).not.toBeNull()
    // The fifth attempt set the block; returning the never-evaluated fourth leaves four failures.
    await throttle.release('race-admin', first)
    expect(await principal()).toEqual({ failures: 4, blocked_until: null })
    await expect(throttle.release('race-admin', first)).resolves.toEqual({ released: false })
    expect((await principal()).failures).toBe(4)
    expect((await throttle.reserve('race-admin')).blocked).toBe(false)
    expect((await principal()).blocked_until).not.toBeNull()
    expect(second.blocked).toBe(false)
  })

  it('returns timed-out KDF attempts without forgiving real failures, so a correct password still works', async () => {
    const throttle = new PostgresLocalAccessThrottle({ pool, pepper: Buffer.alloc(32, 6) })
    const derive = vi.fn(async (password: string) => {
      if (password === 'slow') throw new Error('KDF deadline')
      return Buffer.alloc(32, password === 'correct' ? 2 : 3)
    })
    const create = vi.fn(() => issue())
    const verify = createLocalAccessVerifier({ mode: 'BreakGlass', accounts: [localAccount], throttle, sessionStore: { create }, derive, audit: async () => {}, authorizationRevision: 'revision' })
    const principal = async () => (await pool.query('SELECT failures, blocked_until FROM ok_console.local_access_throttle WHERE principal_digest = $1', [throttle.digest('recovery-admin')])).rows[0]
    for (let i = 0; i < 2; i++) await expect(verify(localInput('wrong'))).rejects.toMatchObject({ code: 'LOCAL_ACCESS_REJECTED' })
    // More timeouts than the principal limit (5): none of them may count.
    for (let i = 0; i < 6; i++) await expect(verify(localInput('slow'))).rejects.toMatchObject({ code: 'LOCAL_ACCESS_UNAVAILABLE', step: 'KDF' })
    expect(await principal()).toEqual({ failures: 2, blocked_until: null })
    // The two real failures still count toward a block: three more wrong passwords block.
    for (let i = 0; i < 3; i++) await expect(verify(localInput('wrong'))).rejects.toMatchObject({ code: 'LOCAL_ACCESS_REJECTED' })
    expect((await principal()).blocked_until).not.toBeNull()
    await pool.query('UPDATE ok_console.local_access_throttle SET failures = 0, blocked_until = NULL')
    await expect(verify(localInput('slow'))).rejects.toMatchObject({ step: 'KDF' })
    await expect(verify(localInput('correct'))).resolves.toBeDefined()
    expect(create).toHaveBeenCalledTimes(1)
  })

  // Four 300ms lock waits plus ~80 SQL round trips and cold HTTP startup
  // exceeded 5s under load; a completed 0.04-CPU run took 10.6s. The 20s budget
  // leaves 9.4s scheduling/cleanup margin. Use a lock cap so the idle cap stays
  // at its normal 5s rather than the 299ms induced by statement_timeout=300.
  it.each(['__global__', 'recovery-admin'])('refuses both password verdicts while %s is row-locked and resumes exact limits', async (lockedPrincipal) => {
    const limitedPool = new pg.Pool({ connectionString, options: '-c lock_timeout=300' })
    const throttle = new PostgresLocalAccessThrottle({ pool: limitedPool, pepper: Buffer.alloc(32, 5) })
    const { verify, derive, create, audit } = localVerifier(throttle)
    const locker = await pool.connect()
    const handler = createLocalAccessHttpHandler({ method: 'Bootstrap', audit: vi.fn(), verifier: verify, expectedOrigin: 'https://console.invalid' })
    const server = createServer((request, response) => {
      void handler({ request, response, pathname: '/api/console/v0/auth/local', correlationId: 'lock-test' })
    })
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
      await pool.query(`
        INSERT INTO ok_console.local_access_throttle (principal_digest, failures, window_started_at)
        SELECT unnest($1::text[]), 0, clock_timestamp()`,
      [[throttle.globalDigest(), throttle.digest('recovery-admin')]])
      await locker.query('BEGIN')
      await locker.query('SELECT * FROM ok_console.local_access_throttle WHERE principal_digest = $1 FOR UPDATE', [lockedPrincipal === '__global__' ? throttle.globalDigest() : throttle.digest(lockedPrincipal)])
      for (const password of ['wrong', 'correct']) {
        await expect(verify(localInput(password))).rejects.toMatchObject({
          code: 'LOCAL_ACCESS_UNAVAILABLE', step: 'THROTTLE_RESERVE', cause: { code: expect.stringMatching(/^(PG_LOCK_TIMEOUT|PG_STATEMENT_TIMEOUT)$/) },
        })
        const address = server.address() as { port: number }
        const response = await fetch(`http://127.0.0.1:${address.port}/api/console/v0/auth/local`, {
          method: 'POST', headers: { origin: 'https://console.invalid', 'content-type': 'application/json' },
          body: JSON.stringify(localInput(password)),
        })
        expect(response.status).toBe(503)
        expect(response.headers.get('set-cookie')).toBeNull()
        expect(await response.json()).toMatchObject({ error: { code: 'LOCAL_ACCESS_UNAVAILABLE' } })
      }
      expect(log.mock.calls.map(call => JSON.parse(call[0]))).toEqual([
        expect.objectContaining({ cause: 'THROTTLE_RESERVE', errorCode: expect.stringMatching(/^(PG_LOCK_TIMEOUT|PG_STATEMENT_TIMEOUT)$/) }),
        expect.objectContaining({ cause: 'THROTTLE_RESERVE', errorCode: expect.stringMatching(/^(PG_LOCK_TIMEOUT|PG_STATEMENT_TIMEOUT)$/) }),
      ])
      expect(derive).not.toHaveBeenCalled()
      expect(create).not.toHaveBeenCalled()
      expect((await pool.query('SELECT count(*)::int AS count FROM ok_console.sessions')).rows[0].count).toBe(0)
      await locker.query('ROLLBACK')
      expect((await pool.query('SELECT failures FROM ok_console.local_access_throttle')).rows.map(row => row.failures)).toEqual([0, 0])
      for (let i = 0; i < 5; i++) await expect(verify(localInput())).rejects.toMatchObject({ code: 'LOCAL_ACCESS_REJECTED' })
      expect(derive).toHaveBeenCalledTimes(5)
      const before = (await pool.query('SELECT * FROM ok_console.local_access_throttle ORDER BY principal_digest')).rows
      expect(before.map(row => row.failures)).toEqual([5, 5])
      await expect(verify(localInput('correct'))).rejects.toMatchObject({ code: 'LOCAL_ACCESS_REJECTED' })
      expect(derive).toHaveBeenCalledTimes(5)
      expect(create).not.toHaveBeenCalled()
      expect(audit).toHaveBeenLastCalledWith(expect.objectContaining({ cause: 'THROTTLED' }))
      expect((await pool.query('SELECT * FROM ok_console.local_access_throttle ORDER BY principal_digest')).rows).toEqual(before)
    } finally {
      log.mockRestore()
      server.closeAllConnections()
      await new Promise<void>(resolve => server.close(() => resolve()))
      await locker.query('ROLLBACK')
      locker.release()
      await limitedPool.end()
    }
  }, 20000)

  it('keeps the reservation and refuses a session when success release times out', async () => {
    const limitedPool = new pg.Pool({ connectionString, options: '-c statement_timeout=300' })
    const throttle = new PostgresLocalAccessThrottle({ pool: limitedPool, pepper: Buffer.alloc(32, 5) })
    const locker = await pool.connect()
    const create = vi.fn(() => issue())
    const verify = createLocalAccessVerifier({
      mode: 'BreakGlass', accounts: [localAccount], throttle, sessionStore: { create },
      authorizationRevision: 'revision',
      derive: async () => {
        await locker.query('BEGIN')
        await locker.query('SELECT * FROM ok_console.local_access_throttle WHERE principal_digest = $1 FOR UPDATE', [throttle.globalDigest()])
        return Buffer.alloc(32, 2)
      },
    })
    try {
      await expect(verify(localInput('correct'))).rejects.toMatchObject({
        code: 'LOCAL_ACCESS_UNAVAILABLE', step: 'THROTTLE_RESET', cause: { code: expect.stringMatching(/^(PG_LOCK_TIMEOUT|PG_STATEMENT_TIMEOUT)$/) },
      })
      expect(create).not.toHaveBeenCalled()
      await locker.query('ROLLBACK')
      expect((await pool.query('SELECT failures FROM ok_console.local_access_throttle')).rows.map(row => row.failures)).toEqual([1, 1])
      expect((await pool.query('SELECT count(*)::int AS count FROM ok_console.sessions')).rows[0].count).toBe(0)
    } finally {
      await locker.query('ROLLBACK')
      locker.release()
      await limitedPool.end()
    }
  })

  it('keeps the 15-minute window and database-time block arithmetic', async () => {
    const throttle = new PostgresLocalAccessThrottle({ pool, pepper: Buffer.alloc(32, 5) })
    await throttle.reserve('recovery-admin')
    await pool.query("UPDATE ok_console.local_access_throttle SET window_started_at = clock_timestamp() - interval '16 minutes', failures = 4")
    await throttle.reserve('recovery-admin')
    const reset = (await pool.query("SELECT failures, window_started_at, clock_timestamp() - window_started_at < interval '5 seconds' AS recent FROM ok_console.local_access_throttle WHERE principal_digest = $1", [throttle.digest('recovery-admin')])).rows[0]
    expect(reset.failures).toBe(1)
    expect(reset.recent).toBe(true)
    for (let i = 0; i < 3; i++) await throttle.reserve('recovery-admin')
    const before = (await pool.query('SELECT clock_timestamp() AS now')).rows[0].now.getTime()
    await throttle.reserve('recovery-admin')
    const after = (await pool.query('SELECT clock_timestamp() AS now')).rows[0].now.getTime()
    const row = (await pool.query('SELECT failures, window_started_at, blocked_until FROM ok_console.local_access_throttle WHERE principal_digest = $1', [throttle.digest('recovery-admin')])).rows[0]
    expect(row.failures).toBe(5)
    expect(row.window_started_at).toEqual(reset.window_started_at)
    expect(row.blocked_until.getTime()).toBeGreaterThanOrEqual(before + 15 * 60 * 1000)
    expect(row.blocked_until.getTime()).toBeLessThanOrEqual(after + 15 * 60 * 1000)
  })

  it('serializes concurrent reservations and stops exactly at each limit', async () => {
    const throttle = new PostgresLocalAccessThrottle({ pool, pepper: Buffer.alloc(32, 5) })
    const principal = await Promise.all(Array.from({ length: 12 }, () => throttle.reserve('recovery-admin')))
    expect(principal.filter(item => !item.blocked)).toHaveLength(5)
    const rotating = await Promise.all(Array.from({ length: 55 }, (_, i) => throttle.reserve(`rotating-${i}`)))
    expect(rotating.filter(item => !item.blocked)).toHaveLength(45)
    expect((await pool.query('SELECT failures FROM ok_console.local_access_throttle WHERE principal_digest = $1', [throttle.globalDigest()])).rows[0].failures).toBe(50)
  })

  it('counts and audits global-name aliases as ordinary principals', async () => {
    const throttle = new PostgresLocalAccessThrottle({ pool, pepper: Buffer.alloc(32, 5) })
    const { verify, derive, audit } = localVerifier(throttle)
    for (const username of ['__global__', '＿＿ＧＬＯＢＡＬ＿＿']) {
      await expect(verify({ ...localInput(), username })).rejects.toMatchObject({ code: 'LOCAL_ACCESS_REJECTED' })
    }
    expect(derive).toHaveBeenCalledTimes(2)
    expect(audit).toHaveBeenLastCalledWith(expect.objectContaining({ principal: '__global__', cause: 'INVALID_CREDENTIAL' }))
    expect((await pool.query('SELECT failures FROM ok_console.local_access_throttle')).rows.map(row => row.failures)).toEqual([2, 2])
  })

  it('50 successful logins release global budget and never block', async () => {
    const throttle = new PostgresLocalAccessThrottle({ pool, pepper: Buffer.alloc(32, 5) })
    const { verify, create } = localVerifier(throttle)
    for (let i = 0; i < 50; i++) await expect(verify(localInput('correct'))).resolves.toHaveProperty('cookie')
    expect(create).toHaveBeenCalledTimes(50)
    expect((await pool.query('SELECT principal_digest, failures, blocked_until FROM ok_console.local_access_throttle')).rows)
      .toEqual(expect.arrayContaining([
        { principal_digest: throttle.globalDigest(), failures: 0, blocked_until: null },
        { principal_digest: throttle.digest('recovery-admin'), failures: 0, blocked_until: null },
      ]))
  }, 30000)

  it('releases a successful threshold reservation and never decrements another window', async () => {
    const throttle = new PostgresLocalAccessThrottle({ pool, pepper: Buffer.alloc(32, 5) })
    for (let i = 0; i < 49; i++) await throttle.reserve(`principal-${i}`)
    const reservation = await throttle.reserve('recovery-admin')
    await throttle.success('recovery-admin', reservation)
    expect((await pool.query('SELECT failures, blocked_until FROM ok_console.local_access_throttle WHERE principal_digest = $1', [throttle.globalDigest()])).rows[0])
      .toEqual({ failures: 49, blocked_until: null })
    await pool.query("UPDATE ok_console.local_access_throttle SET window_started_at = clock_timestamp() - interval '16 minutes', blocked_until = NULL")
    const fresh = await throttle.reserve('recovery-admin')
    await throttle.success('recovery-admin', reservation)
    expect((await pool.query('SELECT failures FROM ok_console.local_access_throttle WHERE principal_digest = $1', [throttle.globalDigest()])).rows[0].failures).toBe(1)
    await throttle.success('recovery-admin', fresh)
    await throttle.success('recovery-admin', fresh)
    expect((await pool.query('SELECT failures FROM ok_console.local_access_throttle WHERE principal_digest = $1', [throttle.globalDigest()])).rows[0].failures).toBe(0)
  }, 30000)

  // Promise barriers control KDF and transaction progress; polling observes real PG locks.
  const barrier = () => {
    let resolve!: () => void
    const promise = new Promise<void>(r => { resolve = r })
    return { promise, resolve }
  }
  const waitForReserveLock = async () => {
    const deadline = Date.now() + 800
    while (Date.now() < deadline) {
      const result = await pool.query(`SELECT 1 FROM pg_stat_activity
        WHERE wait_event_type = 'Lock' AND query LIKE '%ORDER BY principal_digest FOR UPDATE%'
          AND pid <> pg_backend_pid()`)
      if (result.rowCount) return
      await new Promise(resolve => setTimeout(resolve, 2))
    }
    throw new Error('reserve did not queue on the ordered locking SELECT')
  }

  it.each(['reset', 'blocked', 'delete'])('queued reserve versus concurrent success: %s', async action => {
    const throttle = new PostgresLocalAccessThrottle({ pool, pepper: Buffer.alloc(32, 5) })
    for (let i = 0; i < 4; i++) await throttle.reserve('recovery-admin')
    const locker = await pool.connect()
    const { verify, derive, audit } = localVerifier(throttle)
    let pending: Promise<unknown> | undefined
    try {
      await locker.query('BEGIN ISOLATION LEVEL READ COMMITTED')
      await locker.query(`SELECT principal_digest FROM ok_console.local_access_throttle
        WHERE principal_digest = ANY($1::text[]) ORDER BY principal_digest FOR UPDATE`,
      [[throttle.digest('recovery-admin'), throttle.globalDigest()].sort()])
      pending = verify(localInput()).catch(error => error)
      await waitForReserveLock()
      if (action === 'delete') {
        await locker.query('DELETE FROM ok_console.local_access_throttle WHERE principal_digest = $1', [throttle.digest('recovery-admin')])
      } else if (action === 'reset') {
        await locker.query(`UPDATE ok_console.local_access_throttle SET failures = 0, blocked_until = NULL,
          window_started_at = clock_timestamp() WHERE principal_digest = $1`, [throttle.digest('recovery-admin')])
        await locker.query('UPDATE ok_console.local_access_throttle SET failures = failures - 1 WHERE principal_digest = $1', [throttle.globalDigest()])
      } else {
        await locker.query(`UPDATE ok_console.local_access_throttle SET failures = 5,
          blocked_until = clock_timestamp() + interval '15 minutes' WHERE principal_digest = $1`, [throttle.digest('recovery-admin')])
      }
      await locker.query('COMMIT')
      const result = await pending
      if (action === 'delete') {
        expect(result).toMatchObject({ code: 'LOCAL_ACCESS_UNAVAILABLE', step: 'THROTTLE_RESERVE' })
        expect(derive).not.toHaveBeenCalled()
        expect((await pool.query('SELECT failures FROM ok_console.local_access_throttle')).rows).toEqual([{ failures: 4 }])
      } else {
        expect(result).toMatchObject({ code: 'LOCAL_ACCESS_REJECTED' })
        expect(derive).toHaveBeenCalledTimes(action === 'reset' ? 1 : 0)
        expect(audit).toHaveBeenLastCalledWith(expect.objectContaining({ cause: action === 'reset' ? 'INVALID_CREDENTIAL' : 'THROTTLED' }))
        expect((await pool.query('SELECT failures FROM ok_console.local_access_throttle WHERE principal_digest = $1', [throttle.digest('recovery-admin')])).rows[0].failures).toBe(action === 'reset' ? 1 : 5)
      }
    } finally {
      await locker.query('ROLLBACK'); locker.release(); await pending
    }
  })

  it.each([
    ['Postgres, MDY', 'America/Havana'], ['SQL, DMY', 'Asia/Kolkata'], ['ISO, MDY', 'UTC'],
  ])('releases 50 successes under DateStyle %s / %s and permits the next', async (style, zone) => {
    const settingsPool = new pg.Pool({ connectionString, options: `-c DateStyle=${style.replaceAll(' ', '')} -c TimeZone=${zone}` })
    try {
      const throttle = new PostgresLocalAccessThrottle({ pool: settingsPool, pepper: Buffer.alloc(32, 5) })
      const { verify } = localVerifier(throttle)
      for (let i = 0; i < 50; i++) await expect(verify(localInput('correct'))).resolves.toHaveProperty('cookie')
      expect((await pool.query('SELECT failures FROM ok_console.local_access_throttle WHERE principal_digest = $1', [throttle.globalDigest()])).rows[0].failures).toBe(0)
      await expect(verify(localInput('correct'))).resolves.toHaveProperty('cookie')
    } finally { await settingsPool.end() }
  }, 30000)

  it('audits a blocked attempt promptly while the global row lock is held', async () => {
    const throttle = new PostgresLocalAccessThrottle({ pool, pepper: Buffer.alloc(32, 5) })
    for (let i = 0; i < 5; i++) await throttle.reserve('recovery-admin')
    const locker = await pool.connect()
    const { verify, derive, audit } = localVerifier(throttle)
    try {
      await locker.query('BEGIN')
      await locker.query('SELECT 1 FROM ok_console.local_access_throttle WHERE principal_digest = $1 FOR UPDATE', [throttle.globalDigest()])
      const start = Date.now()
      await expect(verify(localInput())).rejects.toMatchObject({ code: 'LOCAL_ACCESS_REJECTED' })
      expect(Date.now() - start).toBeLessThan(300)
      expect(derive).not.toHaveBeenCalled()
      expect(audit).toHaveBeenCalledWith(expect.objectContaining({ cause: 'THROTTLED' }))
    } finally { await locker.query('ROLLBACK'); locker.release() }
  })

  it('holds in-flight correct budget at global 49 until KDF finishes', async () => {
    const throttle = new PostgresLocalAccessThrottle({ pool, pepper: Buffer.alloc(32, 5) })
    for (let i = 0; i < 49; i++) await throttle.reserve(`unknown-${i}`)
    const entered = barrier(), finish = barrier()
    const audit = vi.fn(async () => {})
    const verify = createLocalAccessVerifier({ mode: 'BreakGlass', accounts: [localAccount], throttle,
      sessionStore: { create: () => issue() }, audit, derive: async () => { entered.resolve(); await finish.promise; return Buffer.alloc(32, 2) } })
    const first = verify(localInput('correct'))
    try {
      await entered.promise
      await expect(verify(localInput('correct'))).rejects.toMatchObject({ code: 'LOCAL_ACCESS_REJECTED' })
      expect(audit).toHaveBeenLastCalledWith(expect.objectContaining({ cause: 'THROTTLED' }))
      expect((await pool.query('SELECT failures FROM ok_console.local_access_throttle WHERE principal_digest = $1', [throttle.globalDigest()])).rows[0].failures).toBe(50)
    } finally { finish.resolve(); await first }
    expect((await pool.query('SELECT failures FROM ok_console.local_access_throttle WHERE principal_digest = $1', [throttle.globalDigest()])).rows[0].failures).toBe(49)
  })

  it.each(['load', 'own-reservation-reset', 'non-owned-reset'])('caps peak principal counts at 5 and preserves each block deadline during 150 wrong and 3 correct logins (%s)', async scenario => {
    const throttle = new PostgresLocalAccessThrottle({ pool, pepper: Buffer.alloc(32, 5) })
    let next = 0, peak = 0, lastDeadline: number | null = null, samples = 0, ownedResets = 0
    // Serialize observations with settlement so a sample cannot straddle an owned reset.
    // Reservations and KDFs still race normally.
    let observation = Promise.resolve()
    const observe = <T,>(fn: () => Promise<T>): Promise<T> => {
      const result = observation.then(fn)
      observation = result.then(() => {}, () => {})
      return result
    }
    const settle = throttle.success.bind(throttle)
    throttle.success = (username: string, reservation: { principalBlock: string | null, globalWindow: string }) => observe(async () => {
      const result = await settle(username, reservation)
      if (!result.refused && reservation.principalBlock !== null) {
        ownedResets++
        lastDeadline = null // A successful correct attempt cleared its own block.
      }
      return result
    })
    const sample = () => observe(async () => {
      const row = (await pool.query('SELECT failures, blocked_until FROM ok_console.local_access_throttle WHERE principal_digest = $1', [throttle.digest('recovery-admin')])).rows[0]
      if (!row) return
      samples++; peak = Math.max(peak, row.failures)
      expect(row.failures).toBeLessThanOrEqual(5)
      const deadline = row.blocked_until?.getTime() ?? null
      if (lastDeadline !== null && Date.now() < lastDeadline) expect(deadline).toBe(lastDeadline)
      if (deadline !== null) lastDeadline = deadline
    })
    const start = Date.now()
    if (scenario === 'load') {
      const { verify } = localVerifier(throttle)
      const jobs = Array.from({ length: 150 }, () => 'wrong')
      for (const at of [0, 40, 80]) jobs.splice(at, 0, 'correct')
      await Promise.all(Array.from({ length: 8 }, async () => {
        while (next < jobs.length) {
          const password = jobs[next++]
          try { await verify(localInput(password)) } catch (error) { expect(error).toMatchObject({ code: 'LOCAL_ACCESS_REJECTED' }) }
          await sample()
        }
      }))
    } else {
      // The same observer is exercised with both ownership schedules deterministically.
      if (scenario === 'own-reservation-reset') {
        for (let i = 0; i < 4; i++) await throttle.reserve('recovery-admin')
        const verify = createLocalAccessVerifier({ mode: 'BreakGlass', accounts: [localAccount], throttle,
          sessionStore: { create: () => issue() }, derive: async () => { await sample(); return Buffer.alloc(32, 2) } })
        await expect(verify(localInput('correct'))).resolves.toHaveProperty('cookie')
        expect(ownedResets).toBe(1)
      } else {
        const reservation = await throttle.reserve('recovery-admin')
        for (let i = 0; i < 4; i++) await throttle.reserve('recovery-admin')
        await sample()
        await expect(throttle.success('recovery-admin', reservation)).resolves.toEqual({ refused: true })
        expect(ownedResets).toBe(0)
      }
      await sample()
    }
    expect(samples).toBeGreaterThan(0); expect(peak).toBe(5)
    expect(Date.now() - start).toBeLessThan(10000)
    console.log(`THROTTLE_LOAD scenario=${scenario} ${scenario === 'load' ? 'wrong=150 correct=3 concurrency=8' : 'deterministic=true'} samples=${samples} peak=${peak} ownedResets=${ownedResets} ms=${Date.now() - start}`)
  }, 15000)

  it.each([['rotate', 'terminate'], ['revoke', 'terminate'], ['rotate', 'idle'], ['revoke', 'idle']])('contains session transaction errors between statements in an isolated process: %s %s', async (operation, mode) => {
    const child = spawn(process.execPath, ['bff/test-fixtures/sessionR4.mjs', operation, mode], { env: process.env })
    let stdout = '', stderr = ''
    child.stdout.on('data', chunk => { stdout += chunk })
    child.stderr.on('data', chunk => { stderr += chunk })
    const code = await new Promise(resolve => child.on('exit', resolve))
    expect({ code, stderr }).toEqual({ code: 0, stderr: '' })
    expect(JSON.parse(stdout.trim())).toEqual({ alive: true, fired: true, code: 'STORE_UNAVAILABLE',
      errorCode: mode === 'terminate' ? 'PG_CONNECTION_TERMINATED' : 'PG_IDLE_TRANSACTION_TIMEOUT',
      failedPoolCount: 0, nextWorks: true })
  }, 30000)

  it.each(['terminate-reserve', 'idle-reserve', 'terminate-reset', 'idle-reset', 'pool'])('contains real pg errors in an isolated HTTP process: %s', async scenario => {
    const child = spawn(process.execPath, ['bff/test-fixtures/throttleR3.mjs', scenario], { env: process.env })
    let stdout = '', stderr = ''
    child.stdout.on('data', chunk => { stdout += chunk })
    child.stderr.on('data', chunk => { stderr += chunk })
    const code = await new Promise(resolve => child.on('exit', resolve))
    expect({ code, stderr }).toMatchObject({ code: 0 })
    const result = JSON.parse(stdout.trim())
    expect(result.alive).toBe(true)
    if (scenario === 'pool') {
      expect(result).toMatchObject({ status: 200, body: { answer: 42 } })
      expect(JSON.parse(stderr.trim())).toEqual({ event: 'PG_POOL_FAILED', errorCode: 'PG_CONNECTION_TERMINATED' })
    } else {
      expect(result).toMatchObject({ status: 503, cookie: null, sessions: 0, fired: true,
        kdf: scenario.endsWith('reset') ? 1 : 0, body: { error: { code: 'LOCAL_ACCESS_UNAVAILABLE' } } })
      expect(JSON.parse(stderr.trim())).toMatchObject({ cause: scenario.endsWith('reset') ? 'THROTTLE_RESET' : 'THROTTLE_RESERVE',
        errorCode: scenario.startsWith('idle') ? 'PG_IDLE_TRANSACTION_TIMEOUT' : 'PG_CONNECTION_TERMINATED' })
    }
  }, 10000)

  it.each([false, true])('N9 refuses an in-flight correct login without clearing another attempt block (audit failure=%s)', async auditFails => {
    const throttle = new PostgresLocalAccessThrottle({ pool, pepper: Buffer.alloc(32, 5) })
    const entered = barrier(), finish = barrier()
    const { verify: wrong } = localVerifier(throttle)
    const create = vi.fn(() => issue()), audit = vi.fn(async () => { if (auditFails) throw new Error('audit unavailable') })
    for (let i = 0; i < 2; i++) await expect(wrong(localInput())).rejects.toMatchObject({ code: 'LOCAL_ACCESS_REJECTED' })
    const verify = createLocalAccessVerifier({ mode: 'BreakGlass', accounts: [localAccount], throttle, sessionStore: { create }, audit,
      derive: async () => { entered.resolve(); await finish.promise; return Buffer.alloc(32, 2) } })
    const pending = verify(localInput('correct')).catch(error => error)
    try {
      await entered.promise
      for (let i = 0; i < 2; i++) await expect(wrong(localInput())).rejects.toMatchObject({ code: 'LOCAL_ACCESS_REJECTED' })
      const before = (await pool.query('SELECT * FROM ok_console.local_access_throttle WHERE principal_digest = $1', [throttle.digest('recovery-admin')])).rows[0]
      expect(before.failures).toBe(5); expect(before.blocked_until).not.toBeNull()
      finish.resolve()
      expect(await pending).toMatchObject({ code: auditFails ? 'LOCAL_ACCESS_UNAVAILABLE' : 'LOCAL_ACCESS_REJECTED' })
      expect(create).not.toHaveBeenCalled()
      expect(audit).toHaveBeenCalledWith(expect.objectContaining({ outcome: 'Denied', cause: 'THROTTLED' }))
      expect((await pool.query('SELECT * FROM ok_console.local_access_throttle WHERE principal_digest = $1', [throttle.digest('recovery-admin')])).rows[0]).toEqual(before)
      expect((await pool.query('SELECT failures FROM ok_console.local_access_throttle WHERE principal_digest = $1', [throttle.globalDigest()])).rows[0].failures).toBe(4)
      for (let i = 0; i < 6; i++) await expect(wrong(localInput())).rejects.toMatchObject({ code: 'LOCAL_ACCESS_REJECTED' })
    } finally { finish.resolve(); await pending }
  })

  it('permits a correct fifth attempt to reset the block owned by its reservation', async () => {
    const throttle = new PostgresLocalAccessThrottle({ pool, pepper: Buffer.alloc(32, 5) })
    for (let i = 0; i < 4; i++) await throttle.reserve('recovery-admin')
    const { verify } = localVerifier(throttle)
    await expect(verify(localInput('correct'))).resolves.toHaveProperty('cookie')
    expect((await pool.query('SELECT failures, blocked_until FROM ok_console.local_access_throttle WHERE principal_digest = $1', [throttle.digest('recovery-admin')])).rows[0]).toEqual({ failures: 0, blocked_until: null })
  })

  it('resets an expired principal block after a correct in-flight attempt', async () => {
    const throttle = new PostgresLocalAccessThrottle({ pool, pepper: Buffer.alloc(32, 5) })
    const reservation = await throttle.reserve('recovery-admin')
    await pool.query("UPDATE ok_console.local_access_throttle SET failures = 5, blocked_until = clock_timestamp() - interval '1 second' WHERE principal_digest = $1", [throttle.digest('recovery-admin')])
    await expect(throttle.success('recovery-admin', reservation)).resolves.toEqual({ refused: false })
    expect((await pool.query('SELECT failures, blocked_until FROM ok_console.local_access_throttle WHERE principal_digest = $1', [throttle.digest('recovery-admin')])).rows[0]).toEqual({ failures: 0, blocked_until: null })
  })

  it('C3 success observes block expiry after waiting on both row locks', async () => {
    const throttle = new PostgresLocalAccessThrottle({ pool, pepper: Buffer.alloc(32, 5) })
    const reservation = await throttle.reserve('recovery-admin')
    const locker = await pool.connect()
    let pending: Promise<unknown> | undefined
    try {
      await locker.query('BEGIN')
      await locker.query("UPDATE ok_console.local_access_throttle SET failures = 5, blocked_until = clock_timestamp() + interval '400 milliseconds' WHERE principal_digest = $1", [throttle.digest('recovery-admin')])
      pending = throttle.success('recovery-admin', reservation)
      // Observed later by `await pending`; this only keeps an early lock timeout from
      // surfacing as an unhandled rejection while the test is still waiting.
      pending.catch(() => {})
      await waitForReserveLock()
      // The seeded deadline is visible only inside the locker's open transaction.
      await waitForDatabaseTimePast('SELECT blocked_until FROM ok_console.local_access_throttle WHERE principal_digest = $1', [throttle.digest('recovery-admin')], locker)
      await locker.query('COMMIT')
      expect(await pending).toEqual({ refused: false })
      expect((await pool.query('SELECT failures, blocked_until FROM ok_console.local_access_throttle WHERE principal_digest = $1', [throttle.digest('recovery-admin')])).rows[0]).toEqual({ failures: 0, blocked_until: null })
    } finally { await locker.query('ROLLBACK'); locker.release(); await pending }
  })

  it('C3 takes its instant after waiting on locks across a window rollover', async () => {
    const throttle = new PostgresLocalAccessThrottle({ pool, pepper: Buffer.alloc(32, 5) })
    await throttle.reserve('recovery-admin')
    await pool.query("UPDATE ok_console.local_access_throttle SET failures = 5, blocked_until = NULL, window_started_at = clock_timestamp() - interval '15 minutes' + interval '400 milliseconds'")
    const locker = await pool.connect()
    let pending: Promise<unknown> | undefined
    try {
      await locker.query('BEGIN')
      await locker.query('SELECT * FROM ok_console.local_access_throttle ORDER BY principal_digest FOR UPDATE')
      pending = throttle.reserve('recovery-admin')
      // Observed later by `await pending`; this only keeps an early lock timeout from
      // surfacing as an unhandled rejection while the test is still waiting.
      pending.catch(() => {})
      await waitForReserveLock()
      await waitForDatabaseTimePast("SELECT max(window_started_at) + interval '15 minutes' FROM ok_console.local_access_throttle", [], locker)
      await locker.query('COMMIT')
      await pending
      expect((await pool.query('SELECT failures FROM ok_console.local_access_throttle')).rows).toEqual([{ failures: 1 }, { failures: 1 }])
    } finally { await locker.query('ROLLBACK'); locker.release(); await pending }
  })

  it('T1 bounds a real held row lock near one second and restores transaction-local defaults on the same connection', async () => {
    const limited = new pg.Pool({ connectionString, max: 1, statement_timeout: 5000 })
    const throttle = new PostgresLocalAccessThrottle({ pool: limited, pepper: Buffer.alloc(32, 5) })
    const defaults = (await limited.query("SELECT current_setting('lock_timeout') AS lock, current_setting('idle_in_transaction_session_timeout') AS idle, pg_backend_pid() AS pid")).rows[0]
    const locker = await pool.connect()
    try {
      await throttle.reserve('recovery-admin')
      expect((await limited.query("SELECT current_setting('lock_timeout') AS lock, current_setting('idle_in_transaction_session_timeout') AS idle, pg_backend_pid() AS pid")).rows[0]).toEqual(defaults)
      expect((await limited.query('SHOW lock_timeout')).rows[0].lock_timeout).toBe(defaults.lock)
      expect((await limited.query('SHOW idle_in_transaction_session_timeout')).rows[0].idle_in_transaction_session_timeout).toBe(defaults.idle)
      await locker.query('BEGIN')
      await locker.query('SELECT * FROM ok_console.local_access_throttle ORDER BY principal_digest FOR UPDATE')
      const start = Date.now()
      const rejected = throttle.reserve('recovery-admin')
      await expect(rejected).rejects.toMatchObject({ code: 'PG_LOCK_TIMEOUT' })
      expect(startErrorCode(await rejected.catch(error => error))).toBe('PG_LOCK_TIMEOUT')
      expect(Date.now() - start).toBeGreaterThanOrEqual(850)
      expect(Date.now() - start).toBeLessThan(2500)
    } finally { await locker.query('ROLLBACK'); locker.release(); await limited.end() }
  }, 10000)

  it('N2 retains stricter real server timeouts inside a transaction', async () => {
    const limited = new pg.Pool({ connectionString, max: 1, statement_timeout: 5000, options: '-c lock_timeout=80 -c idle_in_transaction_session_timeout=150' })
    const observed: unknown[] = []
    const throttle = new PostgresLocalAccessThrottle({ pool: limited, pepper: Buffer.alloc(32, 5), afterStatement: async ({ client, sql }: { client: pg.PoolClient, sql: string }) => {
      if (sql.includes('set_config')) observed.push((await client.query("SELECT current_setting('lock_timeout') AS lock, current_setting('idle_in_transaction_session_timeout') AS idle")).rows[0])
    } })
    try { await throttle.reserve('reader'); expect(observed).toEqual([{ lock: '80ms', idle: '150ms' }]) }
    finally { await limited.end() }
  })

  it('persists credential-free exceptional-access audit Evidence using database time', async () => {
    const audit = new PostgresLocalAccessAudit({ pool, pepper: Buffer.alloc(32, 5) })
    await audit.record({ principal: 'recovery-admin', method: 'BreakGlass', outcome: 'Denied',
      cause: 'INVALID_CREDENTIAL', reason: 'Emergency provider recovery', correlationId: 'corr-pg-1' })
    const result = await pool.query('SELECT * FROM ok_console.local_access_audit')
    expect(result.rowCount).toBe(1)
    expect(result.rows[0]).toMatchObject({ authentication_method: 'BreakGlass', outcome: 'Denied', correlation_id: 'corr-pg-1' })
    expect(JSON.stringify(result.rows[0])).not.toContain('recovery-admin')
  })
})
