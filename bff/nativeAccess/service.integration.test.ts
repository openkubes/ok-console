// @vitest-environment node
// ADR-046 amendment (two-role access), increments 2–4b: native issuance, revocation and multi-cluster isolation against
// real PostgreSQL and two independent TLS Kubernetes API fixtures with identical issuer subjects and audiences.
// RC.49: the split issuing login runs under the real deploy/kubernetes/ok258-dev-grants.sql (canonical_local=true).
import { randomBytes, randomUUID, X509Certificate } from 'node:crypto'
import { readFile, readdir } from 'node:fs/promises'
import { createServer, request as httpsRequest } from 'node:https'
import type { AddressInfo } from 'node:net'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { SECURITY_CONTRACT_VERSION } from '../security/authorization.mjs'
import { digestSessionValue } from '../security/session.mjs'
import { certificateFixture } from '../kubeconfig/fixtures'
import { createKubeconfigService } from '../kubeconfig/http.mjs'
import { createEnrollmentStore } from '../enrollment/store.mjs'
import { createIssuer, createIssuerRegistry } from './issuer.mjs'
import { accountIdOf, createNativeAccess, INTERRUPTED_AFTER_SECONDS } from './service.mjs'
import { createNativeStore, NATIVE_IDLE_IN_TRANSACTION_MS, NATIVE_LOCK_FUNCTIONS, nativeLocksReady } from './store.mjs'

const connectionString = process.env.OK_CONSOLE_TEST_POSTGRES_URL
const suite = connectionString ? describe : describe.skip
const AUD = 'https://kubernetes.default.svc.cluster.local'
const ENV = 'dev'
const TENANT = 'operators'
const ORIGIN = 'https://console.example'
const CSRF = 'native-csrf'

const jwt = (claims: Record<string, unknown>) => ['e30', Buffer.from(JSON.stringify(claims)).toString('base64url'), randomBytes(8).toString('base64url')].join('.')
const seconds = () => Math.floor(Date.now() / 1000)

// A minimal Kubernetes API: issuer self-renewal, anchor create/delete with UID preconditions, and Secret-bound TokenRequests.
function fakeCluster(name: string, tls: { cert: string, key: string }) {
  const issuerUid = randomUUID()
  const developers = new Map<string, string>()
  const secrets = new Map<string, string>()
  const issuerTokens = new Set<string>()
  const minted: { sa: string, secret: string }[] = []
  const issuerToken = () => {
    const now = seconds()
    const token = jwt({ sub: 'system:serviceaccount:openkubes-system:console-issuer', aud: [AUD], iat: now, nbf: now, exp: now + 3600,
      'kubernetes.io': { namespace: 'openkubes-system', serviceaccount: { name: 'console-issuer', uid: issuerUid } } })
    issuerTokens.add(token)
    return token
  }
  let beforeAnchorReply: () => Promise<void> = async () => {}
  // keepOnDelete: DELETE is accepted (202) but the anchor stays, as with a pending finalizer.
  const tamper: { saUid?: string, keepOnDelete?: boolean } = {}
  const server = createServer({ cert: tls.cert, key: tls.key }, async (request, response) => {
    const chunks: Buffer[] = []
    for await (const chunk of request) chunks.push(chunk as Buffer)
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : undefined
    const reply = (status: number, json?: unknown) => {
      response.writeHead(status, { 'Content-Type': 'application/json' })
      response.end(json === undefined ? undefined : JSON.stringify(json))
    }
    const path = request.url ?? ''
    // A Developer request: Kubernetes accepts a Secret-bound token only while its anchor exists with the bound UID.
    if (request.method === 'GET' && path === '/api/v1/namespaces/app-a/pods') {
      try {
        const bound = JSON.parse(Buffer.from(String(request.headers.authorization).replace(/^Bearer /, '').split('.')[1], 'base64url').toString())['kubernetes.io']?.secret
        return secrets.get(bound?.name) === bound?.uid && bound?.uid ? reply(200, { items: [] }) : reply(401, { reason: 'Unauthorized' })
      } catch { return reply(401, { reason: 'Unauthorized' }) }
    }
    if (!issuerTokens.has(String(request.headers.authorization).replace(/^Bearer /, ''))) return reply(401, { reason: 'Unauthorized' })
    if (request.method === 'POST' && path === '/api/v1/namespaces/openkubes-system/serviceaccounts/console-issuer/token') {
      return reply(201, { status: { token: issuerToken() } })
    }
    if (request.method === 'POST' && path === '/api/v1/namespaces/openkubes-access/secrets') {
      const secretName = body?.metadata?.name
      if (secrets.has(secretName)) return reply(409, {})
      const uid = randomUUID()
      secrets.set(secretName, uid)
      await beforeAnchorReply()
      return reply(201, { metadata: { name: secretName, uid } })
    }
    const mint = /^\/api\/v1\/namespaces\/openkubes-access\/serviceaccounts\/([a-z0-9-]+)\/token$/.exec(path)
    if (request.method === 'POST' && mint) {
      const ref = body?.spec?.boundObjectRef
      const saUid = tamper.saUid ?? developers.get(mint[1])
      if (!saUid || !ref || secrets.get(ref.name) !== ref.uid) return reply(403, {})
      const now = seconds()
      minted.push({ sa: mint[1], secret: ref.name })
      return reply(201, { status: { token: jwt({ sub: `system:serviceaccount:openkubes-access:${mint[1]}`, aud: body.spec.audiences,
        iat: now, nbf: now, exp: now + body.spec.expirationSeconds,
        'kubernetes.io': { namespace: 'openkubes-access', serviceaccount: { name: mint[1], uid: saUid }, secret: { name: ref.name, uid: ref.uid } } }) } })
    }
    const remove = /^\/api\/v1\/namespaces\/openkubes-access\/secrets\/([a-z0-9-]+)$/.exec(path)
    if (request.method === 'DELETE' && remove) {
      const current = secrets.get(remove[1])
      if (!current) return reply(404, { kind: 'Status', reason: 'NotFound', details: { name: remove[1], kind: 'secrets' } })
      if (current !== body?.preconditions?.uid) return reply(409, { kind: 'Status', reason: 'Conflict' })
      if (tamper.keepOnDelete) return reply(202, {})
      secrets.delete(remove[1])
      return reply(200, {})
    }
    reply(404, { kind: 'Status', reason: 'NotFound' })
  })
  return { name, server, issuerUid, developers, secrets, minted, issuerToken, tamper, onAnchor: (fn: () => Promise<void>) => { beforeAnchorReply = fn } }
}

// deploy/kubernetes/ok258-dev-grants.sql resolved for canonical_local=true (as scripts/ok258-lab/seed.mjs resolves it for
// false), so the pg driver applies exactly the reviewed statements.
async function resolveGrants(variables: Record<string, string>) {
  const script = (await readFile(new URL('../../deploy/kubernetes/ok258-dev-grants.sql', import.meta.url), 'utf8'))
    .replace(/^\\if :\{\?\w+\}\n\\else\n\\set \w+ .*\n\\endif\n/gm, '')
    .replace(/^\\if :canonical_local\n([\s\S]*?)^\\else\n[\s\S]*?^\\endif\n/gm, '$1')
  if (/^\\/m.test(script)) throw new Error('Unresolved psql meta-command in the grants script.')
  let resolved = script.replaceAll(':"runtime_role"', `"${variables.runtime_role}"`)
  for (const [name, value] of Object.entries(variables)) resolved = resolved.replaceAll(`:'${name}'`, `'${value.replaceAll("'", "''")}'`)
  if (/:'\w+'|:"\w+"/.test(resolved)) throw new Error('Unresolved psql variable in the grants script.')
  return resolved
}

suite('native Developer credentials across two clusters (ADR-046 two-role access)', () => {
  const tls = certificateFixture(true)
  const clusters = [fakeCluster('alpha', tls), fakeCluster('beta', tls)]
  // A cluster registered through the Outbound connector: its enrollment row is the only declaration besides the profile.
  const gamma = fakeCluster('gamma', tls)
  const connector = certificateFixture(false).cert
  const outboundEnrollment = { intent: randomUUID(), uid: randomUUID(), fingerprint: new X509Certificate(connector).fingerprint256 }
  const OUTBOUND = { namespace: 'openkubes-observer', url: new URL('https://console.invalid:9443/api/console-observed-state/v0alpha2/outbound') }
  const database = 'native_' + randomBytes(6).toString('hex')
  const maintenance = new pg.Client({ connectionString })
  let pool: pg.Pool
  const enrollments = clusters.map(() => ({ intent: randomUUID(), uid: randomUUID() }))
  const local = randomUUID()
  const disabled = randomUUID()
  const oidc = { providerId: 'keycloak', subjectId: 'f00d0000-0000-4000-8000-000000000001' }
  // The Shared DEV roles as read back for review: the ok_console schema and sessions belong to the superuser; the
  // non-superuser, non-BYPASSRLS Console login (ok_console, here lockOwner) has schema CREATE, owns cluster_enrollments
  // and reads and writes sessions, but cannot read credentials (owned by postgres); the split issuing login has schema
  // USAGE only, reads enrollments without UPDATE and gets its grants and row security from the real grants script.
  const suffix = randomBytes(6).toString('hex')
  const canonicalRole = 'native_canonical_' + suffix
  const lockOwner = 'native_table_owner_' + suffix
  const [LOCK_FN, SESSION_FN] = NATIVE_LOCK_FUNCTIONS
  const LEGACY_LOCK_FN = 'ok_console.native_lock_enrollment(text, uuid, uuid, text, text, text)'
  let canonicalPool: pg.Pool
  // The fixture sessions' deployment epoch is the canonical epoch; the Local developer is the approved operator.
  const canonicalGrants = (overrides: Record<string, string> = {}) => resolveGrants({ runtime_role: canonicalRole, runtime_epoch: 'fixture',
    canonical_epoch: 'fixture', canonical_local: 'true', operator_id: local, environment_id: ENV, tenant_id: TENANT, ...overrides })

  beforeAll(async () => {
    await maintenance.connect()
    await maintenance.query(`CREATE DATABASE ${database}`)
    const isolated = new URL(connectionString!)
    isolated.pathname = '/' + database
    pool = new pg.Pool({ connectionString: isolated.toString(), max: 4, statement_timeout: 5000 })
    pool.on('error', () => {})
    const directory = new URL('../security/postgres/', import.meta.url)
    for (const file of (await readdir(directory)).filter(name => /^\d{3}_.*\.sql$/.test(name)).sort()) {
      await pool.query(await readFile(new URL(file, directory), 'utf8'))
    }
    await pool.query('UPDATE ok_identity.state SET initialized = true')
    await pool.query(`INSERT INTO ok_identity.accounts (id, username, salt, verifier, hash_profile, enabled) VALUES
      ($1, 'dev-local', 's', 'v', 'scrypt-v1', true), ($2, 'dev-off', 's', 'v', 'scrypt-v1', false)`, [local, disabled])
    for (const [i, cluster] of clusters.entries()) {
      await new Promise<void>(resolve => cluster.server.listen(0, '127.0.0.1', resolve))
      await pool.query(`INSERT INTO ok_console.cluster_enrollments (route_id, intent_id, subject_id, authorization_revision,
          environment_id, tenant_id, expires_at, connection_method, cluster_uid, server_certificate, activated_at)
        VALUES ($1, $2, $3, 'seed', $4, $5, now() + interval '10 minutes', 'Pull', $6, 'fixture-certificate', now())`,
      [`route-${cluster.name}`, enrollments[i].intent, local, ENV, TENANT, enrollments[i].uid])
    }
    await new Promise<void>(resolve => gamma.server.listen(0, '127.0.0.1', resolve))
    await pool.query(`INSERT INTO ok_console.cluster_enrollments (route_id, intent_id, subject_id, authorization_revision,
        environment_id, tenant_id, expires_at, connection_method, cluster_uid, server_certificate, peer_fingerprint, activated_at)
      VALUES ('gamma', $1, $2, 'seed', $3, $4, now() + interval '10 minutes', 'Outbound', $5, $6, $7, now())`,
    [outboundEnrollment.intent, local, ENV, TENANT, outboundEnrollment.uid, connector, outboundEnrollment.fingerprint])
    const password = randomBytes(18).toString('hex')
    // 018, 019 and 023 are absent on Shared DEV: drop the superuser-applied copies and re-apply them with the documented sequence.
    await pool.query(`DROP FUNCTION ${LEGACY_LOCK_FN}; DROP FUNCTION ${LOCK_FN}; DROP FUNCTION ${SESSION_FN};
      CREATE ROLE ${lockOwner} LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE;
      GRANT USAGE, CREATE ON SCHEMA ok_console TO ${lockOwner};
      ALTER TABLE ok_console.cluster_enrollments OWNER TO ${lockOwner};
      GRANT SELECT, INSERT, UPDATE, DELETE ON ok_console.sessions TO ${lockOwner};
      CREATE ROLE ${canonicalRole} LOGIN PASSWORD '${password}' NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS`)
    // The documented sequence, atomically as ok_console: apply 018, 019 and 023, grant EXECUTE to the issuing login only,
    // verify each definer shape, commit. No other role is involved and nothing is granted to PUBLIC.
    const sequence = await pool.connect()
    try {
      await sequence.query('BEGIN')
      await sequence.query(`SET LOCAL ROLE ${lockOwner}`)
      for (const file of ['018_native_enrollment_lock.sql', '019_native_session_lock.sql', '023_native_binding_lock.sql']) {
        await sequence.query(await readFile(new URL(`../security/postgres/${file}`, import.meta.url), 'utf8'))
      }
      for (const fn of NATIVE_LOCK_FUNCTIONS) {
        await sequence.query(`GRANT EXECUTE ON FUNCTION ${fn} TO ${canonicalRole}`)
        const { rows: [shape] } = await sequence.query(`SELECT p.proowner::regrole::text AS owner, p.prosecdef, p.proconfig,
            has_function_privilege('public', p.oid, 'EXECUTE') AS public_execute,
            has_function_privilege($2, p.oid, 'EXECUTE') AS login_execute
          FROM pg_proc p WHERE p.oid = to_regprocedure($1)`, [fn, canonicalRole])
        expect(shape).toEqual({ owner: lockOwner, prosecdef: true, proconfig: ['search_path=pg_catalog, pg_temp'],
          public_execute: false, login_execute: true })
      }
      await sequence.query('COMMIT')
    } catch (error) {
      await sequence.query('ROLLBACK')
      throw error
    } finally { sequence.release() }
    // The documented order: postgres replays 020 now that ok_console owns enrollments (granting the guard its columns),
    // then applies the real canonical grants script: privileges and row security of the split login.
    await pool.query(await readFile(new URL('../security/postgres/020_native_credential_scope.sql', import.meta.url), 'utf8'))
    await pool.query(await canonicalGrants())
    const login = new URL(connectionString!)
    login.pathname = '/' + database
    login.username = canonicalRole
    login.password = password
    canonicalPool = new pg.Pool({ connectionString: login.toString(), max: 4, statement_timeout: 5000 })
    canonicalPool.on('error', () => {})
  }, 30000)
  afterAll(async () => {
    for (const cluster of [...clusters, gamma]) cluster.server.close()
    await canonicalPool?.end()
    await pool?.end()
    try {
      await maintenance.query(`DROP DATABASE IF EXISTS ${database}`)
      await maintenance.query(`DROP ROLE IF EXISTS ${canonicalRole}`)
      await maintenance.query(`DROP ROLE IF EXISTS ${lockOwner}`)
    } finally { await maintenance.end() }
  })

  // Identical issuer subject, audience and Developer ServiceAccount names on both clusters; only UIDs differ.
  const profileFor = (i: number, overrides: Record<string, unknown> = {}) => {
    const cluster = clusters[i]
    const devUid = randomUUID()
    cluster.developers.set('ok-dev-a', devUid)
    const port = (cluster.server.address() as AddressInfo).port
    const oidcUid = randomUUID()
    if (i === 0) cluster.developers.set('ok-dev-o', oidcUid)
    return {
      clusterUid: enrollments[i].uid, apiServer: `https://127.0.0.1:${port}`, apiCa: Buffer.from(tls.cert).toString('base64'),
      nativeIssuer: { enabled: true, enrollmentId: enrollments[i].intent, serviceAccount: { name: 'console-issuer', uid: cluster.issuerUid },
        seedFile: `/seed/${cluster.name}`, audience: AUD, lifetimeSeconds: 28800, clusterName: cluster.name, clusterId: `cluster-${cluster.name}`,
        routeId: `route-${cluster.name}`, generation: randomBytes(32).toString('hex'), environmentId: ENV, tenantId: TENANT,
        accounts: [
          { providerId: 'installation-local', subjectId: local, serviceAccount: { name: 'ok-dev-a', uid: devUid }, namespace: 'app-a' },
          { providerId: 'installation-local', subjectId: disabled, serviceAccount: { name: 'ok-dev-off', uid: randomUUID() } },
          ...(i === 0 ? [{ providerId: oidc.providerId, subjectId: oidc.subjectId, serviceAccount: { name: 'ok-dev-o', uid: oidcUid } }] : []),
        ],
        ...overrides },
    }
  }

  const revisionOf = async (id: string) => (await pool.query('SELECT revision FROM ok_identity.accounts WHERE id = $1', [id])).rows[0]?.revision
  // Each fixture subject has a real, active session row; the issuance transaction rechecks it under lock.
  const sessionDigest = (subjectId: string) => digestSessionValue('native-session:' + subjectId)
  const ensureSession = (subjectId: string, method: string) => pool.query(`INSERT INTO ok_console.sessions (session_digest,
      session_family_digest, context_envelope, key_id, csrf_digest, authentication_method, authorization_revision, deployment_epoch,
      idle_lifetime_ms, issued_at, idle_expires_at, absolute_expires_at)
    VALUES ($1, $1, 'fixture', 'fixture', $1, $2, $3, 'fixture', 600000, now(), now() + interval '10 minutes', now() + interval '10 minutes')
    ON CONFLICT (session_digest) DO NOTHING`, [sessionDigest(subjectId), method, method === 'Local' ? `local:${subjectId}:fixture` : 'oidc'])
  const context = async (subject: { providerId: string, subjectId: string, method: string }) => ({
    apiVersion: SECURITY_CONTRACT_VERSION, kind: 'AuthorizationContext', sessionId: `sha256:${(await ensureSession(subject.subjectId, subject.method), sessionDigest(subject.subjectId))}`,
    authorizationRevision: subject.method === 'Local' ? `local:${subject.subjectId}:${await revisionOf(subject.subjectId)}` : 'oidc',
    subject: { id: subject.subjectId, displayName: 'Developer', assurance: [], ...subject },
    permissions: ['clusters.read'], scope: { environmentId: ENV, tenantIds: [TENANT] },
    session: { idleExpiresAt: new Date(Date.now() + 600_000).toISOString(), absoluteExpiresAt: new Date(Date.now() + 600_000).toISOString() },
    csrfDigest: digestSessionValue(CSRF),
  })
  const localDev = { providerId: 'installation-local', subjectId: local, method: 'Local' }
  const oidcDev = { ...oidc, method: 'OIDC' }

  // The target is verified by the real OIDC kubeconfig fence: the pinned Pull route, the active enrollment row in
  // PostgreSQL, a current observation and session reauthorization. `auth` models the session store's live decision.
  const auth = { allowed: true, sessionId: undefined as string | undefined }
  const observedAt = () => new Date().toISOString()
  const observation = (name: string) => {
    const ownership = { environmentId: ENV, tenantId: TENANT }
    const evidenceId = `ev-${name}-hosting-state`
    return { environment: { id: ENV }, sourceHealth: { freshness: 'Current' }, observedAt: observedAt(),
      clusters: [{ id: `cluster-${name}`, name, role: 'Workload cluster', profile: 'Kubernetes observation', provider: 'Kubernetes',
        kubernetesVersion: 'unknown', region: 'unknown', compatibility: 'Read only', readiness: 'Ready', contractVersion: 'unknown',
        revision: 'unknown', capabilities: [], lifecycle: [], evidenceId, ownership }],
      evidence: [{ id: evidenceId, clusterId: `cluster-${name}`, title: 'Hosting observation', type: 'Observation', outcome: 'Ready',
        contract: 'unknown', revision: 'unknown', source: 'Authenticated hosting-cluster Kubernetes API', summary: 'Cluster available',
        observedAt: observedAt(), classification: 'Current', freshness: 'Current', ownership }] }
  }

  // beforeIssue runs after the final external recheck and before the issuance transaction (the later delivery boundary).
  async function setup(profiles: ReturnType<typeof profileFor>[], storePool: unknown = pool, beforeIssue = async () => {}, issuance = () => true,
    extraRows = async (): Promise<Record<string, unknown>[]> => []) {
    const seeds = new Map(profiles.map(p => [p.nativeIssuer.seedFile,
      [...clusters, gamma].find(cluster => cluster.name === p.nativeIssuer.clusterName)!.issuerToken()]))
    const registry = createIssuerRegistry({ create: (p: ReturnType<typeof profileFor>) => createIssuer(p, { readSeed: async (path: string) => seeds.get(path) ?? '' }) })
    const profileMap = new Map(profiles.map(p => [p.nativeIssuer.routeId, p]))
    await registry.sync(profileMap)
    let current = localDev
    // A fresh pushed observation for the Outbound cluster, as the receiver stores it.
    await pool.query(`UPDATE ok_console.cluster_enrollments SET outbound_snapshot = $2, outbound_observed_at = now() WHERE intent_id = $1`,
      [outboundEnrollment.intent, observation('gamma')])
    const routes = new Map(profiles.filter(p => !('outbound' in p.nativeIssuer)).map(p => [p.nativeIssuer.routeId, { id: p.nativeIssuer.routeId, clusterName: p.nativeIssuer.clusterName,
      expectedClusterUid: p.clusterUid, environmentId: ENV, tenantId: TENANT, endpoint: new URL(`https://observer.invalid/${p.nativeIssuer.clusterName}`) }]))
    const kubeconfig = createKubeconfigService({ profiles: profileMap, routes, pepper: randomBytes(32), outbound: OUTBOUND,
      store: { eligible: async () => [...(await pool.query('SELECT * FROM ok_console.cluster_enrollments')).rows, ...await extraRows()] },
      createSource: (route: { clusterName: string }) => ({ readSnapshot: async () => observation(route.clusterName) }) })
    const authorize = async () => {
      const ctx = await context(current)
      return { allowed: auth.allowed, sessionId: auth.sessionId ?? ctx.sessionId, scope: ctx.scope,
        identity: { id: ctx.subject.subjectId, identitySource: ctx.subject.method, permissions: ctx.permissions } }
    }
    const real = createNativeStore(storePool, { installationId: 'test', environmentId: ENV, tenantId: TENANT, requireDurableAudit: true })
    const store = { ...real, issue: async (...args: Parameters<typeof real.issue>) => { await beforeIssue(); return real.issue(...args) } }
    const access = createNativeAccess({ profiles: profileMap, registry, store, kubeconfig, authorize, expectedOrigin: ORIGIN,
      readCatalogue: async () => ({ environment: { id: ENV }, sourceHealth: { freshness: 'Current' }, metrics: [], evidence: [], placements: [], clusters: [] }),
      environmentId: ENV, tenantId: TENANT, sessions: { resolve: async () => context(current) }, issuance })
    const call = async (method: string, path: string, as = localDev) => {
      current = as
      let status = 0
      let headers: Record<string, string> = {}
      let body = ''
      const response = { headersSent: false, destroy() {}, writeHead(s: number, h: Record<string, string>) { status = s; headers = h },
        end(b?: string) { body = b ?? '' } }
      const handled = await access.handler({ request: { method, url: path, socket: {},
        headers: { cookie: 'c', origin: ORIGIN, 'x-csrf-token': CSRF } } as never, response: response as never })
      return { handled, status, headers, body }
    }
    return { registry, access, call }
  }
  const base = (name: string) => `/api/console/v0/clusters/cluster-${name}/native-kubeconfig`
  const claims = (token: string) => JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString())
  const tokenOf = (kubeconfig: string) => JSON.parse(kubeconfig).users[0].user.token as string

  it('issues a plugin-free kubeconfig bound to a fresh anchor, stores metadata only and audits before delivery', async () => {
    const { call, registry } = await setup([profileFor(0), profileFor(1)])
    expect((await call('GET', base('alpha') + '-availability')).status).toBe(200)
    const issued = await call('POST', base('alpha'))
    expect(issued.status).toBe(200)
    const config = JSON.parse(issued.body)
    expect(Object.keys(config.users[0].user)).toEqual(['token'])
    expect(config.contexts[0].context.namespace).toBe('app-a')
    const c = claims(tokenOf(issued.body))
    expect(c.exp - c.iat).toBe(28800)
    expect(c['kubernetes.io'].secret.name).toMatch(/^ok-dev-a-cred-[0-9a-f]{32}$/)
    expect(clusters[0].secrets.get(c['kubernetes.io'].secret.name)).toBe(c['kubernetes.io'].secret.uid)
    const { rows: [row] } = await pool.query(`SELECT native_state, anchor_uid, token_digest FROM ok_console.local_gateway_credentials
      WHERE anchor_name = $1`, [c['kubernetes.io'].secret.name])
    expect(row).toEqual({ native_state: 'Issued', anchor_uid: c['kubernetes.io'].secret.uid, token_digest: null })
    const { rows: audit } = await pool.query(`SELECT operation, outcome FROM ok_console.local_gateway_audit
      WHERE grant_id = (SELECT grant_id FROM ok_console.local_gateway_credentials WHERE anchor_name = $1) ORDER BY recorded_at`, [c['kubernetes.io'].secret.name])
    expect(audit).toEqual([{ operation: 'native-journal', outcome: 'started' }, { operation: 'native-issue', outcome: 'issued' }])
    // No bearer anywhere in PostgreSQL.
    const dump = JSON.stringify((await pool.query('SELECT * FROM ok_console.local_gateway_credentials')).rows) +
      JSON.stringify((await pool.query('SELECT * FROM ok_console.local_gateway_audit')).rows)
    expect(dump).not.toContain(tokenOf(issued.body))
    registry.stopAll()
  })

  it('requires an explicit mapping and an enabled account; an OIDC subject works like a Local one', async () => {
    const { call, registry } = await setup([profileFor(0), profileFor(1)])
    const unmapped = await call('GET', base('alpha') + '-availability', { providerId: 'installation-local', subjectId: randomUUID(), method: 'Local' })
    expect(unmapped.status).toBe(403)
    expect((await call('POST', base('alpha'), { providerId: 'installation-local', subjectId: disabled, method: 'Local' })).status).toBe(403)
    const notProvisioned = await call('GET', base('beta') + '-availability', oidcDev)
    expect([notProvisioned.status, JSON.parse(notProvisioned.body).error.code]).toEqual([404, 'NOT_PROVISIONED'])
    const viaOidc = await call('POST', base('alpha'), oidcDev)
    expect(viaOidc.status).toBe(200)
    expect(claims(tokenOf(viaOidc.body)).sub).toBe('system:serviceaccount:openkubes-access:ok-dev-o')
    registry.stopAll()
  })

  it('keeps clusters isolated: grants, anchors and revocations never cross, and an unavailable cluster blocks no other', async () => {
    const { call, access, registry } = await setup([profileFor(0), profileFor(1)])
    const a = JSON.parse((await call('GET', base('alpha') + '-credentials')).body).credentials.length
    const fromAlpha = await call('POST', base('alpha'))
    const fromBeta = await call('POST', base('beta'))
    const [anchorA, anchorB] = [fromAlpha, fromBeta].map(r => claims(tokenOf(r.body))['kubernetes.io'].secret)
    expect(clusters[0].secrets.has(anchorB.name)).toBe(false)
    expect(clusters[1].secrets.has(anchorA.name)).toBe(false)
    const alphaList = JSON.parse((await call('GET', base('alpha') + '-credentials')).body).credentials
    expect(alphaList).toHaveLength(a + 1)
    const alphaGrant = alphaList[0].grantId
    // Cluster B cannot revoke cluster A's grant.
    expect((await call('POST', `${base('beta')}-revoke?grant=${alphaGrant}`)).status).toBe(404)
    expect((await call('POST', `${base('alpha')}-revoke?grant=${alphaGrant}`)).status).toBe(202)
    // With cluster B unreachable, cluster A's revocation still completes.
    await new Promise(resolve => clusters[1].server.close(resolve))
    expect((await call('POST', base('beta') + '-revoke')).status).toBe(202)
    await access.reconcile()
    expect(clusters[0].secrets.has(anchorA.name)).toBe(false)
    const { rows } = await pool.query(`SELECT anchor_name, native_state, revocation_confirmed_at IS NOT NULL AS confirmed
      FROM ok_console.local_gateway_credentials WHERE anchor_name = ANY($1) ORDER BY anchor_name = $2 DESC`, [[anchorA.name, anchorB.name], anchorA.name])
    expect(rows).toEqual([{ anchor_name: anchorA.name, native_state: 'Revoked', confirmed: true },
      { anchor_name: anchorB.name, native_state: 'RevokePending', confirmed: false }])
    await new Promise<void>(resolve => clusters[1].server.listen(0, '127.0.0.1', resolve))
    registry.stopAll()
  })

  it('disabling or replacing one cluster stops only its issuer', async () => {
    const [alpha, beta] = [profileFor(0), profileFor(1)]
    const { call, registry } = await setup([alpha, beta])
    await registry.sync(new Map([[alpha.nativeIssuer.routeId, { ...alpha, nativeIssuer: { ...alpha.nativeIssuer, enabled: false } }],
      [beta.nativeIssuer.routeId, beta]]))
    expect((await call('GET', base('alpha') + '-availability')).status).toBe(404)
    expect(registry.get('cluster-beta')?.ready()).toBe(true)
    registry.stopAll()
  })

  it('pins the minted claims to the mapping: a token for another ServiceAccount UID is never delivered', async () => {
    const { call, access, registry } = await setup([profileFor(0)])
    clusters[0].tamper.saUid = randomUUID()
    expect((await call('POST', base('alpha'))).status).toBe(503)
    clusters[0].tamper.saUid = undefined
    const { rows: [row] } = await pool.query(`SELECT native_state, anchor_name FROM ok_console.local_gateway_credentials
      WHERE kind = 'native' ORDER BY issued_at DESC LIMIT 1`)
    expect(row.native_state).toBe('RevokePending')
    await access.reconcile()
    expect(clusters[0].secrets.has(row.anchor_name)).toBe(false)
    registry.stopAll()
  })

  it('writes nothing to Kubernetes when durable audit is unavailable', async () => {
    // Every transaction of this store runs on a connection without durable commit.
    const nonDurable = { query: pool.query.bind(pool), connect: async () => {
      const client = await pool.connect()
      await client.query('SET synchronous_commit = off')
      const release = client.release.bind(client)
      client.release = ((error?: Error) => { void client.query('RESET synchronous_commit').finally(() => release(error)) }) as typeof client.release
      return client
    } }
    const { call, registry } = await setup([profileFor(0)], nonDurable)
    const anchors = clusters[0].secrets.size
    expect((await call('POST', base('alpha'))).status).toBe(503)
    expect(clusters[0].secrets.size).toBe(anchors)
    registry.stopAll()
  })

  it('never delivers when revoke-all fences an in-flight issuance; the anchor is deleted by UID', async () => {
    const { call, access, registry } = await setup([profileFor(0)])
    clusters[0].onAnchor(async () => {
      const store = createNativeStore(pool, { installationId: 'test', environmentId: ENV, tenantId: TENANT })
      await store.revoke(accountIdOf(localDev), { clusterUid: enrollments[0].uid, requestId: randomUUID() })
    })
    const mintedBefore = clusters[0].minted.length
    expect((await call('POST', base('alpha'))).status).toBe(503)
    clusters[0].onAnchor(async () => {})
    expect(clusters[0].minted.length).toBe(mintedBefore)
    await access.reconcile()
    const { rows: [row] } = await pool.query(`SELECT native_state, anchor_name FROM ok_console.local_gateway_credentials
      WHERE kind = 'native' ORDER BY issued_at DESC LIMIT 1`)
    expect(row.native_state).toBe('Revoked')
    expect(clusters[0].secrets.has(row.anchor_name)).toBe(false)
    registry.stopAll()
  })
  // Delivery races (review P1): each change lands after the anchor exists and before Issued is committed.
  const latest = async () => (await pool.query(`SELECT grant_id, native_state, anchor_name, anchor_uid FROM ok_console.local_gateway_credentials
    WHERE kind = 'native' ORDER BY issued_at DESC LIMIT 1`)).rows[0]
  const raced = async (change: () => Promise<void>, restore: () => Promise<void>) => {
    const { call, access, registry } = await setup([profileFor(0)])
    clusters[0].onAnchor(change)
    try {
      expect((await call('POST', base('alpha'))).status).toBe(503)
    } finally {
      clusters[0].onAnchor(async () => {})
      await restore()
    }
    expect((await latest()).native_state).toBe('RevokePending')
    await access.reconcile()
    const row = await latest()
    expect(row.native_state).toBe('Revoked')
    expect(clusters[0].secrets.has(row.anchor_name)).toBe(false)
    registry.stopAll()
  }

  it('cancels delivery when the enrollment is revoked during issuance', () => raced(
    async () => { await pool.query('UPDATE ok_console.cluster_enrollments SET revoked_at = now() WHERE intent_id = $1', [enrollments[0].intent]) },
    async () => { await pool.query('UPDATE ok_console.cluster_enrollments SET revoked_at = NULL WHERE intent_id = $1', [enrollments[0].intent]) }))

  it('cancels delivery when the enrollment is replaced during issuance', async () => {
    const original = enrollments[0].intent
    const replacement = randomUUID()
    await raced(
      async () => { await pool.query('UPDATE ok_console.cluster_enrollments SET intent_id = $2 WHERE intent_id = $1', [original, replacement]) },
      async () => { await pool.query('UPDATE ok_console.cluster_enrollments SET intent_id = $1 WHERE intent_id = $2', [original, replacement]) })
  })

  it('cancels delivery when the session is revoked or downgraded during issuance', async () => {
    await raced(async () => { auth.allowed = false }, async () => { auth.allowed = true })
    await raced(async () => { auth.sessionId = 'sess-rotated' }, async () => { auth.sessionId = undefined })
  })

  it('cancels delivery when the Local account changes role or is deactivated during issuance', async () => {
    // A role change, password reset or deactivation bumps the authorization revision.
    await raced(async () => { await pool.query('UPDATE ok_identity.accounts SET revision = revision + 1 WHERE id = $1', [local]) }, async () => {})
    await raced(async () => { await pool.query('UPDATE ok_identity.accounts SET enabled = false WHERE id = $1', [local]) },
      async () => { await pool.query('UPDATE ok_identity.accounts SET enabled = true WHERE id = $1', [local]) })
  })

  it('reports Revoked only after the anchor is confirmed absent; an accepted DELETE stays pending', async () => {
    const { call, access, registry } = await setup([profileFor(0)])
    const issued = await call('POST', base('alpha'))
    const anchor = claims(tokenOf(issued.body))['kubernetes.io'].secret
    clusters[0].tamper.keepOnDelete = true
    const revoked = await call('POST', base('alpha') + '-revoke')
    expect([revoked.status, JSON.parse(revoked.body).queued]).toEqual([202, expect.any(Number)])
    await access.reconcile()
    const grantId = (await latest()).grant_id
    const listed = async () => JSON.parse((await call('GET', base('alpha') + '-credentials')).body).credentials
      .find((item: { grantId: string }) => item.grantId === grantId)
    expect((await latest()).native_state).toBe('RevokePending')
    expect((await listed()).state).toBe('RevocationPending')
    // An unreachable API keeps it pending as well.
    clusters[0].tamper.keepOnDelete = false
    const port = (clusters[0].server.address() as AddressInfo).port
    await new Promise(resolve => clusters[0].server.close(resolve))
    await access.reconcile()
    expect((await latest()).native_state).toBe('RevokePending')
    await new Promise<void>(resolve => clusters[0].server.listen(port, '127.0.0.1', resolve))
    await access.reconcile()
    expect(clusters[0].secrets.has(anchor.name)).toBe(false)
    const { rows: [row] } = await pool.query(`SELECT native_state, revocation_confirmed_at IS NOT NULL AS confirmed
      FROM ok_console.local_gateway_credentials WHERE anchor_name = $1`, [anchor.name])
    expect(row).toEqual({ native_state: 'Revoked', confirmed: true })
    expect((await listed()).state).toBe('Revoked')
    registry.stopAll()
  })

  it('recovers interrupted issuance without minting or deleting by name', async () => {
    const { access, registry } = await setup([profileFor(0)])
    const known = randomUUID()
    const unknown = randomUUID()
    const anchorUid = randomUUID()
    clusters[0].secrets.set(`ok-dev-a-cred-${known.replaceAll('-', '')}`, anchorUid)
    clusters[0].secrets.set(`ok-dev-a-cred-${unknown.replaceAll('-', '')}`, randomUUID())
    for (const [grant, uid] of [[known, anchorUid], [unknown, null]]) {
      await pool.query(`INSERT INTO ok_console.local_gateway_credentials (grant_id, kind, account_id, revision, issued_at, expires_at, route_id,
          cluster_uid, enrollment_id, service_account, service_account_uid, anchor_name, anchor_uid, native_state, environment_id, tenant_id)
        VALUES ($1, 'native', $2, $9, now() - make_interval(secs => $3), now() + interval '1 hour', 'route-alpha', $4, $5, 'ok-dev-a', $6, $7, $8, 'Starting', $10, $11)`,
      [grant, local, INTERRUPTED_AFTER_SECONDS + 60, enrollments[0].uid, enrollments[0].intent, randomUUID(), `ok-dev-a-cred-${grant.replaceAll('-', '')}`, uid, randomBytes(32).toString('hex'), ENV, TENANT])
    }
    const minted = clusters[0].minted.length
    await access.reconcile()
    const { rows } = await pool.query(`SELECT grant_id, native_state FROM ok_console.local_gateway_credentials WHERE grant_id = ANY($1)`, [[known, unknown]])
    expect(Object.fromEntries(rows.map(row => [row.grant_id, row.native_state]))).toEqual({ [known]: 'Revoked', [unknown]: 'CleanupRequired' })
    expect(clusters[0].secrets.has(`ok-dev-a-cred-${known.replaceAll('-', '')}`)).toBe(false)
    expect(clusters[0].secrets.has(`ok-dev-a-cred-${unknown.replaceAll('-', '')}`)).toBe(true)
    expect(clusters[0].minted.length).toBe(minted)
    registry.stopAll()
  })
  it('takes the account row before the native fence, like Local deactivation, so offboarding never deadlocks', async () => {
    const store = createNativeStore(pool, { installationId: 'test', environmentId: ENV, tenantId: TENANT })
    const offboarding = await pool.connect()
    try {
      // Local deactivation's order: the account row FOR UPDATE, then the native fence, then queue the grants.
      await offboarding.query('BEGIN')
      await offboarding.query('SELECT 1 FROM ok_identity.accounts WHERE id = $1 FOR UPDATE', [local])
      const native = store.revoke(local, { clusterUid: enrollments[0].uid, requestId: randomUUID() })
      await new Promise(resolve => setTimeout(resolve, 200))
      // With the reverse order the native transaction would already hold the fence and this would deadlock.
      await offboarding.query(`SELECT pg_advisory_xact_lock(hashtextextended('ok-native-access:' || $1, 0))`, [local])
      await offboarding.query(`UPDATE ok_console.local_gateway_credentials SET native_state = 'RevokePending', revoked_at = COALESCE(revoked_at, now())
        WHERE kind = 'native' AND account_id = $1 AND native_state IN ('Starting', 'Issued')`, [local])
      await offboarding.query('COMMIT')
      await expect(native).resolves.toBeTypeOf('number')
    } finally { offboarding.release() }
  })
  // Review P1 (second pass): a withdrawal committed after the external recheck, just before the issuance transaction.
  const atDelivery = async (withdraw: () => Promise<void>, restore: () => Promise<void>, storePool: pg.Pool = pool, as = localDev) => {
    const { call, access, registry } = await setup([profileFor(0)], storePool, withdraw)
    let response
    try { response = await call('POST', base('alpha'), as) } finally { await restore() }
    // No bearer: only the fixed, safe transient answer.
    expect([response.status, JSON.parse(response.body)]).toEqual([503, { error: { code: 'TEMPORARILY_UNAVAILABLE', reason: 'issuer-starting' } }])
    const row = await latest()
    expect(row.native_state).toBe('RevokePending')
    expect(clusters[0].secrets.has(row.anchor_name)).toBe(true)
    await access.reconcile()
    expect((await latest()).native_state).toBe('Revoked')
    expect(clusters[0].secrets.has(row.anchor_name)).toBe(false)
    registry.stopAll()
  }
  it('returns no bearer when the session is revoked at the delivery boundary', () => atDelivery(
    async () => { await pool.query(`UPDATE ok_console.sessions SET revoked_at = now(), revoke_reason = 'LOGOUT' WHERE session_digest = $1`, [sessionDigest(local)]) },
    async () => { await pool.query('UPDATE ok_console.sessions SET revoked_at = NULL, revoke_reason = NULL WHERE session_digest = $1', [sessionDigest(local)]) }))
  it('returns no bearer when the enrollment is revoked at the delivery boundary', () => atDelivery(
    async () => { await pool.query('UPDATE ok_console.cluster_enrollments SET revoked_at = now() WHERE intent_id = $1', [enrollments[0].intent]) },
    async () => { await pool.query('UPDATE ok_console.cluster_enrollments SET revoked_at = NULL WHERE intent_id = $1', [enrollments[0].intent]) }))
  it('returns no bearer when the enrollment certificate is replaced at the delivery boundary', () => atDelivery(
    async () => { await pool.query(`UPDATE ok_console.cluster_enrollments SET server_certificate = 'replaced' WHERE intent_id = $1`, [enrollments[0].intent]) },
    async () => { await pool.query(`UPDATE ok_console.cluster_enrollments SET server_certificate = 'fixture-certificate' WHERE intent_id = $1`, [enrollments[0].intent]) }))
  const revokeEnrollment = async () => { await pool.query('UPDATE ok_console.cluster_enrollments SET revoked_at = now() WHERE intent_id = $1', [enrollments[0].intent]) }
  const restoreEnrollment = async () => {
    await pool.query(`UPDATE ok_console.cluster_enrollments SET revoked_at = NULL, server_certificate = 'fixture-certificate' WHERE intent_id = $1`, [enrollments[0].intent])
  }
  const lockArgs = (certificate: string | null = 'fixture-certificate', overrides: Partial<Record<'route' | 'tenant' | 'method' | 'environment', string>> = {}) =>
    [overrides.route ?? 'route-alpha', enrollments[0].intent, enrollments[0].uid, overrides.environment ?? ENV, overrides.tenant ?? TENANT,
      overrides.method ?? 'Pull', certificate]
  const lockAs = async (db: pg.Pool | pg.PoolClient, ...args: Parameters<typeof lockArgs>) =>
    (await db.query(`SELECT ok_console.native_lock_binding($1, $2, $3, $4, $5, $6, $7) AS locked`, lockArgs(...args))).rows[0].locked

  // Canonical split role model: the issuing login may read enrollments but never lock or change them directly.
  it('issues under the canonical split login, which locks its enrollment only through the 023 definer function', async () => {
    await expect(nativeLocksReady(canonicalPool)).resolves.toBe(true)
    const direct = await canonicalPool.connect()
    try {
      await direct.query('BEGIN')
      await expect(direct.query('SELECT 1 FROM ok_console.cluster_enrollments WHERE intent_id = $1 FOR SHARE', [enrollments[0].intent]))
        .rejects.toMatchObject({ code: '42501' })
      await direct.query('ROLLBACK')
      await expect(direct.query('UPDATE ok_console.cluster_enrollments SET revoked_at = now() WHERE intent_id = $1', [enrollments[0].intent]))
        .rejects.toMatchObject({ code: '42501' })
    } finally { direct.release() }
    const { call, registry } = await setup([profileFor(0)], canonicalPool)
    const issued = await call('POST', base('alpha'))
    expect(issued.status).toBe(200)
    const anchor = claims(tokenOf(issued.body))['kubernetes.io'].secret.name
    const { rows: [row] } = await pool.query('SELECT native_state FROM ok_console.local_gateway_credentials WHERE anchor_name = $1', [anchor])
    expect(row.native_state).toBe('Issued')
    registry.stopAll()
  })
  it('returns no bearer under the canonical login when the enrollment is revoked at the delivery boundary', () =>
    atDelivery(revokeEnrollment, restoreEnrollment, canonicalPool))
  it('returns no bearer under the canonical login when the enrollment certificate is replaced at the delivery boundary', () => atDelivery(
    async () => { await pool.query(`UPDATE ok_console.cluster_enrollments SET server_certificate = 'replaced' WHERE intent_id = $1`, [enrollments[0].intent]) },
    restoreEnrollment, canonicalPool))
  it('the definer function matches only the exact active Pull enrollment and returns no row data', async () => {
    await expect(lockAs(canonicalPool)).resolves.toBe(true)
    await expect(lockAs(canonicalPool, 'replaced')).resolves.toBe(false)
    await expect(lockAs(canonicalPool, null)).resolves.toBeNull()
    await expect(lockAs(canonicalPool, 'fixture-certificate', { tenant: 'other-tenant' })).resolves.toBe(false)
    await expect(lockAs(canonicalPool, 'fixture-certificate', { route: 'route-beta' })).resolves.toBe(false)
    await expect(lockAs(canonicalPool, 'fixture-certificate', { environment: 'other-environment' })).resolves.toBe(false)
    // The method is explicit: a Pull row never matches as Outbound, and an unknown method matches nothing.
    await expect(lockAs(canonicalPool, 'fixture-certificate', { method: 'Outbound' })).resolves.toBe(false)
    await expect(lockAs(canonicalPool, 'fixture-certificate', { method: 'Other' })).resolves.toBe(false)
    await pool.query(`UPDATE ok_console.cluster_enrollments SET connection_method = 'Outbound' WHERE intent_id = $1`, [enrollments[0].intent])
    try { await expect(lockAs(canonicalPool)).resolves.toBe(false) } finally {
      await pool.query(`UPDATE ok_console.cluster_enrollments SET connection_method = 'Pull' WHERE intent_id = $1`, [enrollments[0].intent])
    }
    await revokeEnrollment()
    try { await expect(lockAs(canonicalPool)).resolves.toBe(false) } finally { await restoreEnrollment() }
    const { rows: [shape] } = await pool.query(`SELECT prorettype::regtype::text AS returns, proretset, provolatile, proisstrict
      FROM pg_proc WHERE oid = to_regprocedure($1)`, [LOCK_FN])
    expect(shape).toEqual({ returns: 'boolean', proretset: false, provolatile: 'v', proisstrict: true })
  })
  it('the definer function holds the shared row lock until commit, so a revocation waits for issuance', async () => {
    const issuing = await canonicalPool.connect()
    try {
      await issuing.query('BEGIN')
      await expect(lockAs(issuing)).resolves.toBe(true)
      const revocation = pool.query('UPDATE ok_console.cluster_enrollments SET revoked_at = now() WHERE intent_id = $1', [enrollments[0].intent])
      const waited = await Promise.race([revocation.then(() => false), new Promise(resolve => setTimeout(() => resolve(true), 300))])
      expect(waited).toBe(true)
      await issuing.query('COMMIT')
      await revocation
    } finally {
      issuing.release()
      await restoreEnrollment()
    }
  })
  it('mirrors the Shared DEV roles: the issuing login has no schema CREATE and no enrollment UPDATE; re-applying 018 and 023 keeps owner and grants', async () => {
    const { rows: [login] } = await pool.query(`SELECT has_schema_privilege($1, 'ok_console', 'CREATE') AS create,
        has_schema_privilege($1, 'ok_console', 'USAGE') AS usage,
        has_table_privilege($1, 'ok_console.cluster_enrollments', 'UPDATE') OR has_any_column_privilege($1, 'ok_console.cluster_enrollments', 'UPDATE') AS update,
        (SELECT nspowner::regrole::text FROM pg_namespace WHERE nspname = 'ok_console') AS schema_owner,
        (SELECT relowner::regrole::text FROM pg_class WHERE oid = 'ok_console.cluster_enrollments'::regclass) AS table_owner`, [canonicalRole])
    expect(login).toMatchObject({ create: false, usage: true, update: false, table_owner: lockOwner })
    expect(login.schema_owner).not.toBe(lockOwner)
    // okdev and the init container re-apply every migration on start.
    await pool.query(await readFile(new URL('../security/postgres/018_native_enrollment_lock.sql', import.meta.url), 'utf8'))
    await pool.query(await readFile(new URL('../security/postgres/023_native_binding_lock.sql', import.meta.url), 'utf8'))
    const { rows: [after] } = await pool.query(`SELECT proowner::regrole::text AS owner, has_function_privilege('public', oid, 'EXECUTE') AS public_execute
      FROM pg_proc WHERE oid = to_regprocedure($1)`, [LOCK_FN])
    expect(after).toEqual({ owner: lockOwner, public_execute: false })
    await expect(nativeLocksReady(canonicalPool)).resolves.toBe(true)
  })
  it('the server ends a stalled issuance transaction and releases its enrollment lock', async () => {
    const store = createNativeStore(canonicalPool, { installationId: 'test', environmentId: ENV, tenantId: TENANT })
    const grant = { grant_id: randomUUID(), account_id: local, revision: randomBytes(32).toString('hex'), lifetime_seconds: 600, route_id: 'route-alpha',
      cluster_uid: enrollments[0].uid, enrollment_id: enrollments[0].intent, service_account: 'ok-dev-a', service_account_uid: randomUUID(),
      anchor_name: 'ok-dev-a-cred-' + randomBytes(16).toString('hex') }
    await expect(store.journal(grant, randomUUID())).resolves.toEqual({ journaled: true })
    let locked = false
    const started = Date.now()
    try {
      // A client that takes the lock and then stops sending (a stalled process or a network partition).
      const issuing = store.issue(grant.grant_id, { requestId: randomUUID(), expiresAt: new Date(Date.now() + 600_000).toISOString(),
        authorized: async (db: pg.PoolClient) => {
          locked = await lockAs(db)
          await new Promise(resolve => setTimeout(resolve, NATIVE_IDLE_IN_TRANSACTION_MS + 2000))
          return true
        } })
      const outcome = issuing.then(() => 'committed', () => 'ended')
      while (!locked) await new Promise(resolve => setTimeout(resolve, 20))
      // The revocation waits for the lock and lands once the server ends the idle transaction, before the client resumes.
      const revoker = await pool.connect()
      try {
        await revoker.query(`SET statement_timeout = '${NATIVE_IDLE_IN_TRANSACTION_MS * 3}ms'`)
        await revoker.query('UPDATE ok_console.cluster_enrollments SET revoked_at = now() WHERE intent_id = $1', [enrollments[0].intent])
      } finally {
        await revoker.query('RESET statement_timeout')
        revoker.release()
      }
      const waited = Date.now() - started
      expect(waited).toBeGreaterThanOrEqual(NATIVE_IDLE_IN_TRANSACTION_MS - 500)
      expect(waited).toBeLessThan(NATIVE_IDLE_IN_TRANSACTION_MS + 1500)
      await expect(outcome).resolves.toBe('ended')
      const { rows: [row] } = await pool.query('SELECT native_state FROM ok_console.local_gateway_credentials WHERE grant_id = $1', [grant.grant_id])
      expect(row.native_state).toBe('Starting')
    } finally {
      await restoreEnrollment()
      await pool.query(`UPDATE ok_console.local_gateway_credentials SET native_state = 'Revoked', revoked_at = now(), revoke_reason = 'Revoked'
        WHERE grant_id = $1`, [grant.grant_id])
    }
  }, 20000)
  it('native issuance stays off unless the definer is narrowly scoped and granted to the issuing login', async () => {
    const outsider = 'native_outsider_' + suffix
    const password = randomBytes(18).toString('hex')
    await pool.query(`CREATE ROLE ${outsider} LOGIN PASSWORD '${password}'; GRANT USAGE ON SCHEMA ok_console TO ${outsider};
      GRANT SELECT ON ok_console.cluster_enrollments TO ${outsider}`)
    const login = new URL(connectionString!)
    login.pathname = '/' + database
    login.username = outsider
    login.password = password
    const outsiderPool = new pg.Pool({ connectionString: login.toString(), max: 1, statement_timeout: 5000 })
    outsiderPool.on('error', () => {})
    try {
      // Not granted: neither directly nor through PUBLIC.
      await expect(nativeLocksReady(outsiderPool)).resolves.toBe(false)
      await expect(lockAs(outsiderPool)).rejects.toMatchObject({ code: '42501' })
      // Each unsafe definer shape withdraws readiness for the granted login, and is restored afterwards.
      const unsafe: [string, string][] = NATIVE_LOCK_FUNCTIONS.flatMap((fn): [string, string][] => [
        [`GRANT EXECUTE ON FUNCTION ${fn} TO PUBLIC`, `REVOKE EXECUTE ON FUNCTION ${fn} FROM PUBLIC`],
        [`REVOKE EXECUTE ON FUNCTION ${fn} FROM ${canonicalRole}`, `GRANT EXECUTE ON FUNCTION ${fn} TO ${canonicalRole}`],
        [`ALTER FUNCTION ${fn} SECURITY INVOKER`, `ALTER FUNCTION ${fn} SECURITY DEFINER`],
        [`ALTER FUNCTION ${fn} RESET search_path`, `ALTER FUNCTION ${fn} SET search_path = pg_catalog, pg_temp`],
        [`ALTER FUNCTION ${fn} OWNER TO CURRENT_USER`, `ALTER FUNCTION ${fn} OWNER TO ${lockOwner}`],
      ])
      for (const [weaken, restore] of unsafe) {
        await pool.query(weaken)
        try { await expect(nativeLocksReady(canonicalPool)).resolves.toBe(false) } finally { await pool.query(restore) }
      }
      await expect(nativeLocksReady(canonicalPool)).resolves.toBe(true)
    } finally {
      await outsiderPool.end()
      await pool.query(`DROP OWNED BY ${outsider}; DROP ROLE ${outsider}`)
    }
  })
  // Fail closed for issuance, keep revocation operational (review P1): a restart whose lock probe fails refuses issuance
  // but still lists and revokes the credentials issued earlier, and deletes their anchors by UID with the healthy issuer.
  it('a failed enrollment lock probe refuses issuance but keeps revocation and reconciliation of issued credentials', async () => {
    const before = await setup([profileFor(0)], canonicalPool)
    const issued = await before.call('POST', base('alpha'))
    expect(issued.status).toBe(200)
    const anchor = claims(tokenOf(issued.body))['kubernetes.io'].secret
    before.registry.stopAll()
    await pool.query(`REVOKE EXECUTE ON FUNCTION ${LOCK_FN} FROM ${canonicalRole}`)
    try {
      const ready = await nativeLocksReady(canonicalPool)
      expect(ready).toBe(false)
      // The restarted runtime: same store login and a ready issuer, issuance gated on the failed probe.
      const { call, access, registry } = await setup([profileFor(0)], canonicalPool, async () => {}, () => ready)
      try {
        expect(registry.get('cluster-alpha')?.ready()).toBe(true)
        const [anchors, minted] = [clusters[0].secrets.size, clusters[0].minted.length]
        expect((await call('GET', base('alpha') + '-availability')).status).toBe(404)
        expect((await call('POST', base('alpha'))).status).toBe(404)
        expect([clusters[0].secrets.size, clusters[0].minted.length]).toEqual([anchors, minted])
        const listed = JSON.parse((await call('GET', base('alpha') + '-credentials')).body).credentials
        const { rows: [grant] } = await pool.query('SELECT grant_id FROM ok_console.local_gateway_credentials WHERE anchor_name = $1', [anchor.name])
        expect(listed.map((c: { grantId: string }) => c.grantId)).toContain(grant.grant_id)
        // The owner's revocation queues and the reconciler confirms it with a UID-scoped DELETE.
        const revoked = await call('POST', `${base('alpha')}-revoke?grant=${grant.grant_id}`)
        expect([revoked.status, JSON.parse(revoked.body)]).toEqual([202, { queued: 1 }])
        await access.reconcile()
        expect(clusters[0].secrets.has(anchor.name)).toBe(false)
        const { rows: [row] } = await pool.query(`SELECT native_state, revocation_confirmed_at IS NOT NULL AS confirmed
          FROM ok_console.local_gateway_credentials WHERE grant_id = $1`, [grant.grant_id])
        expect(row).toEqual({ native_state: 'Revoked', confirmed: true })
        const { rows: audit } = await pool.query(`SELECT operation, outcome FROM ok_console.local_gateway_audit WHERE grant_id = $1
          ORDER BY recorded_at`, [grant.grant_id])
        expect(audit).toEqual([{ operation: 'native-journal', outcome: 'started' }, { operation: 'native-issue', outcome: 'issued' },
          { operation: 'native-revoke-one', outcome: 'revoke-pending' }, { operation: 'native-reconcile', outcome: 'revoked' }])
      } finally { registry.stopAll() }
    } finally { await pool.query(`GRANT EXECUTE ON FUNCTION ${LOCK_FN} TO ${canonicalRole}`) }
    await expect(nativeLocksReady(canonicalPool)).resolves.toBe(true)
  })
  // RC.49 Increment 2: OIDC Developers (Keycloak with MFA on Shared DEV) under the canonical split login and its real
  // row security. The login sees only the Local operator's sessions and locks an OIDC session only through 019.
  const lockSession = async (db: pg.Pool | pg.PoolClient, digest: string | null) =>
    (await db.query('SELECT ok_console.native_lock_session($1) AS locked', [digest])).rows[0].locked
  const setSession = (digest: string, assignments: string) => pool.query(`UPDATE ok_console.sessions SET ${assignments} WHERE session_digest = $1`, [digest])
  const restoreSession = (digest: string) => setSession(digest, `revoked_at = NULL, revoke_reason = NULL,
    idle_expires_at = now() + interval '10 minutes', absolute_expires_at = now() + interval '10 minutes'`)

  it('issues to an OIDC Developer under the canonical split login, which locks the session only through the 019 definer', async () => {
    await context(oidcDev)
    // Row security: the OIDC session is invisible to the split login, so it cannot read or lock it directly.
    expect((await canonicalPool.query('SELECT 1 FROM ok_console.sessions WHERE session_digest = $1', [sessionDigest(oidc.subjectId)])).rowCount).toBe(0)
    const { call, access, registry } = await setup([profileFor(0)], canonicalPool)
    try {
      const issued = await call('POST', base('alpha'), oidcDev)
      expect(issued.status).toBe(200)
      const anchor = claims(tokenOf(issued.body))['kubernetes.io'].secret.name
      const { rows: [row] } = await pool.query('SELECT grant_id, account_id, native_state FROM ok_console.local_gateway_credentials WHERE anchor_name = $1', [anchor])
      expect([row.account_id, row.native_state]).toEqual([accountIdOf(oidcDev), 'Issued'])
      // The Developer lists and revokes their own credential through the same login; the anchor is deleted by UID.
      const listed = JSON.parse((await call('GET', base('alpha') + '-credentials', oidcDev)).body).credentials
      expect(listed.map((c: { grantId: string }) => c.grantId)).toContain(row.grant_id)
      expect(JSON.parse((await call('GET', base('alpha') + '-credentials')).body).credentials.map((c: { grantId: string }) => c.grantId))
        .not.toContain(row.grant_id)
      expect((await call('POST', `${base('alpha')}-revoke?grant=${row.grant_id}`)).status).toBe(404)
      expect((await call('POST', `${base('alpha')}-revoke?grant=${row.grant_id}`, oidcDev)).status).toBe(202)
      await access.reconcile()
      expect(clusters[0].secrets.has(anchor)).toBe(false)
      expect((await pool.query('SELECT native_state FROM ok_console.local_gateway_credentials WHERE grant_id = $1', [row.grant_id])).rows[0].native_state).toBe('Revoked')
    } finally { registry.stopAll() }
  })
  it('returns no bearer under the canonical login when the OIDC Developer logs out at the delivery boundary', () => atDelivery(
    async () => { await setSession(sessionDigest(oidc.subjectId), `revoked_at = now(), revoke_reason = 'LOGOUT'`) },
    async () => { await restoreSession(sessionDigest(oidc.subjectId)) }, canonicalPool, oidcDev))
  it('the session definer matches only one active OIDC session and returns no row data', async () => {
    await context(oidcDev)
    await context(localDev)
    const digest = sessionDigest(oidc.subjectId)
    await expect(lockSession(canonicalPool, digest)).resolves.toBe(true)
    // Never a Local session (the operator's own is locked directly), an unknown, revoked or expired one.
    await expect(lockSession(canonicalPool, sessionDigest(local))).resolves.toBe(false)
    await expect(lockSession(canonicalPool, digestSessionValue('unknown'))).resolves.toBe(false)
    await expect(lockSession(canonicalPool, null)).resolves.toBeNull()
    for (const withdrawn of [`revoked_at = now(), revoke_reason = 'LOGOUT'`, `idle_expires_at = now() - interval '1 second'`,
      `idle_expires_at = now() - interval '1 second', absolute_expires_at = now() - interval '1 second'`]) {
      await setSession(digest, withdrawn)
      try { await expect(lockSession(canonicalPool, digest)).resolves.toBe(false) } finally { await restoreSession(digest) }
    }
    const { rows: [shape] } = await pool.query(`SELECT prorettype::regtype::text AS returns, proretset, provolatile, proisstrict
      FROM pg_proc WHERE oid = to_regprocedure($1)`, [SESSION_FN])
    expect(shape).toEqual({ returns: 'boolean', proretset: false, provolatile: 'v', proisstrict: true })
  })
  it('the session definer holds the shared row lock until commit, so a logout waits for issuance', async () => {
    await context(oidcDev)
    const digest = sessionDigest(oidc.subjectId)
    const holder = await canonicalPool.connect()
    try {
      await holder.query('BEGIN')
      await expect(lockSession(holder, digest)).resolves.toBe(true)
      const logout = pool.query(`UPDATE ok_console.sessions SET revoked_at = now(), revoke_reason = 'LOGOUT' WHERE session_digest = $1`, [digest])
      const waited = await Promise.race([logout.then(() => false), new Promise(resolve => setTimeout(() => resolve(true), 300))])
      expect(waited).toBe(true)
      await holder.query('COMMIT')
      await logout
    } finally {
      holder.release()
      await restoreSession(digest)
    }
  })
  // Native credential rows as inserted by another installation scope (or before 020, without a scope).
  const hex = () => randomBytes(32).toString('hex')
  const insertNative = `INSERT INTO ok_console.local_gateway_credentials (grant_id, kind, account_id, revision, route_id, cluster_uid,
    enrollment_id, service_account, service_account_uid, anchor_name, native_state, environment_id, tenant_id)
    VALUES ($1, 'native', $2, $3, $4, $5, $6, 'ok-dev-x', $7, $8, 'Starting', $9, $10)`
  const nativeRow = (environment: string | null, tenant: string | null, account = randomUUID(), route = 'route-alpha', cluster = enrollments[0].uid) =>
    [randomUUID(), account, hex(), route, cluster, enrollments[0].intent, randomUUID(), `ok-dev-x-cred-${hex().slice(0, 32)}`, environment, tenant]
  const insertGateway = `INSERT INTO ok_console.local_gateway_credentials (grant_id, token_digest, account_id, revision) VALUES ($1, $2, $3, $4)`
  // A pre-020 row: its scope was never recorded. Recreate that state by skipping 020's insert trigger (superuser only).
  const insertLegacy = async (row: unknown[]) => {
    const client = await pool.connect()
    try {
      await client.query('BEGIN')
      await client.query(`SET LOCAL session_replication_role = replica`)
      await client.query(insertNative, row)
      await client.query('COMMIT')
    } catch (error) {
      await client.query('ROLLBACK')
      throw error
    } finally { client.release() }
  }

  it('credential row security: native credentials only in their recorded environment and tenant, never other Gateway credentials', async () => {
    const other = randomUUID()
    // The same route ID exists in another tenant and another environment (the enrollment key differs only there).
    const rows = { own: nativeRow(ENV, TENANT, other), tenant: nativeRow(ENV, 'other-tenant', other),
      environment: nativeRow('other-env', TENANT, other), unscoped: nativeRow(null, null, other) }
    const otherGateway = [randomUUID(), hex(), other, hex()]
    const operatorGateway = [randomUUID(), hex(), local, hex()]
    const created = [...Object.values(rows).map(row => row[0]), otherGateway[0], operatorGateway[0]]
    try {
      for (const row of [rows.own, rows.tenant, rows.environment]) await pool.query(insertNative, row)
      await insertLegacy(rows.unscoped)
      await pool.query(insertGateway, otherGateway)
      await pool.query(insertGateway, operatorGateway)
      // Reads: this scope's native row and the Local operator's own Gateway credential only.
      expect((await canonicalPool.query('SELECT grant_id FROM ok_console.local_gateway_credentials WHERE grant_id = ANY($1)', [created]))
        .rows.map(row => row.grant_id).sort()).toEqual([rows.own[0], operatorGateway[0]].sort())
      // Writes: nothing outside the scope changes, and nothing can be created outside it or as another account's Gateway credential.
      for (const grant of [rows.tenant[0], rows.environment[0], rows.unscoped[0], otherGateway[0]]) {
        expect((await canonicalPool.query(`UPDATE ok_console.local_gateway_credentials SET revoked_at = now(), revoke_reason = 'Revoked'
          WHERE grant_id = $1`, [grant])).rowCount).toBe(0)
      }
      for (const [environment, tenant] of [[ENV, 'other-tenant'], ['other-env', TENANT]]) {
        await expect(canonicalPool.query(insertNative, nativeRow(environment, tenant))).rejects.toMatchObject({ code: '42501' })
      }
      // 020: a new native credential always records its scope.
      await expect(canonicalPool.query(insertNative, nativeRow(null, null))).rejects.toMatchObject({ code: '23514' })
      await expect(canonicalPool.query(insertGateway, [randomUUID(), hex(), other, hex()])).rejects.toMatchObject({ code: '42501' })
      // Identity and scope are immutable for every role, including the table owner and superuser.
      for (const [db, change] of [[canonicalPool, `tenant_id = 'other-tenant'`], [canonicalPool, `environment_id = 'other-env'`],
        [canonicalPool, `account_id = '${local}'`], [canonicalPool, `cluster_uid = '${enrollments[1].uid}'`], [canonicalPool, `route_id = 'route-beta'`],
        [pool, `tenant_id = 'other-tenant'`], [pool, `kind = 'gateway', token_digest = '${hex()}', native_state = NULL`]] as const) {
        await expect(db.query(`UPDATE ok_console.local_gateway_credentials SET ${change} WHERE grant_id = $1`, [rows.own[0]]))
          .rejects.toMatchObject({ code: '42501' })
      }
      // The native store sees the same scope: a foreign credential with the same route and cluster is neither listed nor revocable.
      const store = createNativeStore(canonicalPool, { installationId: 'test', environmentId: ENV, tenantId: TENANT })
      expect((await store.list(other, enrollments[0].uid)).map(row => row.grantId)).toEqual([rows.own[0]])
      expect(await store.revoke(other, { clusterUid: enrollments[0].uid, requestId: randomUUID() })).toBe(1)
      const { rows: states } = await pool.query('SELECT grant_id, native_state FROM ok_console.local_gateway_credentials WHERE grant_id = ANY($1) AND kind = $2',
        [created, 'native'])
      expect(Object.fromEntries(states.map(row => [row.grant_id, row.native_state]))).toEqual({ [rows.own[0]]: 'RevokePending',
        [rows.tenant[0]]: 'Starting', [rows.environment[0]]: 'Starting', [rows.unscoped[0]]: 'Starting' })
    } finally {
      await pool.query('DELETE FROM ok_console.local_gateway_audit WHERE grant_id = ANY($1)', [created])
      await pool.query('DELETE FROM ok_console.local_gateway_credentials WHERE grant_id = ANY($1)', [created])
    }
  })
  it('the grants script refuses an unscoped installation or an unreviewed session definer', async () => {
    const attempt = async (sql: string) => {
      const client = await pool.connect()
      try { await client.query(sql) } finally { await client.query('ROLLBACK').catch(() => {}); client.release() }
    }
    await expect(attempt(await canonicalGrants({ tenant_id: '' }))).rejects.toThrow('Set environment_id and tenant_id')
    await expect(attempt(await canonicalGrants({ environment_id: '' }))).rejects.toThrow('Set environment_id and tenant_id')
    await pool.query(`GRANT EXECUTE ON FUNCTION ${SESSION_FN} TO PUBLIC`)
    try {
      await expect(attempt(await canonicalGrants())).rejects.toThrow('Apply 019 and 023')
    } finally { await pool.query(`REVOKE EXECUTE ON FUNCTION ${SESSION_FN} FROM PUBLIC`) }
    // An outstanding credential without a recorded scope (pre-020) is never guessed into one: revoke it first.
    const unscoped = nativeRow(null, null)
    await insertLegacy(unscoped)
    try {
      await expect(attempt(await canonicalGrants())).rejects.toThrow('Revoke native credentials without a recorded scope')
      await pool.query(`UPDATE ok_console.local_gateway_credentials SET native_state = 'Revoked', revoked_at = now(), revoke_reason = 'Revoked'
        WHERE grant_id = $1`, [unscoped[0]])
      // Re-applying the reviewed script is idempotent and keeps issuance ready.
      await attempt(await canonicalGrants())
    } finally { await pool.query('DELETE FROM ok_console.local_gateway_credentials WHERE grant_id = $1', [unscoped[0]]) }
    await expect(nativeLocksReady(canonicalPool)).resolves.toBe(true)
  })
  it('returns no bearer when the Local account is deactivated at the delivery boundary', () => atDelivery(
    async () => { await pool.query('UPDATE ok_identity.accounts SET enabled = false WHERE id = $1', [local]) },
    async () => { await pool.query('UPDATE ok_identity.accounts SET enabled = true WHERE id = $1', [local]) }))
  it('serializes logout with the issuance transaction: a logout waiting on the session lock lands after commit', async () => {
    // The session row is locked FOR SHARE by the issuance transaction, so a concurrent logout cannot interleave.
    const blocker = await pool.connect()
    try {
      await blocker.query('BEGIN')
      await blocker.query('SELECT 1 FROM ok_console.sessions WHERE session_digest = $1 FOR SHARE', [sessionDigest(local)])
      const logout = pool.query(`UPDATE ok_console.sessions SET revoked_at = now(), revoke_reason = 'LOGOUT' WHERE session_digest = $1`, [sessionDigest(local)])
      const waited = await Promise.race([logout.then(() => false), new Promise(resolve => setTimeout(() => resolve(true), 300))])
      expect(waited).toBe(true)
      await blocker.query('COMMIT')
      await logout
    } finally {
      blocker.release()
      await pool.query('UPDATE ok_console.sessions SET revoked_at = NULL, revoke_reason = NULL WHERE session_digest = $1', [sessionDigest(local)])
    }
  })
  // 020 under the Shared DEV ownership split: the enrollment writer (ok_console) reads only the guard's columns.
  const MIGRATION_020 = new URL('../security/postgres/020_native_credential_scope.sql', import.meta.url)
  const GUARD_COLUMNS = ['cluster_uid', 'environment_id', 'expires_at', 'kind', 'revocation_confirmed_at', 'route_id', 'tenant_id']
  const replaceCluster = async (route: string) => {
    const client = await pool.connect()
    try {
      await client.query('BEGIN')
      await client.query(`SET LOCAL ROLE ${lockOwner}`)
      await client.query('UPDATE ok_console.cluster_enrollments SET cluster_uid = $2 WHERE route_id = $1', [route, randomUUID()])
    } finally {
      await client.query('ROLLBACK').catch(() => {})
      client.release()
    }
  }
  it('020 installs and replays under the ownership split and grants the enrollment writer only the guard columns', async () => {
    await pool.query(await readFile(MIGRATION_020, 'utf8'))
    const { rows } = await pool.query(`SELECT attname, has_column_privilege($1, attrelid, attname, 'SELECT') AS writer,
        has_column_privilege($2, attrelid, attname, 'UPDATE') AS login_update
      FROM pg_attribute WHERE attrelid = 'ok_console.local_gateway_credentials'::regclass AND attnum > 0 AND NOT attisdropped`, [lockOwner, canonicalRole])
    expect(rows.filter(row => row.writer).map(row => row.attname).sort()).toEqual(GUARD_COLUMNS)
    const { rows: [table] } = await pool.query(`SELECT has_table_privilege($1, 'ok_console.local_gateway_credentials', 'SELECT') AS writer_table,
        has_table_privilege($2, 'ok_console.cluster_enrollments', 'UPDATE') OR has_any_column_privilege($2, 'ok_console.cluster_enrollments', 'UPDATE') AS login_enrollment_update,
        (SELECT relowner = (SELECT oid FROM pg_roles WHERE rolname = current_user) FROM pg_class
          WHERE oid = 'ok_console.local_gateway_credentials'::regclass) AS superuser_owns_credentials`,
    [lockOwner, canonicalRole])
    expect(table).toEqual({ writer_table: false, login_enrollment_update: false, superuser_owns_credentials: true })
    // Without its column grant the writer cannot replace a cluster at all: the guard fails closed (42501), never open.
    await pool.query(`INSERT INTO ok_console.cluster_enrollments (route_id, intent_id, subject_id, authorization_revision,
        environment_id, tenant_id, expires_at, connection_method, cluster_uid, server_certificate, activated_at, revoked_at)
      VALUES ('route-priv', $1, $2, 'seed', $3, $4, now() + interval '10 minutes', 'Pull', $5, 'fixture-certificate', now(), now())`,
    [randomUUID(), local, ENV, TENANT, randomUUID()])
    try {
      await pool.query(`REVOKE SELECT ON ok_console.local_gateway_credentials FROM ${lockOwner}`)
      try { await expect(replaceCluster('route-priv')).rejects.toMatchObject({ code: '42501' }) } finally { await pool.query(await readFile(MIGRATION_020, 'utf8')) }
      await expect(replaceCluster('route-priv')).resolves.toBeUndefined()
    } finally { await pool.query(`DELETE FROM ok_console.cluster_enrollments WHERE route_id = 'route-priv'`) }
  })
  it('the cluster guard blocks replacement while a credential could still authenticate, through the expiry grace window', async () => {
    const route = 'route-guard'
    const cluster = randomUUID()
    await pool.query(`INSERT INTO ok_console.cluster_enrollments (route_id, intent_id, subject_id, authorization_revision,
        environment_id, tenant_id, expires_at, connection_method, cluster_uid, server_certificate, activated_at, revoked_at)
      VALUES ($1, $2, $3, 'seed', $4, $5, now() + interval '10 minutes', 'Pull', $6, 'fixture-certificate', now(), now())`,
    [route, randomUUID(), local, ENV, TENANT, cluster])
    const row = nativeRow(ENV, TENANT, randomUUID(), route, cluster)
    await pool.query(insertNative, row)
    const as = (assignments: string) => pool.query(`UPDATE ok_console.local_gateway_credentials SET issued_at = now() - interval '1 day',
      anchor_uid = COALESCE(anchor_uid, gen_random_uuid()), ${assignments} WHERE grant_id = $1`, [row[0]])
    try {
      const cases: [string, string, boolean][] = [
        ['a live grant', `expires_at = now() + interval '8 hours'`, false],
        ['a nominally expired grant inside the grace window', `expires_at = now() - interval '1 minute'`, false],
        ['a grant expired just inside the window', `expires_at = now() - interval '9 minutes'`, false],
        ['a grant labelled Revoked without confirmed anchor deletion', `native_state = 'Revoked', expires_at = now() + interval '8 hours'`, false],
        ['a grant expired beyond the grace window', `native_state = 'Issued', expires_at = now() - interval '11 minutes'`, true],
        ['a confirmed revocation', `native_state = 'Revoked', revocation_confirmed_at = now(), expires_at = now() + interval '8 hours'`, true],
      ]
      for (const [name, assignments, allowed] of cases) {
        await as(assignments)
        const attempt = replaceCluster(route)
        if (allowed) await expect(attempt, name).resolves.toBeUndefined()
        else await expect(attempt, name).rejects.toMatchObject({ code: '55000' })
      }
    } finally {
      await pool.query('DELETE FROM ok_console.local_gateway_credentials WHERE grant_id = $1', [row[0]])
      await pool.query('DELETE FROM ok_console.cluster_enrollments WHERE route_id = $1', [route])
    }
  })
  // Cluster UID replacement (re-enrollment): issuance stops with the revoked enrollment, the original issuer revokes every
  // outstanding credential, and the route cannot be re-enrolled until Kubernetes confirms each anchor deletion.
  it('replacing a cluster UID first revokes its native credentials through the original issuer, and fails closed until confirmed', async () => {
    const original = { ...enrollments[0] }
    const { call, access, registry } = await setup([profileFor(0)], canonicalPool)
    const port = (clusters[0].server.address() as AddressInfo).port
    // A Developer request with a downloaded kubeconfig's bearer, as kubectl would send it.
    const authenticate = async (token: string) => {
      return new Promise<number>((resolve, reject) => {
        const outgoing = httpsRequest({ host: '127.0.0.1', port, path: '/api/v1/namespaces/app-a/pods', method: 'GET', ca: tls.cert,
          headers: { Authorization: `Bearer ${token}` } }, response => { response.resume(); resolve(response.statusCode ?? 0) })
        outgoing.on('error', reject)
        outgoing.end()
      })
    }
    // Re-enrollment as the Console login (ok_console), which owns enrollments and reads credentials.
    const reEnroll = async () => {
      const client = await pool.connect()
      try {
        await client.query('BEGIN')
        await client.query(`SET LOCAL ROLE ${lockOwner}`)
        const row = await createEnrollmentStore(client).begin({ routeId: 'route-alpha', subjectId: local, method: 'Local', revision: 'r',
          environmentId: ENV, tenantId: TENANT })
        await client.query('COMMIT')
        return row
      } catch (error) {
        await client.query('ROLLBACK')
        throw error
      } finally { client.release() }
    }
    // Earlier tests left credentials on this cluster that need administrator cleanup (unknown anchors). They also block
    // re-enrollment; record them as verified and deleted, as the administrator would, so only this test's grants remain.
    await pool.query(`UPDATE ok_console.local_gateway_credentials SET native_state = 'Revoked', revoked_at = COALESCE(revoked_at, now()),
      revoke_reason = COALESCE(revoke_reason, 'Revoked'), revocation_confirmed_at = now() WHERE kind = 'native' AND cluster_uid = $1
      AND revocation_confirmed_at IS NULL`, [original.uid])
    try {
      const tokens = [tokenOf((await call('POST', base('alpha'), oidcDev)).body), tokenOf((await call('POST', base('alpha'))).body)]
      for (const token of tokens) expect(await authenticate(token)).toBe(200)
      // Deregistration: issuance stops at once; re-enrollment is refused while credentials are outstanding.
      await pool.query('UPDATE ok_console.cluster_enrollments SET revoked_at = now() WHERE intent_id = $1', [original.intent])
      expect((await call('POST', base('alpha'), oidcDev)).status).toBe(404)
      await expect(reEnroll()).rejects.toMatchObject({ code: '55000' })
      // Kubernetes does not confirm the deletion: the credentials stay pending and re-enrollment stays refused.
      clusters[0].tamper.keepOnDelete = true
      await access.reconcile()
      clusters[0].tamper.keepOnDelete = false
      const { rows: pending } = await pool.query(`SELECT DISTINCT native_state FROM ok_console.local_gateway_credentials
        WHERE kind = 'native' AND cluster_uid = $1 AND native_state <> 'Revoked' AND expires_at > now()`, [original.uid])
      expect(pending).toEqual([{ native_state: 'RevokePending' }])
      await expect(reEnroll()).rejects.toMatchObject({ code: '55000' })
      // Confirmed: every anchor is gone, Kubernetes rejects the earlier kubeconfigs, and the route can be re-enrolled.
      await access.reconcile()
      for (const token of tokens) expect(await authenticate(token)).toBe(401)
      const { rows: audit } = await pool.query(`SELECT count(*)::int AS withdrawn FROM ok_console.local_gateway_audit
        WHERE operation = 'native-enrollment-withdrawn' AND cluster_uid = $1`, [original.uid])
      expect(audit[0].withdrawn).toBeGreaterThanOrEqual(2)
      expect(await reEnroll()).toMatchObject({ intent_id: expect.any(String) })
    } finally {
      registry.stopAll()
      await pool.query(`UPDATE ok_console.cluster_enrollments SET intent_id = $1, cluster_uid = $2, server_certificate = 'fixture-certificate',
        activated_at = now(), revoked_at = NULL, expires_at = now() + interval '10 minutes', connection_method = 'Pull'
        WHERE route_id = 'route-alpha' AND environment_id = $3 AND tenant_id = $4`, [original.intent, original.uid, ENV, TENANT])
    }
  })

  // One product, one security model: a cluster registered through the Outbound connector gets the same native access.
  // The profile names the Outbound cluster (COALESCE(outbound_cluster_name, route_id)); the binding is the one active
  // enrollment of its cluster UID in this environment and tenant, pinned to the connector's peer fingerprint.
  describe('Outbound-registered cluster', () => {
    const outboundProfile = (overrides: Record<string, unknown> = {}, top: Record<string, unknown> = {}) => {
      const devUid = randomUUID()
      gamma.developers.set('ok-dev-a', devUid)
      const port = (gamma.server.address() as AddressInfo).port
      return {
        clusterUid: outboundEnrollment.uid, apiServer: `https://127.0.0.1:${port}`, apiCa: Buffer.from(tls.cert).toString('base64'),
        nativeIssuer: { enabled: true, enrollmentId: outboundEnrollment.intent, serviceAccount: { name: 'console-issuer', uid: gamma.issuerUid },
          seedFile: '/seed/gamma', audience: AUD, lifetimeSeconds: 28800, clusterName: 'gamma', clusterId: 'cluster-gamma',
          routeId: 'gamma', generation: randomBytes(32).toString('hex'), environmentId: ENV, tenantId: TENANT, outbound: true,
          accounts: [{ providerId: 'installation-local', subjectId: local, serviceAccount: { name: 'ok-dev-a', uid: devUid }, namespace: 'app-a' }],
          ...overrides },
        ...top,
      } as unknown as ReturnType<typeof profileFor>
    }
    const setRow = (assignments: string, values: unknown[] = []) =>
      pool.query(`UPDATE ok_console.cluster_enrollments SET ${assignments} WHERE intent_id = $1`, [outboundEnrollment.intent, ...values])
    const restoreRow = () => setRow(`revoked_at = NULL, tenant_id = $2, environment_id = $3, peer_fingerprint = $4, server_certificate = $5,
      activated_at = now()`, [TENANT, ENV, outboundEnrollment.fingerprint, connector])
    const latestGamma = async () => (await pool.query(`SELECT grant_id, route_id, enrollment_id, native_state, anchor_name
      FROM ok_console.local_gateway_credentials WHERE kind = 'native' AND cluster_uid = $1 ORDER BY issued_at DESC LIMIT 1`, [outboundEnrollment.uid])).rows[0]

    it('issues under the canonical split login, recorded on the Outbound enrollment it is bound to', async () => {
      const { call, registry } = await setup([outboundProfile()], canonicalPool)
      try {
        expect((await call('GET', base('gamma') + '-availability')).status).toBe(200)
        const issued = await call('POST', base('gamma'))
        expect(issued.status).toBe(200)
        expect(JSON.parse(issued.body).contexts[0].name).toBe('gamma')
        const anchor = claims(tokenOf(issued.body))['kubernetes.io'].secret
        expect(gamma.secrets.get(anchor.name)).toBe(anchor.uid)
        expect(await latestGamma()).toMatchObject({ route_id: 'gamma', enrollment_id: outboundEnrollment.intent, native_state: 'Issued' })
      } finally { registry.stopAll() }
    })

    it('the definer locks the Outbound row only with its peer fingerprint, never with another pin or method', async () => {
      const lock = (method: string, pin: string, overrides: { route?: string, tenant?: string, environment?: string } = {}) => canonicalPool.query(
        'SELECT ok_console.native_lock_binding($1, $2, $3, $4, $5, $6, $7) AS locked', [overrides.route ?? 'gamma', outboundEnrollment.intent,
          outboundEnrollment.uid, overrides.environment ?? ENV, overrides.tenant ?? TENANT, method, pin]).then(result => result.rows[0].locked)
      await expect(lock('Outbound', outboundEnrollment.fingerprint)).resolves.toBe(true)
      await expect(lock('Outbound', connector)).resolves.toBe(false)
      await expect(lock('Pull', connector)).resolves.toBe(false)
      await expect(lock('Pull', outboundEnrollment.fingerprint)).resolves.toBe(false)
      await expect(lock('Outbound', outboundEnrollment.fingerprint, { tenant: 'other-tenant' })).resolves.toBe(false)
      await expect(lock('Outbound', outboundEnrollment.fingerprint, { environment: 'other-environment' })).resolves.toBe(false)
      await expect(lock('Outbound', outboundEnrollment.fingerprint, { route: 'route-alpha' })).resolves.toBe(false)
      await setRow('revoked_at = now()')
      try { await expect(lock('Outbound', outboundEnrollment.fingerprint)).resolves.toBe(false) } finally { await restoreRow() }
    })

    it('refuses issuance and withdraws issued credentials once the Outbound enrollment is revoked', async () => {
      const { call, access, registry } = await setup([outboundProfile()])
      try {
        const issued = await call('POST', base('gamma'))
        expect(issued.status).toBe(200)
        const anchor = claims(tokenOf(issued.body))['kubernetes.io'].secret.name
        await setRow('revoked_at = now()')
        expect((await call('GET', base('gamma') + '-availability')).status).toBe(404)
        expect((await call('POST', base('gamma'))).status).toBe(404)
        await access.reconcile()
        const { rows: [row] } = await pool.query('SELECT native_state FROM ok_console.local_gateway_credentials WHERE anchor_name = $1', [anchor])
        expect(row.native_state).toBe('Revoked')
        expect(gamma.secrets.has(anchor)).toBe(false)
      } finally {
        registry.stopAll()
        await restoreRow()
      }
    })

    it('refuses a re-pinned connector (another peer fingerprint) before and at the delivery boundary', async () => {
      const other = new X509Certificate(certificateFixture(false).cert)
      // A fingerprint that does not belong to the row's live connector certificate never passes the fence.
      {
        const { call, registry } = await setup([outboundProfile()])
        await setRow('peer_fingerprint = $2', [other.fingerprint256])
        try { expect((await call('POST', base('gamma'))).status).toBe(404) } finally {
          registry.stopAll()
          await restoreRow()
        }
      }
      // Re-registration binds a new connector under a new enrollment: the profile's pinned enrollment is gone.
      {
        const { call, registry } = await setup([outboundProfile()])
        const replacement = randomUUID()
        await setRow('intent_id = $2, peer_fingerprint = $3, server_certificate = $4', [replacement, other.fingerprint256, other.toString()])
        try { expect((await call('POST', base('gamma'))).status).toBe(404) } finally {
          registry.stopAll()
          await pool.query('UPDATE ok_console.cluster_enrollments SET intent_id = $1 WHERE intent_id = $2', [outboundEnrollment.intent, replacement])
          await restoreRow()
        }
      }
      // At delivery: the pin changes after the final recheck, so the 023 lock refuses and no bearer is returned.
      const { call, access, registry } = await setup([outboundProfile()], canonicalPool,
        async () => { await setRow('peer_fingerprint = $2, server_certificate = $3', [other.fingerprint256, other.toString()]) })
      try {
        const response = await call('POST', base('gamma'))
        expect([response.status, JSON.parse(response.body)]).toEqual([503, { error: { code: 'TEMPORARILY_UNAVAILABLE', reason: 'issuer-starting' } }])
        expect((await latestGamma()).native_state).toBe('RevokePending')
        await access.reconcile()
        expect((await latestGamma()).native_state).toBe('Revoked')
      } finally {
        registry.stopAll()
        await restoreRow()
      }
    })

    it('refuses a cluster UID mismatch, another tenant or environment, and a renamed cluster', async () => {
      const refused = async (profile: ReturnType<typeof profileFor>, change?: [string, unknown[]]) => {
        const { call, registry } = await setup([profile])
        if (change) await setRow(change[0], change[1])
        try {
          expect((await call('GET', base('gamma') + '-availability')).status).toBe(404)
          expect((await call('POST', base('gamma'))).status).toBe(404)
        } finally {
          registry.stopAll()
          await restoreRow()
        }
      }
      const before = gamma.minted.length
      await refused(outboundProfile({}, { clusterUid: randomUUID() }))
      await refused(outboundProfile(), ['tenant_id = $2', ['other-tenant']])
      await refused(outboundProfile(), ['environment_id = $2', ['other-environment']])
      await refused(outboundProfile({ tenantId: 'other-tenant' }))
      await refused(outboundProfile(), ['outbound_cluster_name = $2', ['gamma-renamed']])
      await setRow('outbound_cluster_name = NULL')
      expect(gamma.minted.length).toBe(before)
    })

    it('refuses two live enrollments for one cluster UID: the schema forbids them and the fence refuses them regardless', async () => {
      // 006 keeps one live enrollment per cluster UID and environment, across connection methods.
      await expect(pool.query(`INSERT INTO ok_console.cluster_enrollments (route_id, intent_id, subject_id, authorization_revision,
          environment_id, tenant_id, expires_at, connection_method, cluster_uid, server_certificate, activated_at)
        VALUES ('gamma-pull', $1, $2, 'seed', $3, $4, now() + interval '10 minutes', 'Pull', $5, 'fixture-certificate', now())`,
      [randomUUID(), local, ENV, TENANT, outboundEnrollment.uid])).rejects.toMatchObject({ code: '23505' })
      // Should a second live row for the UID ever be read, the fence refuses rather than choose one.
      const duplicate = async () => [{ ...(await pool.query('SELECT * FROM ok_console.cluster_enrollments WHERE intent_id = $1',
        [outboundEnrollment.intent])).rows[0], route_id: 'gamma-pull', intent_id: randomUUID(), connection_method: 'Pull' }]
      const before = gamma.minted.length
      const { call, registry } = await setup([outboundProfile()], pool, async () => {}, () => true, duplicate)
      try {
        expect((await call('GET', base('gamma') + '-availability')).status).toBe(404)
        expect((await call('POST', base('gamma'))).status).toBe(404)
        expect(gamma.minted.length).toBe(before)
      } finally { registry.stopAll() }
    })
  })
})
