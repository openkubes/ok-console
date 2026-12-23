import { generateKeyPairSync } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { describe, expect, it, vi } from 'vitest'
import { createLiveWorkloadEvaluation, loadLiveWorkloadEvaluation } from './liveWorkload.mjs'

const end = '2026-12-23T14:00:00.000Z'
const now = () => Date.parse(end)
const pilot = { providerId: 'approved-oidc', subjectId: 'approved-user', deploymentEpoch: 'approved-epoch' }
const context = { subject: { providerId: pilot.providerId, subjectId: pilot.subjectId, method: 'OIDC' },
  deploymentEpoch: pilot.deploymentEpoch, sessionId: 'bound-session' }
const target = { cluster: 'ok-shared', namespace: 'okai-diagnostics-synthetic', workload: 'wp01-healthy' }
const healthy = 'The Deployment has the requested number of ready replicas.'
const report = (options = {}) => ({
  ...target, generated_at: end,
  effective_time_range: { start: '2026-12-23T13:00:00.000Z', end },
  evidence: [{
    id: 'wp04b-deployment-status', source: 'wp04b-live-synthetic', type: 'deployment-status', status: 'available',
    collected_at: end, uri: 'k8s://ok-shared/namespaces/okai-diagnostics-synthetic/workloads/wp01-healthy/deployment-status',
  }],
  summary: healthy, probable_causes: [], ...options,
})
const input = (scenarioId = 'wp01-healthy', signal = new AbortController().signal) => ({
  scenarioId, context, signal, deadline: performance.now() + 1_000, correlationId: 'corr-live',
})

describe('WP04b Console boundary', () => {
  it('is off without the explicit configuration and rejects an unqualified runtime', async () => {
    await expect(loadLiveWorkloadEvaluation({})).resolves.toBeNull()
    await expect(loadLiveWorkloadEvaluation({ OK_CONSOLE_WP04B_CONFIG_FILE: '/run/config.json' }))
      .rejects.toThrow('authenticated OK Shared Dev')
  })

  it('admits only the pinned existing OIDC subject and registered cases', async () => {
    const investigate = vi.fn(async () => report())
    const issueToken = vi.fn(async () => 'synthetic-technical-token')
    const evaluation = createLiveWorkloadEvaluation({ pilot, investigate, issueToken, now })
    const other = { ...context, subject: { ...context.subject, subjectId: 'other-oidc-user' } }
    expect(evaluation.list(other)).toEqual([])
    await expect(evaluation.evaluate({ ...input(), context: other })).resolves.toBeNull()
    await expect(evaluation.evaluate(input('other-workload'))).resolves.toBeNull()
    expect(issueToken).not.toHaveBeenCalled()
    const result = await evaluation.evaluate(input())
    expect(evaluation.list(context)).toHaveLength(5)
    expect(investigate.mock.calls[0]?.[0]).toMatchObject({
      payload: { ...target, time_range: 'PT1H' }, bearer: 'synthetic-technical-token',
    })
    expect(result).toMatchObject({ liveModel: true, report: {
      workloadOutcome: 'healthy', evidence: [{ origin: 'Live synthetic' }],
    } })
  })

  it('withholds stale and misbound results and late completions', async () => {
    const investigate = vi.fn(async () => report({ namespace: 'unrelated' }))
    const evaluation = createLiveWorkloadEvaluation({ pilot, investigate, issueToken: async () => 'token', now })
    await expect(evaluation.evaluate(input())).rejects.toThrow('unbound or stale')
    investigate.mockResolvedValueOnce(report({ effective_time_range: {
      start: '2026-12-23T12:50:00.000Z', end: '2026-12-23T13:50:00.000Z',
    } }))
    await expect(evaluation.evaluate(input())).rejects.toThrow('unbound or stale')
    const stop = new AbortController()
    investigate.mockImplementationOnce(async () => { stop.abort(); return report() })
    await expect(evaluation.evaluate(input('wp01-healthy', stop.signal))).rejects.toThrow()
  })

  it('preserves coverage-only historical abstention', async () => {
    const historical = report({
      effective_time_range: { start: '2024-12-23T14:00:00.000Z', end },
      summary: 'INSUFFICIENT_EVIDENCE: The authorized observations do not support a finding.',
      evidence: [{
        id: 'wp04b-coverage', source: 'wp04b-live-synthetic', type: 'coverage', status: 'available',
        collected_at: end, uri: 'k8s://ok-shared/namespaces/okai-diagnostics-synthetic/workloads/wp01-healthy/coverage',
      }],
    })
    const evaluation = createLiveWorkloadEvaluation({
      pilot, investigate: async () => historical, issueToken: async () => 'token', now,
    })
    expect(await evaluation.evaluate(input('wp01-healthy-history'))).toMatchObject({
      liveModel: false, report: { workloadOutcome: 'abstained', hypotheses: [] },
    })
  })
})

it('binds duplicate workload names to their authorized Kind cluster', async () => {
  const b = 'okai-wp06-b'
  const other = { ...context, subject: { ...context.subject, subjectId: 'unapproved' } }
  const investigate = vi.fn(async () => report())
  const evaluation = createLiveWorkloadEvaluation({ pilot, investigate, issueToken: async () => 'synthetic', isolatedKind: true, now })
  expect(evaluation.list(other)).toEqual([])
  expect(evaluation.list(context).filter(item => item.target.workload.name === 'wp01-healthy')
    .map(item => item.target.cluster)).toEqual(['okai-wp06-a', b, b])
  await expect(evaluation.evaluate(input('wp01-healthy'))).resolves.toBeNull()
  await expect(evaluation.evaluate(input('kind-b-workload'))).rejects.toThrow('unbound or stale')
  expect(investigate).toHaveBeenCalledWith(expect.objectContaining({
    payload: { cluster: b, namespace: target.namespace, workload: target.workload, time_range: 'PT1H' },
  }))
  const coverage = report({ cluster: b, summary: 'INSUFFICIENT_EVIDENCE: Stale source.',
    evidence: [{ id: 'wp04b-coverage', source: 'wp04b-live-synthetic', type: 'coverage', status: 'available',
      collected_at: end, uri: 'k8s://' + b + '/namespaces/' + target.namespace + '/workloads/wp01-healthy/coverage' }],
  })
  investigate.mockResolvedValueOnce(coverage)
  await expect(evaluation.evaluate(input('kind-b-workload'))).resolves.toMatchObject({
    liveModel: false, report: { workloadOutcome: 'abstained' },
  })
})

it('rejects live signals in a historical response even when its scope and timing match', async () => {
  const evaluation = createLiveWorkloadEvaluation({
    pilot, investigate: async () => report({ effective_time_range: { start: '2024-12-23T14:00:00.000Z', end } }),
    issueToken: async () => 'synthetic', now,
  })
  await expect(evaluation.evaluate(input('wp01-healthy-history'))).rejects.toThrow('outside its coverage')
})

it('allows the isolated Kind facade only from a loopback Console origin', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'okai-kind-gate-'))
  try {
    const privateKeyFile = join(directory, 'fixture-key.pem')
    const caFile = join(directory, 'fixture-ca.pem')
    const configPath = join(directory, 'config.json')
    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
    await writeFile(privateKeyFile, privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 })
    await writeFile(caFile, 'fixture CA read during composition only')
    await writeFile(configPath, JSON.stringify({
      ...pilot, privateKeyFile, caFile, facadeOrigin: 'https://127.0.0.1:58422',
    }))
    const env = {
      OK_CONSOLE_WP04B_CONFIG_FILE: configPath,
      OK_CONSOLE_WP06_KIND_EVALUATION: 'true',
      OK_CONSOLE_PROFILE: 'ok-kubernetes-dev',
      OK_CONSOLE_OBSERVED_STATE_MODE: 'openkubes',
      OK_CONSOLE_SESSION_STORE_MODE: 'postgres',
      OK_CONSOLE_OIDC_ENABLED: 'true',
      OK_CONSOLE_OIDC_PROVIDER_ID: pilot.providerId,
      OK_CONSOLE_SESSION_EPOCH: pilot.deploymentEpoch,
      OK_CONSOLE_ORIGIN: 'https://127.0.0.1:58421',
    }
    await expect(loadLiveWorkloadEvaluation(env)).resolves.toMatchObject({ live: true })
    await expect(loadLiveWorkloadEvaluation({ ...env, OK_CONSOLE_ORIGIN: 'https://shared.example.test' }))
      .rejects.toThrow('Invalid WP04b pilot identity or credential reference')
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})
