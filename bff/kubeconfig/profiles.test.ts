// @vitest-environment node
import { randomBytes, X509Certificate } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { beforeAll, describe, expect, it, vi } from 'vitest'
import { createSessionRuntime } from '../security/runtime.mjs'
import { certificateFixture, otherUid, profile, route } from './fixtures'
import { loadKubeconfigProfiles } from './profiles.mjs'

const file = '/mounted/profiles.json'
const second = { ...route, id: 'second-pull', expectedClusterUid: otherUid }
const unpinned = { ...route, id: 'unpinned', expectedClusterUid: undefined }
const routes = new Map([route, second, unpinned].map(value => [value.id, value]))
let entry: ReturnType<typeof profile>
let leaf: string
beforeAll(() => {
  entry = profile(certificateFixture(true).cert)
  leaf = certificateFixture(false).cert
})
const load = (value: unknown, raw = false) =>
  loadKubeconfigProfiles(file, routes, async () => Buffer.from(raw ? String(value) : JSON.stringify(value)))
const invalid = 'Invalid kubeconfig access profiles configuration.'

describe('kubeconfig profile parsing', () => {
  it('leaves the feature off for an absent file', async () => {
    const reader = vi.fn()
    expect(await loadKubeconfigProfiles(undefined, routes, reader)).toEqual(new Map())
    expect(reader).not.toHaveBeenCalled()
  })
  it('accepts an explicit empty array', async () => expect(await load([])).toEqual(new Map()))
  it('rejects an unreadable file with a generic error', async () => {
    await expect(loadKubeconfigProfiles(file, routes, async () => { throw new Error('private path') }))
      .rejects.toThrow(invalid)
  })
  it('rejects a relative mount path', async () => {
    await expect(loadKubeconfigProfiles('profiles.json', routes, async () => Buffer.from('[]'))).rejects.toThrow(invalid)
  })
  it('validates a CA bundle and explicit issuer system trust', async () => {
    const { oidcIssuerCa, ...system } = entry
    const loaded = await load([{ ...system, apiCa: oidcIssuerCa + oidcIssuerCa, oidcIssuerSystemTrust: true },
      { ...entry, routeId: second.id, clusterUid: second.expectedClusterUid }])
    expect(loaded.size).toBe(2)
    expect(loaded.get(route.id)).not.toHaveProperty('oidcIssuerCa')
    expect(Buffer.from(loaded.get(route.id).apiCa, 'base64').toString()).toBe(oidcIssuerCa + oidcIssuerCa)
  })
  it('rejects an empty file', async () => expect(load('', true)).rejects.toThrow(invalid))
  it('rejects an oversized mount', async () => {
    const data = '[]' + ' '.repeat(2 * 1024 * 1024)
    await expect(load(data, true)).rejects.toThrow(invalid)
  })
  it('rejects invalid UTF-8 even in an otherwise usable entry', async () => {
    const raw = Buffer.from(JSON.stringify([{ ...entry, oidcClientId: 'utf8-marker' }]))
    raw[raw.indexOf('utf8-marker')] = 0xff
    await expect(loadKubeconfigProfiles(file, routes, async () => raw)).rejects.toThrow(invalid)
  })
  it('rejects malformed JSON', async () => expect(load('[{', true)).rejects.toThrow(invalid))
  it('rejects null', async () => expect(load(null)).rejects.toThrow(invalid))
  it('rejects a non-array document', async () => expect(load(entry)).rejects.toThrow(invalid))
  it('rejects a non-object entry', async () => expect(load([null])).rejects.toThrow(invalid))
  it('rejects a nested array entry', async () => expect(load([[]])).rejects.toThrow(invalid))
  it('rejects a duplicate JSON key, including an escaped spelling', async () => {
    const raw = JSON.stringify([entry]).replace('"routeId":', '"route\\u0049d":"dev-pull","routeId":')
    await expect(load(raw, true)).rejects.toThrow(invalid)
  })
  it.each([
    ['wrong route type', () => ({ routeId: 7 })],
    ['wrong UID type', () => ({ clusterUid: false })],
    ['malformed UID', () => ({ clusterUid: 'malformed' })],
    ['malformed route ID', () => ({ routeId: 'Invalid Route' })],
    ['wrong server type', () => ({ apiServer: ['https://192.0.2.10'] })],
    ['wrong client ID type', () => ({ oidcClientId: 7 })],
    ['wrong CA type', () => ({ apiCa: [] })],
    ['extra key', () => ({ extra: true })],
    ['missing key', () => ({ apiServer: undefined })],
    ['both issuer trust settings', () => ({ oidcIssuerSystemTrust: true })],
    ['neither issuer trust setting', () => ({ oidcIssuerCa: undefined })],
    ['system trust string', () => ({ oidcIssuerCa: undefined, oidcIssuerSystemTrust: 'true' })],
    ['system trust false', () => ({ oidcIssuerCa: undefined, oidcIssuerSystemTrust: false })],
    ['HTTP server URL', () => ({ apiServer: 'http://192.0.2.10' })],
    ['HTTP issuer URL', () => ({ oidcIssuer: 'http://identity.example.test' })],
    ['URL user information', () => ({ apiServer: 'https://operator@192.0.2.10' })],
    ['URL query', () => ({ oidcIssuer: 'https://identity.example.test?' })],
    ['invalid HTTPS port', () => ({ apiServer: 'https://192.0.2.10:99999' })],
    ['URL backslash', () => ({ apiServer: 'https://192.0.2.10/invalid\\path' })],
    ['URL control character', () => ({ apiServer: 'https://192.0.2.10/invalid\u0001path' })],
    ['URL fragment', () => ({ apiServer: 'https://192.0.2.10#' })],
    ['PRIVATE KEY block', () => ({ apiCa: entry.apiCa + '-----BEGIN PRIVATE KEY-----\n-----END PRIVATE KEY-----' })],
    ['non-certificate PEM', () => ({ oidcIssuerCa: '-----BEGIN PUBLIC KEY-----\nAAAA\n-----END PUBLIC KEY-----' })],
    ['non-CA certificate', () => ({ apiCa: leaf })],
    ['malformed certificate bundle', () => ({ apiCa: entry.apiCa + '-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----' })],
    ['non-canonical base64', () => ({ apiCa: entry.apiCa.replace('\n-----END CERTIFICATE-----', '=\n-----END CERTIFICATE-----') })],
    ['data appended inside a certificate block', () => ({
      apiCa: `-----BEGIN CERTIFICATE-----\n${Buffer.concat([new X509Certificate(entry.apiCa).raw, Buffer.from([0])]).toString('base64')}\n-----END CERTIFICATE-----`,
    })],
    ['oversized CA', () => ({ apiCa: entry.apiCa + ' '.repeat(64 * 1024) })],
    ['non-string issuer CA', () => ({ oidcIssuerCa: true })],
    ['client ID control character', () => ({ oidcClientId: 'client\u0001id' })],
    ['blank client ID', () => ({ oidcClientId: ' ' })],
    ['unknown route ID', () => ({ routeId: 'unlisted' })],
    ['unpinned route', () => ({ routeId: unpinned.id })],
    ['outbound route', () => ({ routeId: 'outbound-only' })],
    ['UID different from the pinned route', () => ({ clusterUid: otherUid })],
  ] as const)('rejects %s', async (_name, change) => {
    await expect(load([{ ...entry, ...change() }])).rejects.toThrow(invalid)
  })
  it('rejects duplicate route IDs', async () => expect(load([entry, entry])).rejects.toThrow(invalid))
  it('rejects duplicate UIDs on distinct routes', async () => {
    const alias = { ...route, id: 'alias' }
    await expect(loadKubeconfigProfiles(file, new Map([[route.id, route], [alias.id, alias]]),
      async () => Buffer.from(JSON.stringify([entry, { ...entry, routeId: alias.id }])))).rejects.toThrow(invalid)
  })
  it('rejects mixed valid and invalid entries atomically', async () => {
    await expect(load([entry, { ...entry, routeId: second.id, clusterUid: otherUid, apiCa: '-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----' }])).rejects.toThrow(invalid)
  })
})

describe('kubeconfig runtime exclusions', () => {
  it.each([
    ['prototype sessions', { OK_CONSOLE_SESSION_STORE_MODE: 'disabled' }],
    ['prototype flag', { OK_CONSOLE_DEV_PROTOTYPE_ENABLED: 'true' }],
    ['fixture observations', { OK_CONSOLE_OBSERVED_STATE_MODE: 'fixture' }],
    ['missing live enrollment without a Local Cluster pin', { OK_CONSOLE_ENROLLMENT_FILE: undefined }],
  ])('rejects %s before reading mounts or connecting to PostgreSQL', async (_name, change) => {
    const fileReader = vi.fn()
    const poolFactory = vi.fn()
    await expect(createSessionRuntime({
      env: { OK_CONSOLE_KUBECONFIG_PROFILES_FILE: file, OK_CONSOLE_ENROLLMENT_FILE: '/mounted/enrollment.json',
        OK_CONSOLE_SESSION_STORE_MODE: 'postgres', OK_CONSOLE_OBSERVED_STATE_MODE: 'openkubes', ...change },
      fileReader, poolFactory,
    })).rejects.toThrow('Kubeconfig access profiles require live enrollment or a pinned Local Cluster, and PostgreSQL sessions.')
    expect(fileReader).not.toHaveBeenCalled()
    expect(poolFactory).not.toHaveBeenCalled()
  })
})

describe('standalone kubeconfig startup', () => {
  const start = async ({ document = () => JSON.stringify([entry]), configured = true, pepperFile = true,
    pepperValue = true, local = true, query = async (sql: string) => { void sql; return { rows: [{ allowed: true }] as unknown[] } } } = {}) => {
    const root = await mkdtemp(join(tmpdir(), 'ok-console-profile-test-'))
    const mountedEnrollment = join(root, 'enrollment.json')
    const certificate = join(root, 'public.pem')
    await writeFile(certificate, entry.apiCa)
    await writeFile(mountedEnrollment, JSON.stringify({
      chart: { archive: 'https://charts.example.test/enrollment.tgz', sha256: '0'.repeat(64),
        image: `registry.example.test/enrollment@sha256:${'0'.repeat(64)}` },
      routes: [{ ...route, namespace: 'observe', ingressPeers: [], clientIdentity: 'spiffe://example.test/console',
        clientCaFile: certificate, clientCertificateFile: certificate, clientKeyFile: certificate }],
    }))
    const files = new Map([
      ['/mounted/db', 'postgresql://127.0.0.1:5432/dev'],
      ['/mounted/keys', JSON.stringify({ v1: randomBytes(32).toString('base64') })],
      ['/mounted/pepper', pepperValue ? randomBytes(32).toString('base64') : 'invalid'],
      [file, document()],
    ])
    const fileReader = vi.fn(async (path: string) => {
      if (!files.has(path)) throw new Error('missing test mount')
      return Buffer.from(files.get(path)!)
    })
    const pool = {
      query: vi.fn(query),
      connect: vi.fn(),
      end: vi.fn(async () => {}),
    }
    const startup = createSessionRuntime({
      env: {
        NODE_ENV: 'development', OK_CONSOLE_PROFILE: 'ok-local',
        OK_CONSOLE_LOCAL_IDENTITY_ENABLED: local ? 'true' : 'false', OK_CONSOLE_BFF_HOST: '127.0.0.1',
        OK_CONSOLE_ORIGIN: 'https://127.0.0.1:8787', OK_CONSOLE_SESSION_STORE_MODE: 'postgres',
        OK_CONSOLE_OBSERVED_STATE_MODE: 'openkubes', OK_CONSOLE_ENROLLMENT_FILE: mountedEnrollment,
        OK_CONSOLE_KUBECONFIG_PROFILES_FILE: configured ? file : undefined,
        OK_CONSOLE_ENVIRONMENT_ID: route.environmentId, OK_CONSOLE_TENANT_ID: route.tenantId,
        OK_CONSOLE_SESSION_EPOCH: 'test-epoch', OK_CONSOLE_AUTHORIZATION_REVISION: 'test-revision',
        OK_CONSOLE_POSTGRES_ALLOW_INSECURE_LOOPBACK: 'true', OK_CONSOLE_POSTGRES_URL_FILE: '/mounted/db',
        OK_CONSOLE_SESSION_ENVELOPE_PRIMARY_KEY_ID: 'v1', OK_CONSOLE_SESSION_ENVELOPE_KEYS_FILE: '/mounted/keys',
        ...(pepperFile ? { OK_CONSOLE_LOCAL_ACCESS_PEPPER_FILE: '/mounted/pepper' } : {}),
      },
      fileReader, poolFactory: () => pool,
    }).finally(() => rm(root, { recursive: true, force: true }))
    return { startup, fileReader, pool }
  }

  it('enables pinned profiles with ordinary local sessions and no federated provider', async () => {
    const { startup, fileReader } = await start()
    const runtime = await startup
    try {
      expect(runtime.kubeconfig?.prepare).toBeTypeOf('function')
      expect(fileReader.mock.calls.filter(([name]) => name === file)).toHaveLength(1)
    } finally { await runtime.close() }
  })

  // ADR-046 two-role access on the canonical split role model: an unavailable or unsafe enrollment lock function turns
  // off native access only. The Console still starts with its kubeconfig, Local identity and enrollment paths.
  describe('native access startup gate', () => {
    const nativeEntry = () => JSON.stringify([{ ...entry, nativeIssuer: { enabled: true, enrollmentId: '00000000-0000-4000-8000-000000000001',
      serviceAccount: { name: 'console-issuer', uid: '00000000-0000-4000-8000-000000000002' }, seedFile: '/run/secrets/ok-test-absent/seed',
      accounts: [] } }])
    const lockCheck = (ready: boolean | Error) => async (sql: string) => {
      if (!sql.includes('prosecdef')) return { rows: [{ allowed: true }] }
      if (ready instanceof Error) throw ready
      return { rows: [{ ready }] }
    }
    it.each([
      ['an unsafe or ungranted definer', lockCheck(false)],
      ['a failed readiness query', lockCheck(Object.assign(new Error('permission denied'), { code: '42501' }))],
    ] as const)('keeps every other path and native revocation, and disables only native issuance for %s', async (_name, query) => {
      const log = vi.spyOn(console, 'error').mockImplementation(() => {})
      try {
        const { startup } = await start({ document: nativeEntry, query })
        const runtime = await startup
        try {
          // The native handler stays registered for listing, revocation and reconciliation; issuance is refused.
          expect(runtime.nativeAccessHandler).toBeTypeOf('function')
          expect(runtime.kubeconfig?.prepare).toBeTypeOf('function')
          expect(runtime.localIdentityHandler).toBeTypeOf('function')
          expect(runtime.enrollment?.project).toBeTypeOf('function')
          expect(runtime.sessionStore).toBeTruthy()
          expect(log).toHaveBeenCalledWith(JSON.stringify({ event: 'NATIVE_ISSUANCE_DISABLED', cause: 'LOCK_FUNCTIONS_UNAVAILABLE' }))
        } finally { await runtime.close() }
      } finally { log.mockRestore() }
    })
    // ADR-046 amendment (GitOps optional, I2a): an optional writer starts with the runtime; with an absent seed it stays
    // unready (direct management read-only) and every other path, including R1 assignments, keeps working.
    it('starts with an optional writer whose seed is absent, keeping R1 assignments and Local identity', async () => {
      const withWriter = () => JSON.stringify(JSON.parse(nativeEntry()).map((item: { nativeIssuer: Record<string, unknown> }) => ({ ...item, nativeIssuer: {
        ...item.nativeIssuer, writer: { serviceAccount: { name: 'console-writer', uid: '00000000-0000-4000-8000-000000000003' },
          seedFile: '/run/secrets/ok-test-absent/writer', namespaces: ['demo'] } } })))
      const { startup } = await start({ document: withWriter, query: lockCheck(true) })
      const runtime = await startup
      try {
        expect(runtime.localIdentityHandler).toBeTypeOf('function')
        expect(runtime.nativeAccessHandler).toBeTypeOf('function')
        expect(await runtime.assignments()).toEqual([])
      } finally { await runtime.close() }
    })
    it('enables native access when the reviewed definer is ready', async () => {
      const { startup } = await start({ document: nativeEntry, query: lockCheck(true) })
      const runtime = await startup
      try { expect(runtime.nativeAccessHandler).toBeTypeOf('function') } finally { await runtime.close() }
    })
  })

  it('registers no service for an explicit empty array', async () => {
    const { startup } = await start({ document: () => '[]' })
    const runtime = await startup
    try { expect(runtime.kubeconfig).toBeNull() } finally { await runtime.close() }
  })

  it('registers no service or profile file read when unset', async () => {
    const { startup, fileReader } = await start({ configured: false })
    const runtime = await startup
    try {
      expect(runtime.kubeconfig).toBeNull()
      expect(fileReader).not.toHaveBeenCalledWith(file)
    } finally { await runtime.close() }
  })

  it.each([
    ['missing pepper file configuration', { pepperFile: false }, 'OK_CONSOLE_LOCAL_ACCESS_PEPPER_FILE'],
    ['invalid pepper', { pepperValue: false }, 'Invalid local throttle configuration.'],
    ['invalid profiles', { document: () => 'null' }, invalid],
    ['missing ordinary authentication', { local: false }, 'Enrollment requires a live source and ordinary local or federated authentication.'],
  ] as const)('fails startup and closes its pool for %s', async (_name, options, message) => {
    const { startup, pool } = await start(options)
    await expect(startup).rejects.toThrow(message)
    expect(pool.end).toHaveBeenCalledOnce()
  })
})

describe('native issuer profiles (ADR-046 two-role access)', () => {
  const uid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`
  const native = (overrides: Record<string, unknown> = {}) => ({
    enabled: true, enrollmentId: uid(1), serviceAccount: { name: 'console-issuer', uid: uid(2) }, seedFile: '/run/secrets/issuer/seed',
    accounts: [{ providerId: 'installation-local', subjectId: uid(3), serviceAccount: { name: 'ok-dev-a', uid: uid(4) }, namespace: 'app-a' }],
    ...overrides,
  })
  const nativeOnly = (overrides: Record<string, unknown> = {}) => {
    const { oidcIssuer, oidcClientId, oidcIssuerCa, ...target } = entry
    void oidcIssuer; void oidcClientId; void oidcIssuerCa
    return { ...target, nativeIssuer: native(overrides) }
  }

  it('accepts a native-only profile with defaults, a generation and no OIDC kubeconfig', async () => {
    const loaded = (await load([nativeOnly()])).get(route.id)
    expect(loaded).not.toHaveProperty('oidcIssuer')
    expect(loaded.nativeIssuer).toMatchObject({ enabled: true, audience: 'https://kubernetes.default.svc.cluster.local',
      lifetimeSeconds: 3600, clusterId: `cluster-${route.clusterName}`, routeId: route.id, environmentId: route.environmentId, tenantId: route.tenantId })
    expect(loaded.nativeIssuer.generation).toMatch(/^[0-9a-f]{64}$/)
  })
  it('keeps the OIDC profile intact next to a native issuer', async () => {
    const loaded = (await load([{ ...entry, nativeIssuer: native() }])).get(route.id)
    expect(loaded.oidcIssuer).toBe(entry.oidcIssuer)
    expect(loaded.nativeIssuer.enabled).toBe(true)
  })
  it('OK-275: carries the cluster API server\'s own audience, defaulting to the in-cluster one; it changes the generation', async () => {
    const standard = (await load([nativeOnly()])).get(route.id).nativeIssuer
    expect(standard.audience).toBe('https://kubernetes.default.svc.cluster.local')
    const k3s = (await load([nativeOnly({ audience: 'https://kubernetes.default.svc' })])).get(route.id).nativeIssuer
    expect(k3s.audience).toBe('https://kubernetes.default.svc')
    expect(k3s.generation).not.toBe(standard.generation)
  })
  it('changes the generation when the mapping or issuer identity changes', async () => {
    const a = (await load([nativeOnly()])).get(route.id).nativeIssuer.generation
    const b = (await load([nativeOnly({ serviceAccount: { name: 'console-issuer', uid: uid(9) } })])).get(route.id).nativeIssuer.generation
    expect(a).not.toBe(b)
  })
  it.each([
    ['an unknown key', { extra: true }],
    ['a relative seed', { seedFile: 'seed' }],
    // OK-275: one audience per cluster; malformed or multiple values are refused.
    ['an empty audience', { audience: '' }],
    ['an audience list', { audience: ['https://kubernetes.default.svc'] }],
    ['two comma-separated audiences', { audience: 'a,b' }],
    ['an audience with whitespace', { audience: 'k3s api' }],
    ['an over-long audience', { audience: 'a'.repeat(256) }],
    ['a lifetime above 1 h', { lifetimeSeconds: 3601 }],
    ['a non-UUID enrollment', { enrollmentId: 'e1' }],
    ['a non-boolean enable flag', { enabled: 'yes' }],
    ['a duplicate subject', { accounts: [native().accounts[0], { ...native().accounts[0], serviceAccount: { name: 'ok-dev-b', uid: uid(5) } }] }],
    ['two subjects on one ServiceAccount UID', { accounts: [native().accounts[0], { ...native().accounts[0], subjectId: uid(6) }] }],
    ['a mapping without a ServiceAccount UID', { accounts: [{ providerId: 'x', subjectId: 'y', serviceAccount: { name: 'ok-dev-a' } }] }],
    // File-mapped ServiceAccounts are ok-dev-<name>, so the issuer and developer-workloads guards cover them (OK-269).
    ['a file-mapped ServiceAccount outside ok-dev-*', { accounts: [{ ...native().accounts[0], serviceAccount: { name: 'dev-a', uid: uid(4) } }] }],
    ['a file-mapped ServiceAccount in the Console-assigned shape', { accounts: [{ ...native().accounts[0], serviceAccount: { name: 'ok-dev-0123456789ab', uid: uid(4) } }] }],
  ])('rejects %s', async (_, overrides) => {
    await expect(load([nativeOnly(overrides)])).rejects.toThrow(invalid)
  })
  it('rejects partial OIDC fields on a native profile', async () => {
    await expect(load([{ ...nativeOnly(), oidcIssuer: entry.oidcIssuer }])).rejects.toThrow(invalid)
  })
  it('requires the pinned Pull route: no unknown route, a mismatched cluster UID or another cluster name', async () => {
    await expect(load([{ ...nativeOnly(), routeId: 'e1-outbound', clusterUid: uid(7) }])).rejects.toThrow(invalid)
    await expect(load([{ ...nativeOnly(), clusterUid: uid(7) }])).rejects.toThrow(invalid)
    await expect(load([nativeOnly({ clusterName: 'e1' })])).rejects.toThrow(invalid)
    expect((await load([nativeOnly({ clusterName: route.clusterName })])).get(route.id).nativeIssuer.clusterId).toBe(`cluster-${route.clusterName}`)
  })

  // One product, one security model: where Outbound registration is configured, a native-only profile may name an
  // Outbound cluster. The runtime binds it to the enrollment row with that cluster UID (bff/kubeconfig/http.mjs).
  describe('Outbound-registered clusters', () => {
    const scope = { environmentId: 'dev', tenantId: 'operators' }
    const loadOutbound = (value: unknown, outbound: typeof scope | null = scope) =>
      loadKubeconfigProfiles(file, routes, async () => Buffer.from(JSON.stringify(value)), outbound ? { outbound } : {})
    const outboundEntry = (overrides: Record<string, unknown> = {}, top: Record<string, unknown> = {}) =>
      ({ ...nativeOnly(overrides), routeId: 'kind-okqa-native', clusterUid: uid(7), ...top })

    it('accepts a native-only profile naming an Outbound cluster, scoped to this installation', async () => {
      const loaded = (await loadOutbound([outboundEntry()])).get('kind-okqa-native')
      expect(loaded.nativeIssuer).toMatchObject({ clusterName: 'kind-okqa-native', clusterId: 'cluster-kind-okqa-native',
        routeId: 'kind-okqa-native', environmentId: 'dev', tenantId: 'operators', outbound: true })
      expect(loaded.clusterUid).toBe(uid(7))
      // A Pull profile next to it is unchanged and is not marked Outbound.
      const both = await loadOutbound([nativeOnly(), outboundEntry()])
      expect(both.get(route.id).nativeIssuer).not.toHaveProperty('outbound')
    })
    it.each([
      ['without Outbound registration configured', () => outboundEntry(), null],
      ['with OIDC kubeconfig fields (the OIDC kubeconfig stays Pull-only)', () => ({ ...entry, routeId: 'kind-okqa-native', clusterUid: uid(7), nativeIssuer: native() }), scope],
      ['with a non-DNS cluster name', () => outboundEntry({}, { routeId: 'Kind_okqa' }), scope],
      ['naming a Pull route\'s cluster', () => outboundEntry({}, { routeId: route.clusterName }), scope],
      ['with a non-UUID cluster UID', () => outboundEntry({}, { clusterUid: 'not-a-uid' }), scope],
      ['with another declared cluster name', () => outboundEntry({ clusterName: 'okqa-native' }), scope],
    ] as const)('rejects an Outbound profile %s', async (_, value, outbound) => {
      await expect(loadOutbound([value()], outbound)).rejects.toThrow(invalid)
    })
    it('keeps every Pull check: an unknown Pull route, a mismatched UID and duplicate cluster UIDs stay invalid', async () => {
      await expect(loadOutbound([{ ...nativeOnly(), clusterUid: uid(7) }])).rejects.toThrow(invalid)
      await expect(loadOutbound([{ ...entry, routeId: 'e1-outbound', clusterUid: uid(7) }])).rejects.toThrow(invalid)
      await expect(loadOutbound([nativeOnly(), outboundEntry({}, { clusterUid: route.expectedClusterUid })])).rejects.toThrow(invalid)
    })
  })
})

describe('Local Cluster native profiles (the hosting cluster, bound to the primary UID pin)', () => {
  const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`
  const pin = '71fe8042-381c-4640-8349-79057bd64067'
  const local = { clusterUid: pin, environmentId: 'local', tenantId: 'platform' }
  const localNative = (overrides: Record<string, unknown> = {}) => ({
    enabled: true, clusterName: 'local', serviceAccount: { name: 'console-issuer', uid: id(2) }, seedFile: '/run/secrets/ok-console/access/issuer',
    accounts: [], writer: { serviceAccount: { name: 'console-writer', uid: id(5) }, seedFile: '/run/secrets/ok-console/access/writer' },
    ...overrides,
  })
  const localEntry = (overrides: Record<string, unknown> = {}, nativeOverrides: Record<string, unknown> = {}) => ({
    local: true, clusterUid: pin, apiServer: 'https://kubernetes.default.svc:443', apiCa: entry.apiCa,
    nativeIssuer: localNative(nativeOverrides), ...overrides,
  })
  const loadLocal = (value: unknown, options: Record<string, unknown> = { local }, routeMap = routes) =>
    loadKubeconfigProfiles(file, routeMap, async () => Buffer.from(JSON.stringify(value)), options)

  it('accepts one Local profile scoped to the Console, without route or enrollment', async () => {
    const loaded = (await loadLocal([localEntry()])).get('local:local')
    expect(loaded.clusterUid).toBe(pin)
    expect(loaded.nativeIssuer).toMatchObject({ enabled: true, local: true, routeId: null, clusterName: 'local', clusterId: 'cluster-local',
      environmentId: 'local', tenantId: 'platform', lifetimeSeconds: 3600 })
    expect(loaded.nativeIssuer).not.toHaveProperty('enrollmentId')
    expect(loaded.nativeIssuer.generation).toMatch(/^[0-9a-f]{64}$/)
  })
  it('keeps full administration explicit: absent unless the profile names the owner-bound ServiceAccount', async () => {
    expect((await loadLocal([localEntry()])).get('local:local').nativeIssuer).not.toHaveProperty('superAdmin')
    const enabled = await loadLocal([localEntry({}, { superAdmin: { serviceAccount: { name: 'ok-super-admin', uid: id(7) } } })])
    expect(enabled.get('local:local').nativeIssuer.superAdmin.serviceAccount.name).toBe('ok-super-admin')
  })
  it('serves the Local Cluster next to registered clusters', async () => {
    const { oidcIssuer, oidcClientId, oidcIssuerCa, ...target } = entry
    void oidcIssuer; void oidcClientId; void oidcIssuerCa
    const registered = { ...target, nativeIssuer: { enabled: true, enrollmentId: id(1), serviceAccount: { name: 'console-issuer', uid: id(8) },
      seedFile: '/run/secrets/issuer/seed', accounts: [] } }
    const loaded = await loadLocal([registered, localEntry()])
    expect([...loaded.keys()].sort()).toEqual([route.id, 'local:local'])
  })
  it.each([
    ['without a primary UID pin', () => [localEntry()], {}],
    ['with a UID other than the pin', () => [localEntry({ clusterUid: otherUid })], { local }],
    ['with an invalid pin', () => [localEntry()], { local: { ...local, clusterUid: 'not-a-uid' } }],
    ['when local is not true', () => [localEntry({ local: 'yes' })], { local }],
    ['with an enrollmentId', () => [localEntry({}, { enrollmentId: id(1) })], { local }],
    ['without a clusterName', () => [localEntry({}, { clusterName: undefined })], { local }],
    ['with a routeId', () => [localEntry({ routeId: 'local' })], { local }],
    ['with OIDC kubeconfig fields', () => [localEntry({ oidcIssuer: 'https://identity.example.test/issuer', oidcClientId: 'kubectl' })], { local }],
    ['twice', () => [localEntry(), localEntry({}, { clusterName: 'local-two', serviceAccount: { name: 'console-issuer', uid: id(9) } })], { local }],
    ['named like a registered Pull cluster', () => [localEntry({}, { clusterName: route.clusterName })], { local }],
  ])('refuses a Local profile %s', async (_name, document, options) => {
    await expect(loadLocal(document(), options)).rejects.toThrow(invalid)
  })
  it('refuses serving the Local Cluster also as a registered cluster (one UID, one profile)', async () => {
    const { oidcIssuer, oidcClientId, oidcIssuerCa, ...target } = entry
    void oidcIssuer; void oidcClientId; void oidcIssuerCa
    const pinned = new Map([[route.id, { ...route, expectedClusterUid: pin }]])
    const registered = { ...target, clusterUid: pin, nativeIssuer: { enabled: true, enrollmentId: id(1), serviceAccount: { name: 'console-issuer', uid: id(8) },
      seedFile: '/run/secrets/issuer/seed', accounts: [] } }
    await expect(loadLocal([registered, localEntry()], { local }, pinned)).rejects.toThrow(invalid)
  })
})
