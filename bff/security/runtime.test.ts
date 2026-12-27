// @vitest-environment node

import { Readable } from 'node:stream'
import { describe, expect, it, vi } from 'vitest'
import { createSessionRuntime, SessionRuntimeConfigurationError } from './runtime.mjs'

const key = Buffer.alloc(32, 7).toString('base64')
const files: Record<string, string> = {
  '/run/secrets/postgres-url': 'postgresql://console:secret@127.0.0.1:5432/console',
  '/run/secrets/postgres-ca': 'test-ca',
  '/run/secrets/envelope-keys': JSON.stringify({ 'key-2026-08': key }),
  '/run/secrets/oidc-client-secret': 'client-secret',
  '/run/secrets/oidc-subjects': JSON.stringify({
    version: 'v1',
    subjects: [{ providerSubject: 'subject-1', identityId: 'user-1', displayName: 'Mapped User', assurance: ['Federated'], tenantIds: ['platform'], permissions: ['platform.read'] }],
  }),
  '/run/secrets/local-pepper': Buffer.alloc(32, 9).toString('base64'),
  '/run/secrets/local-accounts': JSON.stringify({
    version: 'v1', accounts: [{ username: 'recovery-admin', enabled: true,
      salt: Buffer.alloc(16, 3).toString('base64'), verifier: Buffer.alloc(32, 4).toString('base64'),
      identityId: 'local-1', displayName: 'Recovery Admin', environmentId: 'community-preview',
      tenantIds: ['platform'], permissions: ['platform.read'] }],
  }),
}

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
}

const fileReader = async (filename: string) => {
  const value = files[filename]
  if (value === undefined) throw new Error('missing')
  return Buffer.from(value)
}

describe('session runtime configuration', () => {
  it('keeps the session service explicitly disabled without reading secrets', async () => {
    const reader = vi.fn()
    const runtime = await createSessionRuntime({ env: { OK_CONSOLE_DEV_PROTOTYPE_ENABLED: 'true' }, fileReader: reader })

    expect(runtime).toMatchObject({ mode: 'disabled', prototypeEnabled: true, sessionStore: null, authorizer: undefined })
    expect(reader).not.toHaveBeenCalled()
    await runtime.close()
  })

  it('requires exact prototype opt-in when session configuration is missing or disabled', async () => {
    await expect(createSessionRuntime({ env: {} })).rejects.toThrow('OK_CONSOLE_DEV_PROTOTYPE_ENABLED=true')
    await expect(createSessionRuntime({ env: { OK_CONSOLE_SESSION_STORE_MODE: 'disabled', OK_CONSOLE_DEV_PROTOTYPE_ENABLED: 'True' } }))
      .rejects.toThrow('OK_CONSOLE_DEV_PROTOTYPE_ENABLED=true')
    await expect(createSessionRuntime({ env: { OK_CONSOLE_SESSION_STORE_MODE: 'disabled' } }))
      .rejects.toThrow('OK_CONSOLE_DEV_PROTOTYPE_ENABLED=true')
    await expect(createSessionRuntime({ env: { OK_CONSOLE_SESSION_STORE_MODE: 'disabled', OK_CONSOLE_DISPOSABLE_LOCAL_CLUSTER_ACKNOWLEDGED: 'true' } }))
      .rejects.toThrow('OK_CONSOLE_DEV_PROTOTYPE_ENABLED=true')
  })

  it.each(['127.0.0.1', '::1', 'localhost'])('allows prototype binding to %s', async (host) => {
    await expect(createSessionRuntime({ env: { OK_CONSOLE_DEV_PROTOTYPE_ENABLED: 'true', OK_CONSOLE_BFF_HOST: host } }))
      .resolves.toMatchObject({ mode: 'disabled', prototypeEnabled: true })
  })

  it('requires exact disposable-cluster acknowledgment for non-loopback or production prototype runtime', async () => {
    for (const host of ['0.0.0.0', '::', '10.0.0.5', 'console.example']) {
      await expect(createSessionRuntime({ env: {
        OK_CONSOLE_DEV_PROTOTYPE_ENABLED: 'true', OK_CONSOLE_BFF_HOST: host,
      } })).rejects.toThrow('prototype BFF host')
    }
    await expect(createSessionRuntime({ env: {
      OK_CONSOLE_DEV_PROTOTYPE_ENABLED: 'true', OK_CONSOLE_BFF_HOST: '0.0.0.0',
      OK_CONSOLE_DISPOSABLE_LOCAL_CLUSTER_ACKNOWLEDGED: 'True',
    } })).rejects.toThrow('prototype BFF host')
    await expect(createSessionRuntime({ env: {
      OK_CONSOLE_DEV_PROTOTYPE_ENABLED: 'true', NODE_ENV: 'production',
      OK_CONSOLE_DISPOSABLE_LOCAL_CLUSTER_ACKNOWLEDGED: 'True',
    } })).rejects.toThrow('cannot use NODE_ENV=production')
    await expect(createSessionRuntime({ env: {
      OK_CONSOLE_DEV_PROTOTYPE_ENABLED: 'true', OK_CONSOLE_BFF_HOST: '0.0.0.0', NODE_ENV: 'production',
      OK_CONSOLE_DISPOSABLE_LOCAL_CLUSTER_ACKNOWLEDGED: 'true',
    } })).resolves.toMatchObject({ mode: 'disabled', prototypeEnabled: true })
  })

  it('does not expose a non-fixture source through the prototype authorizer', async () => {
    await expect(createSessionRuntime({
      env: { OK_CONSOLE_DEV_PROTOTYPE_ENABLED: 'true', OK_CONSOLE_OBSERVED_STATE_MODE: 'openkubes' },
    })).rejects.toThrow('requires the PostgreSQL session runtime')
  })

  it.each([undefined, '', null, ' ', 'automatic', 42])('rejects postgres observed-state mode %j before creating resources', async (sourceMode) => {
    const reader = vi.fn(fileReader)
    const poolFactory = vi.fn(() => ({ end: vi.fn() }))
    const storeFactory = vi.fn(() => ({ authorize: vi.fn() }))
    const transactionStoreFactory = vi.fn()
    const oidcProtocolFactory = vi.fn()
    const throttleFactory = vi.fn()
    const auditFactory = vi.fn()
    const authenticationAuditFactory = vi.fn()
    const startup = createSessionRuntime({
      env: { ...baseEnv, OK_CONSOLE_OBSERVED_STATE_MODE: sourceMode },
      fileReader: reader, poolFactory, storeFactory, transactionStoreFactory,
      oidcProtocolFactory, throttleFactory, auditFactory, authenticationAuditFactory,
    })

    await expect(startup).rejects.toBeInstanceOf(SessionRuntimeConfigurationError)
    await expect(startup).rejects.toThrow('OK_CONSOLE_OBSERVED_STATE_MODE must be explicitly set to fixture or openkubes')
    for (const factory of [reader, poolFactory, storeFactory, transactionStoreFactory,
      oidcProtocolFactory, throttleFactory, auditFactory, authenticationAuditFactory]) {
      expect(factory).not.toHaveBeenCalled()
    }
  })

  it.each(['fixture', 'openkubes'])('builds verified TLS and session authorization with explicit %s source mode', async (sourceMode) => {
    let poolConfiguration: Record<string, unknown> | undefined
    let storeConfiguration: Record<string, unknown> | undefined
    const end = vi.fn(async () => {})
    const authorize = vi.fn(async () => ({ allowed: true, identity: { id: 'user-1' } }))
    const runtime = await createSessionRuntime({
      env: { ...baseEnv, OK_CONSOLE_OBSERVED_STATE_MODE: sourceMode },
      fileReader,
      poolFactory: (configuration) => {
        poolConfiguration = configuration
        return { end }
      },
      storeFactory: (configuration) => {
        storeConfiguration = configuration
        return { authorize }
      },
    })

    expect(poolConfiguration).toMatchObject({
      connectionString: files['/run/secrets/postgres-url'],
      ssl: { ca: 'test-ca', rejectUnauthorized: true },
      max: 10,
      connectionTimeoutMillis: 5_000,
      statement_timeout: 5_000,
      query_timeout: 6_000,
    })
    expect(storeConfiguration).toMatchObject({ deploymentEpoch: 'epoch-2026-08' })
    const validator = storeConfiguration?.authorizationRevisionValidator as (input: { revision: string }) => Promise<boolean>
    expect(await validator({ revision: 'rbac-42' })).toBe(true)
    expect(await validator({ revision: 'rbac-41' })).toBe(false)

    const request = { headers: { cookie: '__Host-ok_console_session=opaque' } }
    await expect(runtime.authorizer?.({ request, permission: 'clusters.read' })).resolves.toMatchObject({ allowed: true })
    expect(authorize).toHaveBeenCalledWith(request.headers.cookie, {
      permission: 'clusters.read',
      environmentId: 'community-preview',
      tenantId: 'platform',
    })
    await runtime.close()
    await runtime.close()
    expect(end).toHaveBeenCalledTimes(1)
  })

  it('allows insecure transport only for an explicitly selected loopback database', async () => {
    let poolConfiguration: Record<string, unknown> | undefined
    await createSessionRuntime({
      env: { ...baseEnv, OK_CONSOLE_POSTGRES_ALLOW_INSECURE_LOOPBACK: 'true' },
      fileReader,
      poolFactory: (configuration) => {
        poolConfiguration = configuration
        return { end: async () => {} }
      },
      storeFactory: () => ({ authorize: async () => ({ allowed: false }) }),
    })

    expect(poolConfiguration?.ssl).toBe(false)
  })

  it('reports readiness only when PostgreSQL and the required session schema are available', async () => {
    const query = vi.fn()
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [{ ready: true }] })
      .mockRejectedValueOnce(new Error('database unavailable'))
    const runtime = await createSessionRuntime({
      // The chart's default add-on list: the App Catalog is not enabled.
      env: { ...baseEnv, OK_CONSOLE_ADDONS: 'resource-explorer,observability,security-posture,resource-map' },
      fileReader,
      poolFactory: () => ({ query, end: async () => {} }),
      storeFactory: () => ({ authorize: vi.fn() }),
    })

    // A live-source start first withdraws Local Cluster credentials whose binding no longer holds (here: no Local profile).
    expect(query.mock.calls[0][0]).toContain("binding = 'Local'")
    expect(query.mock.calls[0][1]?.[0]).toBeNull()
    await expect(runtime.ready()).resolves.toBe(true)
    expect(query.mock.calls[1][1]).toEqual([['ok_console.sessions']])
    await expect(runtime.ready()).resolves.toBe(false)
  })

  it('requires the App Catalog tables (migration 029) only when the App Catalog add-on is enabled', async () => {
    const query = vi.fn().mockResolvedValue({ rows: [{ ready: true }] })
    const runtime = await createSessionRuntime({
      env: { ...baseEnv, OK_CONSOLE_ADDONS: 'app-catalog' },
      fileReader,
      poolFactory: () => ({ query, end: async () => {} }),
      storeFactory: () => ({ authorize: vi.fn() }),
    })
    await expect(runtime.ready()).resolves.toBe(true)
    // The readiness query (a live-source start first withdraws stale Local Cluster credentials).
    expect(query.mock.calls.at(-1)?.[1]).toEqual([['ok_console.sessions', 'ok_console.catalog_sources', 'ok_console.catalog_sources_audit']])
    expect(runtime.appCatalog).toMatchObject({ installation: expect.any(String) })
  })

  it('wires OIDC only from a trusted issuer, confidential client secret, and explicit subject map', async () => {
    const oidcProtocolFactory = vi.fn(async () => ({ marker: 'protocol' }))
    const transactionStoreFactory = vi.fn(() => ({ create: vi.fn(), consume: vi.fn() }))
    const runtime = await createSessionRuntime({
      env: {
        ...baseEnv,
        OK_CONSOLE_OIDC_ENABLED: 'true',
        OK_CONSOLE_OIDC_PROVIDER_ID: 'provider-1',
        OK_CONSOLE_OIDC_ISSUER: 'https://identity.example/',
        OK_CONSOLE_OIDC_CLIENT_ID: 'ok-console',
        OK_CONSOLE_OIDC_CLIENT_SECRET_FILE: '/run/secrets/oidc-client-secret',
        OK_CONSOLE_OIDC_SUBJECT_MAPPINGS_FILE: '/run/secrets/oidc-subjects',
        OK_CONSOLE_LOCAL_ACCESS_PEPPER_FILE: '/run/secrets/local-pepper',
        OK_CONSOLE_OIDC_SUCCESS_REDIRECT: '/#/overview',
      },
      fileReader,
      poolFactory: () => ({ end: async () => {} }),
      storeFactory: () => ({ authorize: vi.fn(), create: vi.fn() }),
      transactionStoreFactory,
      oidcProtocolFactory,
      authenticationAuditFactory: () => ({ record: vi.fn() }),
    })

    expect(oidcProtocolFactory).toHaveBeenCalledWith({
      issuer: 'https://identity.example/', clientId: 'ok-console', clientSecret: 'client-secret', timeoutSeconds: 5, requiredAmr: [],
    })
    expect(transactionStoreFactory).toHaveBeenCalled()
    expect(runtime.oidcHandler).toEqual(expect.any(Function))
  })

  it('passes an explicit sign-in assurance policy to the protocol client and rejects a malformed one', async () => {
    const start = (requiredAmr: string) => {
      const oidcProtocolFactory = vi.fn(async () => ({ marker: 'protocol' }))
      const storeFactory = vi.fn((options: { contextValidator: (context: unknown) => Promise<boolean> }) => { void options; return { authorize: vi.fn(), create: vi.fn() } })
      return { oidcProtocolFactory, storeFactory, runtime: createSessionRuntime({
        env: { ...baseEnv, OK_CONSOLE_OIDC_ENABLED: 'true', OK_CONSOLE_OIDC_PROVIDER_ID: 'provider-1',
          OK_CONSOLE_OIDC_ISSUER: 'https://identity.example/', OK_CONSOLE_OIDC_CLIENT_ID: 'ok-console',
          OK_CONSOLE_OIDC_CLIENT_SECRET_FILE: '/run/secrets/oidc-client-secret', OK_CONSOLE_OIDC_SUBJECT_MAPPINGS_FILE: '/run/secrets/oidc-subjects',
          OK_CONSOLE_LOCAL_ACCESS_PEPPER_FILE: '/run/secrets/local-pepper', OK_CONSOLE_OIDC_REQUIRED_AMR: requiredAmr },
        fileReader, poolFactory: () => ({ end: async () => {} }), storeFactory,
        transactionStoreFactory: () => ({ create: vi.fn(), consume: vi.fn() }), oidcProtocolFactory,
        authenticationAuditFactory: () => ({ record: vi.fn() }),
      }) }
    }
    const enabled = start('pwd,otp')
    await enabled.runtime
    expect(enabled.oidcProtocolFactory).toHaveBeenCalledWith(expect.objectContaining({ requiredAmr: ['pwd', 'otp'] }))
    // Persisted sessions: every resolve, authorize and rotation re-checks the policy, so earlier sessions are denied.
    const session = (method: string, assurance: string[], verifiedAmr?: string[]) => ({ subject: { method, assurance }, ...(verifiedAmr ? { verifiedAmr } : {}) })
    const validate = enabled.storeFactory.mock.calls[0][0].contextValidator
    await expect(validate(session('OIDC', ['Federated']))).resolves.toBe(false)
    await expect(validate(session('OIDC', ['Federated', 'amr:pwd', 'amr:otp']))).resolves.toBe(false)
    await expect(validate(session('OIDC', ['Federated'], ['pwd']))).resolves.toBe(false)
    await expect(validate(session('OIDC', ['Federated'], ['pwd', 'otp']))).resolves.toBe(true)
    await expect(validate(session('BreakGlass', ['Password']))).resolves.toBe(true)
    for (const malformed of ['', 'pwd,', 'pwd, otp', 'a,b,c,d,e,f,g,h,i']) {
      const rejected = start(malformed)
      await expect(rejected.runtime).rejects.toThrow('OK_CONSOLE_OIDC_REQUIRED_AMR')
      expect(rejected.oidcProtocolFactory).not.toHaveBeenCalled()
    }
  })

  it('wires bootstrap only from mounted verifier mappings with durable throttle and audit ports', async () => {
    const throttleFactory = vi.fn(() => ({ reserve: vi.fn(), success: vi.fn() }))
    const auditFactory = vi.fn(() => ({ record: vi.fn() }))
    const authenticationAuditFactory = vi.fn(() => ({ record: vi.fn() }))
    const runtime = await createSessionRuntime({
      env: { ...baseEnv, OK_CONSOLE_LOCAL_ACCESS_MODE: 'bootstrap',
        OK_CONSOLE_LOCAL_ACCESS_ACCOUNTS_FILE: '/run/secrets/local-accounts',
        OK_CONSOLE_LOCAL_ACCESS_PEPPER_FILE: '/run/secrets/local-pepper' },
      fileReader, poolFactory: () => ({ end: async () => {} }),
      storeFactory: () => ({ authorize: vi.fn(), create: vi.fn(), revoke: vi.fn() }),
      throttleFactory, auditFactory, authenticationAuditFactory,
    })
    expect(throttleFactory).toHaveBeenCalled()
    expect(auditFactory).toHaveBeenCalled()
    expect(authenticationAuditFactory).toHaveBeenCalled()
    expect(runtime.localAccessHandler).toEqual(expect.any(Function))
  })

  const oidcEnv = {
    OK_CONSOLE_OIDC_ENABLED: 'true',
    OK_CONSOLE_OIDC_PROVIDER_ID: 'provider-1',
    OK_CONSOLE_OIDC_ISSUER: 'https://identity.example/',
    OK_CONSOLE_OIDC_CLIENT_ID: 'ok-console',
    OK_CONSOLE_OIDC_CLIENT_SECRET_FILE: '/run/secrets/oidc-client-secret',
    OK_CONSOLE_OIDC_SUBJECT_MAPPINGS_FILE: '/run/secrets/oidc-subjects',
    OK_CONSOLE_LOCAL_ACCESS_PEPPER_FILE: '/run/secrets/local-pepper',
  }
  const localEnv = (mode: string) => ({ OK_CONSOLE_LOCAL_ACCESS_MODE: mode,
    OK_CONSOLE_LOCAL_ACCESS_ACCOUNTS_FILE: '/run/secrets/local-accounts',
    OK_CONSOLE_LOCAL_ACCESS_PEPPER_FILE: '/run/secrets/local-pepper' })
  it.each([
    ['bootstrap-only', localEnv('bootstrap'), ['Bootstrap']],
    ['OIDC with break-glass', { ...oidcEnv, ...localEnv('breakglass') }, ['OIDC', 'BreakGlass']],
    ['OIDC only', oidcEnv, ['OIDC']],
    ['no sign-in method', {}, []],
    ['ok-local identity', { OK_CONSOLE_LOCAL_IDENTITY_ENABLED: 'true', OK_CONSOLE_PROFILE: 'ok-local', NODE_ENV: 'development',
      OK_CONSOLE_BFF_HOST: '127.0.0.1', OK_CONSOLE_BFF_PORT: '8787', OK_CONSOLE_ORIGIN: 'https://127.0.0.1:8787',
      OK_CONSOLE_LOCAL_ACCESS_PEPPER_FILE: '/run/secrets/local-pepper' }, ['Local']],
    ['standalone identity', { OK_CONSOLE_LOCAL_IDENTITY_ENABLED: 'true', OK_CONSOLE_PROFILE: 'standalone', NODE_ENV: 'production',
      OK_CONSOLE_LOCAL_ACCESS_PEPPER_FILE: '/run/secrets/local-pepper' }, ['Local']],
    ['standalone identity with OIDC', { ...oidcEnv, OK_CONSOLE_LOCAL_IDENTITY_ENABLED: 'true', OK_CONSOLE_PROFILE: 'standalone', NODE_ENV: 'production' }, ['OIDC', 'Local']],
  ])('gives the session store only the methods the %s mode enables', async (_mode, extra, expected) => {
    let storeConfiguration: Record<string, unknown> | undefined
    await createSessionRuntime({
      env: { ...baseEnv, ...extra },
      fileReader, poolFactory: () => ({ end: async () => {} }),
      storeFactory: (configuration) => {
        storeConfiguration = configuration
        return { authorize: vi.fn(), create: vi.fn(), revoke: vi.fn() }
      },
      transactionStoreFactory: () => ({ create: vi.fn(), consume: vi.fn() }),
      oidcProtocolFactory: async () => ({ marker: 'protocol' }),
      throttleFactory: () => ({ reserve: vi.fn(), success: vi.fn() }),
      auditFactory: () => ({ record: vi.fn() }),
      authenticationAuditFactory: () => ({ record: vi.fn() }),
    })
    expect(storeConfiguration?.allowedMethods).toEqual(expected)
  })

  const standaloneEnv = { OK_CONSOLE_LOCAL_IDENTITY_ENABLED: 'true', OK_CONSOLE_PROFILE: 'standalone', NODE_ENV: 'production',
    OK_CONSOLE_LOCAL_ACCESS_PEPPER_FILE: '/run/secrets/local-pepper' }
  const identityRuntime = (env: Record<string, string>, query = vi.fn(async () => ({ rows: [{ done: true }] }))) => createSessionRuntime({
    env: { ...baseEnv, ...env }, fileReader, poolFactory: () => ({ end: async () => {}, query }),
    storeFactory: () => ({ authorize: vi.fn(), create: vi.fn(), revoke: vi.fn() }),
    transactionStoreFactory: () => ({ create: vi.fn(), consume: vi.fn() }),
    throttleFactory: () => ({ reserve: vi.fn(), success: vi.fn() }),
    auditFactory: () => ({ record: vi.fn() }), authenticationAuditFactory: () => ({ record: vi.fn() }),
  })
  it('runs the unattended first-administrator step only for the standalone profile, as a no-op once initialized', async () => {
    const query = vi.fn(async () => ({ rows: [{ done: true }] }))
    await expect(identityRuntime({ ...standaloneEnv, OK_CONSOLE_LOCAL_BOOTSTRAP_DIR: '/run/secrets/ok-console/bootstrap' }, query)).resolves.toBeTruthy()
    expect(query).toHaveBeenCalledWith(expect.stringContaining('ok_identity.state'))
    for (const env of [{ ...standaloneEnv, OK_CONSOLE_LOCAL_BOOTSTRAP_DIR: 'relative' },
      { OK_CONSOLE_LOCAL_IDENTITY_ENABLED: 'true', OK_CONSOLE_PROFILE: 'ok-local', NODE_ENV: 'development', OK_CONSOLE_BFF_HOST: '127.0.0.1',
        OK_CONSOLE_BFF_PORT: '8787', OK_CONSOLE_ORIGIN: 'https://127.0.0.1:8787', OK_CONSOLE_LOCAL_ACCESS_PEPPER_FILE: '/run/secrets/local-pepper',
        OK_CONSOLE_LOCAL_BOOTSTRAP_DIR: '/run/secrets/ok-console/bootstrap' }]) {
      await expect(identityRuntime(env)).rejects.toThrow('supported only by the standalone profile')
    }
  })

  it('keeps bootstrap and breakglass mutually exclusive with OIDC', async () => {
    await expect(createSessionRuntime({
      env: { ...baseEnv, OK_CONSOLE_LOCAL_ACCESS_MODE: 'breakglass' }, fileReader,
      poolFactory: () => ({ end: async () => {} }), storeFactory: () => ({ authorize: vi.fn() }),
    })).rejects.toThrow('Bootstrap requires OIDC disabled; breakglass requires OIDC enabled.')
  })

  it.each([
    [{ ...baseEnv, OK_CONSOLE_ORIGIN: 'http://console.openkubes.example' }, 'exact HTTPS origin'],
    [{ ...baseEnv, OK_CONSOLE_POSTGRES_URL_FILE: 'postgres-url' }, 'absolute file path'],
    [{ ...baseEnv, OK_CONSOLE_SESSION_STORE_MODE: 'memory' }, 'disabled or postgres'],
    [{ ...baseEnv, OK_CONSOLE_POSTGRES_POOL_MAX: '1000' }, 'integer between 1 and 50'],
  ])('fails closed for invalid configuration', async (env, message) => {
    await expect(createSessionRuntime({ env, fileReader })).rejects.toThrow(message)
  })

  it('rejects non-loopback insecure transport without exposing its secret', async () => {
    const secret = 'postgresql://console:do-not-leak@db.internal:5432/console'
    const reader = async (filename: string) => filename === '/run/secrets/postgres-url'
      ? Buffer.from(secret)
      : fileReader(filename)

    let error: unknown
    try {
      await createSessionRuntime({
        env: { ...baseEnv, OK_CONSOLE_POSTGRES_ALLOW_INSECURE_LOOPBACK: 'true' },
        fileReader: reader,
      })
    } catch (caught) {
      error = caught
    }
    expect(error).toBeInstanceOf(SessionRuntimeConfigurationError)
    expect(String(error)).not.toContain('do-not-leak')
  })

  it('rejects database URL parameters that could override trusted TLS', async () => {
    const reader = async (filename: string) => filename === '/run/secrets/postgres-url'
      ? Buffer.from(`${files['/run/secrets/postgres-url']}?sslmode=disable`)
      : fileReader(filename)

    await expect(createSessionRuntime({ env: baseEnv, fileReader: reader })).rejects.toThrow(
      'PostgreSQL TLS is configured only through the trusted runtime profile.',
    )
  })
})

it.each(['249', '61001', 'no', '250.5', 'null', '0x1F4', '1e3', ' 300 ', '300\n'])('H5 rejects invalid query timeout %j', async value => {
  await expect(createSessionRuntime({ env: { ...baseEnv, OK_CONSOLE_POSTGRES_QUERY_TIMEOUT_MS: value }, fileReader })).rejects.toThrow('integer between 250 and 61000')
})
it.each(['5001', '6000', '61000', ''])('H5 configures bounded client query timeout %s', async value => {
  let config
  const runtime = await createSessionRuntime({ env: { ...baseEnv, OK_CONSOLE_POSTGRES_QUERY_TIMEOUT_MS: value }, fileReader, poolFactory: configuration => { config = configuration; return { end: async () => {} } }, storeFactory: () => ({}) })
  expect(config.query_timeout).toBe(value === '' ? 6000 : Number(value))
  expect(config.ssl).toEqual({ ca: 'test-ca', rejectUnauthorized: true })
  await runtime.close()
})

it.each(['250', '4999', '5000'])('J4 rejects query timeout <= statement timeout: %s', async value => {
  const factory = vi.fn()
  await expect(createSessionRuntime({ env: { ...baseEnv, OK_CONSOLE_POSTGRES_QUERY_TIMEOUT_MS: value }, fileReader, poolFactory: factory })).rejects.toThrow('must be greater than OK_CONSOLE_POSTGRES_STATEMENT_TIMEOUT_MS')
  expect(factory).not.toHaveBeenCalled()
})
it.each(['3000', '60000'])('J4 derives query timeout from statement timeout %s', async value => {
  let config
  const runtime = await createSessionRuntime({ env: { ...baseEnv, OK_CONSOLE_POSTGRES_STATEMENT_TIMEOUT_MS: value }, fileReader, poolFactory: configuration => { config = configuration; return { end: async () => {} } }, storeFactory: () => ({}) })
  expect(config.statement_timeout).toBe(Number(value))
  expect(config.query_timeout).toBe(Number(value) + 1000)
  await runtime.close()
})


it.each([
  { mode: 'bootstrap', method: 'Bootstrap', oidc: 'false' },
  { mode: 'breakglass', method: 'BreakGlass', oidc: 'true' },
])('wires $mode pre-verifier audit to $method through the runtime handler', async ({ mode, method, oidc }) => {
  const record = vi.fn()
  const runtime = await createSessionRuntime({
    env: { ...baseEnv,
      OK_CONSOLE_LOCAL_ACCESS_MODE: mode,
      OK_CONSOLE_LOCAL_ACCESS_ACCOUNTS_FILE: '/run/secrets/local-accounts',
      OK_CONSOLE_LOCAL_ACCESS_PEPPER_FILE: '/run/secrets/local-pepper',
      OK_CONSOLE_OIDC_ENABLED: oidc,
      OK_CONSOLE_OIDC_PROVIDER_ID: 'provider-1',
      OK_CONSOLE_OIDC_ISSUER: 'https://identity.example/',
      OK_CONSOLE_OIDC_CLIENT_ID: 'ok-console',
      OK_CONSOLE_OIDC_CLIENT_SECRET_FILE: '/run/secrets/oidc-client-secret',
      OK_CONSOLE_OIDC_SUBJECT_MAPPINGS_FILE: '/run/secrets/oidc-subjects',
    },
    fileReader,
    poolFactory: () => ({ end: vi.fn() }),
    storeFactory: () => ({ authorize: vi.fn(), create: vi.fn() }),
    throttleFactory: () => ({ reserve: vi.fn() }),
    auditFactory: () => ({ record: vi.fn() }),
    authenticationAuditFactory: () => ({ record }),
    oidcProtocolFactory: async () => ({}),
    transactionStoreFactory: () => ({}),
  })
  try {
    const writeHead = vi.fn(), end = vi.fn()
    const correlationId = 'corr-00000000-0000-4000-8000-000000000002'
    const request = Object.assign(Readable.from(['{}']), {
      method: 'POST', headers: { origin: 'https://wrong.example', 'content-type': 'application/json' },
    })
    await expect(runtime.localAccessHandler!({ request, response: { writeHead, end },
      pathname: '/api/console/v0/auth/local', correlationId })).resolves.toBe(true)
    expect(writeHead.mock.calls[0][0]).toBe(403)
    expect(record).toHaveBeenCalledExactlyOnceWith({ method, outcome: 'Denied', cause: 'ORIGIN_REJECTED',
      correlationId, reason: 'Rejected before credential verification' })
  } finally { await runtime.close() }
})
