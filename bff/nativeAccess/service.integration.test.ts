// @vitest-environment node
// ADR-046 amendment (two-role access), increments 2–4b: native issuance, revocation and multi-cluster isolation against
// real PostgreSQL and two independent TLS Kubernetes API fixtures with identical issuer subjects and audiences.
import { randomBytes, randomUUID } from 'node:crypto'
import { readFile, readdir } from 'node:fs/promises'
import { createServer } from 'node:https'
import type { AddressInfo } from 'node:net'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { SECURITY_CONTRACT_VERSION } from '../security/authorization.mjs'
import { digestSessionValue } from '../security/session.mjs'
import { certificateFixture } from '../kubeconfig/fixtures'
import { createIssuer, createIssuerRegistry } from './issuer.mjs'
import { accountIdOf, createNativeAccess } from './service.mjs'
import { createNativeStore } from './store.mjs'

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
  const tamper: { saUid?: string } = {}
  const server = createServer({ cert: tls.cert, key: tls.key }, async (request, response) => {
    const chunks: Buffer[] = []
    for await (const chunk of request) chunks.push(chunk as Buffer)
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : undefined
    const reply = (status: number, json?: unknown) => {
      response.writeHead(status, { 'Content-Type': 'application/json' })
      response.end(json === undefined ? undefined : JSON.stringify(json))
    }
    if (!issuerTokens.has(String(request.headers.authorization).replace(/^Bearer /, ''))) return reply(401, { reason: 'Unauthorized' })
    const path = request.url ?? ''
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
      if (!current) return reply(404, {})
      if (current !== body?.preconditions?.uid) return reply(409, {})
      secrets.delete(remove[1])
      return reply(200, {})
    }
    reply(404, {})
  })
  return { name, server, issuerUid, developers, secrets, minted, issuerToken, tamper, onAnchor: (fn: () => Promise<void>) => { beforeAnchorReply = fn } }
}

suite('native Developer credentials across two clusters (ADR-046 two-role access)', () => {
  const tls = certificateFixture(true)
  const clusters = [fakeCluster('alpha', tls), fakeCluster('beta', tls)]
  const database = 'native_' + randomBytes(6).toString('hex')
  const maintenance = new pg.Client({ connectionString })
  let pool: pg.Pool
  const enrollments = clusters.map(() => ({ intent: randomUUID(), uid: randomUUID() }))
  const local = randomUUID()
  const disabled = randomUUID()
  const oidc = { providerId: 'keycloak', subjectId: 'f00d0000-0000-4000-8000-000000000001' }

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
  }, 30000)
  afterAll(async () => {
    for (const cluster of clusters) cluster.server.close()
    await pool?.end()
    try { await maintenance.query(`DROP DATABASE IF EXISTS ${database}`) } finally { await maintenance.end() }
  })

  // Identical issuer subject, audience and Developer ServiceAccount names on both clusters; only UIDs differ.
  const profileFor = (i: number, overrides: Record<string, unknown> = {}) => {
    const cluster = clusters[i]
    const devUid = randomUUID()
    cluster.developers.set('dev-a', devUid)
    const port = (cluster.server.address() as AddressInfo).port
    const oidcUid = randomUUID()
    if (i === 0) cluster.developers.set('dev-o', oidcUid)
    return {
      clusterUid: enrollments[i].uid, apiServer: `https://127.0.0.1:${port}`, apiCa: Buffer.from(tls.cert).toString('base64'),
      nativeIssuer: { enabled: true, enrollmentId: enrollments[i].intent, serviceAccount: { name: 'console-issuer', uid: cluster.issuerUid },
        seedFile: `/seed/${cluster.name}`, audience: AUD, lifetimeSeconds: 28800, clusterName: cluster.name, clusterId: `cluster-${cluster.name}`,
        routeId: `route-${cluster.name}`, generation: randomBytes(32).toString('hex'), environmentId: ENV, tenantId: TENANT,
        accounts: [
          { providerId: 'installation-local', subjectId: local, serviceAccount: { name: 'dev-a', uid: devUid }, namespace: 'app-a' },
          { providerId: 'installation-local', subjectId: disabled, serviceAccount: { name: 'dev-off', uid: randomUUID() } },
          ...(i === 0 ? [{ providerId: oidc.providerId, subjectId: oidc.subjectId, serviceAccount: { name: 'dev-o', uid: oidcUid } }] : []),
        ],
        ...overrides },
    }
  }

  const context = (subject: { providerId: string, subjectId: string, method: string }) => ({
    apiVersion: SECURITY_CONTRACT_VERSION, kind: 'AuthorizationContext', sessionId: 'sess-' + subject.subjectId,
    subject: { id: subject.subjectId, displayName: 'Developer', assurance: [], ...subject },
    permissions: ['clusters.read'], scope: { environmentId: ENV, tenantIds: [TENANT] },
    session: { idleExpiresAt: new Date(Date.now() + 600_000).toISOString(), absoluteExpiresAt: new Date(Date.now() + 600_000).toISOString() },
    csrfDigest: digestSessionValue(CSRF),
  })
  const localDev = { providerId: 'installation-local', subjectId: local, method: 'Local' }
  const oidcDev = { ...oidc, method: 'OIDC' }

  async function setup(profiles: ReturnType<typeof profileFor>[], storePool: unknown = pool) {
    const seeds = new Map(profiles.map((p, i) => [p.nativeIssuer.seedFile, clusters[i].issuerToken()]))
    const registry = createIssuerRegistry({ create: (p: ReturnType<typeof profileFor>) => createIssuer(p, { readSeed: async (path: string) => seeds.get(path) ?? '' }) })
    const profileMap = new Map(profiles.map(p => [p.nativeIssuer.routeId, p]))
    await registry.sync(profileMap)
    let current = localDev
    const enrollment = { eligible: async () => (await pool.query('SELECT * FROM ok_console.cluster_enrollments')).rows }
    const store = createNativeStore(storePool, { installationId: 'test', requireDurableAudit: true })
    const access = createNativeAccess({ profiles: profileMap, registry, store, enrollment, expectedOrigin: ORIGIN, environmentId: ENV, tenantId: TENANT,
      sessions: { resolve: async () => context(current) } })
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
    expect(c['kubernetes.io'].secret.name).toMatch(/^dev-a-cred-[0-9a-f]{32}$/)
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
    expect(claims(tokenOf(viaOidc.body)).sub).toBe('system:serviceaccount:openkubes-access:dev-o')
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
    expect((await call('POST', `${base('alpha')}-revoke?grant=${alphaGrant}`)).status).toBe(204)
    // With cluster B unreachable, cluster A's revocation still completes.
    await new Promise(resolve => clusters[1].server.close(resolve))
    expect((await call('POST', base('beta') + '-revoke')).status).toBe(204)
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
      const store = createNativeStore(pool, { installationId: 'test' })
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
})
