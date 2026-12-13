// @vitest-environment node

import { createServer } from 'node:http'
import { afterAll, beforeAll, expect, it } from 'vitest'
import { BffConsoleAdapter } from '../src/data/bffAdapter'
import type { ClusterDetailResponse, ClusterListResponse } from '../src/domain/presentationContract'
import { clusterPresentation } from '../src/observationPresentation'
import { FixtureObservedStateAdapter } from './adapters/fixtureObservedState.mjs'
import { createConsoleBffHandler, prototypeAuthorizer } from './app.mjs'

const clusterId = 'cluster-ok-shared'
const now = () => new Date('2026-08-21T18:00:00Z')
const fixture = new FixtureObservedStateAdapter(undefined, { now })
let reads = 0
const source = {
  async readSnapshot() {
    const snapshot = await fixture.readSnapshot()
    const cluster = snapshot.clusters.find((item: { id: string }) => item.id === clusterId)
    if (!cluster) throw new Error('The observed-state fixture is missing ok-shared.')
    // Model an observation whose revision advances whenever the BFF reads it.
    cluster.revision = `${cluster.revision}-read${++reads}`
    return snapshot
  },
}
const server = createServer(createConsoleBffHandler({
  source,
  authorizer: prototypeAuthorizer,
  now,
  correlationId: () => 'corr-race-slice',
}))
let baseUrl: string

beforeAll(async () => {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('Integration BFF did not expose a TCP address.')
  baseUrl = `http://127.0.0.1:${address.port}/api/console/v0`
})

afterAll(async () => {
  server.closeAllConnections()
  await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()))
})

it('keeps the ok-shared Overview row Current when the real BFF detail revision advances', async () => {
  let listRevision: string | undefined
  let detailRevision: string | undefined
  const adapter = new BffConsoleAdapter(baseUrl, async (input, init) => {
    const response = await fetch(input, init)
    if (input === `${baseUrl}/clusters`) {
      const body = await response.clone().json() as ClusterListResponse
      listRevision = body.data.items.find(item => item.id === clusterId)?.revision
    } else if (input === `${baseUrl}/clusters/${clusterId}`) {
      const body = await response.clone().json() as ClusterDetailResponse
      detailRevision = body.data.revision
    }
    return response
  })

  const snapshot = await adapter.getSnapshot()
  const row = snapshot.clusters.find(cluster => cluster.id === clusterId)
  if (!row) throw new Error('The Console snapshot is missing ok-shared.')

  expect(listRevision).toMatch(/-read\d+$/)
  expect(detailRevision).toMatch(/-read\d+$/)
  expect(detailRevision).not.toBe(listRevision)
  expect.soft(row.revision).toBe(detailRevision)
  expect.soft(clusterPresentation(row, snapshot).verdict).toBe('Current')
  expect(snapshot.warnings?.filter(warning => warning.includes('cluster detail'))).toEqual([])
})
