// @vitest-environment node

import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import Ajv2020 from 'ajv/dist/2020.js'
import addFormats from 'ajv-formats'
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

  const unconfiguredSnapshot = {
    ...snapshot, metricCoverage: [],
    clusters: snapshot.clusters.map((cluster: { capabilities: unknown[] }) => ({ ...cluster, capabilities: [] })),
  }

  it('keeps every v0alpha1 category and reports unconfigured ones as unknown, never as invented values', () => {
    const data = overviewProjection(unconfiguredSnapshot)
    expect(data.capabilities).toEqual({ total: null, ready: null, pending: null, failed: null, unknown: null })
    expect(data.workloadClaims).toEqual({ total: null, ready: null, pending: null, failed: null, unknown: null })
    expect(data.openFindings).toEqual({ total: null, critical: null })
    expect(data).not.toHaveProperty('configuredMetrics')
    expect(data.clusters.total).toBe(snapshot.clusters.length)
    expect(valid(data)).toEqual({ valid: true, errors: [] })
    // Only on request does the overview declare which categories a source observes.
    expect(overviewProjection(unconfiguredSnapshot, { metricCoverage: true }).configuredMetrics).toEqual([])
    // An older Producer declares nothing; capability records alone configure the capabilities category.
    const legacy = overviewProjection({ ...snapshot, metricCoverage: undefined }, { metricCoverage: true })
    expect(legacy.capabilities).toEqual(snapshot.metrics.capabilities)
    expect(legacy.workloadClaims.total).toBeNull()
    expect(legacy.configuredMetrics).toEqual(['capabilities'])
  })

  it('presents declared categories, including genuine null gaps', () => {
    const declared = {
      ...unconfiguredSnapshot, metricCoverage: ['capabilities', 'workloadClaims', 'openFindings'],
      metrics: { ...snapshot.metrics, openFindings: { total: null, critical: null } },
    }
    const data = overviewProjection(declared, { metricCoverage: true })
    expect(data.capabilities).toEqual(snapshot.metrics.capabilities)
    expect(data.workloadClaims).toEqual(snapshot.metrics.workloadClaims)
    expect(data.openFindings).toEqual({ total: null, critical: null })
    expect(data.configuredMetrics).toEqual(['capabilities', 'workloadClaims', 'openFindings'])
    expect(valid(data)).toEqual({ valid: true, errors: [] })
  })

  describe('compatibility with the RC.46 presentation schema', () => {
    const rc46 = readFileSync(new URL('./fixtures/compat/presentation-v0alpha1-rc46.schema.json', import.meta.url))
    const validateRc46 = addFormats(new Ajv2020({ allErrors: true, strictTypes: false })).compile(JSON.parse(rc46.toString()))
    const envelope = (data: unknown) => ({ apiVersion: 'console.openkubes.io/v0alpha1', kind: 'PlatformOverview', data, meta: platformOverview.meta })

    it('uses the exact RC.46 schema', () => {
      // sha256 pinned by contracts/presentation/v0alpha1/baseline.json at RC.46 (dev-breakglass-v0.1.0-rc.46).
      expect(createHash('sha256').update(rc46).digest('hex')).toBe('02f8f0ceb62ea7e6fe2695f8d70d24f3b9f972897b0c301e5b4f4dc8c1e11b5a')
    })

    it.each([
      ['unconfigured', unconfiguredSnapshot],
      ['legacy Producer', { ...snapshot, metricCoverage: undefined }],
      ['declared', { ...snapshot, metricCoverage: ['capabilities', 'workloadClaims', 'openFindings'] }],
    ])('accepts the default %s overview', (_name, input) => {
      expect(validateRc46(envelope(overviewProjection(input))), JSON.stringify(validateRc46.errors)).toBe(true)
    })

    it('adds configuredMetrics only for clients that request it', () => {
      const requested = envelope(overviewProjection(unconfiguredSnapshot, { metricCoverage: true }))
      expect(validateRc46(requested)).toBe(false)
      expect(validateRc46.errors?.some(error => error.params && 'additionalProperty' in error.params && error.params.additionalProperty === 'configuredMetrics')).toBe(true)
    })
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
