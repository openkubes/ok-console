// @vitest-environment node

import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { validateConsoleResponse } from '../src/domain/presentationContract'
import { authorizedSnapshot } from './authorizedSnapshot.mjs'
import { overviewProjection } from './presentation.mjs'
import platformOverview from '../contracts/presentation/v0alpha1/examples/platform-overview.json'

const raw = JSON.parse(readFileSync(new URL('./fixtures/observed-state.json', import.meta.url), 'utf8'))
const snapshot = authorizedSnapshot(raw, { environmentId: raw.environment.id, tenantIds: ['platform'] })

describe('overview projection', () => {
  const valid = (data: unknown) => validateConsoleResponse({
    apiVersion: 'console.openkubes.io/v0alpha1', kind: 'PlatformOverview', data, meta: platformOverview.meta,
  })

  it('omits metric categories no source observes', () => {
    const unconfigured = {
      ...snapshot, metricCoverage: [],
      clusters: snapshot.clusters.map((cluster: { capabilities: unknown[] }) => ({ ...cluster, capabilities: [] })),
    }
    const data = overviewProjection(unconfigured)
    for (const category of ['capabilities', 'workloadClaims', 'openFindings']) expect(data).not.toHaveProperty(category)
    expect(data.clusters.total).toBe(snapshot.clusters.length)
    expect(valid(data)).toEqual({ valid: true, errors: [] })
    // An older Producer declares nothing; capability records alone configure the capabilities category.
    const legacy = overviewProjection({ ...snapshot, metricCoverage: undefined })
    expect(legacy.capabilities).toEqual(snapshot.metrics.capabilities)
    expect(legacy).not.toHaveProperty('workloadClaims')
    expect(legacy).not.toHaveProperty('openFindings')
  })

  it('presents declared categories, including genuine null gaps', () => {
    const declared = {
      ...snapshot, metricCoverage: ['capabilities', 'workloadClaims', 'openFindings'],
      clusters: snapshot.clusters.map((cluster: { capabilities: unknown[] }) => ({ ...cluster, capabilities: [] })),
      metrics: { ...snapshot.metrics, openFindings: { total: null, critical: null } },
    }
    const data = overviewProjection(declared)
    expect(data.capabilities).toEqual(snapshot.metrics.capabilities)
    expect(data.workloadClaims).toEqual(snapshot.metrics.workloadClaims)
    expect(data.openFindings).toEqual({ total: null, critical: null })
    expect(valid(data)).toEqual({ valid: true, errors: [] })
  })

  it('omits the management plane when the visible snapshot contains none', () => {
    const workloadOnly = {
      ...snapshot,
      clusters: snapshot.clusters.filter((cluster: { role: string }) => cluster.role !== 'Management plane'),
    }
    const managementIds = snapshot.clusters
      .filter((cluster: { role: string }) => cluster.role === 'Management plane')
      .map((cluster: { id: string }) => cluster.id)
    expect(managementIds.length).toBeGreaterThan(0)

    const data = overviewProjection(workloadOnly)

    expect(data.managementPlane).toBeNull()
    for (const id of managementIds) expect(JSON.stringify(data)).not.toContain(id)
    expect(validateConsoleResponse({
      apiVersion: 'console.openkubes.io/v0alpha1',
      kind: 'PlatformOverview',
      data,
      meta: platformOverview.meta,
    })).toEqual({ valid: true, errors: [] })
  })

  it('omits the chart placeholder management entry but keeps a configured, unobserved management plane', () => {
    const management = raw.clusters.find((cluster: { role: string }) => cluster.role === 'Management plane')
    const unobserved = { ...management, readiness: 'Unknown', revision: 'not-observed-by-hosting-source' }
    const withPlaceholder = {
      ...raw,
      clusters: raw.clusters.map((cluster: { id: string }) => cluster.id === management.id ? { ...unobserved, name: 'unobserved-management' } : cluster),
    }
    const hidden = authorizedSnapshot(withPlaceholder, { environmentId: raw.environment.id, tenantIds: ['platform'] })
    expect(hidden.clusters.some((cluster: { id: string }) => cluster.id === management.id)).toBe(false)
    expect(hidden.evidence.some((item: { clusterId: string }) => item.clusterId === management.id)).toBe(false)
    expect(overviewProjection(hidden).managementPlane).toBeNull()

    const configured = { ...raw, clusters: raw.clusters.map((cluster: { id: string }) => cluster.id === management.id ? unobserved : cluster) }
    const kept = authorizedSnapshot(configured, { environmentId: raw.environment.id, tenantIds: ['platform'] })
    expect(overviewProjection(kept).managementPlane).toMatchObject({ name: management.name, readiness: 'Unknown' })
  })

  it('still projects the management plane when it is visible', () => {
    expect(overviewProjection(snapshot).managementPlane).toMatchObject({ role: 'Management plane' })
  })

  it('drops placements with a hidden target and preserves a valid projection', () => {
    const targetId = snapshot.placements[0].targetClusterId
    const hidden = snapshot.placements.filter((item: { targetClusterId: string }) => item.targetClusterId === targetId)
    const data = overviewProjection({
      ...snapshot,
      clusters: snapshot.clusters.filter((item: { id: string }) => item.id !== targetId),
    })
    expect(hidden.length).toBeGreaterThan(0)
    expect(data.recentPlacements).toHaveLength(snapshot.placements.length - hidden.length)
    for (const item of hidden) expect(data.recentPlacements.some((placement: { id: string }) => placement.id === item.id)).toBe(false)
    expect(validateConsoleResponse({
      apiVersion: 'console.openkubes.io/v0alpha1', kind: 'PlatformOverview', data, meta: platformOverview.meta,
    })).toEqual({ valid: true, errors: [] })
  })
})
