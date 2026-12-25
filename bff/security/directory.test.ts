// @vitest-environment node
import { beforeAll, describe, expect, it } from 'vitest'
import { certificateFixture, otherUid, profile, route } from '../kubeconfig/fixtures'
import { loadKubeconfigProfiles } from '../kubeconfig/profiles.mjs'
import { federatedEntries, nativeEntries, scopeDirectory } from './directory.mjs'
import { LocalIdentity } from './localIdentity.mjs'
import { createLocalIdentityHttp } from './localIdentityHttp.mjs'
import { SessionEnvelopeCodec } from './envelope.mjs'

// Two tenants' clusters and subjects; the Local administrator's installation scope is { dev, operators } (route ownership).
const origin = 'https://127.0.0.1:8787'
const scope = { environmentId: route.environmentId, tenantIds: [route.tenantId] }
const foreignRoute = { ...route, id: 'foreign-pull', clusterName: 'foreign-example', expectedClusterUid: otherUid, tenantId: 'tenant-b' }
const uid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`
const adminId = uid(100)
const subjects = [
  { providerSubject: 'sub-own', identityId: 'own-id', displayName: 'Own Operator', tenantIds: [route.tenantId], permissions: ['clusters.read'], assurance: ['Federated'] },
  { providerSubject: 'sub-shared', identityId: 'shared-id', displayName: 'Shared Operator', tenantIds: ['tenant-b', route.tenantId], permissions: ['clusters.read'], assurance: ['Federated'] },
  { providerSubject: 'sub-foreign', identityId: 'foreign-id', displayName: 'Foreign Operator', tenantIds: ['tenant-b'], permissions: ['clusters.read'], assurance: ['Federated'] },
]
const account = (providerId: string, subjectId: string, name: string, n: number) => ({ providerId, subjectId, serviceAccount: { name, uid: uid(n) }, namespace: `ns-${name}` })
let directory: Parameters<typeof scopeDirectory>[0]

beforeAll(async () => {
  const { oidcIssuer, oidcClientId, oidcIssuerCa, ...target } = profile(certificateFixture(true).cert)
  void oidcIssuer; void oidcClientId; void oidcIssuerCa
  const issuer = (n: number, accounts: unknown[]) => ({ enabled: true, enrollmentId: uid(n), serviceAccount: { name: 'console-issuer', uid: uid(n + 1) }, seedFile: '/run/secrets/seed', accounts })
  const entries = [
    { ...target, nativeIssuer: issuer(1, [account('installation-local', adminId, 'ok-dev-own-local', 10), account('kc', 'sub-own', 'ok-dev-own-oidc', 11),
      account('kc', 'sub-foreign', 'ok-dev-foreign-subject-on-own-cluster', 12), account('kc', 'sub-unknown', 'ok-dev-unknown-subject', 13)]) },
    { ...target, routeId: foreignRoute.id, clusterUid: otherUid, nativeIssuer: issuer(3, [account('installation-local', adminId, 'ok-dev-foreign-local', 20), account('kc', 'sub-own', 'ok-dev-foreign-cluster-oidc', 21)]) },
  ]
  const profiles = await loadKubeconfigProfiles('/mounted/profiles.json', new Map([[route.id, route], [foreignRoute.id, foreignRoute]]), async () => Buffer.from(JSON.stringify(entries)))
  directory = { federated: federatedEntries(subjects, { providerId: 'kc', environmentId: route.environmentId }), kubernetesAccounts: nativeEntries(profiles) }
})

// A pool answering the two queries the directory runs: the singleton state lock and the actor's account row.
const poolFor = (row: Record<string, unknown> | null) => ({ connect: async () => ({ release: () => {}, query: async (sql: string) =>
  sql.startsWith('SELECT * FROM ok_identity.state') ? { rowCount: 1, rows: [{ initialized: true }] }
    : sql.startsWith('SELECT * FROM ok_identity.accounts WHERE id=$1') ? { rows: row ? [row] : [] } : { rows: [], rowCount: 0 } }) })
const admin = { id: adminId, enabled: true, administrator: true, super_admin: true, revision: 3 }
const contextFor = (overrides: Record<string, unknown> = {}) => ({ subject: { id: adminId, method: 'Local' }, scope, permissions: ['local.users.admin'], authorizationRevision: `local:${adminId}:3`, ...overrides })
const get = async (row: Record<string, unknown> | null, context: unknown) => {
  const identity = new LocalIdentity({ pool: poolFor(row), sessions: {}, throttle: {}, scope, authorizationRevision: 'bootstrap-revision', directory: () => directory, codec: new SessionEnvelopeCodec({ primaryKeyId: 'k', keys: { k: Buffer.alloc(32, 1) } }) })
  let status = 0, body = ''
  const response = { writeHead: (code: number) => { status = code }, end: (text: string) => { body = text }, headersSent: false }
  const request = Object.assign((async function* () { yield Buffer.from('') })(), { method: 'GET', headers: { origin, cookie: 'c' }, socket: {} })
  await createLocalIdentityHttp({ identity, sessions: { resolve: async () => context }, expectedOrigin: origin })({ request, response, pathname: '/api/console/v0/local-identity/directory', correlationId: 'test' })
  return { status, body }
}

describe('D3 directory over real runtime projections (two tenants)', () => {
  it('returns only this tenant: in-scope subjects with their in-scope mappings, Local mappings by account ID', async () => {
    const { status, body } = await get(admin, contextFor())
    expect(status).toBe(200)
    const view = JSON.parse(body)
    expect(view).toEqual({
      federated: [
        { identityId: 'own-id', displayName: 'Own Operator', providerId: 'kc', permissions: ['clusters.read'],
          kubernetesAccounts: [{ clusterId: `cluster-${route.clusterName}`, clusterName: route.clusterName, serviceAccount: 'ok-dev-own-oidc', namespace: 'ns-ok-dev-own-oidc' }] },
        { identityId: 'shared-id', displayName: 'Shared Operator', providerId: 'kc', permissions: ['clusters.read'], kubernetesAccounts: [] },
      ],
      localAccounts: [{ accountId: adminId, clusterId: `cluster-${route.clusterName}`, clusterName: route.clusterName, serviceAccount: 'ok-dev-own-local', namespace: 'ns-ok-dev-own-local' }],
    })
    // Foreign tenant, foreign cluster, foreign/unknown subjects, raw IdP subject IDs and ownership tags never leave the server.
    expect(body).not.toMatch(/tenant-b|foreign|unknown|sub-own|sub-shared|subjectId|tenantId|environmentId/)
  })

  it('denies every caller that is not an enabled, current Local administrator of this scope', async () => {
    expect((await get(admin, null)).status).toBe(401)
    const denied = [
      ['OIDC administrator', admin, contextFor({ subject: { id: 'own-id', method: 'OIDC' } })],
      ['BreakGlass', admin, contextFor({ subject: { id: 'break-glass', method: 'BreakGlass' } })],
      ['Bootstrap', admin, contextFor({ subject: { id: 'boot', method: 'Bootstrap' }, authorizationRevision: 'bootstrap-revision' })],
      ['Local reader', { ...admin, administrator: false, super_admin: false }, contextFor()],
      ['disabled administrator', { ...admin, enabled: false }, contextFor()],
      ['stale authorization revision', { ...admin, revision: 4 }, contextFor()],
      ['missing permission', admin, contextFor({ permissions: ['clusters.read'] })],
      ['foreign tenant session', admin, contextFor({ scope: { environmentId: route.environmentId, tenantIds: ['tenant-b'] } })],
      ['foreign environment session', admin, contextFor({ scope: { environmentId: 'production', tenantIds: [route.tenantId] } })],
    ] as const
    for (const [name, row, context] of denied) {
      const { status, body } = await get(row, context)
      expect({ name, status }).toEqual({ name, status: 403 })
      expect(body).not.toMatch(/own-id|shared-id|own-oidc|own-local/)
    }
  })

  it('fails closed on entries without ownership tags', () => {
    const untagged = { federated: [{ identityId: 'x', displayName: 'x', providerId: 'kc', subjectId: 's', permissions: [] }],
      kubernetesAccounts: [{ clusterId: 'c', clusterName: 'c', providerId: 'installation-local', subjectId: adminId, serviceAccount: 'sa', namespace: null }] }
    expect(scopeDirectory(untagged, scope)).toEqual({ federated: [], localAccounts: [] })
  })
})
