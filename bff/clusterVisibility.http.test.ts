// @vitest-environment node
// Console v1.2.7 visibility.all over HTTP (A2, A3, A4, A5, A6): only the ClusterList response carries display rows.

import { createServer, type Server } from 'node:http'
import { readFile } from 'node:fs/promises'
import Ajv2020 from 'ajv/dist/2020.js'
import addFormats from 'ajv-formats'
import { afterEach, describe, expect, it } from 'vitest'
import { validateConsoleResponse } from '../src/domain/presentationContract'
import { FixtureObservedStateAdapter } from './adapters/fixtureObservedState.mjs'
import { createConsoleBffHandler } from './app.mjs'

type JsonRecord = Record<string, unknown>
const fixture = new FixtureObservedStateAdapter(undefined, { now: () => new Date('2026-08-21T18:00:00Z') })
const scope = { environmentId: 'community-preview', tenantIds: ['platform'] }
const viewer = { id: 'viewer-1', displayName: 'Viewer', identitySource: 'OIDC', assurance: 'Federated',
  permissions: ['platform.read', 'clusters.read', 'evidence.read', 'visibility.all'] }
const servers: Server[] = []
afterEach(async () => {
  for (const server of servers.splice(0)) {
    server.closeAllConnections()
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
})

const schema = JSON.parse(await readFile(new URL('../contracts/presentation/v0alpha1/schema.json', import.meta.url), 'utf8'))
const ajv = new Ajv2020({ allErrors: true, strict: true, strictTypes: false })
addFormats(ajv)
const validateSchema = ajv.compile(schema)

type Options = { gate?: JsonRecord | null; activated?: string[] | null; enrollmentFails?: boolean; pinned?: boolean;
  mutate?: (snapshot: JsonRecord & { clusters: JsonRecord[] }) => void; assigned?: string[] }
const start = async ({ gate = { status: 'available' }, activated = ['cluster-ok-ai', 'cluster-edge-07'], enrollmentFails = false,
  pinned = true, mutate, assigned = ['cluster-ok-ai'] }: Options = {}) => {
  const inputs: JsonRecord[] = []
  const handler = createConsoleBffHandler({
    source: { readSnapshot: async () => { const value = await fixture.readSnapshot(); mutate?.(value as never); return value } } as never,
    authorizer: async (input: JsonRecord) => {
      inputs.push({ pathname: input.pathname, permission: input.permission, visibility: input.visibility, touch: input.touch })
      return { allowed: viewer.permissions.includes(input.permission as string), identity: viewer, scope,
        ...(input.visibility === true && gate ? { visibility: gate } : {}) }
    },
    enrollment: { project: async ({ primary, resource }: { primary: JsonRecord; resource: string }) => {
      if (enrollmentFails) throw new Error('catalogue unavailable')
      return resource === '/clusters' && activated ? { ...primary, activatedClusterIds: activated } : primary
    } },
    assignments: async () => assigned.map(clusterId => ({ method: 'OIDC', identityId: 'viewer-1', clusterId, namespace: null, ...scope, tenantId: 'platform' })),
    localPrimaryPinned: pinned,
    now: () => new Date('2026-08-21T18:01:00Z'),
  } as never)
  const server = createServer(handler)
  servers.push(server)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address() as { port: number }
  const get = async (path: string) => {
    const response = await fetch(`http://127.0.0.1:${address.port}/api/console/v0/${path}`)
    return { status: response.status, body: await response.json() as JsonRecord }
  }
  return { get, inputs }
}
type List = { data: { items: Array<{ id: string; name: string }>; visibility?: { status: string; reason?: string; clusters: JsonRecord[] } } }

describe('visibility.all on ClusterList', () => {
  it('lists assigned clusters in items and the other eligible clusters as closed display rows', async () => {
    const { get } = await start()
    const { status, body } = await get('clusters')
    expect(status).toBe(200)
    const data = (body as List).data
    expect(data.items.map(item => item.id)).toEqual(['cluster-ok-ai'])
    // ok-shared: the hosting record of the pinned primary (Local); edge-07: an activated registration with stale evidence.
    // ok-mgmt is catalogue-only and ok-ai is already listed.
    expect(data.visibility).toEqual({ status: 'available', clusters: [
      { name: 'edge-07', role: 'Workload cluster', readiness: 'Unknown', kubernetesVersion: 'v1.30.12', freshness: 'Stale', observedAt: '2026-08-21T13:03:17Z' },
      { name: 'ok-shared', role: 'Workload cluster', readiness: 'Pending', kubernetesVersion: 'v1.31.9', freshness: 'Current', observedAt: '2026-08-21T17:58:51Z' },
    ] })
    expect(validateConsoleResponse(body)).toEqual({ valid: true, errors: [] })
    expect(validateSchema(body), JSON.stringify(validateSchema.errors)).toBe(true)
    const text = JSON.stringify(data.visibility)
    for (const canary of ['cluster-edge-07', 'cluster-ok-shared', 'ev-', 'platform', 'Bounded Kubernetes API projection', 'Operator-provided']) expect(text).not.toContain(canary)
  })

  it('asks for the gate only on the exact ClusterList route and grants no other route anything (A5)', async () => {
    const { get, inputs } = await start()
    await get('clusters')
    const overview = await get('overview')
    const detail = await get('clusters/cluster-ok-shared')
    const evidence = await get('evidence/ev-shared-pending')
    const session = await get('session')
    expect(inputs.filter(input => input.visibility === true).map(input => input.pathname)).toEqual(['/api/console/v0/clusters'])
    expect(detail.status).toBe(404)
    expect(evidence.status).toBe(404)
    expect(((overview.body as { data: { clusters: { total: number } } }).data.clusters.total)).toBe(1)
    for (const response of [overview, session]) {
      expect(JSON.stringify(response.body)).not.toContain('edge-07')
      expect(JSON.stringify(response.body)).not.toContain('"visibility"')
    }
  })

  it('keeps the v1.2.6 response without a gate, and an empty closed block when the gate is unavailable', async () => {
    const plain = await (await start({ gate: null })).get('clusters')
    expect((plain.body as List).data).not.toHaveProperty('visibility')
    for (const reason of ['signInRequired', 'notAuthorized']) {
      const { body } = await (await start({ gate: { status: 'unavailable', reason } })).get('clusters')
      expect((body as List).data).toEqual({ items: [expect.objectContaining({ id: 'cluster-ok-ai' })], visibility: { status: 'unavailable', reason, clusters: [] } })
      expect(validateConsoleResponse(body)).toEqual({ valid: true, errors: [] })
      expect(validateSchema(body)).toBe(true)
    }
  })

  it('shows only the Local Cluster when the enrollment projection fails, and nothing eligible without the pin (A3)', async () => {
    const failed = await (await start({ enrollmentFails: true })).get('clusters')
    expect((failed.body as List).data.visibility!.clusters.map(row => row.name)).toEqual(['ok-shared'])
    const unpinned = await (await start({ pinned: false })).get('clusters')
    expect((unpinned.body as List).data.visibility!.clusters.map(row => row.name)).toEqual(['edge-07'])
    const none = await (await start({ pinned: false, activated: null })).get('clusters')
    expect((none.body as List).data.visibility).toEqual({ status: 'available', clusters: [] })
  })

  it('never shows a cluster of another tenant or environment, even if a list view names it (A4)', async () => {
    const mutate = (snapshot: { clusters: JsonRecord[] }) => {
      const edge = snapshot.clusters.find(item => item.id === 'cluster-edge-07')!
      edge.ownership = { environmentId: 'community-preview', tenantId: 'other' }
      const shared = snapshot.clusters.find(item => item.id === 'cluster-ok-shared')!
      shared.ownership = { environmentId: 'elsewhere', tenantId: 'platform' }
    }
    const { status, body } = await (await start({ mutate })).get('clusters')
    // authorizedSnapshot drops both foreign records before the list view; the activated list cannot bring them back.
    expect(status).toBe(200)
    expect((body as List).data.visibility).toEqual({ status: 'available', clusters: [] })
    expect(JSON.stringify(body)).not.toContain('edge-07')
  })

  it('includes an unassigned session (empty items) and an assigned-to-all session (no rows) correctly (A2)', async () => {
    const unassigned = await (await start({ assigned: [] })).get('clusters')
    expect((unassigned.body as List).data.items).toEqual([])
    expect((unassigned.body as List).data.visibility!.clusters.map(row => row.name)).toEqual(['edge-07', 'ok-ai', 'ok-shared'])
    const all = await (await start({ assigned: ['cluster-ok-ai', 'cluster-edge-07', 'cluster-ok-shared', 'cluster-ok-mgmt'] })).get('clusters')
    expect((all.body as List).data.visibility).toEqual({ status: 'available', clusters: [] })
  })
})
