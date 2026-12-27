// @vitest-environment node
import { randomBytes } from 'node:crypto'
import { beforeAll, describe, expect, it, vi } from 'vitest'
import { certificateFixture } from './fixtures'
import { createKubeconfigService, KubeconfigAuthorizationDenied, KubeconfigDenied } from './http.mjs'
import { loadKubeconfigProfiles } from './profiles.mjs'

// The Local Cluster fence: the hosting cluster, observed by the bundled observer and never enrolled, is bound to the
// primary source's kube-system UID pin instead of an enrollment row.
const pin = '71fe8042-381c-4640-8349-79057bd64067'
const owner = { environmentId: 'local', tenantId: 'platform' }
const clusterId = 'cluster-local'
const now = new Date('2026-12-27T10:00:00Z')
const scope = { environmentId: owner.environmentId, tenantIds: [owner.tenantId] }
const identity = { id: 'local:account', identitySource: 'Local' }
const authorization = { scope, identity, sessionId: 'sha256:session' }
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`

let profiles: Map<string, unknown>
const load = async (enabled = true) => loadKubeconfigProfiles('/mounted/profiles.json', new Map(), async () => Buffer.from(JSON.stringify([{
  local: true, clusterUid: pin, apiServer: 'https://kubernetes.default.svc:443', apiCa: certificateFixture(true).cert,
  nativeIssuer: { enabled, clusterName: 'local', serviceAccount: { name: 'console-issuer', uid: id(2) },
    seedFile: '/run/secrets/ok-console/access/issuer', accounts: [] },
}])), { local: { clusterUid: pin, ...owner } })
beforeAll(async () => { profiles = await load() })

const cluster = (overrides: Record<string, unknown> = {}) => ({ id: clusterId, name: 'local', role: 'Management plane', evidenceId: 'ev-local',
  ownership: owner, ...overrides })
const snapshot = (overrides: Record<string, unknown> = {}) => ({
  observedAt: new Date(now.getTime() - 30_000).toISOString(), environment: { id: owner.environmentId, displayName: 'Local' },
  clusters: [cluster()], evidence: [], metrics: [], placements: [], sourceHealth: { freshness: 'Current', warnings: [] },
  ...overrides,
})
const service = ({ primaryClusterUid = pin as string | null, using = profiles } = {}) =>
  createKubeconfigService({ profiles: using, routes: new Map(), store: { eligible: vi.fn(async () => { throw new Error('no enrollment read') }) },
    pepper: randomBytes(32), primaryClusterUid: primaryClusterUid ?? undefined })
const prepare = (svc: ReturnType<typeof service>, { read = async () => snapshot(), clock = () => now,
  reauthorize = async () => ({ allowed: true, sessionId: authorization.sessionId, identity, scope }), as = authorization } = {}) =>
  svc.prepare({ operation: 'native', clusterId, authorization: as, source: { readSnapshot: read }, now: clock, reauthorize })
const denied = (reason: string) => (error: unknown) => error instanceof KubeconfigDenied && (error as { reason?: string }).reason === reason

describe('Local Cluster native fence', () => {
  it('binds to the pinned Local Cluster without reading any enrollment, after one reauthorization', async () => {
    const svc = service()
    const read = vi.fn(async () => snapshot())
    const reauthorize = vi.fn(async () => ({ allowed: true, sessionId: authorization.sessionId, identity, scope }))
    const result = await prepare(svc, { read, reauthorize })
    expect(result).toEqual({ body: null, filename: 'local.kubeconfig', binding: { kind: 'Local', clusterUid: pin } })
    expect(result).not.toHaveProperty('enrollment')
    expect(read).toHaveBeenCalledOnce()
    expect(reauthorize).toHaveBeenCalledOnce()
  })
  it('refuses a disabled Local profile', async () => {
    await expect(prepare(service({ using: await load(false) }))).rejects.toSatisfy(denied('NO_PROFILE'))
  })
  it.each([
    ['no primary pin', null],
    ['another primary pin', id(9)],
  ])('refuses with %s (the profile and the primary source must name the same cluster)', async (_name, primaryClusterUid) => {
    const read = vi.fn(async () => snapshot())
    await expect(prepare(service({ primaryClusterUid }), { read })).rejects.toSatisfy(denied('LOCAL_UID_MISMATCH'))
    expect(read).not.toHaveBeenCalled()
  })
  it('refuses outside the Console scope before reading', async () => {
    const read = vi.fn(async () => snapshot())
    await expect(prepare(service(), { read, as: { ...authorization, scope: { environmentId: 'other', tenantIds: ['platform'] } } }))
      .rejects.toSatisfy(denied('OUTSIDE_SCOPE'))
    expect(read).not.toHaveBeenCalled()
  })
  it.each([
    ['the cluster is missing', { clusters: [] }],
    ['the name differs', { clusters: [cluster({ name: 'renamed' })] }],
    ['another entry uses its name', { clusters: [cluster(), cluster({ id: 'cluster-other' })] }],
    ['it belongs to another tenant', { clusters: [cluster({ ownership: { ...owner, tenantId: 'other' } })] }],
  ])('refuses when %s in the primary catalogue', async (_name, overrides) => {
    await expect(prepare(service(), { read: async () => snapshot(overrides) })).rejects.toSatisfy(denied('CATALOGUE_OWNER_MISMATCH'))
  })
  it('passes a failed primary read through (an observer of another cluster fails the UID-pinned read)', async () => {
    const failure = new Error('Observed-state cluster identity does not match the authorized connection.')
    await expect(prepare(service(), { read: async () => { throw failure } })).rejects.toBe(failure)
  })
  it.each([
    ['the source is stale', { sourceHealth: { freshness: 'Stale', warnings: [] } }],
    ['the observation is too old', { observedAt: new Date(now.getTime() - 3_600_000).toISOString() }],
    ['the observation time is missing', { observedAt: undefined }],
  ])('refuses while %s', async (_name, overrides) => {
    const reauthorize = vi.fn()
    await expect(prepare(service(), { read: async () => snapshot(overrides), reauthorize })).rejects.toSatisfy(denied('OBSERVATION_UNVERIFIED'))
    expect(reauthorize).not.toHaveBeenCalled()
  })
  it('re-checks freshness after reauthorization', async () => {
    let time = now.getTime()
    const reauthorize = async () => { time += 3_600_000; return { allowed: true, sessionId: authorization.sessionId, identity, scope } }
    await expect(prepare(service(), { clock: () => new Date(time), reauthorize })).rejects.toSatisfy(denied('OBSERVATION_UNVERIFIED'))
  })
  it.each([
    ['a refused session', async () => ({ allowed: false, reason: 'SESSION_EXPIRED' })],
    ['another session', async () => ({ allowed: true, sessionId: 'sha256:other', identity, scope })],
    ['another identity', async () => ({ allowed: true, sessionId: authorization.sessionId, identity: { ...identity, id: 'other' }, scope })],
    ['another scope', async () => ({ allowed: true, sessionId: authorization.sessionId, identity, scope: { ...scope, tenantIds: [] } })],
    ['a failed reauthorization', async () => { throw new Error('unavailable') }],
  ])('refuses with %s', async (_name, reauthorize) => {
    await expect(prepare(service(), { reauthorize })).rejects.toBeInstanceOf(KubeconfigAuthorizationDenied)
  })
})
