// @vitest-environment node
import { readFile } from 'node:fs/promises'
import pg from 'pg'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { SessionEnvelopeCodec } from './envelope.mjs'
import { PostgresSessionStore } from './postgresSessionStore.mjs'
import { PostgresLocalAccessThrottle } from './localAccess.mjs'
import { LocalIdentity, ordinaryThrottlePool } from './localIdentity.mjs'
import { totpCode, totpStep } from './totp.mjs'

// OK-260 Local User Management on real PostgreSQL. Disposable database only: tables are truncated.
const url = process.env.OK_CONSOLE_TEST_POSTGRES_URL
const suite = url ? describe : describe.skip
const password = 'Disposable test credential 260!'
const newPassword = 'Replacement test credential 260!'
const scope = { environmentId: 'community-preview', tenantIds: ['platform'] }
const bootstrap = { subject: { id: 'named-bootstrap', method: 'Bootstrap' }, scope, permissions: ['local.users.initialize'], authorizationRevision: 'mapping-1' }
const MIGRATIONS = ['001_console_sessions', '002_oidc_transactions', '003_local_access_throttle', '004_local_access_audit', '005_local_identity', '012_local_user_management', '013_local_gateway_credentials', '014_credential_lifetime_policy', '015_credential_inventory', '016_multiple_credentials', '017_native_access', '021_local_mfa']

suite('OK-260 Local User Management on PostgreSQL', () => {
  let admin, runtime, sessions, identity
  const logged = []
  const status = (promise) => promise.then(() => 200, (error) => error.status)
  // Mandatory Local TOTP: a confirmed factor (sealed as enrolment seals it) and a test clock that moves one step per code.
  const totpSecret = Buffer.alloc(20, 9)
  let now = Date.now()
  const creds = async (username, value = password) => {
    const row = (await admin.query('SELECT id FROM ok_identity.accounts WHERE username=$1', [username])).rows[0]
    if (row) {
      const sealed = identity.sealTotp(row, totpSecret)
      await admin.query('UPDATE ok_identity.accounts SET totp_key_id=$2,totp_secret=$3,totp_confirmed=true WHERE id=$1 AND NOT totp_confirmed', [row.id, sealed.keyId, sealed.ciphertext])
    }
    now += 30_000
    return { username, password: value, code: totpCode(totpSecret, totpStep(now)) }
  }
  const login = async (username, value = password) => sessions.resolve((await identity.login(await creds(username, value), 'test')).cookie)
  const manage = (operation, context, input) => identity.manage(operation, context, input, 'test')
  const account = async (username) => (await admin.query('SELECT * FROM ok_identity.accounts WHERE username=$1', [username])).rows[0]

  beforeAll(async () => {
    admin = new pg.Pool({ connectionString: url, max: 4 })
    for (const file of MIGRATIONS) await admin.query(await readFile(new URL(`./postgres/${file}.sql`, import.meta.url), 'utf8'))
    // The same least-privilege runtime grants as docs/security/ok214-local-identity.md.
    await admin.query(`DO $$ BEGIN
        IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname='ok260_identity_owner') THEN CREATE ROLE ok260_identity_owner NOLOGIN; END IF;
        IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname='ok260_runtime') THEN CREATE ROLE ok260_runtime LOGIN PASSWORD 'disposable-runtime-only'; END IF;
      END $$;
      ALTER SCHEMA ok_identity OWNER TO ok260_identity_owner;
      ALTER TABLE ok_identity.accounts OWNER TO ok260_identity_owner;
      ALTER TABLE ok_identity.state OWNER TO ok260_identity_owner;
      ALTER TABLE ok_identity.audit OWNER TO ok260_identity_owner;
      ALTER TABLE ok_identity.login_throttle OWNER TO ok260_identity_owner;
      GRANT USAGE ON SCHEMA ok_console,ok_identity TO ok260_runtime;
      GRANT SELECT,INSERT,UPDATE,DELETE ON ok_console.sessions,ok_console.oidc_transactions,ok_console.local_access_throttle,ok_identity.login_throttle TO ok260_runtime;
      GRANT SELECT,INSERT,UPDATE ON ok_identity.accounts TO ok260_runtime;
      GRANT SELECT,UPDATE ON ok_identity.state TO ok260_runtime;
      GRANT INSERT ON ok_identity.audit,ok_console.authentication_audit,ok_console.local_access_audit TO ok260_runtime;
      GRANT USAGE ON ALL SEQUENCES IN SCHEMA ok_console,ok_identity TO ok260_runtime;
      GRANT SELECT, UPDATE ON ok_console.local_credential_policy TO ok260_runtime;
      GRANT SELECT, INSERT, UPDATE ON ok_console.local_gateway_credentials TO ok260_runtime;`)
    const runtimeUrl = new URL(url)
    runtimeUrl.username = 'ok260_runtime'
    runtimeUrl.password = 'disposable-runtime-only'
    runtime = new pg.Pool({ connectionString: runtimeUrl.toString(), max: 10 })
    sessions = new PostgresSessionStore({ allowedMethods: ['Bootstrap', 'Local'], pool: runtime, codec: new SessionEnvelopeCodec({ primaryKeyId: 'k', keys: { k: Buffer.alloc(32, 1) } }), deploymentEpoch: 'test-epoch', authorizationRevisionValidator: async () => true })
    identity = new LocalIdentity({ pool: runtime, sessions, throttle: new PostgresLocalAccessThrottle({ pool: ordinaryThrottlePool(runtime), pepper: Buffer.alloc(32, 2) }), scope, authorizationRevision: 'mapping-1',
      codec: sessions.codec, clock: () => now })
    sessions.contextValidator = (context, db, options) => identity.current(context, db, options)
    for (const level of ['log', 'info', 'warn', 'error']) vi.spyOn(console, level).mockImplementation((...args) => { logged.push(args.join(' ')) })
  }, 30000)
  beforeEach(async () => {
    await admin.query('TRUNCATE ok_console.sessions,ok_console.authentication_audit,ok_identity.accounts,ok_identity.audit,ok_identity.login_throttle,ok_console.local_gateway_credentials')
    await admin.query('UPDATE ok_identity.state SET initialized=false')
    await admin.query('UPDATE ok_console.local_credential_policy SET lifetime_days=30')
    await manage('initialize', bootstrap, { username: 'admin-one', password })
  })
  afterAll(async () => {
    vi.restoreAllMocks()
    // Leave no credential rows for suites that share the disposable database.
    await admin?.query('TRUNCATE ok_console.local_gateway_credentials')
    await runtime?.end()
    await admin?.end()
  })

  it('creates a user with a single-use code that blocks login until redeemed, then cannot be reused', async () => {
    const actor = await login('admin-one')
    const created = await manage('create', actor, { username: 'alice', consoleReader: true })
    expect(created.resetCode).toMatch(/^([0-9A-HJKMNP-TV-Z]{4}-){4}[0-9A-HJKMNP-TV-Z]{4}$/)
    expect(created.user).toMatchObject({ username: 'alice', administrator: false, enabled: true, resetPending: true })
    expect(Date.parse(created.resetExpiresAt) - Date.now()).toBeGreaterThan(14 * 60_000)
    expect(await status(identity.login(await creds('alice'), 't'))).toBe(401)
    expect(await status(identity.redeem({ username: 'alice', code: 'AAAA-AAAA-AAAA-AAAA-AAAA', password: newPassword }, 't'))).toBe(401)
    expect(await status(identity.redeem({ username: 'admin-one', code: created.resetCode, password: newPassword }, 't'))).toBe(401)
    // Codes are accepted case-insensitively and without separators.
    expect(await identity.redeem({ username: 'alice', code: created.resetCode.toLowerCase().replaceAll('-', ''), password: newPassword }, 't')).toEqual({ changed: true })
    expect(await status(identity.redeem({ username: 'alice', code: created.resetCode, password }, 't'))).toBe(401)
    expect(await login('alice', newPassword)).toMatchObject({ subject: { method: 'Local' }, permissions: ['platform.read', 'clusters.read', 'evidence.read'] })
    expect((await manage('list', actor, {})).users.find((user) => user.username === 'alice')).toMatchObject({ resetPending: false, createdAt: expect.any(String) })
  })

  it('consumes a code atomically under concurrent redemption', async () => {
    const created = await manage('create', await login('admin-one'), { username: 'racer', consoleReader: true })
    // Two attempts: the KDF has two slots, so a third would be refused for capacity (503) before the code check.
    const attempts = await Promise.allSettled([1, 2].map(() => identity.redeem({ username: 'racer', code: created.resetCode, password: newPassword }, 't')))
    expect(attempts.filter((attempt) => attempt.status === 'fulfilled')).toHaveLength(1)
    expect(attempts.filter((attempt) => attempt.status === 'rejected').map((attempt) => attempt.reason.status)).toEqual([401])
  })

  it('rejects an expired code', async () => {
    const created = await manage('create', await login('admin-one'), { username: 'late', consoleReader: true })
    await admin.query("UPDATE ok_identity.accounts SET reset_expires_at=clock_timestamp()-interval '1 second' WHERE username='late'")
    expect(await status(identity.redeem({ username: 'late', code: created.resetCode, password: newPassword }, 't'))).toBe(401)
  })

  it('changes roles with session revocation and the last-admin and self guards', async () => {
    const actor = await login('admin-one')
    const { user: bob } = await manage('create', actor, { username: 'bob', password, consoleReader: true })
    const readerSession = await identity.login(await creds('bob'), 't')
    const promoted = await manage('set-role', actor, { id: bob.id, role: 'Administrator' })
    expect(promoted.user).toMatchObject({ administrator: true })
    expect(await sessions.resolve(readerSession.cookie)).toBeNull()
    expect((await login('bob')).permissions).toContain('local.users.admin')
    expect(await status(manage('set-role', actor, { id: actor.subject.id, role: 'Reader' }))).toBe(409)
    const demoted = await manage('set-role', actor, { id: bob.id, role: 'Reader' })
    expect(demoted.user).toMatchObject({ administrator: false })
    expect(await status(manage('set-role', actor, { id: bob.id, role: 'Superuser' }))).toBe(400)
    expect((await admin.query("SELECT count(*)::int AS count FROM ok_identity.audit WHERE action='RoleChanged'")).rows[0].count).toBe(2)
  })

  it('refuses to demote the last enabled administrator', async () => {
    const actor = await login('admin-one')
    const { user: other } = await manage('create', actor, { username: 'carol', password, consoleReader: true, administrator: true })
    // Changing a Super Admin's role requires a Super Admin (OK-261).
    await manage('set-role', actor, { id: other.id, role: 'Super Admin' })
    const otherActor = await login('carol')
    await manage('set-role', otherActor, { id: actor.subject.id, role: 'Reader' })
    expect(await status(manage('set-role', await login('carol'), { id: other.id, role: 'Reader' }))).toBe(409)
  })

  it('reset revokes sessions and the old password; enable requires a new code', async () => {
    const actor = await login('admin-one')
    const { user: dave } = await manage('create', actor, { username: 'dave', password, consoleReader: true })
    const daveSession = await identity.login(await creds('dave'), 't')
    const reset = await manage('reset', actor, { id: dave.id })
    expect(await sessions.resolve(daveSession.cookie)).toBeNull()
    expect(await status(identity.login(await creds('dave'), 't'))).toBe(401)
    // A second reset replaces the first code.
    const again = await manage('reset', actor, { id: dave.id })
    expect(await status(identity.redeem({ username: 'dave', code: reset.resetCode, password: newPassword }, 't'))).toBe(401)
    await manage('disable', actor, { id: dave.id })
    expect(await status(identity.redeem({ username: 'dave', code: again.resetCode, password: newPassword }, 't'))).toBe(401)
    expect(await status(manage('reset', actor, { id: dave.id }))).toBe(409)
    const enabled = await manage('enable', actor, { id: dave.id })
    expect(enabled.user).toMatchObject({ enabled: true, resetPending: true })
    expect(await status(identity.login(await creds('dave'), 't'))).toBe(401)
    await identity.redeem({ username: 'dave', code: enabled.resetCode, password: newPassword }, 't')
    expect(await login('dave', newPassword)).not.toBeNull()
    expect(await status(manage('enable', actor, { id: dave.id }))).toBe(409)
    expect(await status(manage('reset', actor, { id: actor.subject.id }))).toBe(409)
  })

  it('lets a signed-in user change their own password and revokes their sessions', async () => {
    const actor = await login('admin-one')
    await manage('create', actor, { username: 'erin', password, consoleReader: true })
    const erin = await login('erin')
    expect(await status(identity.changePassword(erin, { currentPassword: 'wrong password value!', newPassword }, 't'))).toBe(401)
    expect(await status(identity.changePassword(erin, { currentPassword: password, newPassword: 'short' }, 't'))).toBe(400)
    expect(await identity.changePassword(erin, { currentPassword: password, newPassword }, 't')).toEqual({ changed: true })
    expect(await status(identity.changePassword(erin, { currentPassword: newPassword, newPassword: password }, 't'))).toBe(403)
    expect(await status(identity.login(await creds('erin'), 't'))).toBe(401)
    expect(await login('erin', newPassword)).not.toBeNull()
    expect(await status(identity.changePassword(bootstrap, { currentPassword: password, newPassword }, 't'))).toBe(403)
  })

  it('lets only a Super Admin change the credential lifetime policy and Super Admin role (OK-261)', async () => {
    const root = await login('admin-one')
    expect(root.permissions).toContain('local.policy.admin')
    // Granular access.assign (ADR-046 final access model): Super Admins only.
    expect(root.permissions).toContain('access.assign')
    expect((await manage('list', root, {})).users[0]).toMatchObject({ username: 'admin-one', superAdmin: true })
    expect((await manage('policy', root, {})).policy).toMatchObject({ lifetimeDays: 30 })
    await manage('create', root, { username: 'hank', password, consoleReader: true, administrator: true })
    const hank = await login('hank')
    expect(hank.permissions).not.toContain('local.policy.admin')
    expect(hank.permissions).not.toContain('access.assign')
    expect((await manage('policy', hank, {})).policy.lifetimeDays).toBe(30)
    expect(await status(manage('set-policy', hank, { lifetimeDays: null }))).toBe(403)
    const { user: ivy } = await manage('create', root, { username: 'ivy', password, consoleReader: true })
    expect(await status(manage('set-role', hank, { id: ivy.id, role: 'Super Admin' }))).toBe(403)
    expect(await status(manage('set-role', hank, { id: root.subject.id, role: 'Reader' }))).toBe(403)
    for (const lifetimeDays of [0, 3651, 1.5, '30']) expect(await status(manage('set-policy', root, { lifetimeDays }))).toBe(400)
    expect((await manage('set-policy', root, { lifetimeDays: null })).policy.lifetimeDays).toBeNull()
    expect((await manage('set-policy', root, { lifetimeDays: 90 })).policy.lifetimeDays).toBe(90)
    expect((await admin.query("SELECT target_id FROM ok_identity.audit WHERE action='PolicyChanged' ORDER BY event_id")).rows.map(row => row.target_id))
      .toEqual(['credential-lifetime:never', 'credential-lifetime:90d'])
    // The last enabled Super Admin cannot be demoted or disabled; a second one can then take over.
    const promoted = await manage('set-role', root, { id: ivy.id, role: 'Super Admin' })
    expect(promoted.user).toMatchObject({ administrator: true, superAdmin: true })
    const ivySession = await login('ivy')
    expect(ivySession.permissions).toContain('access.assign')
    await manage('set-role', ivySession, { id: root.subject.id, role: 'Administrator' })
    const { rows: [rootRow] } = await admin.query("SELECT id FROM ok_identity.accounts WHERE username='admin-one'")
    const demotedRoot = await login('admin-one')
    expect(demotedRoot.permissions).not.toContain('access.assign')
    expect(await status(manage('set-role', demotedRoot, { id: ivy.id, role: 'Reader' }))).toBe(403)
    expect(await status(manage('disable', await login('hank'), { id: ivy.id }))).toBe(409)
    expect(rootRow.id).toBe(root.subject.id)
  })

  it('never persists, audits or logs a reset code', async () => {
    const actor = await login('admin-one')
    const codes = []
    const { user, resetCode } = await manage('create', actor, { username: 'frank', consoleReader: true })
    codes.push(resetCode)
    codes.push((await manage('reset', actor, { id: (await manage('create', actor, { username: 'gina', password, consoleReader: true })).user.id })).resetCode)
    await identity.redeem({ username: 'frank', code: resetCode, password: newPassword }, 't')
    expect(user.resetPending).toBe(true)
    const dump = JSON.stringify([
      (await admin.query('SELECT * FROM ok_identity.accounts')).rows,
      (await admin.query('SELECT * FROM ok_identity.audit')).rows,
      (await admin.query('SELECT * FROM ok_console.authentication_audit')).rows,
    ])
    for (const code of codes) {
      for (const form of [code, code.replaceAll('-', '')]) {
        expect(dump).not.toContain(form)
        expect(logged.join('\n')).not.toContain(form)
      }
    }
    expect((await account('gina')).reset_digest).toMatch(/^[a-f0-9]{64}$/)
    expect((await admin.query("SELECT action FROM ok_identity.audit WHERE action IN ('Created','PasswordReset','PasswordChanged') ORDER BY event_id")).rows.map((row) => row.action))
      .toEqual(['Created', 'Created', 'PasswordReset', 'PasswordChanged'])
  })

  // OK-214 S1: administrators inspect credential metadata and revoke individual credentials within the role hierarchy.
  describe('kubeconfig credential inventory (OK-214 S1)', () => {
    let seq = 0
    const issue = async (username, { revoked = false } = {}) => {
      seq += 1
      const grant = `00000000-0000-4000-8000-${String(seq).padStart(12, '0')}`
      await admin.query(`INSERT INTO ok_console.local_gateway_credentials (grant_id, token_digest, account_id, revision, expires_at, revoked_at, revoke_reason)
        SELECT $1, $2, id, $3, clock_timestamp() + interval '30 days', CASE WHEN $4 THEN clock_timestamp() END, CASE WHEN $4 THEN 'Replaced' END
        FROM ok_identity.accounts WHERE username = $5`, [grant, String(seq).padStart(64, 'a'), 'b'.repeat(64), revoked, username])
      return grant
    }
    const active = async (grant) => (await admin.query('SELECT revoked_at IS NULL AS active FROM ok_console.local_gateway_credentials WHERE grant_id=$1', [grant])).rows[0].active

    it('lists metadata only and revokes one credential while its siblings stay valid', async () => {
      const actor = await login('admin-one')
      await manage('create', actor, { username: 'bob', password, consoleReader: true })
      const bob = await account('bob')
      const [first, second] = [await issue('bob'), await issue('bob')]
      const old = await issue('bob', { revoked: true })
      const listed = await manage('credentials', actor, { id: bob.id })
      expect(listed.credentials.map((item) => [item.grantId, item.state])).toEqual(expect.arrayContaining([[first, 'Active'], [second, 'Active'], [old, 'Replaced']]))
      expect(JSON.stringify(listed)).not.toMatch(/token|digest|aaaaaaaa/i)
      const revoked = await manage('revoke-credential', actor, { id: bob.id, grantId: first })
      expect(revoked.credentials.find((item) => item.grantId === first)).toMatchObject({ state: 'Revoked', revokedAt: expect.any(String) })
      expect([await active(first), await active(second)]).toEqual([false, true])
      expect((await admin.query("SELECT actor_id, target_id, grant_id FROM ok_identity.audit WHERE action='CredentialRevoked'")).rows)
        .toEqual([{ actor_id: (await account('admin-one')).id, target_id: bob.id, grant_id: first }])
      // Already revoked, superseded or belonging to another account: nothing changes.
      expect(await status(manage('revoke-credential', actor, { id: bob.id, grantId: first }))).toBe(404)
      expect(await status(manage('revoke-credential', actor, { id: bob.id, grantId: old }))).toBe(404)
      expect(await status(manage('revoke-credential', actor, { id: (await account('admin-one')).id, grantId: second }))).toBe(404)
      expect(await status(manage('revoke-credential', actor, { id: bob.id, grantId: 'not-a-grant' }))).toBe(400)
      expect(await active(second)).toBe(true)
      // The revocation changes no session or account: bob stays signed in and enabled.
      expect((await account('bob')).revision).toBe(bob.revision)
    })

    it('queues native grants for anchor deletion on admin revoke and on account disable (ADR-046 two-role access)', async () => {
      const actor = await login('admin-one')
      await manage('create', actor, { username: 'dana', password, consoleReader: true })
      const dana = await account('dana')
      const native = async (state) => {
        seq += 1
        const grant = `00000000-0000-4000-8000-${String(seq).padStart(12, '0')}`
        await admin.query(`INSERT INTO ok_console.local_gateway_credentials (grant_id, kind, account_id, revision, expires_at, route_id, cluster_uid,
            enrollment_id, service_account, service_account_uid, anchor_name, anchor_uid, native_state)
          VALUES ($1::uuid, 'native', $2, $3, clock_timestamp() + interval '8 hours', 'e1', gen_random_uuid(), gen_random_uuid(), 'dev-dana',
            gen_random_uuid(), 'dev-dana-cred-' || replace($5, '-', ''), CASE WHEN $4::text = 'Issued' THEN gen_random_uuid() END, $4)`,
        [grant, dana.id, 'c'.repeat(64), state, grant])
        return grant
      }
      const nativeState = async (grant) => (await admin.query('SELECT native_state, revoked_at IS NOT NULL AS revoked FROM ok_console.local_gateway_credentials WHERE grant_id=$1', [grant])).rows[0]
      const [one, two, starting, cleanup] = [await native('Issued'), await native('Issued'), await native('Starting'), await native('CleanupRequired')]
      const gateway = await issue('dana')
      const listed = await manage('credentials', actor, { id: dana.id })
      // Administrator cleanup is reported distinctly from a pending (or confirmed) revocation.
      expect(listed.credentials.find((item) => item.grantId === cleanup)).toMatchObject({ state: 'CleanupRequired', kind: 'native' })
      expect(listed.credentials.find((item) => item.grantId === one)).toMatchObject({ state: 'Active', kind: 'native' })
      expect(listed.credentials.find((item) => item.grantId === starting)).toMatchObject({ state: 'Pending' })
      const revoked = await manage('revoke-credential', actor, { id: dana.id, grantId: one })
      expect(revoked.credentials.find((item) => item.grantId === one)).toMatchObject({ state: 'RevocationPending' })
      expect(await nativeState(one)).toEqual({ native_state: 'RevokePending', revoked: true })
      expect(await nativeState(two)).toEqual({ native_state: 'Issued', revoked: false })
      await manage('disable', actor, { id: dana.id })
      expect([await nativeState(two), await nativeState(starting)]).toEqual([
        { native_state: 'RevokePending', revoked: true }, { native_state: 'RevokePending', revoked: true }])
      // Gateway credentials keep their existing semantics: disablement denies them at use.
      expect(await active(gateway)).toBe(true)
    })

    it('withdraws issued Super Admin kubeconfigs when the account leaves Super Admin, and only those (OK-269)', async () => {
      const actor = await login('admin-one')
      await manage('create', actor, { username: 'erin', password, consoleReader: true, administrator: true })
      const erin = await account('erin')
      await manage('set-role', actor, { id: erin.id, role: 'Super Admin' })
      const native = async (serviceAccount) => {
        seq += 1
        const grant = `00000000-0000-4000-8000-${String(seq).padStart(12, '0')}`
        await admin.query(`INSERT INTO ok_console.local_gateway_credentials (grant_id, kind, account_id, revision, expires_at, route_id, cluster_uid,
            enrollment_id, service_account, service_account_uid, anchor_name, anchor_uid, native_state)
          VALUES ($1::uuid, 'native', $2, $3, clock_timestamp() + interval '1 hour', 'e1', gen_random_uuid(), gen_random_uuid(), $4,
            gen_random_uuid(), 'cred-' || replace($5, '-', ''), gen_random_uuid(), 'Issued')`, [grant, erin.id, 'c'.repeat(64), serviceAccount, grant])
        return grant
      }
      const state = async (grant) => (await admin.query('SELECT native_state FROM ok_console.local_gateway_credentials WHERE grant_id=$1', [grant])).rows[0].native_state
      const [full, own] = [await native('ok-super-admin'), await native('ok-dev-0123456789ab')]
      // A change that keeps Super Admin, or a promotion, withdraws nothing.
      await manage('set-role', actor, { id: erin.id, role: 'Super Admin' })
      expect([await state(full), await state(own)]).toEqual(['Issued', 'Issued'])
      await manage('set-role', actor, { id: erin.id, role: 'Administrator' })
      expect([await state(full), await state(own)]).toEqual(['RevokePending', 'Issued'])
    })

    it('keeps the existing hierarchy: Readers have no access and only a Super Admin acts on a Super Admin', async () => {
      const superAdmin = await login('admin-one')
      await manage('create', superAdmin, { username: 'admin-two', password, consoleReader: true, administrator: true })
      await manage('create', superAdmin, { username: 'carol', password, consoleReader: true })
      const [superGrant, carolGrant] = [await issue('admin-one'), await issue('carol')]
      const plainAdmin = await login('admin-two')
      const reader = await login('carol')
      const ids = { super: (await account('admin-one')).id, carol: (await account('carol')).id }
      expect(await status(manage('credentials', reader, { id: ids.carol }))).toBe(403)
      expect(await status(manage('revoke-credential', reader, { id: ids.carol, grantId: carolGrant }))).toBe(403)
      expect(await status(manage('credentials', plainAdmin, { id: ids.super }))).toBe(403)
      expect(await status(manage('revoke-credential', plainAdmin, { id: ids.super, grantId: superGrant }))).toBe(403)
      expect(await active(superGrant)).toBe(true)
      // An ordinary Administrator manages a Reader's credentials; a Super Admin manages anyone's.
      await manage('revoke-credential', plainAdmin, { id: ids.carol, grantId: carolGrant })
      expect(await active(carolGrant)).toBe(false)
      await manage('revoke-credential', superAdmin, { id: ids.super, grantId: superGrant })
      expect(await active(superGrant)).toBe(false)
    })
  })

  it('lets only a Super Admin set the active credential limit, keeps it on lifetime-only changes and audits it (OK-262)', async () => {
    const superAdmin = await login('admin-one')
    await manage('create', superAdmin, { username: 'admin-two', password, consoleReader: true, administrator: true })
    const plainAdmin = await login('admin-two')
    await admin.query('UPDATE ok_console.local_credential_policy SET max_active_credentials = 5')
    expect((await manage('policy', superAdmin, {})).policy).toMatchObject({ lifetimeDays: 30, maxActiveCredentials: 5 })
    expect(await status(manage('set-policy', plainAdmin, { lifetimeDays: 30, maxActiveCredentials: 2 }))).toBe(403)
    for (const invalid of [0, 21, 2.5, '3']) {
      expect(await status(manage('set-policy', superAdmin, { lifetimeDays: 30, maxActiveCredentials: invalid }))).toBe(400)
    }
    expect((await manage('set-policy', superAdmin, { lifetimeDays: 30, maxActiveCredentials: 3 })).policy).toMatchObject({ maxActiveCredentials: 3 })
    // A lifetime-only request, as from an older browser, keeps the limit.
    expect((await manage('set-policy', superAdmin, { lifetimeDays: 14 })).policy).toMatchObject({ lifetimeDays: 14, maxActiveCredentials: 3 })
    expect((await admin.query("SELECT target_id FROM ok_identity.audit WHERE action='PolicyChanged' ORDER BY event_id")).rows.map((row) => row.target_id))
      .toEqual(['credential-lifetime:30d', 'credential-limit:3', 'credential-lifetime:14d'])
    await admin.query('UPDATE ok_console.local_credential_policy SET max_active_credentials = 5, lifetime_days = 30')
  })
})
