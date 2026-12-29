// @vitest-environment node
import { readFile, mkdtemp, writeFile, rm } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { tmpdir } from 'node:os'
import { execFileSync, execFile } from 'node:child_process'
import { createHmac, scryptSync, randomUUID as randomId } from 'node:crypto'
import { createServer } from 'node:net'
import pg from 'pg'
import https from 'node:https'
import http from 'node:http'
import { createPlatformSettingsHandler, createPlatformSettingsStore, PLATFORM_SETTINGS_PERMISSION } from '../platformSettings.mjs'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { SessionEnvelopeCodec } from './envelope.mjs'
import { PostgresSessionStore } from './postgresSessionStore.mjs'
import { PostgresLocalAccessThrottle } from './localAccess.mjs'
import { LocalIdentity, ordinaryThrottlePool } from './localIdentity.mjs'
import { createSessionRuntime } from './runtime.mjs'
import { unattendedBootstrap, UNATTENDED_REASON } from './unattendedBootstrap.mjs'
import { SETUP_REASON } from './localIdentity.mjs'
import { createConsoleServer } from '../server.mjs'
import { LocalIdentityClient } from '../cli/localIdentity.mjs'
import { totpCode, totpStep, base32Decode } from './totp.mjs'

const url = process.env.OK_CONSOLE_TEST_POSTGRES_URL
const suite = url ? describe : describe.skip
const password = 'Disposable test credential 214!'
const scope = { environmentId: 'community-preview', tenantIds: ['platform'] }
const barrier = () => { let resolve; const promise = new Promise(done => { resolve = done }); return { promise, resolve } }
const bootstrap = { subject: { id: 'named-bootstrap', method: 'Bootstrap' }, scope, permissions: ['local.users.initialize','local.users.recover'], authorizationRevision: 'mapping-1' }

suite('OK-214 real PostgreSQL local identity', () => {
  let pool, sessions, identity, directory, runtime, origin, ca, env, runtimePool
  const throttleConfigurations = []
  const cookieHeader = (client) => [...client.cookies].map(([k,v]) => `${k}=${v}`).join('; ')
  const client = () => new LocalIdentityClient({ origin, ca })
  // Mandatory Local TOTP: one test clock for the direct identity and the HTTPS runtime. Each code() moves it to the next
  // 30-second step, so consecutive logins never replay a step.
  const totpSecret = Buffer.alloc(20, 7)
  let now = Date.now()
  const clock = () => now
  const code = (secret = totpSecret) => { now += 30_000; return totpCode(secret, totpStep(now)) }
  // Test fixture: a confirmed factor sealed exactly as enrolment seals it (the enrolment flow has its own tests).
  const enrolled = async (username) => {
    const row = (await pool.query('SELECT id FROM ok_identity.accounts WHERE username=$1', [username])).rows[0]
    if (!row) return
    const sealed = identity.sealTotp(row, totpSecret)
    await pool.query('UPDATE ok_identity.accounts SET totp_key_id=$2,totp_secret=$3,totp_confirmed=true WHERE id=$1 AND NOT totp_confirmed', [row.id, sealed.keyId, sealed.ciphertext])
  }
  const credentials = async (username, value = password) => { await enrolled(username); return { username, password: value, code: code() } }
  const login = async (name) => { const c = client(); await c.request('/api/console/v0/local-identity/login', await credentials(name)); return c }
  const init = () => identity.manage('initialize', bootstrap, { username: 'admin-one', password }, 'test-init')
  const adminContext = async () => { const issued = await identity.login(await credentials('admin-one'), 'test-login'); return sessions.resolve(issued.cookie) }

  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: url, max: 10 })
    for (const file of ['001_console_sessions','002_oidc_transactions','003_local_access_throttle','004_local_access_audit','005_local_identity','012_local_user_management','014_credential_lifetime_policy','015_credential_inventory','021_local_mfa','027_security_settings','028_setup_code','029_catalog_sources','031_platform_settings']) {
      await pool.query(await readFile(new URL(`./postgres/${file}.sql`, import.meta.url), 'utf8'))
    }
    await pool.query(`DO $$ BEGIN
      IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname='ok214_identity_owner') THEN CREATE ROLE ok214_identity_owner NOLOGIN; END IF;
      IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname='ok214_runtime') THEN CREATE ROLE ok214_runtime LOGIN PASSWORD 'disposable-runtime-only'; END IF;
    END $$;
    ALTER SCHEMA ok_identity OWNER TO ok214_identity_owner;
    ALTER TABLE ok_identity.accounts OWNER TO ok214_identity_owner;
    ALTER TABLE ok_identity.state OWNER TO ok214_identity_owner;
    ALTER TABLE ok_identity.audit OWNER TO ok214_identity_owner;
    ALTER TABLE ok_identity.login_throttle OWNER TO ok214_identity_owner;
    GRANT USAGE ON SCHEMA ok_console,ok_identity TO ok214_runtime;
    GRANT SELECT,INSERT,UPDATE,DELETE ON ok_console.sessions,ok_console.oidc_transactions,ok_console.local_access_throttle,ok_identity.login_throttle TO ok214_runtime;
    GRANT SELECT,INSERT,UPDATE ON ok_identity.accounts TO ok214_runtime;
    GRANT SELECT,UPDATE ON ok_identity.state TO ok214_runtime;
    GRANT SELECT,INSERT,UPDATE ON ok_console.security_settings TO ok214_runtime;
    GRANT INSERT ON ok_console.security_settings_audit TO ok214_runtime;
    GRANT SELECT,INSERT,UPDATE ON ok_console.platform_settings TO ok214_runtime;
    GRANT INSERT ON ok_console.platform_settings_audit TO ok214_runtime;
    GRANT INSERT ON ok_identity.audit,ok_console.authentication_audit,ok_console.local_access_audit TO ok214_runtime;
    GRANT USAGE ON ALL SEQUENCES IN SCHEMA ok_console,ok_identity TO ok214_runtime;`)
    sessions = new PostgresSessionStore({ allowedMethods: ['OIDC', 'BreakGlass', 'Bootstrap', 'Local'], pool, codec: new SessionEnvelopeCodec({ primaryKeyId: 'test-key', keys: { 'test-key': Buffer.alloc(32,1) } }), deploymentEpoch: 'test-epoch', authorizationRevisionValidator: async () => true })
    identity = new LocalIdentity({ pool, sessions, throttle: new PostgresLocalAccessThrottle({ pool: ordinaryThrottlePool(pool), pepper: Buffer.alloc(32,2) }), scope, authorizationRevision: 'mapping-1', recoveryEnabled: true,
      codec: sessions.codec, clock })
    sessions.contextValidator = (context, db, options) => identity.current(context, db, options)
    directory = await mkdtemp(`${tmpdir()}/ok214-`)
    const put = async (name, value) => { const path = `${directory}/${name}`; await writeFile(path,value,{ mode: 0o600 }); return path }
    execFileSync('openssl',['req','-x509','-newkey','rsa:2048','-nodes','-days','1','-subj','/CN=127.0.0.1','-addext','subjectAltName=IP:127.0.0.1','-keyout',`${directory}/key.pem`,'-out',`${directory}/cert.pem`],{ stdio: 'ignore' })
    ca = await readFile(`${directory}/cert.pem`)
    const port = await new Promise((resolve) => { const s = createServer(); s.listen(0,'127.0.0.1',()=> { const p=s.address().port; s.close(()=>resolve(p)) }) })
    origin = `https://127.0.0.1:${port}`
    const salt = Buffer.alloc(16,5)
    const runtimeUrl=new URL(url); runtimeUrl.username='ok214_runtime'; runtimeUrl.password='disposable-runtime-only'
    env = {
      OK_CONSOLE_LOCAL_IDENTITY_ENABLED:'true', OK_CONSOLE_PROFILE:'ok-local', NODE_ENV:'development',
      OK_CONSOLE_SESSION_STORE_MODE:'postgres', OK_CONSOLE_BFF_HOST:'127.0.0.1', OK_CONSOLE_BFF_PORT:String(port), OK_CONSOLE_ORIGIN:origin,
      OK_CONSOLE_OBSERVED_STATE_MODE:'fixture',
      OK_CONSOLE_ENVIRONMENT_ID:scope.environmentId, OK_CONSOLE_TENANT_ID:'platform', OK_CONSOLE_SESSION_EPOCH:'test-epoch', OK_CONSOLE_AUTHORIZATION_REVISION:'mapping-1',
      OK_CONSOLE_SESSION_ENVELOPE_PRIMARY_KEY_ID:'test-key',
      OK_CONSOLE_SESSION_ENVELOPE_KEYS_FILE:await put('keys.json',JSON.stringify({ 'test-key':Buffer.alloc(32,1).toString('base64') })),
      OK_CONSOLE_POSTGRES_URL_FILE:await put('database',runtimeUrl.toString()), OK_CONSOLE_POSTGRES_ALLOW_INSECURE_LOOPBACK:'true',
      OK_CONSOLE_LOCAL_ACCESS_PEPPER_FILE:await put('pepper',Buffer.alloc(32,2).toString('base64')),
      OK_CONSOLE_LOCAL_TLS_CERT_FILE:`${directory}/cert.pem`, OK_CONSOLE_LOCAL_TLS_KEY_FILE:`${directory}/key.pem`,
      OK_CONSOLE_LOCAL_ACCESS_MODE:'bootstrap',
      OK_CONSOLE_LOCAL_ACCESS_ACCOUNTS_FILE:await put('bootstrap.json',JSON.stringify({ version:'v1', accounts:[{
        username:'named-bootstrap',enabled:true,salt:salt.toString('base64'),verifier:scryptSync(password,salt,32,{ N:32768,r:8,p:1,maxmem:67108864 }).toString('base64'),
        identityId:'named-bootstrap',displayName:'Named Bootstrap',environmentId:scope.environmentId,tenantIds:['platform'],permissions:bootstrap.permissions,
      }] })),
    }
    runtime = await createConsoleServer({ env, sessionRuntimeFactory: options => createSessionRuntime({ ...options, clock,
      poolFactory: configuration => { runtimePool = new pg.Pool(configuration); return runtimePool },
      throttleFactory: configuration => { throttleConfigurations.push(configuration); return new PostgresLocalAccessThrottle(configuration) },
    }) })
    await new Promise((resolve) => runtime.server.listen(port,'127.0.0.1',resolve))
  },30000)
  beforeEach(async () => {
    await pool.query('TRUNCATE ok_console.sessions,ok_console.local_access_throttle,ok_console.local_access_audit,ok_console.authentication_audit,ok_identity.accounts,ok_identity.audit,ok_identity.login_throttle')
    await pool.query('UPDATE ok_identity.state SET initialized=false')
  })
  afterAll(async () => {
    if (runtime) { await new Promise((resolve)=>runtime.server.close(resolve)); await runtime.sessionRuntime.close() }
    await pool?.end()
    if (directory) await rm(directory,{recursive:true,force:true})
  })

  it('WP02: Show Virtual Machines changes only with Super Admin, password and a fresh code, atomically audited', async () => {
    await init()
    await pool.query('TRUNCATE ok_console.platform_settings, ok_console.platform_settings_audit')
    const platform = (c, body, headers = {}) => new Promise((resolve, reject) => {
      const req = https.request(new URL('/api/console/v0/settings/platform', origin), {
        method: body ? 'PUT' : 'GET', ca, headers: { Cookie: cookieHeader(c), ...(body && {
          Origin: origin, 'Content-Type': 'application/json', 'X-CSRF-Token': c.cookies.get('__Host-ok_console_csrf') ?? '',
        }), ...headers },
      }, res => {
        const chunks = []
        res.on('data', chunk => chunks.push(chunk))
        res.on('end', () => resolve({ status: res.statusCode, json: JSON.parse(Buffer.concat(chunks).toString() || '{}') }))
      })
      req.on('error', reject)
      req.end(body ? JSON.stringify(body) : undefined)
    })
    // A1 / A7: no row means off.
    const loginInput = await credentials('admin-one')
    const admin = client(); await admin.request('/api/console/v0/local-identity/login', loginInput)
    const initial = await platform(admin)
    expect(initial).toMatchObject({ status: 200, json: { data: { showVirtualMachines: false, revision: null, canManage: true, reauthentication: 'local-totp' } } })
    const on = { revision: null, showVirtualMachines: true, password }
    // A3: an administrator who is not Super Admin, and a reader, may read but never change it.
    const adminCtx = await adminContext()
    await identity.manage('create', adminCtx, { username: 'admin-two', password, consoleReader: true, administrator: true }, 'create')
    await identity.manage('create', adminCtx, { username: 'reader-one', password, consoleReader: true }, 'create')
    for (const name of ['admin-two', 'reader-one']) {
      const other = await login(name)
      expect(await platform(other)).toMatchObject({ status: 200, json: { data: { showVirtualMachines: false, canManage: false } } })
      expect(await platform(other, { ...on, code: code() })).toMatchObject({ status: 403, json: { error: { code: 'FORBIDDEN' } } })
    }
    // A3: no CSRF token, wrong password, missing, wrong and replayed codes are refused; nothing is written.
    expect((await platform(admin, { ...on, code: code() }, { 'X-CSRF-Token': 'not-the-token' })).status).toBe(403)
    expect((await platform(admin, { ...on, password: 'not the password', code: code() })).status).toBe(401)
    expect((await platform(admin, { revision: null, showVirtualMachines: true, password })).status).toBe(400)
    expect((await platform(admin, { ...on, code: '000000' })).status).toBe(401)
    expect((await platform(admin, { ...on, code: loginInput.code })).status).toBe(401)
    expect((await pool.query('SELECT count(*)::int AS n FROM ok_console.platform_settings')).rows[0].n).toBe(0)
    // A2: Local Super Admin with password and a fresh code.
    const enabled = await platform(admin, { ...on, code: code() })
    expect(enabled).toMatchObject({ status: 200, json: { data: { showVirtualMachines: true, updatedBy: 'admin-one' } } })
    // A3: a stale revision is refused; another session reads the new value.
    expect(await platform(admin, { ...on, showVirtualMachines: false, code: code() })).toMatchObject({ status: 409, json: { error: { code: 'PLATFORM_SETTINGS_CHANGED' } } })
    expect(await platform(await login('reader-one'))).toMatchObject({ status: 200, json: { data: { showVirtualMachines: true } } })
    // A4: a failed audit insert fails the change and leaves the stored value.
    await pool.query("CREATE OR REPLACE FUNCTION ok_console.reject_platform_audit() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'audit unavailable'; END $$")
    await pool.query('CREATE TRIGGER reject_platform_audit BEFORE INSERT ON ok_console.platform_settings_audit FOR EACH ROW EXECUTE FUNCTION ok_console.reject_platform_audit()')
    try {
      const off = { revision: enabled.json.data.revision, showVirtualMachines: false, password }
      expect((await platform(admin, { ...off, code: code() })).status).toBe(503)
      expect((await pool.query('SELECT show_virtual_machines, revision FROM ok_console.platform_settings')).rows[0])
        .toEqual({ show_virtual_machines: true, revision: enabled.json.data.revision })
    } finally {
      await pool.query('DROP TRIGGER reject_platform_audit ON ok_console.platform_settings_audit')
      await pool.query('DROP FUNCTION ok_console.reject_platform_audit()')
    }
    const disabled = await platform(admin, { revision: enabled.json.data.revision, showVirtualMachines: false, password, code: code() })
    expect(disabled).toMatchObject({ status: 200, json: { data: { showVirtualMachines: false } } })
    const audit = await pool.query("SELECT method, previous, effective, actor FROM ok_console.platform_settings_audit ORDER BY changed_at")
    expect(audit.rows.map(row => [row.method, row.previous.showVirtualMachines, row.effective.showVirtualMachines]))
      .toEqual([['Local', false, true], ['Local', true, false]])
    expect(audit.rows.every(row => /^[0-9a-f]{64}$/.test(row.actor))).toBe(true)
    // A password-only sign-in (no code) under mandatory TOTP only enrols: it cannot even read.
    const passwordOnly = client(); await passwordOnly.request('/api/console/v0/local-identity/login', { username: 'admin-one', password }).catch(() => {})
    expect((await platform(passwordOnly, { ...on, revision: disabled.json.data.revision, code: code() })).status).toBeGreaterThanOrEqual(401)
  }, 60_000)

  it('G5-F1: a password-only Local Super Admin gets MFA_REQUIRED from the real session store; others stay refused', async () => {
    await init()
    await pool.query('TRUNCATE ok_console.platform_settings, ok_console.platform_settings_audit')
    // TOTP not required (the fresh-install default): a Super Admin signing in with the password alone holds
    // local.policy.admin but not platform.settings.manage (A3). Sessions are real rows in the PostgreSQL store.
    const optional = new LocalIdentity({ pool, sessions, throttle: new PostgresLocalAccessThrottle({ pool: ordinaryThrottlePool(pool), pepper: Buffer.alloc(32,2) }),
      scope, authorizationRevision: 'mapping-1', codec: sessions.codec, clock, totpRequired: false })
    const adminCtx = await adminContext()
    await identity.manage('create', adminCtx, { username: 'admin-two', password, consoleReader: true, administrator: true }, 'create')
    await identity.manage('create', adminCtx, { username: 'reader-one', password, consoleReader: true }, 'create')
    const passwordOnly = async (username) => (await optional.login({ username, password }, `g5f1-${username}`)).cookie
    const superCookie = await passwordOnly('admin-one')
    expect((await sessions.resolve(superCookie)).permissions).toEqual(expect.arrayContaining(['local.policy.admin']))
    expect((await sessions.resolve(superCookie)).permissions).not.toContain(PLATFORM_SETTINGS_PERMISSION)
    // The handler wired as bff/security/runtime.mjs wires it: the store's own authorizeContext.
    const handler = createPlatformSettingsHandler({ store: createPlatformSettingsStore({ pool, environmentId: scope.environmentId, tenantId: 'platform' }),
      identity: () => optional, expectedOrigin: origin,
      authorize: (request, permission) => sessions.authorizeContext(request.headers.cookie, { permission, environmentId: scope.environmentId, tenantId: 'platform' }) })
    const server = http.createServer(async (request, response) => {
      const readJson = async () => JSON.parse(await new Promise(resolve => { let body = ''; request.on('data', c => { body += c }); request.on('end', () => resolve(body)) }))
      if (!await handler({ request, response, readJson, correlationId: 'g5f1' })) { response.writeHead(404); response.end() }
    })
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
    try {
      const put = async (cookie) => {
        const response = await fetch(`http://127.0.0.1:${server.address().port}/api/console/v0/settings/platform`, { method: 'PUT',
          headers: { ...(cookie && { Cookie: cookie }), Origin: origin, 'Content-Type': 'application/json' },
          body: JSON.stringify({ revision: null, showVirtualMachines: true, password, code: '123456' }) })
        return { status: response.status, json: await response.json() }
      }
      expect(await put(superCookie)).toEqual({ status: 403, json: { error: { code: 'MFA_REQUIRED' } } })
      // Denials are preserved: an administrator who is not Super Admin and a reader learn nothing more than FORBIDDEN.
      expect(await put(await passwordOnly('admin-two'))).toEqual({ status: 403, json: { error: { code: 'FORBIDDEN' } } })
      expect(await put(await passwordOnly('reader-one'))).toEqual({ status: 403, json: { error: { code: 'FORBIDDEN' } } })
      // No session, and a revoked session, end in 401 as before.
      expect((await put(undefined)).status).toBe(401)
      await sessions.revoke(superCookie)
      expect((await put(superCookie)).status).toBe(401)
      expect((await pool.query('SELECT count(*)::int AS n FROM ok_console.platform_settings')).rows[0].n).toBe(0)
    } finally {
      await new Promise(resolve => server.close(resolve))
    }
  }, 60_000)

  it('qualifies opt-in Security Settings with real Local reauthentication and the runtime role', async () => {
    await init()
    const port = await new Promise(resolve => {
      const probe = createServer()
      probe.listen(0, '127.0.0.1', () => {
        const selected = probe.address().port
        probe.close(() => resolve(selected))
      })
    })
    const isolatedOrigin = `https://127.0.0.1:${port}`
    const policyRuntime = await createConsoleServer({ env: { ...env,
      OK_CONSOLE_LOCAL_ACCESS_MODE: 'disabled', OK_CONSOLE_BFF_PORT: String(port), OK_CONSOLE_ORIGIN: isolatedOrigin,
      OK_CONSOLE_SESSION_EPOCH: 'isolated-security-settings', OK_CONSOLE_SECURITY_MANAGEMENT: 'console',
      OK_CONSOLE_SECURITY_PROFILE: 'isolated-local', OK_CONSOLE_SECURITY_LOCAL_TOTP: 'disabled',
      OK_CONSOLE_SECURITY_MAXIMUM_MINUTES: '90',
    }, sessionRuntimeFactory: options => createSessionRuntime({ ...options, clock }) })
    try {
      await new Promise(resolve => policyRuntime.server.listen(port, '127.0.0.1', resolve))
      const signIn = async input => {
        const c = new LocalIdentityClient({ origin: isolatedOrigin, ca })
        await c.request('/api/console/v0/local-identity/login', input)
        return c
      }
      const settings = (client, body) => new Promise((resolve, reject) => {
        const req = https.request(new URL('/api/console/v0/settings/security', isolatedOrigin), {
          method: body ? 'PUT' : 'GET', ca, headers: { Cookie: cookieHeader(client), ...(body && {
            Origin: isolatedOrigin, 'Content-Type': 'application/json',
            'X-CSRF-Token': client.cookies.get('__Host-ok_console_csrf'),
          }) },
        }, res => {
          const chunks = []
          res.on('data', chunk => chunks.push(chunk))
          res.on('end', () => resolve({ status: res.statusCode, json: JSON.parse(Buffer.concat(chunks).toString()) }))
        })
        req.on('error', reject)
        req.end(body ? JSON.stringify(body) : undefined)
      })
      await pool.query('TRUNCATE ok_console.security_settings, ok_console.security_settings_audit')
      // Founder D1: a new installation starts at TOTP Required; an unenrolled password-only sign-in only enrols.
      const passwordOnly = await signIn({ username: 'admin-one', password })
      expect((await settings(passwordOnly)).status).toBe(403)
      const loginInput = await credentials('admin-one')
      const admin = await signIn(loginInput)
      const readback = await settings(admin)
      expect(readback).toMatchObject({ status: 200, json: { data: { localTotp: 'required', idleMinutes: 60, editable: true,
        limits: { minimumLocalTotp: 'disabled' } } } })
      // Relaxing (TOTP Disabled) needs the password and a fresh code: neither a missing nor a replayed code is accepted.
      const relax = { revision: readback.json.data.revision, localTotp: 'disabled', idleMinutes: 30, maximumMinutes: 75 }
      expect((await settings(admin, { ...relax, password })).status).toBe(403)
      expect((await settings(admin, { ...relax, password, code: loginInput.code })).status).toBe(401)
      const disabled = await settings(admin, { ...relax, password, code: code() })
      expect(disabled).toMatchObject({ status: 200, json: { data: { signInRequired: true, localTotp: 'disabled', idleMinutes: 30 } } })
      expect((await settings(admin)).status).toBe(403)
      // TOTP Disabled: the enrolled Super Admin signs in with the password only and can still administer Security.
      const withoutCode = await signIn({ username: 'admin-one', password })
      const relaxed = await settings(withoutCode)
      expect(relaxed).toMatchObject({ status: 200, json: { data: { localTotp: 'disabled', maximumMinutes: 75 } } })
      // A password-only Super Admin turns TOTP back on with the current password alone (tightening).
      const tighten = { revision: relaxed.json.data.revision, localTotp: 'required', idleMinutes: 30, maximumMinutes: 75 }
      expect((await settings(withoutCode, { ...tighten, password: 'not the password at all' })).status).toBe(401)
      expect(await settings(withoutCode, { ...tighten, password })).toMatchObject({ status: 200, json: { data: { signInRequired: true, localTotp: 'required' } } })
      expect((await settings(withoutCode)).status).toBe(403)
      await expect(signIn({ username: 'admin-one', password })).rejects.toThrow()
      const signedInAgain = await signIn(await credentials('admin-one'))
      expect(await settings(signedInAgain)).toMatchObject({ status: 200, json: { data: { localTotp: 'required', maximumMinutes: 75 } } })
      const audit = await pool.query("SELECT previous, effective FROM ok_console.security_settings_audit WHERE method='Local' ORDER BY changed_at")
      expect(audit.rows.map(row => [row.previous.localTotp, row.effective.localTotp])).toEqual([['required', 'disabled'], ['disabled', 'required']])
    } finally {
      if (policyRuntime.server.listening) await new Promise(resolve => policyRuntime.server.close(resolve))
      await policyRuntime.sessionRuntime.close()
    }
  }, 30_000)

  it('durably audits each pre-verifier rejection once through the HTTPS runtime', async () => {
    const inputs = [
      { cause: 'ORIGIN_REJECTED', status: 403, headers: { origin: 'https://other.invalid', 'content-type': 'application/json' }, body: '{}' },
      { cause: 'CONTENT_TYPE_REJECTED', status: 415, headers: { origin, 'content-type': 'text/plain' }, body: '{}' },
      { cause: 'REQUEST_INVALID', status: 401, headers: { origin, 'content-type': 'application/json' }, body: '{' },
      { cause: 'REQUEST_INVALID', status: 401, headers: { origin, 'content-type': 'application/json' }, body: '{}' },
    ]
    const expected = []
    for (const { cause, status, headers, body } of inputs) {
      const response = await new Promise((resolve, reject) => {
        const request = https.request(new URL('/api/console/v0/auth/local', origin), { method: 'POST', ca, headers }, response => {
          response.resume()
          response.on('end', () => resolve(response))
        })
        request.on('error', reject)
        request.end(body)
      })
      expect(response.statusCode).toBe(status)
      expected.push({ authentication_method: 'Bootstrap', outcome: 'Denied', cause, principal_digest: null })
      const { rows } = await pool.query('SELECT authentication_method, outcome, cause, principal_digest FROM ok_console.authentication_audit ORDER BY event_id')
      // Check after every response, including both REQUEST_INVALID cases: no missing or duplicate write.
      expect(rows).toEqual(expected)
      expect((await pool.query('SELECT * FROM ok_console.local_access_audit')).rows).toEqual([])
    }
  })

  const postLogin = (username, value = password) => new Promise((resolve,reject) => {
    const request = https.request(new URL('/api/console/v0/local-identity/login',origin), {
      method:'POST',ca,headers:{Origin:origin,'Content-Type':'application/json'},
    }, response => { response.resume(); response.on('end',()=>resolve(response)) })
    request.on('error',reject)
    request.end(JSON.stringify({username,password:value}))
  })

  it('wires runtime throttle factories and HTTP logins to independent principal and global rows', async () => {
    const pepper = Buffer.alloc(32,2)
    expect(throttleConfigurations).toHaveLength(2)
    expect(throttleConfigurations[0]).toEqual({pool:runtimePool,pepper})
    const ordinary = throttleConfigurations[1]
    expect(ordinary).toEqual({pool:expect.any(Object),pepper})
    expect(ordinary.pool).not.toBe(runtimePool)
    expect(ordinary.pool.query).toBeTypeOf('function')
    expect(ordinary.pool.connect).toBeTypeOf('function')
    const hmac = value => createHmac('sha256',pepper).update(value).digest('base64url')
    const expectedRows = username => [hmac(`throttle:principal:${username}`),hmac('throttle:global')]
    expect((await postLogin('sprayed-user','wrong')).statusCode).toBe(401)
    const ordinaryRows = (await pool.query('SELECT principal_digest,failures FROM ok_identity.login_throttle ORDER BY principal_digest')).rows
    expect(ordinaryRows).toHaveLength(2)
    expect(ordinaryRows).toEqual(expect.arrayContaining(expectedRows('ordinary:sprayed-user').map(principal_digest=>({principal_digest,failures:1}))))
    expect((await pool.query('SELECT * FROM ok_console.local_access_throttle')).rows).toEqual([])
    const seed = client()
    try { await seed.request('/api/console/v0/auth/local',{username:'named-bootstrap',password,reason:'Runtime throttle isolation verification'}) }
    finally { await seed.close() }
    const exceptionalRows=(await pool.query('SELECT principal_digest,failures FROM ok_console.local_access_throttle')).rows
    expect(exceptionalRows).toHaveLength(2)
    expect(exceptionalRows).toEqual(expect.arrayContaining(expectedRows('named-bootstrap').map(principal_digest=>({principal_digest,failures:0}))))
    expect((await pool.query('SELECT principal_digest,failures FROM ok_identity.login_throttle ORDER BY principal_digest')).rows).toEqual(ordinaryRows)
  },15000)

  it('P7 refuses unrelated hash saturation without consuming the admin attempts', async () => {
    await init()
    const hash = identity.hash.bind(identity)
    for (let round=0;round<5;round++) {
      const entered=barrier(), finish=barrier()
      let running=0
      const spy=vi.spyOn(identity,'hash').mockImplementation(async (...args) => {
        if (++running===2) entered.resolve()
        await finish.promise
        return hash(...args)
      })
      const pending=[0,1].map(i=>identity.login({username:`other-${round}-${i}`,password:'wrong'},'unrelated').catch(error=>error))
      try {
        await entered.promise
        await expect(identity.login({username:'admin-one',password},'capacity')).rejects.toMatchObject({status:503})
        expect((await pool.query('SELECT * FROM ok_identity.login_throttle WHERE principal_digest=$1',[identity.throttle.digest('ordinary:admin-one')])).rows).toEqual([])
        expect((await pool.query('SELECT failures FROM ok_identity.login_throttle WHERE principal_digest=$1',[identity.throttle.globalDigest()])).rows[0].failures).toBe((round+1)*2)
      } finally { finish.resolve(); await Promise.all(pending); spy.mockRestore() }
      expect(identity.hashing).toBe(0)
    }
    expect(await sessions.resolve((await identity.login(await credentials('admin-one'),'after-saturation')).cookie)).not.toBeNull()
    expect((await pool.query('SELECT failures,blocked_until FROM ok_identity.login_throttle WHERE principal_digest=$1',[identity.throttle.digest('ordinary:admin-one')])).rows[0]).toEqual({failures:0,blocked_until:null})
    console.log('P7 unrelated=10 capacity503=5 adminFailures=0 correctAfterwards=200')
  },20000)

  it('P2 eight parallel correct logins reserve only two attempts and do not self-lock', async () => {
    await init()
    const entered=barrier(),finish=barrier(), hash=identity.hash.bind(identity)
    let running=0
    const spy=vi.spyOn(identity,'hash').mockImplementation(async (...args)=>{
      if (++running===2) entered.resolve()
      await finish.promise
      return hash(...args)
    })
    const pending=Array.from({length:8},()=>identity.login({username:'admin-one',password},'parallel').catch(error=>error))
    try {
      await entered.promise
      expect((await pool.query('SELECT failures,blocked_until FROM ok_identity.login_throttle')).rows)
        .toEqual([{failures:2,blocked_until:null},{failures:2,blocked_until:null}])
    } finally { finish.resolve() }
    const results=await Promise.all(pending)
    spy.mockRestore()
    expect(results.filter(result=>result.cookie)).toHaveLength(2)
    expect(results.filter(result=>result.status===503)).toHaveLength(6)
    expect(results.filter(result=>result.status===401)).toHaveLength(0)
    expect(identity.hashing).toBe(0)
    expect((await pool.query('SELECT failures,blocked_until FROM ok_identity.login_throttle')).rows)
      .toEqual([{failures:0,blocked_until:null},{failures:0,blocked_until:null}])
    await expect(identity.login({username:'admin-one',password},'after-parallel')).resolves.toHaveProperty('cookie')
    console.log('P2 parallel=8 granted=2 capacity503=6 denied401=0 reservedPeak=2 finalPrincipal=0 finalGlobal=0 subsequent=200')
  },15000)

  it('denies an ordinary HTTP login when concurrent wrong attempts own the block during its KDF', async () => {
    await init()
    for (let i=0;i<2;i++) await identity.throttle.reserve('ordinary:admin-one')
    const entered=barrier(),finish=barrier(), hash=LocalIdentity.prototype.hash
    const spy=vi.spyOn(LocalIdentity.prototype,'hash').mockImplementation(async function(...args) {
      if (args[0]===password) { entered.resolve(); await finish.promise }
      return hash.apply(this,args)
    })
    const pending=postLogin('admin-one')
    try {
      await entered.promise
      for (let i=0;i<2;i++) expect((await postLogin('admin-one','wrong')).statusCode).toBe(401)
      const before=(await pool.query('SELECT failures,blocked_until FROM ok_identity.login_throttle WHERE principal_digest=$1',[identity.throttle.digest('ordinary:admin-one')])).rows[0]
      expect(before).toEqual({failures:5,blocked_until:expect.any(Date)})
      finish.resolve()
      const response=await pending
      expect(response.statusCode).toBe(401)
      expect(response.headers['set-cookie']).toBeUndefined()
      expect((await pool.query("SELECT action FROM ok_identity.audit WHERE action LIKE 'Login%' ORDER BY event_id")).rows)
        .toEqual([{action:'LoginDenied'},{action:'LoginDenied'},{action:'LoginDenied'}])
      expect((await pool.query('SELECT * FROM ok_console.sessions WHERE revoked_at IS NULL')).rows).toEqual([])
      expect((await pool.query('SELECT * FROM ok_console.sessions')).rows).toEqual([])
      expect((await pool.query('SELECT failures,blocked_until FROM ok_identity.login_throttle WHERE principal_digest=$1',[identity.throttle.digest('ordinary:admin-one')])).rows[0]).toEqual(before)
    } finally { finish.resolve(); await pending; spy.mockRestore() }
  },15000)

  it('contains a server-ended ordinary reservation in an isolated HTTP process and evicts its client', async () => {
    const source = `
      import pg from 'pg'
      import { createServer } from 'node:http'
      import { createSessionRuntime } from './bff/security/runtime.mjs'
      import { PostgresLocalAccessThrottle } from './bff/security/localAccess.mjs'
      const admin = new pg.Pool({connectionString:process.env.OK_CONSOLE_TEST_POSTGRES_URL})
      let pool, fired=false, pid, removed=false
      const runtime = await createSessionRuntime({env:JSON.parse(process.env.OK214_RUNTIME_ENV),
        poolFactory: configuration => {
          pool=new pg.Pool({...configuration,max:1})
          pool.on('remove',client=>{if(client.processID===pid) removed=true})
          return pool
        },
        throttleFactory: configuration => new PostgresLocalAccessThrottle({...configuration,
          afterStatement: async ({client,sql})=>{
            if(fired || configuration.pool===pool || !sql.includes('FOR UPDATE')) return
            fired=true
            pid=(await client.query('SELECT pg_backend_pid() AS pid')).rows[0].pid
            await admin.query('SELECT pg_terminate_backend($1)',[pid])
            await new Promise(resolve=>setTimeout(resolve,100))
          },
        }),
      })
      const server=createServer(async (request,response)=>runtime.localIdentityHandler({request,response,
        pathname:'/api/console/v0/local-identity/login',correlationId:'ended-ordinary'}))
      try {
        await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve))
        const response=await fetch('http://127.0.0.1:'+server.address().port+'/api/console/v0/local-identity/login',{
          method:'POST',headers:{origin:runtime.expectedOrigin,'content-type':'application/json'},
          body:JSON.stringify({username:'admin-one',password:'irrelevant'}),
        })
        const body=await response.json(), failedPoolCount=pool.totalCount
        const next=(await pool.query('SELECT pg_backend_pid() AS pid,42 AS answer')).rows[0]
        const sessions=(await admin.query('SELECT count(*)::int AS n FROM ok_console.sessions')).rows[0].n
        console.log(JSON.stringify({status:response.status,cookie:response.headers.get('set-cookie'),body,
          fired,alive:true,removed,failedPoolCount,nextWorks:next.answer===42 && next.pid!==pid,sessions}))
      } finally {
        server.closeAllConnections()
        await new Promise(resolve=>server.close(resolve))
        await runtime.close(); await admin.end()
      }
    `
    const result=await new Promise((resolve,reject)=>execFile(process.execPath,['--input-type=module','-e',source],{
      env:{...process.env,OK214_RUNTIME_ENV:JSON.stringify(env)},timeout:10000,
    },(error,stdout,stderr)=>error?reject(error):resolve({stdout,stderr})))
    expect(result.stderr).toBe('')
    expect(JSON.parse(result.stdout.trim())).toEqual({status:503,cookie:null,body:{error:{code:'LOCAL_IDENTITY_REJECTED',message:'Local identity request could not be completed.'}},
      fired:true,alive:true,removed:true,failedPoolCount:0,nextWorks:true,sessions:0})
    console.log('ORDINARY_PG_END status=503 alive=true removed=true failedPoolCount=0 nextWorks=true sessions=0')
  },15000)

  it('completes authenticated Bootstrap -> admin -> create/list -> local login -> disable -> all session paths rejected over verified HTTPS', async () => {
    const seed = client()
    await seed.request('/api/console/v0/auth/local',{ username:'named-bootstrap',password,reason:'Attended administrator initialization' })
    await seed.request('/api/console/v0/local-identity/initialize',{ username:'admin-one',password })
    await expect(seed.request('/api/console/v0/local-identity/initialize',{ username:'admin-two',password })).rejects.toThrow()
    const admin = await login('admin-one')
    const made = await admin.request('/api/console/v0/local-identity/create',{ username:'reader-one',password,consoleReader:true })
    expect((await admin.request('/api/console/v0/local-identity/list')).users).toHaveLength(2)
    const reader = await login('reader-one')
    expect((await reader.request('/api/console/v0/auth/session')).data.subject.method).toBe('Local')
    expect((await reader.request('/api/console/v0/overview')).kind).toBe('PlatformOverview')
    expect((await reader.request('/api/console/v0/session')).data.subject.assurance).toBe('Local development')
    await expect(reader.request('/api/console/v0/local-identity/list')).rejects.toThrow()
    await admin.request('/api/console/v0/local-identity/disable',{ id:made.user.id })
    await expect(login('reader-one')).rejects.toThrow()
    await expect(reader.request('/api/console/v0/auth/session')).rejects.toThrow()
    await expect(reader.request('/api/console/v0/auth/session/rotate',{})).rejects.toThrow()
    await expect(reader.request('/api/console/v0/overview')).rejects.toThrow()
    const events = (await pool.query('SELECT action FROM ok_identity.audit')).rows.map(r=>r.action)
    expect(events).toEqual(expect.arrayContaining(['Initialized','Created','Disabled','LoginDenied','LoginGranted']))
    expect(JSON.stringify((await pool.query('SELECT * FROM ok_identity.audit')).rows)).not.toContain(password)
    await admin.close(); await seed.close()
  },30000)

  it('runs the attended CLI itself for initialize/create/list/disable without echoing passwords', async () => {
    const command = (args, extra = {}) => new Promise((resolve, reject) => {
      const child = execFile('python3', [fileURLToPath(new URL('../fixtures/ok214_cli_pty.py', import.meta.url))], {
        env: { ...process.env, OK_CONSOLE_ORIGIN:origin, OK_CONSOLE_LOCAL_TLS_CA_FILE:`${directory}/cert.pem` }, timeout:25000,
      }, (error, stdout) => error ? reject(error) : resolve(stdout))
      child.stdin.end(JSON.stringify({ node:process.execPath, cli:fileURLToPath(new URL('../cli/localIdentity.mjs',import.meta.url)),args,password,...extra }))
    })
    await command(['initialize','admin-one','--admin','named-bootstrap'])
    await enrolled('admin-one')
    const signIn = ['Administrator password: ', 'Authenticator code: ']
    const created = await command(['create','cli-reader','--admin','admin-one','--console-reader'], {
      prompts: [...signIn, 'New account password (15+ characters): ', 'Confirm new account password: '], answers: [password, code(), password, password] })
    expect(created).toContain('cli-reader')
    expect(await command(['list','--admin','admin-one'], { prompts: signIn, answers: [password, code()] })).toContain('cli-reader')
    const reader = await login('cli-reader')
    const row=(await pool.query("SELECT id FROM ok_identity.accounts WHERE username='cli-reader'")).rows[0]
    await command(['disable',row.id,'--admin','admin-one'], { prompts: signIn, answers: [password, code()] })
    await expect(reader.request('/api/console/v0/auth/session')).rejects.toThrow()
    await expect(login('cli-reader')).rejects.toThrow()
  },30000)

  it('provisions named Bootstrap material through hidden TTY input with private file permissions', async () => {
    const target=`${directory}/provisioned`
    await new Promise((resolve,reject)=>{
      const child=execFile('python3',[fileURLToPath(new URL('../fixtures/ok214_cli_pty.py',import.meta.url))],{
        env:{...process.env,OK_CONSOLE_ENVIRONMENT_ID:scope.environmentId,OK_CONSOLE_TENANT_ID:'platform'},timeout:10000,
      },(error,stdout)=>error?reject(error):resolve(stdout))
      child.stdin.end(JSON.stringify({node:process.execPath,cli:fileURLToPath(new URL('../cli/provisionLocalBootstrap.mjs',import.meta.url)),args:[target,'seed-operator'],password,
        prompts:['Named Bootstrap password (15+ characters): ','Confirm Bootstrap password: ']}))
    })
    const account=JSON.parse(await readFile(`${target}/bootstrap.json`,'utf8')).accounts[0]
    expect(account.username).toBe('seed-operator')
    expect(account.permissions).toEqual(['local.users.initialize','local.users.recover'])
    expect(JSON.stringify(account)).not.toContain(password)
    const {stat}=await import('node:fs/promises')
    expect((await stat(target)).mode & 0o777).toBe(0o700)
    expect((await stat(`${target}/bootstrap.json`)).mode & 0o777).toBe(0o600)
    expect((await pool.query('SELECT count(*)::int AS count FROM ok_identity.accounts')).rows[0].count).toBe(0)
  },15000)

  it('serializes concurrent first-admin initialization and never reopens it', async () => {
    const results = await Promise.allSettled([init(),init()])
    expect(results.filter(r=>r.status==='fulfilled')).toHaveLength(1)
    await pool.query('UPDATE ok_identity.accounts SET enabled=false')
    await expect(init()).rejects.toMatchObject({ status:409 })
  },15000)

  it('protects the last administrator under concurrent disable requests', async () => {
    await init()
    // Second administrator is a test fixture, not a new role-management API.
    await pool.query("INSERT INTO ok_identity.accounts SELECT gen_random_uuid(),'admin-two',salt,verifier,hash_profile,true,true,1,clock_timestamp() FROM ok_identity.accounts LIMIT 1")
    const context = await adminContext()
    const admins=(await pool.query('SELECT id FROM ok_identity.accounts')).rows
    const outcomes=await Promise.allSettled(admins.map(row=>identity.manage('disable',context,{id:row.id},'race')))
    expect(outcomes.filter(r=>r.status==='fulfilled')).toHaveLength(1)
    expect((await pool.query('SELECT count(*)::int AS count FROM ok_identity.accounts WHERE administrator AND enabled')).rows[0].count).toBe(1)
  },15000)

  it('leaves no usable sessions after disable races with login and rotation across store instances', async () => {
    await init(); const admin=await adminContext()
    const made=await identity.manage('create',admin,{username:'race-reader',password,consoleReader:true},'create')
    const issued=await identity.login(await credentials('race-reader'),'login')
    const other = new PostgresSessionStore({ allowedMethods: ['OIDC', 'BreakGlass', 'Bootstrap', 'Local'], pool,codec:sessions.codec,deploymentEpoch:'test-epoch',contextValidator:(c,db)=>identity.current(c,db) })
    const results=await Promise.allSettled([
      identity.login(await credentials('race-reader'),'racing-login'),
      other.rotate(issued.cookie), identity.manage('disable',admin,{id:made.user.id},'disable'),
    ])
    expect(results[2].status).toBe('fulfilled')
    for (const result of results.slice(0,2)) if (result.status==='fulfilled' && result.value?.cookie) expect(await other.resolve(result.value.cookie)).toBeNull()
    expect(await sessions.resolve(issued.cookie)).toBeNull()
  },20000)

  it('requires admin authority, CSRF and same-origin mutations; redacts errors', async () => {
    const guest=client()
    await expect(guest.request('/api/console/v0/local-identity/list')).rejects.toThrow()
    await init(); const admin=await login('admin-one')
    admin.cookies.delete('__Host-ok_console_csrf')
    await expect(admin.request('/api/console/v0/local-identity/create',{username:'reader-one',password,consoleReader:true})).rejects.toThrow()
    expect((await pool.query('SELECT count(*)::int AS count FROM ok_identity.accounts')).rows[0].count).toBe(1)
    expect(cookieHeader(admin)).not.toContain(password)
    await expect(identity.manage('list',{...bootstrap,permissions:['local.users.admin']},{},'denied')).rejects.toMatchObject({status:403})
  },15000)

  it('starts and signs in locally when configured external OIDC discovery is unavailable', async () => {
    await init()
    await writeFile(`${directory}/oidc-secret`,'test-client-secret',{mode:0o600})
    await writeFile(`${directory}/mapping.json`,JSON.stringify({version:'v1',subjects:[{providerSubject:'external-sub',identityId:'external-id',displayName:'External',assurance:['Federated'],tenantIds:['platform'],permissions:[]}]}),{mode:0o600})
    const offline = await createSessionRuntime({ env:{...env,OK_CONSOLE_LOCAL_ACCESS_MODE:'disabled',OK_CONSOLE_OIDC_ENABLED:'true',OK_CONSOLE_OIDC_ISSUER:'https://unavailable.invalid/',OK_CONSOLE_OIDC_PROVIDER_ID:'external',OK_CONSOLE_OIDC_CLIENT_ID:'test-client',OK_CONSOLE_OIDC_CLIENT_SECRET_FILE:`${directory}/oidc-secret`,OK_CONSOLE_OIDC_SUBJECT_MAPPINGS_FILE:`${directory}/mapping.json`}, oidcProtocolFactory:async()=>{throw new Error('Provider unavailable')} })
    try {
      expect(await offline.ready()).toBe(true)
      expect(await offline.sessionStore.resolve((await identity.login(await credentials('admin-one'),'local')).cookie)).not.toBeNull()
      expect(offline.localIdentityHandler).toBeTypeOf('function')
      let code
      expect(await offline.oidcHandler({pathname:'/api/console/v0/auth/oidc/start',response:{writeHead:(status)=>{code=status},end:()=>{}}})).toBe(true)
      expect(code).toBe(503)
    } finally { await offline.close() }
  },15000)

  it('rolls back account changes and session issuance when audit insertion fails', async () => {
    await init(); const admin=await adminContext()
    const target=await identity.manage('create',admin,{username:'audit-reader',password,consoleReader:true},'create')
    await pool.query("CREATE OR REPLACE FUNCTION ok_identity.reject_audit() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'audit unavailable'; END $$")
    await pool.query('CREATE TRIGGER reject_audit BEFORE INSERT ON ok_identity.audit FOR EACH ROW EXECUTE FUNCTION ok_identity.reject_audit()')
    try {
      const before=(await pool.query('SELECT count(*)::int AS count FROM ok_console.sessions')).rows[0].count
      await expect(identity.manage('create',admin,{username:'not-created',password,consoleReader:true},'create')).rejects.toMatchObject({status:503})
      await expect(identity.login({username:'admin-one',password},'login')).rejects.toMatchObject({status:503})
      expect((await pool.query('SELECT count(*)::int AS count FROM ok_identity.accounts')).rows[0].count).toBe(2)
      await expect(identity.manage('disable',admin,{id:target.user.id},'disable')).rejects.toMatchObject({status:503})
      expect((await pool.query('SELECT enabled FROM ok_identity.accounts WHERE id=$1',[target.user.id])).rows[0].enabled).toBe(true)
      expect((await pool.query('SELECT count(*)::int AS count FROM ok_console.sessions')).rows[0].count).toBe(before)
      await expect(identity.manage('disable',admin,{id:admin.subject.id},'disable')).rejects.toBeDefined()
    } finally {
      await pool.query('DROP TRIGGER reject_audit ON ok_identity.audit')
      await pool.query('DROP FUNCTION ok_identity.reject_audit()')
    }
  },15000)

  it('applies durable ordinary throttling across instances without blocking exceptional access', async () => {
    for(let i=0;i<5;i++) await expect(identity.login({username:'unknown-user',password},'denied')).rejects.toBeDefined()
    const throttle=new PostgresLocalAccessThrottle({pool:ordinaryThrottlePool(pool),pepper:Buffer.alloc(32,2)})
    expect(await throttle.reserve('ordinary:unknown-user')).toEqual({blocked:true})
    expect(await new PostgresLocalAccessThrottle({pool,pepper:Buffer.alloc(32,2)}).reserve('named-bootstrap')).toMatchObject({blocked:false})
    expect(JSON.stringify((await pool.query('SELECT * FROM ok_identity.login_throttle')).rows)).not.toContain('unknown-user')
  },15000)

  it('counts five bad ordinary passwords and refuses a correct sixth before KDF', async () => {
    await init()
    const hash = vi.spyOn(identity, 'hash')
    try {
      for (let i = 0; i < 5; i++) await expect(identity.login({username:'admin-one',password:'wrong'}, 'bad')).rejects.toMatchObject({status:401})
      expect(hash).toHaveBeenCalledTimes(5)
      expect((await pool.query('SELECT failures FROM ok_identity.login_throttle')).rows).toEqual([{failures:5},{failures:5}])
      await expect(identity.login({username:'admin-one',password}, 'blocked')).rejects.toMatchObject({status:401})
      expect(identity.hashing).toBe(0)
      expect(hash).toHaveBeenCalledTimes(5)
      const response = await new Promise((resolve,reject) => {
        const request = https.request(new URL('/api/console/v0/local-identity/login',origin), {
          method:'POST',ca,headers:{Origin:origin,'Content-Type':'application/json'},
        }, response => { response.resume(); response.on('end',()=>resolve(response)) })
        request.on('error',reject)
        request.end(JSON.stringify({username:'admin-one',password}))
      })
      expect(response.statusCode).toBe(401)
      expect(response.headers['set-cookie']).toBeUndefined()
      expect((await pool.query('SELECT count(*)::int AS n FROM ok_console.sessions')).rows[0].n).toBe(0)
      expect((await pool.query("SELECT count(*)::int AS n FROM ok_identity.audit WHERE action='LoginDenied'")).rows[0].n).toBe(7)
    } finally { hash.mockRestore() }
  },15000)

  it('sanitizes real PostgreSQL query errors through pool and transaction clients', async () => {
    const wrapped = ordinaryThrottlePool(pool)
    const db = await wrapped.connect()
    try {
      for (const target of [wrapped,db]) {
        let caught
        try { await target.query('SELECT missing_column FROM ok_console.local_access_throttle') } catch (error) { caught=error }
        expect(caught).toMatchObject({code:'42703',message:'Ordinary login throttle operation failed.'})
        expect(caught.cause).toBeUndefined()
        expect(caught.detail).toBeUndefined()
        expect(caught.stack).not.toContain('ok_identity.login_throttle')
      }
    } finally { db.release() }
  })

  it('refuses reservation INSERT failures with 503 before KDF and without a session', async () => {
    await init()
    const database = new URL(await readFile(env.OK_CONSOLE_POSTGRES_URL_FILE,'utf8'))
    const restricted = new pg.Pool({connectionString:database.toString()})
    const failed = new LocalIdentity({pool:restricted, sessions, throttle:new PostgresLocalAccessThrottle({pool:ordinaryThrottlePool(restricted),pepper:Buffer.alloc(32,2)}),scope, codec: sessions.codec})
    const hash = vi.spyOn(failed, 'hash')
    await pool.query('REVOKE INSERT ON ok_identity.login_throttle FROM ok214_runtime')
    try {
      await expect(failed.login({username:'admin-one',password}, 'unavailable')).rejects.toMatchObject({status:503})
      expect(failed.hashing).toBe(0)
      expect(hash).not.toHaveBeenCalled()
      const response = await new Promise((resolve,reject) => {
        const request = https.request(new URL('/api/console/v0/local-identity/login',origin), {
          method:'POST',ca,headers:{Origin:origin,'Content-Type':'application/json'},
        }, response => { response.resume(); response.on('end',()=>resolve(response)) })
        request.on('error',reject)
        request.end(JSON.stringify({username:'admin-one',password}))
      })
      expect(response.statusCode).toBe(503)
      expect(response.headers['set-cookie']).toBeUndefined()
      expect((await pool.query('SELECT count(*)::int AS n FROM ok_console.sessions')).rows[0].n).toBe(0)
      expect((await pool.query('SELECT count(*)::int AS n FROM ok_console.local_access_throttle')).rows[0].n).toBe(0)
    } finally {
      await pool.query('GRANT INSERT ON ok_identity.login_throttle TO ok214_runtime')
      hash.mockRestore()
      await restricted.end()
    }
  },15000)

  it('caps sprayed ordinary usernames at the shared global row in the ordinary table only', async () => {
    const ordinary = new PostgresLocalAccessThrottle({pool:ordinaryThrottlePool(pool),pepper:Buffer.alloc(32,2)})
    for (let i=0;i<50;i++) expect(await ordinary.reserve(`ordinary:spray-${i}`)).toMatchObject({blocked:false})
    expect(await ordinary.reserve('ordinary:spray-50')).toEqual({blocked:true})
    const rows = (await pool.query('SELECT principal_digest,failures,blocked_until FROM ok_identity.login_throttle')).rows
    expect(rows).toHaveLength(51)
    expect(rows.find(row=>row.principal_digest===ordinary.globalDigest())).toMatchObject({failures:50,blocked_until:expect.any(Date)})
    expect(rows.filter(row=>row.principal_digest!==ordinary.globalDigest()).every(row=>row.failures===1 && row.blocked_until===null)).toBe(true)
    expect((await pool.query('SELECT count(*)::int AS n FROM ok_console.local_access_throttle')).rows[0].n).toBe(0)
    expect(await new PostgresLocalAccessThrottle({pool,pepper:Buffer.alloc(32,2)}).reserve('named-bootstrap')).toMatchObject({blocked:false})
  },15000)

  it.each(['throw','refused'])('issues no session when settlement is %s', async (failure) => {
    await init()
    const settle = vi.spyOn(identity.throttle,'success').mockImplementationOnce(async () => {
      if (failure === 'throw') throw new Error('settlement unavailable')
      return {refused:true}
    })
    try {
      await expect(identity.login({username:'admin-one',password}, 'settle')).rejects.toMatchObject({status:failure==='throw'?503:401})
      expect(settle).toHaveBeenCalledWith('ordinary:admin-one',expect.objectContaining({blocked:false}))
      expect((await pool.query('SELECT * FROM ok_console.sessions')).rows).toHaveLength(0)
      expect((await pool.query("SELECT action FROM ok_identity.audit WHERE correlation_id='settle'")).rows)
        .toEqual(failure==='refused' ? [{action:'LoginDenied'}] : [])
    } finally { settle.mockRestore() }
  },15000)

  it('settles a successful principal and global reservation without touching exceptional rows', async () => {
    await init()
    const issued = await identity.login(await credentials('admin-one'),'success')
    expect(await sessions.resolve(issued.cookie)).not.toBeNull()
    expect((await pool.query('SELECT failures,blocked_until FROM ok_identity.login_throttle')).rows).toEqual([{failures:0,blocked_until:null},{failures:0,blocked_until:null}])
    expect((await pool.query('SELECT count(*)::int AS n FROM ok_console.local_access_throttle')).rows[0].n).toBe(0)
  },15000)

  it('fails closed when identity, session or throttle tables are unavailable', async () => {
    await init(); const admin=await login('admin-one')
    for (const [schema,table,path,body] of [
      ['ok_identity','accounts','/api/console/v0/auth/session',undefined],
      ['ok_console','sessions','/api/console/v0/auth/session',undefined],
      ['ok_identity','login_throttle','/api/console/v0/local-identity/login',{username:'admin-one',password}],
    ]) {
      await pool.query(`ALTER TABLE ${schema}.${table} RENAME TO unavailable_table`)
      try { await expect(admin.request(path,body)).rejects.toThrow() }
      finally { await pool.query(`ALTER TABLE ${schema}.unavailable_table RENAME TO ${table}`) }
    }
    await admin.close()
  },15000)

  it('runs the HTTP lifecycle with a non-owner runtime role that cannot edit audit history or own schemas', async () => {
    const database=new URL(await readFile(env.OK_CONSOLE_POSTGRES_URL_FILE,'utf8'))
    const restricted=new pg.Pool({connectionString:database.toString()})
    try {
      await expect(restricted.query('DELETE FROM ok_identity.audit')).rejects.toMatchObject({code:'42501'})
      await expect(restricted.query('CREATE TABLE ok_identity.bypass(id int)')).rejects.toMatchObject({code:'42501'})
      await expect(restricted.query('ALTER TABLE ok_console.sessions ADD COLUMN bypass int')).rejects.toMatchObject({code:'42501'})
    } finally { await restricted.end() }
  })

  it.runIf(process.env.OK_CONSOLE_TEST_LOCAL_BROWSER === 'true')('signs an ordinary user into the actual Console and rejects session reuse after disable', async () => {
    await init(); const admin=await adminContext()
    const created=await identity.manage('create',admin,{username:'browser-reader',password,consoleReader:true},'create')
    const {chromium}=await import('@playwright/test')
    const browser=await chromium.launch({headless:true})
    try {
      // Test-only CA bypass for Chromium; CLI/API acceptance above verifies the actual CA.
      const context=await browser.newContext({ignoreHTTPSErrors:true})
      const page=await context.newPage()
      await page.goto(origin)
      const browserLogin=await credentials('browser-reader')
      await page.getByLabel('Username',{exact:true}).fill('browser-reader')
      await page.getByLabel('Password',{exact:true}).fill(password)
      await page.getByLabel('Authenticator code',{exact:true}).fill(browserLogin.code)
      await page.getByRole('button',{name:'Sign in',exact:true}).click()
      await page.getByRole('button',{name:'Sign out of OpenKubes Console',exact:true}).waitFor({timeout:10000})
      expect(await page.evaluate(()=>({local:globalThis.localStorage.length,session:globalThis.sessionStorage.length}))).toEqual({local:0,session:0})
      await page.screenshot({path:'/tmp/ok214-console-local-login.png',fullPage:true})
      await identity.manage('disable',admin,{id:created.user.id},'disable')
      const status=await page.evaluate(async()=> (await fetch('/api/console/v0/auth/session')).status)
      expect(status).toBe(401)
      await page.reload()
      await page.getByRole('button',{name:'Sign in',exact:true}).waitFor({timeout:10000})
    } finally { await browser.close() }
  },30000)

  it.runIf(process.env.OK_CONSOLE_TEST_LOCAL_BROWSER === 'true')('returns a Local user to the sign-in page on Sign out without a reload', async () => {
    await init(); const admin=await adminContext()
    await identity.manage('create',admin,{username:'browser-signout',password,consoleReader:true},'create')
    const {chromium}=await import('@playwright/test')
    const browser=await chromium.launch({headless:true})
    try {
      const context=await browser.newContext({ignoreHTTPSErrors:true})
      const page=await context.newPage()
      await page.goto(origin)
      const browserLogin=await credentials('browser-signout')
      await page.getByLabel('Username',{exact:true}).fill('browser-signout')
      await page.getByLabel('Password',{exact:true}).fill(password)
      await page.getByLabel('Authenticator code',{exact:true}).fill(browserLogin.code)
      await page.getByRole('button',{name:'Sign in',exact:true}).click()
      const signOut=page.getByRole('button',{name:'Sign out of OpenKubes Console',exact:true})
      await signOut.waitFor({timeout:10000})
      await signOut.click()
      await page.getByRole('button',{name:'Sign in',exact:true}).waitFor({timeout:5000})
      expect(await page.evaluate(async()=> (await fetch('/api/console/v0/auth/session')).status)).toBe(401)
    } finally { await browser.close() }
  },30000)

  it.runIf(process.env.OK_CONSOLE_TEST_LOCAL_BROWSER === 'true')('enrols an authenticator in the actual Console at first sign-in, then signs in with a later code', async () => {
    await init(); const admin=await adminContext()
    await identity.manage('create',admin,{username:'browser-enrol',password,consoleReader:true},'create')
    const {chromium}=await import('@playwright/test')
    const browser=await chromium.launch({headless:true})
    try {
      const page=await (await browser.newContext({ignoreHTTPSErrors:true})).newPage()
      const signIn=async (value) => {
        await page.getByLabel('Username',{exact:true}).fill('browser-enrol')
        await page.getByLabel('Password',{exact:true}).fill(password)
        if (value) await page.getByLabel('Authenticator code',{exact:true}).fill(value)
        await page.getByRole('button',{name:'Sign in',exact:true}).click()
      }
      await page.goto(origin)
      await signIn()
      await page.getByRole('button',{name:'Show authenticator secret',exact:true}).click()
      const secret=base32Decode(await page.getByLabel('Setup key').inputValue())
      expect(await page.getByLabel('Authenticator URI').inputValue()).toMatch(/^otpauth:\/\/totp\/OpenKubes%20Console%3Abrowser-enrol\?secret=/)
      await page.getByLabel('Authenticator code',{exact:true}).fill(code(secret))
      await page.getByRole('button',{name:'Confirm authenticator',exact:true}).click()
      await page.getByText('Authenticator enrolled.').waitFor({timeout:10000})
      expect(await page.getByLabel('Setup key').count()).toBe(0)
      await signIn(code(secret))
      await page.getByRole('button',{name:'Sign out of OpenKubes Console',exact:true}).waitFor({timeout:10000})
      expect(await page.evaluate(()=>({local:globalThis.localStorage.length,session:globalThis.sessionStorage.length}))).toEqual({local:0,session:0})
    } finally { await browser.close() }
  },30000)

  it('recovers an existing named admin through separately authorized Bootstrap without reopening initialization', async () => {
    await init(); const issued=await identity.login(await credentials('admin-one'),'login')
    await expect(identity.manage('recover',{...bootstrap,permissions:[]},{username:'admin-one',password},'denied')).rejects.toMatchObject({status:403})
    await identity.manage('recover',bootstrap,{username:'admin-one',password},'recover')
    expect(await sessions.resolve(issued.cookie)).toBeNull()
    // Recovery also cleared the factor: the next sign-in is limited to TOTP enrolment.
    expect((await identity.login({username:'admin-one',password},'login')).mfaEnrolmentRequired).toBe(true)
    expect((await pool.query("SELECT totp_secret FROM ok_identity.accounts WHERE username='admin-one'")).rows[0].totp_secret).toBeNull()
    await expect(init()).rejects.toMatchObject({status:409})
  },15000)
  // --- Mandatory Local TOTP (ADR-046 standalone amendment) ---
  const raw = (path, body, client) => new Promise((resolve, reject) => {
    const csrf = client?.cookies.get('__Host-ok_console_csrf')
    const request = https.request(new URL(path, origin), { method: body === undefined ? 'GET' : 'POST', ca, headers: { Origin: origin, 'Content-Type': 'application/json',
      ...(csrf ? { 'X-CSRF-Token': csrf } : {}), ...(client ? { Cookie: cookieHeader(client) } : {}) } }, response => {
      const chunks = []
      response.on('data', chunk => chunks.push(chunk))
      response.on('end', () => {
        for (const header of response.headers['set-cookie'] ?? []) {
          const [pair] = header.split(';'); const index = pair.indexOf('=')
          client?.cookies.set(pair.slice(0, index), pair.slice(index + 1))
        }
        const text = Buffer.concat(chunks).toString('utf8')
        resolve({ status: response.statusCode, text, body: text ? JSON.parse(text) : undefined })
      })
    })
    request.on('error', reject)
    request.end(body === undefined ? undefined : JSON.stringify(body))
  })
  const auditActions = async () => (await pool.query('SELECT action FROM ok_identity.audit ORDER BY event_id')).rows.map(row => row.action)
  const failures = async (username) => (await pool.query('SELECT failures FROM ok_identity.login_throttle WHERE principal_digest=$1', [identity.throttle.digest(`ordinary:${username}`)])).rows[0]?.failures ?? 0

  it('limits an account without a factor to enrolment, returns the secret once and confirms only with a valid code', async () => {
    await init()
    const pending = client()
    const signedIn = await raw('/api/console/v0/local-identity/login', { username: 'admin-one', password }, pending)
    expect(signedIn).toMatchObject({ status: 200, body: { mfaEnrolmentRequired: true } })
    expect(signedIn.text).not.toContain('admin-one')
    // Every other route fails closed for the enrolment-limited session.
    for (const [path, body] of [['/api/console/v0/auth/session'], ['/api/console/v0/overview'], ['/api/console/v0/session'], ['/api/console/v0/local-identity/list'],
      ['/api/console/v0/local-identity/policy'], ['/api/console/v0/local-identity/create', { username: 'bypass-user', password, consoleReader: true }],
      ['/api/console/v0/local-identity/change-password', { currentPassword: password, newPassword: password + 'x' }],
      ['/api/console/v0/local-identity/reset-mfa', { id: randomId() }], ['/api/console/v0/auth/session/rotate', {}]]) {
      // A copy of the cookies: a 401 clears them in the client, an attacker would keep them.
      const probe = client(); probe.cookies = new Map(pending.cookies)
      const response = await raw(path, body, probe)
      expect([401, 403], path).toContain(response.status)
    }
    expect((await pool.query("SELECT count(*)::int AS n FROM ok_identity.accounts WHERE username='bypass-user'")).rows[0].n).toBe(0)
    const first = await raw('/api/console/v0/local-identity/mfa-enrol', {}, pending)
    expect(first.status).toBe(200)
    expect(first.body).toMatchObject({ issuer: 'OpenKubes Console', account: 'admin-one', algorithm: 'SHA1', digits: 6, period: 30 })
    expect(first.body.otpauthUri).toBe(`otpauth://totp/OpenKubes%20Console%3Aadmin-one?secret=${first.body.secret}&issuer=OpenKubes%20Console&algorithm=SHA1&digits=6&period=30`)
    // Re-enrolling before confirmation replaces the pending secret.
    const second = await raw('/api/console/v0/local-identity/mfa-enrol', {}, pending)
    expect(second.body.secret).not.toBe(first.body.secret)
    const secret = base32Decode(second.body.secret)
    expect(secret).toHaveLength(20)
    const stored = (await pool.query("SELECT * FROM ok_identity.accounts WHERE username='admin-one'")).rows[0]
    expect(stored.totp_confirmed).toBe(false)
    expect(JSON.stringify(stored)).not.toContain(second.body.secret)
    expect(JSON.stringify(stored)).not.toContain(secret.toString('base64'))
    // The old secret, a wrong and a malformed code are refused and counted.
    for (const value of [code(base32Decode(first.body.secret)), '000000', 'abcdef', undefined]) {
      expect((await raw('/api/console/v0/local-identity/mfa-confirm', { code: value }, pending)).status).toBe(401)
    }
    expect(await failures('admin-one')).toBe(4)
    const confirmCode = code(secret)
    expect((await raw('/api/console/v0/local-identity/mfa-confirm', { code: confirmCode }, pending))).toMatchObject({ status: 200, body: { enrolled: true } })
    // Confirmation revokes the enrolment session; the secret is never readable again.
    expect((await raw('/api/console/v0/local-identity/mfa-enrol', {}, pending)).status).toBe(401)
    // The confirmation step is consumed: the same code cannot sign in.
    expect((await raw('/api/console/v0/local-identity/login', { username: 'admin-one', password, code: confirmCode })).status).toBe(401)
    const admin = client()
    const full = await raw('/api/console/v0/local-identity/login', { username: 'admin-one', password, code: code(secret) }, admin)
    expect(full.status).toBe(200)
    expect(full.body.data.subject.assurance).toContain('TOTP')
    expect((await raw('/api/console/v0/local-identity/mfa-enrol', {}, admin)).status).toBe(403)
    const listed = await raw('/api/console/v0/local-identity/list', undefined, admin)
    expect(listed.body.users[0]).toMatchObject({ username: 'admin-one', mfaEnrolled: true })
    expect(listed.text).not.toMatch(/totp|secret/i)
    expect(await auditActions()).toEqual(expect.arrayContaining(['MfaEnrolmentSession', 'MfaEnrolmentStarted', 'MfaDenied', 'MfaEnrolled', 'LoginGranted']))
    expect(JSON.stringify((await pool.query('SELECT * FROM ok_identity.audit')).rows)).not.toContain(second.body.secret)
  }, 30000)

  it('refuses missing, wrong, skewed and replayed codes and counts them against the durable throttle', async () => {
    await init(); await enrolled('admin-one')
    const attempt = (value) => identity.login({ username: 'admin-one', password, ...(value === undefined ? {} : { code: value }) }, 'mfa')
    now += 30_000
    const at = (offset) => totpCode(totpSecret, totpStep(now) + offset)
    for (const value of [undefined, '', '12345', '1234567', 'abcdef', at(-2), at(2), String((Number(at(0)) + 1) % 1_000_000).padStart(6, '0')]) {
      await expect(attempt(value)).rejects.toMatchObject({ status: 401 })
    }
    expect(await failures('admin-one')).toBe(5)
    await pool.query('TRUNCATE ok_identity.login_throttle')
    // ±1 step of skew is accepted; each step only once, and never an earlier one.
    await expect(attempt(at(-1))).resolves.toHaveProperty('cookie')
    await expect(attempt(at(-1))).rejects.toMatchObject({ status: 401 })
    await expect(attempt(at(1))).resolves.toHaveProperty('cookie')
    await expect(attempt(at(0))).rejects.toMatchObject({ status: 401 })
    await expect(attempt(at(1))).rejects.toMatchObject({ status: 401 })
    // A success settles the principal row; the two later refusals count again.
    expect(await failures('admin-one')).toBe(2)
    // Concurrent use of one code: exactly one session. (The step after at(1) above.)
    now += 60_000
    const results = await Promise.allSettled([attempt(at(0)), attempt(at(0))])
    expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1)
    const denied = (await pool.query("SELECT actor_id FROM ok_identity.audit WHERE action='MfaDenied'")).rows
    expect(denied.length).toBeGreaterThanOrEqual(6)
  }, 30000)

  it('lets an administrator reset another account factor, revoking its sessions, and audits it', async () => {
    await init(); const admin = await login('admin-one')
    const made = await admin.request('/api/console/v0/local-identity/create', { username: 'reader-mfa', password, consoleReader: true })
    const reader = await login('reader-mfa')
    expect((await raw('/api/console/v0/local-identity/reset-mfa', { id: made.user.id }, reader)).status).toBe(403)
    const self = (await pool.query("SELECT id FROM ok_identity.accounts WHERE username='admin-one'")).rows[0].id
    expect((await raw('/api/console/v0/local-identity/reset-mfa', { id: self }, admin)).status).toBe(409)
    const reset = await raw('/api/console/v0/local-identity/reset-mfa', { id: made.user.id }, admin)
    expect(reset).toMatchObject({ status: 200, body: { user: { username: 'reader-mfa', mfaEnrolled: false } } })
    expect(reset.text).not.toMatch(/secret/i)
    expect((await raw('/api/console/v0/auth/session', undefined, reader)).status).toBe(401)
    expect((await identity.login({ username: 'reader-mfa', password, code: code() }, 'after-reset')).mfaEnrolmentRequired).toBe(true)
    expect((await pool.query("SELECT actor_id,target_id FROM ok_identity.audit WHERE action='MfaReset'")).rows).toEqual([{ actor_id: self, target_id: made.user.id }])
  }, 30000)

  const bootstrapCommand = (args, { tty = true, exit = 0, answers } = {}) => new Promise((resolve, reject) => {
    const cli = fileURLToPath(new URL('../cli/bootstrapAdmin.mjs', import.meta.url))
    const childEnv = { ...process.env, ...env, OK_CONSOLE_TEST_POSTGRES_URL: '' }
    if (!tty) return execFile(process.execPath, [cli, ...args], { env: childEnv, timeout: 10000 }, (error, stdout, stderr) => resolve({ code: error?.code ?? 0, stdout, stderr }))
    const child = execFile('python3', [fileURLToPath(new URL('../fixtures/ok214_cli_pty.py', import.meta.url))], { env: childEnv, timeout: 25000 },
      (error, stdout) => error ? reject(error) : resolve({ code: exit, stdout }))
    const prompts = answers ? ['Administrator username: ', 'Administrator password (15+ characters): ', 'Confirm administrator password: '] : []
    child.stdin.end(JSON.stringify({ node: process.execPath, cli, args, password, prompts, answers: answers ?? [], exit }))
  })

  it('creates the first administrator only through the attended bootstrap-admin command, once', async () => {
    // No TTY, no or an empty reason: refused before any database change.
    const detached = await bootstrapCommand(['--reason', 'Initial installation'], { tty: false })
    expect(detached.code).toBe(1)
    expect(detached.stderr).toContain('An attended terminal is required')
    for (const args of [[], ['--reason'], ['--reason', ''], ['--reason', 'ok', '--password', password], ['--username', 'x', '--reason', 'Initial']]) {
      expect((await bootstrapCommand(args, { tty: false })).code, JSON.stringify(args)).toBe(1)
    }
    expect((await pool.query('SELECT count(*)::int AS n FROM ok_identity.accounts')).rows[0].n).toBe(0)
    // Mismatched confirmation: nothing is created.
    await bootstrapCommand(['--reason', 'Initial installation'], { exit: 1, answers: ['first-admin', password, password + 'x'] })
    expect((await pool.query('SELECT count(*)::int AS n FROM ok_identity.accounts')).rows[0].n).toBe(0)
    const created = await bootstrapCommand(['--reason', 'Initial installation'], { answers: ['first-admin', password, password] })
    expect(created.stdout).toContain('Administrator first-admin created')
    const account = (await pool.query("SELECT a.*, s.initialized FROM ok_identity.accounts a, ok_identity.state s WHERE username='first-admin'")).rows[0]
    expect(account).toMatchObject({ administrator: true, super_admin: true, enabled: true, totp_confirmed: false, initialized: true })
    const audit = (await pool.query('SELECT actor_id,target_id,action,reason,host FROM ok_identity.audit')).rows
    expect(audit).toEqual([{ actor_id: 'bootstrap', target_id: account.id, action: 'Initialized', reason: 'Initial installation', host: expect.any(String) }])
    expect(audit[0].host.length).toBeGreaterThan(0)
    expect(JSON.stringify(audit)).not.toContain(password)
    // Second run: refused before prompting; also when the state was reset but an administrator exists.
    const again = await bootstrapCommand(['--reason', 'Second attempt'], { exit: 1 })
    expect(again.stdout).toContain('already exists')
    await pool.query('UPDATE ok_identity.state SET initialized=false')
    await expect(init()).rejects.toMatchObject({ status: 409 })
    expect((await bootstrapCommand(['--reason', 'Third attempt'], { exit: 1 })).stdout).toContain('already exists')
    expect((await pool.query('SELECT count(*)::int AS n FROM ok_identity.accounts')).rows[0].n).toBe(1)
    await pool.query('UPDATE ok_identity.state SET initialized=true')
    // The new administrator must enrol TOTP at first sign-in.
    expect((await identity.login({ username: 'first-admin', password }, 'first')).mfaEnrolmentRequired).toBe(true)
  }, 60000)

  it('creates the first administrator once from the Helm existingSecret through the same one-time initialize', async () => {
    const secret = await mkdtemp(`${tmpdir()}/ok-bootstrap-secret-`)
    try {
      await writeFile(`${secret}/username`, 'gitops-admin\n', { mode: 0o600 })
      await writeFile(`${secret}/password`, `${password}\n`, { mode: 0o600 })
      const run = () => unattendedBootstrap({ identity, pool, directory: secret, scope, authorizationRevision: 'mapping-1', host: 'console-0', log: () => {} })
      // Two replicas starting together: exactly one account, one audit record.
      expect((await Promise.all([run(), run()])).sort()).toEqual(['created', 'initialized'])
      const account = (await pool.query("SELECT a.*, s.initialized FROM ok_identity.accounts a, ok_identity.state s WHERE username='gitops-admin'")).rows[0]
      expect(account).toMatchObject({ administrator: true, super_admin: true, enabled: true, totp_confirmed: false, initialized: true })
      const audit = (await pool.query('SELECT actor_id,target_id,action,reason,host FROM ok_identity.audit')).rows
      expect(audit).toEqual([{ actor_id: 'bootstrap', target_id: account.id, action: 'Initialized', reason: UNATTENDED_REASON, host: 'console-0' }])
      expect(JSON.stringify(audit)).not.toContain(password)
      // A changed Secret on a later restart never resets or adds an account.
      await writeFile(`${secret}/password`, 'A different credential 99!!', { mode: 0o600 })
      await writeFile(`${secret}/username`, 'someone-else', { mode: 0o600 })
      expect(await run()).toBe('initialized')
      expect((await pool.query('SELECT count(*)::int AS n FROM ok_identity.accounts')).rows[0].n).toBe(1)
      expect((await pool.query('SELECT verifier FROM ok_identity.accounts')).rows[0].verifier).toBe(account.verifier)
      // Also refused when the state flag was reset but an administrator exists.
      await pool.query('UPDATE ok_identity.state SET initialized=false')
      expect(await run()).toBe('initialized')
      await pool.query('UPDATE ok_identity.state SET initialized=true')
      expect((await identity.login({ username: 'gitops-admin', password }, 'first')).mfaEnrolmentRequired).toBe(true)
    } finally { await rm(secret, { recursive: true, force: true }) }
  }, 60000)

  it('creates the first Super Admin in the browser with a short-lived single-use setup code (founder D3)', async () => {
    await pool.query('UPDATE ok_identity.state SET setup_digest=NULL, setup_expires_at=NULL')
    expect(await identity.setupRequired()).toBe(true)
    // Without an issued code, any code is refused.
    await expect(identity.setup({ code: 'ABCD-EFGH-JKMN-PQRS-TVWX', username: 'browser-admin', password }, 'none')).rejects.toMatchObject({ status: 401 })
    const first = await identity.issueSetupCode()
    const { code: issued } = await identity.issueSetupCode()
    expect(issued).toMatch(/^[0-9A-HJKMNP-TV-Z]{4}(-[0-9A-HJKMNP-TV-Z]{4}){4}$/)
    // Only the digest is stored; issuing again replaces the earlier code.
    expect(JSON.stringify((await pool.query('SELECT * FROM ok_identity.state')).rows)).not.toContain(issued.replaceAll('-', ''))
    await expect(identity.setup({ code: first.code, username: 'browser-admin', password }, 'old')).rejects.toMatchObject({ status: 401 })
    // An invalid password is rejected before the code is consumed.
    await expect(identity.setup({ code: issued, username: 'browser-admin', password: 'short' }, 'weak')).rejects.toMatchObject({ status: 400 })
    // Two submissions of the same code: exactly one Super Admin.
    const outcomes = await Promise.allSettled([
      identity.setup({ code: issued.toLowerCase(), username: 'browser-admin', password }, 'one'),
      identity.setup({ code: issued, username: 'browser-other', password }, 'two'),
    ])
    expect(outcomes.filter(o => o.status === 'fulfilled')).toHaveLength(1)
    const accounts = (await pool.query('SELECT username, administrator, super_admin, totp_confirmed FROM ok_identity.accounts')).rows
    expect(accounts).toHaveLength(1)
    expect(accounts[0]).toMatchObject({ administrator: true, super_admin: true, totp_confirmed: false })
    const audit = (await pool.query("SELECT actor_id, reason, host FROM ok_identity.audit WHERE action='Initialized'")).rows
    expect(audit).toEqual([{ actor_id: 'bootstrap', reason: SETUP_REASON, host: 'browser' }])
    expect(await identity.setupRequired()).toBe(false)
    expect((await pool.query('SELECT setup_digest FROM ok_identity.state')).rows[0].setup_digest).toBeNull()
    // Once set up: no new code, and the other paths refuse too.
    await expect(identity.issueSetupCode()).rejects.toMatchObject({ status: 409 })
    await expect(init()).rejects.toMatchObject({ status: 409 })
  }, 60000)

  it('expires a setup code after its lifetime', async () => {
    const { code: expiring } = await identity.issueSetupCode()
    await pool.query("UPDATE ok_identity.state SET setup_expires_at = clock_timestamp() - interval '1 second'")
    await expect(identity.setup({ code: expiring, username: 'late-admin', password }, 'late')).rejects.toMatchObject({ status: 401 })
    expect((await pool.query('SELECT count(*)::int AS n FROM ok_identity.accounts')).rows[0].n).toBe(0)
  }, 60000)
})
