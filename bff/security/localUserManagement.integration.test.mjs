// @vitest-environment node
import { readFile } from 'node:fs/promises'
import pg from 'pg'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { SessionEnvelopeCodec } from './envelope.mjs'
import { PostgresSessionStore } from './postgresSessionStore.mjs'
import { PostgresLocalAccessThrottle } from './localAccess.mjs'
import { LocalIdentity, ordinaryThrottlePool } from './localIdentity.mjs'

// OK-260 Local User Management on real PostgreSQL. Disposable database only: tables are truncated.
const url = process.env.OK_CONSOLE_TEST_POSTGRES_URL
const suite = url ? describe : describe.skip
const password = 'Disposable test credential 260!'
const newPassword = 'Replacement test credential 260!'
const scope = { environmentId: 'community-preview', tenantIds: ['platform'] }
const bootstrap = { subject: { id: 'named-bootstrap', method: 'Bootstrap' }, scope, permissions: ['local.users.initialize'], authorizationRevision: 'mapping-1' }
const MIGRATIONS = ['001_console_sessions', '002_oidc_transactions', '003_local_access_throttle', '004_local_access_audit', '005_local_identity', '012_local_user_management', '014_credential_lifetime_policy']

suite('OK-260 Local User Management on PostgreSQL', () => {
  let admin, runtime, sessions, identity
  const logged = []
  const status = (promise) => promise.then(() => 200, (error) => error.status)
  const login = async (username, value = password) => sessions.resolve((await identity.login({ username, password: value }, 'test')).cookie)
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
      GRANT SELECT, UPDATE ON ok_console.local_credential_policy TO ok260_runtime;`)
    const runtimeUrl = new URL(url)
    runtimeUrl.username = 'ok260_runtime'
    runtimeUrl.password = 'disposable-runtime-only'
    runtime = new pg.Pool({ connectionString: runtimeUrl.toString(), max: 10 })
    sessions = new PostgresSessionStore({ allowedMethods: ['Bootstrap', 'Local'], pool: runtime, codec: new SessionEnvelopeCodec({ primaryKeyId: 'k', keys: { k: Buffer.alloc(32, 1) } }), deploymentEpoch: 'test-epoch', authorizationRevisionValidator: async () => true })
    identity = new LocalIdentity({ pool: runtime, sessions, throttle: new PostgresLocalAccessThrottle({ pool: ordinaryThrottlePool(runtime), pepper: Buffer.alloc(32, 2) }), scope, authorizationRevision: 'mapping-1' })
    sessions.contextValidator = (context, db) => identity.current(context, db)
    for (const level of ['log', 'info', 'warn', 'error']) vi.spyOn(console, level).mockImplementation((...args) => { logged.push(args.join(' ')) })
  }, 30000)
  beforeEach(async () => {
    await admin.query('TRUNCATE ok_console.sessions,ok_console.authentication_audit,ok_identity.accounts,ok_identity.audit,ok_identity.login_throttle')
    await admin.query('UPDATE ok_identity.state SET initialized=false')
    await admin.query('UPDATE ok_console.local_credential_policy SET lifetime_days=30')
    await manage('initialize', bootstrap, { username: 'admin-one', password })
  })
  afterAll(async () => {
    vi.restoreAllMocks()
    await runtime?.end()
    await admin?.end()
  })

  it('creates a user with a single-use code that blocks login until redeemed, then cannot be reused', async () => {
    const actor = await login('admin-one')
    const created = await manage('create', actor, { username: 'alice', consoleReader: true })
    expect(created.resetCode).toMatch(/^([0-9A-HJKMNP-TV-Z]{4}-){4}[0-9A-HJKMNP-TV-Z]{4}$/)
    expect(created.user).toMatchObject({ username: 'alice', administrator: false, enabled: true, resetPending: true })
    expect(Date.parse(created.resetExpiresAt) - Date.now()).toBeGreaterThan(14 * 60_000)
    expect(await status(identity.login({ username: 'alice', password }, 't'))).toBe(401)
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
    const readerSession = await identity.login({ username: 'bob', password }, 't')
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
    const daveSession = await identity.login({ username: 'dave', password }, 't')
    const reset = await manage('reset', actor, { id: dave.id })
    expect(await sessions.resolve(daveSession.cookie)).toBeNull()
    expect(await status(identity.login({ username: 'dave', password }, 't'))).toBe(401)
    // A second reset replaces the first code.
    const again = await manage('reset', actor, { id: dave.id })
    expect(await status(identity.redeem({ username: 'dave', code: reset.resetCode, password: newPassword }, 't'))).toBe(401)
    await manage('disable', actor, { id: dave.id })
    expect(await status(identity.redeem({ username: 'dave', code: again.resetCode, password: newPassword }, 't'))).toBe(401)
    expect(await status(manage('reset', actor, { id: dave.id }))).toBe(409)
    const enabled = await manage('enable', actor, { id: dave.id })
    expect(enabled.user).toMatchObject({ enabled: true, resetPending: true })
    expect(await status(identity.login({ username: 'dave', password }, 't'))).toBe(401)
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
    expect(await status(identity.login({ username: 'erin', password }, 't'))).toBe(401)
    expect(await login('erin', newPassword)).not.toBeNull()
    expect(await status(identity.changePassword(bootstrap, { currentPassword: password, newPassword }, 't'))).toBe(403)
  })

  it('lets only a Super Admin change the credential lifetime policy and Super Admin role (OK-261)', async () => {
    const root = await login('admin-one')
    expect(root.permissions).toContain('local.policy.admin')
    expect((await manage('list', root, {})).users[0]).toMatchObject({ username: 'admin-one', superAdmin: true })
    expect((await manage('policy', root, {})).policy).toMatchObject({ lifetimeDays: 30 })
    await manage('create', root, { username: 'hank', password, consoleReader: true, administrator: true })
    const hank = await login('hank')
    expect(hank.permissions).not.toContain('local.policy.admin')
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
    await manage('set-role', ivySession, { id: root.subject.id, role: 'Administrator' })
    const { rows: [rootRow] } = await admin.query("SELECT id FROM ok_identity.accounts WHERE username='admin-one'")
    const demotedRoot = await login('admin-one')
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
})
