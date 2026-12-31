// @vitest-environment node
// UAM-3a (D8): file and Console-managed profiles validated together; one credential source per cluster.
import { beforeAll, describe, expect, it } from 'vitest'
import { certificateFixture, otherUid, ownership, uid } from '../kubeconfig/fixtures'
import { createLiveProfiles, managedEntry } from './liveProfiles.mjs'

const routes = new Map([
  ['pull-a', { id: 'pull-a', clusterName: 'pull-a', expectedClusterUid: uid, ...ownership }],
  ['pull-b', { id: 'pull-b', clusterName: 'pull-b', expectedClusterUid: otherUid, ...ownership }],
])
let CA: string
beforeAll(() => { CA = certificateFixture(true).cert })
const row = (overrides: Record<string, unknown> = {}) => ({ id: 'p1', cluster_id: 'cluster-pull-b', cluster_name: 'pull-b', binding: 'Pull', route_id: 'pull-b',
  cluster_uid: otherUid, enrollment_id: '00000000-0000-4000-8000-000000000001', api_server: 'https://192.0.2.20:6443', api_ca: CA,
  audience: 'https://kubernetes.default.svc', issuer_sa_uid: '00000000-0000-4000-8000-000000000002', writer_sa_uid: '00000000-0000-4000-8000-000000000003',
  super_admin_sa_uid: null, state: 'Active', ...overrides })
const fileEntry = () => ({ routeId: 'pull-a', clusterUid: uid, apiServer: 'https://192.0.2.10:6443', apiCa: CA, nativeIssuer: {
  enabled: true, enrollmentId: '00000000-0000-4000-8000-000000000009', serviceAccount: { name: 'console-issuer', uid: '00000000-0000-4000-8000-000000000010' },
  seedFile: '/run/secrets/issuer', accounts: [] } })

describe('live profile set', () => {
  it('adds a managed profile next to the file profiles, marked Console, with a deterministic generation', async () => {
    let rows = [row()]
    const changes: number[] = []
    const live = createLiveProfiles({ fileDocument: [fileEntry()], routes, loadManaged: async () => rows, onChange: async map => { changes.push(map.size) } })
    expect([...live.get().keys()]).toEqual(['pull-a'])
    await live.refresh()
    const managed = live.get().get('pull-b')!
    expect(managed.nativeIssuer).toMatchObject({ source: 'Console', clusterId: 'cluster-pull-b', audience: 'https://kubernetes.default.svc', enabled: true })
    expect(live.get().get('pull-a')!.nativeIssuer.source).toBeUndefined()
    const generation = managed.nativeIssuer.generation
    await live.refresh()
    expect(live.get().get('pull-b')!.nativeIssuer.generation).toBe(generation)
    expect(live.candidate(row())!.nativeIssuer.generation).toBe(generation)
    rows = [row({ state: 'DisablePending' })]
    await live.refresh()
    expect(live.get().get('pull-b')!.nativeIssuer.disabling).toBe(true)
    rows = []
    await live.refresh()
    expect([...live.get().keys()]).toEqual(['pull-a'])
    expect(changes).toEqual([2, 2, 2, 1])
  })

  it('m3: runs refreshes one at a time in call order, so a slow earlier load never overwrites a later one; a failure does not block the next', async () => {
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    const loads = [
      async () => { await gate; return [row()] },                       // stale: still Active
      async () => [row({ state: 'DisablePending' })],                    // current
      async () => { throw new Error('database unavailable') },
      async () => [row({ state: 'DisablePending' })],
    ]
    let n = 0
    const live = createLiveProfiles({ fileDocument: [fileEntry()], routes, loadManaged: () => loads[n++]() })
    const first = live.refresh()
    const second = live.refresh()
    await Promise.resolve()
    expect(n).toBe(1)
    release()
    await Promise.all([first, second])
    expect(n).toBe(2)
    expect(live.get().get('pull-b')!.nativeIssuer.disabling).toBe(true)
    await expect(live.refresh()).rejects.toThrow('database unavailable')
    expect(live.get().get('pull-b')!.nativeIssuer.disabling).toBe(true)
    await live.refresh()
    expect(n).toBe(4)
  })

  it('keeps the object of an unchanged profile across refreshes (issuers compare by identity)', async () => {
    let rows = [row()]
    const live = createLiveProfiles({ fileDocument: [fileEntry()], routes, loadManaged: async () => rows })
    await live.refresh()
    const [file, managed] = [live.get().get('pull-a'), live.get().get('pull-b')]
    await live.refresh()
    expect(live.get().get('pull-a')).toBe(file)
    expect(live.get().get('pull-b')).toBe(managed)
    rows = [row({ api_server: 'https://192.0.2.21:6443' })]
    await live.refresh()
    expect(live.get().get('pull-a')).toBe(file)
    expect(live.get().get('pull-b')).not.toBe(managed)
    rows = [row({ api_server: 'https://192.0.2.21:6443', state: 'DisablePending' })]
    await live.refresh()
    const disabling = live.get().get('pull-b')
    await live.refresh()
    expect(live.get().get('pull-b')).toBe(disabling)
  })

  it('a managed profile for a file-profile cluster (or another invalid one) is left out; the file profiles keep working', async () => {
    const logged: unknown[] = []
    const collision = row({ id: 'p2', cluster_id: 'cluster-pull-a', cluster_name: 'pull-a', route_id: 'pull-a', cluster_uid: uid })
    const live = createLiveProfiles({ fileDocument: [fileEntry()], routes, loadManaged: async () => [collision, row({ id: 'p3', audience: 'a b' }), row()],
      log: entry => logged.push(entry) })
    await live.refresh()
    expect([...live.get().keys()].sort()).toEqual(['pull-a', 'pull-b'])
    expect(live.get().get('pull-a')!.nativeIssuer.source).toBeUndefined()
    expect(logged).toEqual([{ event: 'NATIVE_MANAGED_PROFILE_REFUSED', clusterId: 'cluster-pull-a' }, { event: 'NATIVE_MANAGED_PROFILE_REFUSED', clusterId: 'cluster-pull-b' }])
    expect(live.candidate(collision)).toBeUndefined()
  })

  it('maps Local and Outbound rows to their file-format entries', () => {
    expect(managedEntry(row({ binding: 'Local', route_id: null, enrollment_id: null, cluster_name: 'host' }))).toMatchObject({ key: 'local:host',
      entry: { local: true, nativeIssuer: { clusterName: 'host' } } })
    expect(managedEntry(row({ binding: 'Outbound', route_id: 'edge-1', cluster_name: 'edge-1' }))).toMatchObject({ key: 'edge-1', entry: { routeId: 'edge-1' } })
    expect(managedEntry(row({ super_admin_sa_uid: '00000000-0000-4000-8000-000000000004' })).entry.nativeIssuer.superAdmin)
      .toEqual({ serviceAccount: { name: 'ok-super-admin', uid: '00000000-0000-4000-8000-000000000004' } })
  })
})
