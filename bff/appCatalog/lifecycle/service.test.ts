// @vitest-environment node
// App Catalog M2 orchestration against the simulated cluster, Helm and native access of testkit.ts (fake Helm and fake
// API server; the real lab runs are the G3 qualification).
import { describe, expect, it } from 'vitest'
import { DEFAULT_PROTECTED_NAMESPACES } from '../../accessAssignments/protectedNamespaces.mjs'
import { createPlans } from './plans.mjs'
import { createLifecycleService, LifecycleError } from './service.mjs'
import { createMemoryLifecycleStore } from './store.mjs'
import { APP_YAML, CLUSTER_ID, contextOf, fakeCluster, fakeGit, fakeHelm, fakeKubeClient, fakeNative, podinfoFiles } from './testkit'

const C1 = '1'.repeat(40)
const C2 = '2'.repeat(40)
const C3 = '3'.repeat(40)

// v3: v2's object set with an image that cannot be pulled (S11).
const BROKEN = { 'apps/podinfo/values.yaml': `image: registry.invalid/podinfo@sha256:${'c'.repeat(64)}\n` }
function setup({ commits = { [C1]: podinfoFiles('v1'), [C2]: podinfoFiles('v2'), [C3]: podinfoFiles('v2', BROKEN) } as Record<string, Record<string, string>>,
  tags = { v1: C1, v2: C2, v3: C3 } as Record<string, string>, clock = { now: Date.now() } } = {}) {
  const cluster = fakeCluster()
  const helm = fakeHelm(cluster)
  const native = fakeNative({ mappings: { editor: 'ok-dev-editor', editor2: 'ok-dev-editor2', viewer: 'ok-dev-viewer', both: 'ambiguous' } })
  const git = fakeGit(commits, tags)
  const store = createMemoryLifecycleStore()
  const plans = createPlans({ now: () => clock.now })
  const logged: Record<string, unknown>[] = []
  const service = createLifecycleService({ store, sources: git.sources, connector: git.connector, native, helm, tenantId: 'tenant',
    protectedNamespaces: DEFAULT_PROTECTED_NAMESPACES, plans, kubeClient: fakeKubeClient(cluster), now: () => Date.now(), log: (entry: Record<string, unknown>) => logged.push(entry) })
  const ctx = (id: string) => contextOf(id)
  const preflight = (as: string, input: Record<string, unknown>) => service.preflight({ incoming: {}, context: ctx(as), clusterId: CLUSTER_ID,
    namespace: 'team-a', sourceId: git.source.id, app: 'podinfo', ref: 'v1', environment: 'dev', action: 'install', correlationId: 'c', ...input })
  const confirm = (as: string, planId: string, typedName?: string) => service.confirm({ incoming: {}, context: ctx(as), planId, typedName, correlationId: 'c' })
  const recheck = (as: string, deploymentId: string) => service.recheck({ incoming: {}, context: ctx(as), deploymentId, correlationId: 'c' })
  const installed = async (environment = 'dev') => {
    const plan = await preflight('editor', { environment })
    return confirm('editor', plan.planId)
  }
  const types = (deploymentId: string) => store.events.filter(e => e.deployment_id === deploymentId).map(e => e.event_type)
  return { cluster, helm, native, git, store, plans, service, preflight, confirm, recheck, installed, types, clock, logged }
}
const code = async (promise: Promise<unknown>) => { try { await promise; return 'resolved' } catch (error) { return (error as LifecycleError).code } }
const allAnchorsGone = (native: ReturnType<typeof fakeNative>) => native.anchors.size === 0

describe('preflight', () => {
  it('S1: binds commit, tree, values and digests; safe preview; no app writes; anchors created and deleted', async () => {
    const { preflight, cluster, native, store } = setup()
    const dev = await preflight('editor', { environment: 'dev' })
    const prod = await preflight('editor', { environment: 'prod' })
    expect(dev.commit).toBe(C1)
    expect(dev.tree).toMatch(/^[0-9a-f]{40}$/)
    expect(dev.values.map((v: { path: string }) => v.path)).toEqual(['apps/podinfo/values.yaml', 'apps/podinfo/values-dev.yaml'])
    expect(dev.objectSetDigest).not.toBe(prod.objectSetDigest)
    expect(dev.preview.map((o: { change: string, identity: { kind: string } }) => `${o.change} ${o.identity.kind}`).sort())
      .toEqual(['create ConfigMap', 'create Deployment', 'create Service'])
    expect(JSON.stringify(dev.preview)).toContain('literal')
    expect(cluster.objects.size).toBe(0)
    expect(cluster.helmCalls).toEqual([])
    expect(allAnchorsGone(native)).toBe(true)
    expect(store.events.filter(e => e.event_type === 'anchor_absent')).toHaveLength(2)
    expect(store.events.filter(e => e.event_type === 'preflight_completed').every(e => e.actual_seconds === 600 && e.requested_seconds === 600)).toBe(true)
  })
  it('S5: refuses without a personal mapping and records the refusal; ambiguous mappings are refused', async () => {
    const { preflight, store, native } = setup()
    expect(await code(preflight('admin', {}))).toBe('CATALOG_NO_PERSONAL_MAPPING')
    expect(await code(preflight('both', {}))).toBe('CATALOG_MAPPING_AMBIGUOUS')
    expect(store.events.filter(e => e.event_type === 'preflight_rejected').map(e => e.error_code)).toEqual(['CATALOG_NO_PERSONAL_MAPPING', 'CATALOG_MAPPING_AMBIGUOUS'])
    expect(native.log).toEqual([])
  })
  it('S3/S4: Kubernetes refusals stop the preflight; anchors are still cleaned', async () => {
    const { preflight, cluster, native } = setup()
    cluster.forbidden.add('team-a')
    expect(await code(preflight('viewer', {}))).toBe('CATALOG_KUBERNETES_REFUSED')
    expect(allAnchorsGone(native)).toBe(true)
    expect(native.log.filter(line => line.startsWith('delete'))).toHaveLength(1)
  })
  it('S6: refuses contract violations before any app write, with the reason', async () => {
    const secret = { 'apps/podinfo/chart/templates/secret.yaml': 'apiVersion: v1\nkind: Secret\nmetadata:\n  name: s\n' }
    const lookup = { 'apps/podinfo/chart/templates/x.yaml': '{{ $x := lookup "v1" "Secret" "" "" }}\napiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: x\n' }
    const sa = { 'apps/podinfo/chart/templates/sa.yaml': 'apiVersion: v1\nkind: ServiceAccount\nmetadata:\n  name: sa\n' }
    const { preflight, store, cluster } = setup({ commits: { [C1]: podinfoFiles('v1', secret), [C2]: podinfoFiles('v1', lookup), [C3]: podinfoFiles('v1', sa) }, tags: { v1: C1, v2: C2, v3: C3 } })
    for (const ref of ['v1', 'v2', 'v3']) {
      const error = await preflight('editor', { ref }).catch(caught => caught)
      expect(error.code).toBe('CATALOG_CONTRACT_REFUSED')
      expect(error.details.join(' ')).toMatch(/Secret objects|lookup|not writable for Editors/)
    }
    expect(cluster.objects.size).toBe(0)
    expect(store.events.filter(e => e.event_type === 'preflight_rejected')).toHaveLength(3)
  })
  it('S6/S23: input refusals reach the HTTP boundary as mapped errors with their code', async () => {
    const { preflight, cluster } = setup()
    const input = await preflight('editor', { environment: 'nope' }).catch(caught => caught)
    expect(input).toBeInstanceOf(LifecycleError)
    expect([input.status, input.code]).toEqual([422, 'CATALOG_INPUT_ENVIRONMENT_UNKNOWN'])
    const ref = await preflight('editor', { ref: 'not-listed' }).catch(caught => caught)
    expect(ref).toBeInstanceOf(LifecycleError)
    expect(ref.code).toMatch(/^SOURCE_REF_/)
    expect(cluster.objects.size).toBe(0)
  })
  it('refuses Kubernetes outside 1.34–1.37 (D9)', async () => {
    const { preflight, cluster } = setup()
    cluster.version = 'v1.33.4'
    expect(await code(preflight('editor', {}))).toBe('CATALOG_KUBERNETES_UNSUPPORTED')
  })
})

describe('install, upgrade and uninstall', () => {
  it('S2: install to revision 1 with recorded UIDs and field managers; the plan is single-use (S10 replay)', async () => {
    const { preflight, confirm, store, cluster, native, types } = setup()
    const plan = await preflight('editor', {})
    const result = await confirm('editor', plan.planId)
    expect(result).toMatchObject({ state: 'Deployed', outcome: 'succeeded', revision: 1 })
    const record = (await store.get(result.deploymentId))!
    expect(record).toMatchObject({ revision: 1, commit: C1, objectSetDigest: plan.objectSetDigest, confirmedChartDigest: plan.confirmedChartDigest })
    expect(record.objects.map((o: { uid: string, fieldManager: string }) => [Boolean(o.uid), o.fieldManager])).toEqual([[true, 'helm'], [true, 'helm'], [true, 'helm']])
    expect(cluster.helmCalls).toHaveLength(1)
    expect(types(result.deploymentId)).toEqual(['operation_started', 'anchor_created', 'token_issued', 'anchor_deleted', 'anchor_absent', 'operation_outcome'])
    expect(allAnchorsGone(native)).toBe(true)
    expect(await code(confirm('editor', plan.planId))).toBe('CATALOG_PLAN_STALE')
  })
  it('S8/S9: upgrade to v2/prod keeps retained UIDs, records the new ConfigMap; the plan pins the commit even if the tag moves', async () => {
    const s = setup()
    const first = await s.installed()
    const before = (await s.store.get(first.deploymentId))!
    const plan = await s.preflight('editor', { action: 'upgrade', deploymentId: first.deploymentId, ref: 'v2', environment: 'prod' })
    expect(plan.preview.find((o: { identity: { name: string } }) => o.identity.name === 'podinfo-extra').change).toBe('create')
    expect(plan.preview.find((o: { identity: { kind: string } }) => o.identity.kind === 'Deployment').fields.map((f: { path: string }) => f.path))
      .toEqual(['spec.replicas', 'spec.template.spec.containers[0].image'])
    s.git.tags.v2 = C1 // the tag moves after the preview
    expect(await code(s.confirm('editor', plan.planId, 'wrong'))).toBe('VALIDATION_FAILED')
    const plan2 = await s.preflight('editor', { action: 'upgrade', deploymentId: first.deploymentId, ref: 'v2', environment: 'prod' }).catch(() => null)
    expect(plan2?.commit).toBe(C1)
    s.git.tags.v2 = C2
    const plan3 = await s.preflight('editor', { action: 'upgrade', deploymentId: first.deploymentId, ref: 'v2', environment: 'prod' })
    s.git.tags.v2 = C1
    const result = await s.confirm('editor', plan3.planId, 'podinfo')
    expect(result).toMatchObject({ state: 'Deployed', outcome: 'succeeded', revision: 2 })
    const after = (await s.store.get(first.deploymentId))!
    expect(after.commit).toBe(C2)
    for (const old of before.objects) expect(after.objects.find((o: { key: string }) => o.key === old.key).uid).toBe(old.uid)
    expect(after.objects).toHaveLength(4)
  })
  it('S21: uninstall with the typed name; objects verified absent; history kept', async () => {
    const s = setup()
    const first = await s.installed()
    const plan = await s.preflight('editor', { action: 'uninstall', deploymentId: first.deploymentId })
    expect(plan.preview.every((o: { change: string }) => o.change === 'delete')).toBe(true)
    const result = await s.confirm('editor', plan.planId, 'podinfo')
    expect(result).toMatchObject({ state: 'Uninstalled', outcome: 'succeeded' })
    expect(s.cluster.objects.size).toBe(0)
    expect(s.types(first.deploymentId).filter(t => t === 'operation_outcome')).toHaveLength(2)
    // A new install of the same identity creates a new record.
    const again = await s.installed()
    expect(again.deploymentId).not.toBe(first.deploymentId)
  })
  it('S22: uninstall blocked for one object → NeedsAttention with the remaining object', async () => {
    const s = setup()
    const first = await s.installed()
    const plan = await s.preflight('editor', { action: 'uninstall', deploymentId: first.deploymentId })
    s.cluster.failNext = 'uninstall-blocked'
    const result = await s.confirm('editor', plan.planId, 'podinfo')
    expect(result.state).toBe('NeedsAttention')
    expect(result.remaining).toHaveLength(1)
  })
})

describe('failures (simulated)', () => {
  const deployedAt2 = async () => {
    const s = setup()
    const first = await s.installed()
    const up = await s.preflight('editor', { action: 'upgrade', deploymentId: first.deploymentId, ref: 'v2', environment: 'prod' })
    await s.confirm('editor', up.planId, 'podinfo')
    return { s, id: first.deploymentId }
  }
  it('S11: failed upgrade from revision 2 → failed 3, rollback 4 deployed with revision 2 content → failed_restored at 4', async () => {
    const { s, id } = await deployedAt2()
    const before = (await s.store.get(id))!
    const plan = await s.preflight('editor', { action: 'upgrade', deploymentId: id, ref: 'v3', environment: 'prod' })
    s.cluster.failNext = 'rollback-ok'
    const result = await s.confirm('editor', plan.planId, 'podinfo')
    expect(result).toMatchObject({ state: 'Deployed', outcome: 'failed_restored', revision: 4 })
    expect(s.cluster.releases.get('team-a/podinfo')!.map(r => `${r.revision} ${r.status}`)).toEqual(['1 superseded', '2 superseded', '3 failed', '4 deployed'])
    const after = (await s.store.get(id))!
    expect(after).toMatchObject({ revision: 4, objectSetDigest: before.objectSetDigest, commit: before.commit })
    expect(s.cluster.find('Deployment', 'team-a', 'podinfo')!.spec.template.spec.containers[0].image).toContain('b'.repeat(64))
  })
  it('S11 (strict): a rollback that had to recreate a deleted object (new UID) is not assumed restored', async () => {
    const { s, id } = await deployedAt2()
    const plan = await s.preflight('editor', { action: 'upgrade', deploymentId: id, ref: 'v1', environment: 'dev' })
    s.cluster.failNext = 'rollback-ok'
    expect(await s.confirm('editor', plan.planId, 'podinfo')).toMatchObject({ state: 'NeedsAttention', outcome: 'needs_attention' })
  })
  it('S12: rollback failure → NeedsAttention with observed state', async () => {
    const { s, id } = await deployedAt2()
    const plan = await s.preflight('editor', { action: 'upgrade', deploymentId: id, ref: 'v1', environment: 'dev' })
    s.cluster.failNext = 'rollback-fails'
    expect((await s.confirm('editor', plan.planId, 'podinfo')).state).toBe('NeedsAttention')
    expect(s.store.events.at(-1)).toMatchObject({ event_type: 'operation_outcome', outcome: 'needs_attention' })
  })
  it('S13: hard-deadline kill → NeedsAttention; anchors cleaned', async () => {
    const { s, id } = await deployedAt2()
    const plan = await s.preflight('editor', { action: 'upgrade', deploymentId: id, ref: 'v1', environment: 'dev' })
    s.cluster.failNext = 'kill'
    expect(await s.confirm('editor', plan.planId, 'podinfo')).toMatchObject({ state: 'NeedsAttention', code: 'HELM_DEADLINE' })
    expect(allAnchorsGone(s.native)).toBe(true)
  })
  it('S10: expiry, release changed, assignment revoked → aborted or refused before claim; no Helm; record unchanged', async () => {
    const clock = { now: Date.now() }
    const s = setup({ clock })
    const first = await s.installed()
    const helmCalls = s.cluster.helmCalls.length
    const expired = await s.preflight('editor', { action: 'upgrade', deploymentId: first.deploymentId, ref: 'v2' })
    clock.now += 11 * 60_000
    expect(await code(s.confirm('editor', expired.planId, 'podinfo'))).toBe('CATALOG_PLAN_STALE')
    clock.now -= 11 * 60_000
    const changed = await s.preflight('editor', { action: 'upgrade', deploymentId: first.deploymentId, ref: 'v2' })
    s.cluster.find('ConfigMap', 'team-a', 'podinfo-config')!.metadata.uid = 'replaced'
    expect(await code(s.confirm('editor', changed.planId, 'podinfo'))).toBe('CATALOG_PLAN_STALE')
    expect(s.store.events.at(-1)).toMatchObject({ event_type: 'operation_outcome', outcome: 'aborted' })
    expect((await s.store.get(first.deploymentId))!.state).toBe('Deployed')
    const s2 = setup()
    const other = await s2.installed()
    const plan = await s2.preflight('editor', { action: 'upgrade', deploymentId: other.deploymentId, ref: 'v2' })
    delete (s2.native as unknown as { resolve: unknown }).resolve
    ;(s2.native as unknown as { resolve: () => Promise<unknown> }).resolve = async () => ({ refused: 'no-mapping' })
    expect(await code(s2.confirm('editor', plan.planId, 'podinfo'))).toBe('CATALOG_PLAN_STALE')
    expect((await s2.store.get(other.deploymentId))!.state).toBe('Deployed')
    expect(s.cluster.helmCalls.length).toBe(helmCalls)
  })
  it('S14: concurrent upgrades: one proceeds, the other is 409 CATALOG_OPERATION_IN_PROGRESS', async () => {
    const s = setup()
    const first = await s.installed()
    const a = await s.preflight('editor', { action: 'upgrade', deploymentId: first.deploymentId, ref: 'v2' })
    const b = await s.preflight('editor2', { action: 'upgrade', deploymentId: first.deploymentId, ref: 'v2' })
    const results = await Promise.allSettled([s.confirm('editor', a.planId, 'podinfo'), s.confirm('editor2', b.planId, 'podinfo')])
    const codes = results.map(r => (r.status === 'fulfilled' ? r.value.outcome : (r.reason as LifecycleError).code)).sort()
    expect(codes).toEqual(['CATALOG_OPERATION_IN_PROGRESS', 'succeeded'])
  })
  it('S14: concurrent installs: one proceeds', async () => {
    const s = setup()
    const a = await s.preflight('editor', {})
    const b = await s.preflight('editor2', {})
    const results = await Promise.allSettled([s.confirm('editor', a.planId), s.confirm('editor2', b.planId)])
    const codes = results.map(r => (r.status === 'fulfilled' ? r.value.outcome : (r.reason as LifecycleError).code)).sort()
    expect(codes[1]).toBe('succeeded')
    expect(['CATALOG_OPERATION_IN_PROGRESS', 'CATALOG_RELEASE_EXISTS', 'CATALOG_PLAN_STALE']).toContain(codes[0])
  })
})

describe('ownership and drift', () => {
  it('S15: install over a CLI release → 409 CATALOG_RELEASE_EXISTS; untouched', async () => {
    const s = setup()
    s.cluster.cliRelease('podinfo', 'team-a', 'apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: cli\ndata:\n  a: "1"\n')
    expect(await code(s.preflight('editor', {}))).toBe('CATALOG_RELEASE_EXISTS')
    expect(s.cluster.releases.get('team-a/podinfo')).toHaveLength(1)
  })
  it('S16: CLI upgrade, object recreated with a new UID, release recreated → FOREIGN', async () => {
    for (const change of ['cli-upgrade', 'new-uid', 'recreated']) {
      const s = setup()
      const first = await s.installed()
      if (change === 'cli-upgrade') s.cluster.cliRelease('podinfo', 'team-a', s.cluster.releases.get('team-a/podinfo')![0].manifest)
      if (change === 'new-uid') s.cluster.find('Service', 'team-a', 'podinfo')!.metadata.uid = 'new'
      if (change === 'recreated') {
        // helm uninstall + helm install outside the Console: objects are deleted and created again (new UIDs).
        const manifest = s.cluster.releases.get('team-a/podinfo')![0].manifest
        s.cluster.releases.delete('team-a/podinfo')
        s.cluster.objects.clear()
        s.cluster.cliRelease('podinfo', 'team-a', manifest)
      }
      expect(await code(s.preflight('editor', { action: 'upgrade', deploymentId: first.deploymentId, ref: 'v2' })), change).toBe('CATALOG_RELEASE_FOREIGN')
      expect(await code(s.preflight('editor', { action: 'uninstall', deploymentId: first.deploymentId })), change).toBe('CATALOG_RELEASE_FOREIGN')
    }
  })
  it('S17: same-UID field drift and conflicts → DRIFTED for upgrade and uninstall', async () => {
    for (const change of ['patch', 'conflict']) {
      const s = setup()
      const first = await s.installed()
      const cm = s.cluster.find('ConfigMap', 'team-a', 'podinfo-config')!
      if (change === 'patch') cm.data.port = '1234'
      else cm.metadata.annotations['test/conflict'] = 'yes'
      expect(await code(s.preflight('editor', { action: 'upgrade', deploymentId: first.deploymentId, ref: 'v2' })), change).toBe('CATALOG_RELEASE_DRIFTED')
      expect(await code(s.preflight('editor', { action: 'uninstall', deploymentId: first.deploymentId })), change).toBe('CATALOG_RELEASE_DRIFTED')
    }
  })
  it('S17: a field the release does not set (another writer\'s annotation) is not drift', async () => {
    const s = setup()
    const first = await s.installed()
    s.cluster.find('ConfigMap', 'team-a', 'podinfo-config')!.metadata.annotations['example.com/note'] = 'kept'
    expect((await s.preflight('editor', { action: 'uninstall', deploymentId: first.deploymentId })).planId).toMatch(/^[0-9a-f]{32}$/)
  })
  it('S18: an object v2 introduces already exists → refused at preflight and at confirmation', async () => {
    const s = setup()
    const first = await s.installed()
    const plan = await s.preflight('editor', { action: 'upgrade', deploymentId: first.deploymentId, ref: 'v2' })
    s.cluster.put({ apiVersion: 'v1', kind: 'ConfigMap', metadata: { name: 'podinfo-extra' }, data: {} }, 'team-a')
    expect(await code(s.confirm('editor', plan.planId, 'podinfo'))).toBe('CATALOG_PLAN_STALE')
    expect(await code(s.preflight('editor', { action: 'upgrade', deploymentId: first.deploymentId, ref: 'v2' }))).toBe('CATALOG_RELEASE_FOREIGN')
  })
})

describe('token jti journal (M2 §6 step 5)', () => {
  const UUID = /^[0-9a-f-]{36}$/
  it('journals the verified jti after the anchor and before the credential is used; the outcome carries the same jti; no raw token is stored', async () => {
    const s = setup()
    const plan = await s.preflight('editor', {})
    const result = await s.confirm('editor', plan.planId)
    const events = s.store.events.filter(e => e.operation_id === result.operationId)
    const types = events.map(e => e.event_type)
    expect(types.indexOf('anchor_created')).toBeGreaterThanOrEqual(0)
    expect(types.indexOf('token_issued')).toBeGreaterThan(types.indexOf('anchor_created'))
    expect(types.indexOf('token_issued')).toBeLessThan(types.indexOf('operation_outcome'))
    const issued = events.find(e => e.event_type === 'token_issued')!
    expect(issued.token_jti).toMatch(UUID)
    expect(issued.anchor_uid).toBeTruthy()
    expect([issued.requested_seconds, issued.actual_seconds]).toEqual([600, 600])
    expect(events.find(e => e.event_type === 'operation_outcome')!.token_jti).toBe(issued.token_jti)
    expect(JSON.stringify(s.store.events)).not.toMatch(/token-ok-dev/)
  })
  it('an interrupted operation (outcome write fails after Helm) still correlates: its jti was journaled before use', async () => {
    const s = setup()
    const first = await s.installed()
    const plan = await s.preflight('editor', { action: 'upgrade', deploymentId: first.deploymentId, ref: 'v2', environment: 'prod' })
    const helmBefore = s.cluster.helmCalls.length
    s.store.finish = async () => { throw new Error('database unavailable') }
    expect(await code(s.confirm('editor', plan.planId, 'podinfo'))).toBe('CATALOG_OUTCOME_UNRECORDED')
    expect(s.cluster.helmCalls.length).toBeGreaterThan(helmBefore)
    const started = s.store.events.filter(e => e.event_type === 'operation_started').at(-1)!
    const ofOp = s.store.events.filter(e => e.operation_id === started.operation_id)
    expect(ofOp.some(e => e.event_type === 'operation_outcome')).toBe(false)
    expect(ofOp.find(e => e.event_type === 'token_issued')?.token_jti).toMatch(UUID)
  })
  it('fails closed when the jti cannot be journaled: no credential use, no Helm, anchor deleted by UID, record unchanged', async () => {
    const s = setup()
    const plan = await s.preflight('editor', {})
    const event = s.store.event
    s.store.event = async (e: Record<string, unknown>) => { if (e.type === 'token_issued') throw new Error('database unavailable'); return event(e) }
    const helmBefore = s.cluster.helmCalls.length
    expect(await code(s.confirm('editor', plan.planId))).toBe('CATALOG_AUDIT_UNAVAILABLE')
    expect(s.cluster.helmCalls.length).toBe(helmBefore)
    expect(s.cluster.objects.size).toBe(0)
    expect(allAnchorsGone(s.native)).toBe(true)
    expect(await code(s.preflight('editor', {}))).toBe('CATALOG_AUDIT_UNAVAILABLE')
    expect(s.cluster.helmCalls.length).toBe(helmBefore)
    expect(allAnchorsGone(s.native)).toBe(true)
  })
})

describe('preflight audit (M2 §8.4, §17 S-8)', () => {
  type S = ReturnType<typeof setup>
  const preflightTypes = (s: S, op: string) => s.store.events.filter(e => e.operation_id === op && e.event_type.startsWith('preflight_')).map(e => e.event_type)
  const operationsOf = (s: S, types: string[]) => [...new Set(s.store.events.filter(e => types.includes(e.event_type)).map(e => e.operation_id))]
  const failing = (s: S, type: string) => {
    const event = s.store.event
    s.store.event = async (e: Record<string, unknown>) => { if (e.type === type) throw new Error('database unavailable'); return event(e) }
  }

  it('every attributable preflight has a durable start before any step and exactly one outcome, early refusals included', async () => {
    const s = setup()
    const first = await s.installed()
    const early = [
      [() => s.preflight('admin', {}), 'CATALOG_NO_PERSONAL_MAPPING'],
      [() => s.preflight('both', {}), 'CATALOG_MAPPING_AMBIGUOUS'],
      [() => s.preflight('editor', { environment: 'nope' }), 'CATALOG_INPUT_ENVIRONMENT_UNKNOWN'],
      [() => s.preflight('editor', { ref: 'not-listed' }), 'SOURCE_REF_NOT_FOUND'],
    ] as const
    for (const [run, expected] of early) expect(await code(run())).toBe(expected)
    s.store.records.get(first.deploymentId)!.state = 'NeedsAttention'
    expect(await code(s.preflight('editor', { action: 'upgrade', deploymentId: first.deploymentId, ref: 'v2' }))).toBe('CATALOG_RECHECK_REQUIRED')
    s.store.records.get(first.deploymentId)!.state = 'Deployed'
    expect(await code(s.preflight('editor', {}))).toBe('CATALOG_RELEASE_EXISTS')
    await s.preflight('editor', { action: 'upgrade', deploymentId: first.deploymentId, ref: 'v2' })
    const started = operationsOf(s, ['preflight_started'])
    expect(operationsOf(s, ['preflight_started', 'preflight_rejected', 'preflight_completed']).sort()).toEqual([...started].sort())
    for (const op of started) {
      const types = preflightTypes(s, op)
      expect(types[0]).toBe('preflight_started')
      expect(types).toHaveLength(2)
      expect(['preflight_completed', 'preflight_rejected']).toContain(types[1])
    }
    // Early refusals: no anchor created, no credential. Without a mapping the start names no anchor; with one, the named
    // anchor is recorded absent (never created) and the reconciler has nothing to do.
    const rejected = s.store.events.filter(e => e.event_type === 'preflight_rejected')
    const earlyOps = rejected.filter(e => e.error_code !== 'CATALOG_RELEASE_EXISTS').map(e => e.operation_id)
    expect(rejected.map(e => e.error_code)).toEqual(['CATALOG_NO_PERSONAL_MAPPING', 'CATALOG_MAPPING_AMBIGUOUS', 'CATALOG_INPUT_ENVIRONMENT_UNKNOWN',
      'SOURCE_REF_NOT_FOUND', 'CATALOG_RECHECK_REQUIRED', 'CATALOG_RELEASE_EXISTS'])
    const shape = (op: string) => s.store.events.filter(e => e.operation_id === op).map(e => e.event_type)
    for (const op of earlyOps.slice(0, 2)) expect(shape(op)).toEqual(['preflight_started', 'preflight_rejected'])
    for (const op of earlyOps.slice(2)) expect(shape(op)).toEqual(['preflight_started', 'anchor_absent', 'preflight_rejected'])
    expect(s.store.events.filter(e => earlyOps.includes(e.operation_id) && e.event_type === 'anchor_absent').every(e => e.error_code === 'anchor-not-created' && !e.anchor_uid)).toBe(true)
    const mintsBefore = s.native.log.length
    expect(await s.store.openAnchors()).toEqual([])
    await s.service.reconcileAnchors()
    expect(s.store.events.some(e => e.event_type === 'cleanup_required')).toBe(false)
    expect(s.native.log.length).toBe(mintsBefore)
    // Attribution: the mapping refusal has no ServiceAccount; the others name it and the anchor before the anchor exists.
    const startOf = (op: string) => s.store.events.find(e => e.operation_id === op && e.event_type === 'preflight_started')!
    expect(startOf(earlyOps[0])).toMatchObject({ service_account: null, anchor_name: null, actor_id: expect.stringContaining('admin') })
    expect(startOf(earlyOps[2])).toMatchObject({ service_account: 'ok-dev-editor', anchor_name: expect.stringMatching(/^ok-dev-editor-cred-/) })
    expect(startOf(earlyOps[4])).toMatchObject({ deployment_id: first.deploymentId, release_name: 'podinfo', action: 'upgrade' })
  })

  it('audit events are sanitized: requested names bounded and printable, mapped codes only, no raw errors or tokens', async () => {
    const s = setup()
    expect(await code(s.preflight('editor', { ref: `v9\u0000\n${'x'.repeat(400)}`, environment: 'dev\u001b[31m' }))).toBe('SOURCE_REF_NOT_FOUND')
    const start = s.store.events.find(e => e.event_type === 'preflight_started')!
    const inputs = start.inputs as Record<string, string>
    expect(inputs.ref).toMatch(/^v9x+$/)
    expect(inputs.ref.length).toBeLessThanOrEqual(253)
    expect(inputs.environment).toBe('dev[31m')
    expect(Object.keys(inputs).sort()).toEqual(['app', 'environment', 'ref', 'sourceId'])
    expect(JSON.stringify(s.store.events)).not.toMatch(/No tag or branch|token-ok-dev|\\u0000/)
  })

  it('fails closed when the start cannot be recorded: no Git read, no anchor, no credential, no event', async () => {
    const s = setup()
    let gitReads = 0
    const resolve = s.git.connector.resolve
    s.git.connector.resolve = async (...args: Parameters<typeof resolve>) => { gitReads += 1; return resolve(...args) }
    failing(s, 'preflight_started')
    expect(await code(s.preflight('editor', {}))).toBe('CATALOG_AUDIT_UNAVAILABLE')
    expect(await code(s.preflight('admin', {}))).toBe('CATALOG_AUDIT_UNAVAILABLE')
    expect(gitReads).toBe(0)
    expect(s.native.log).toEqual([])
    expect(s.store.events).toHaveLength(0)
    expect(s.service.running.size).toBe(0)
    expect(s.logged).toContainEqual(expect.objectContaining({ event: 'CATALOG_AUDIT_WRITE_FAILED', type: 'preflight_started' }))
  })

  it('an unrecordable rejection is not reported as a refusal; the failure is logged without detail', async () => {
    const s = setup()
    failing(s, 'preflight_rejected')
    expect(await code(s.preflight('admin', {}))).toBe('CATALOG_AUDIT_UNAVAILABLE')
    expect(await code(s.preflight('editor', { environment: 'nope' }))).toBe('CATALOG_AUDIT_UNAVAILABLE')
    expect(s.logged.filter(e => e.event === 'CATALOG_AUDIT_WRITE_FAILED').map(e => e.code)).toEqual(['CATALOG_NO_PERSONAL_MAPPING', 'CATALOG_INPUT_ENVIRONMENT_UNKNOWN'])
    expect(JSON.stringify(s.logged)).not.toMatch(/database|token-|environment "nope"/)
    expect(allAnchorsGone(s.native)).toBe(true)
  })

  it('an unrecordable completion yields no usable plan; anchors are deleted and the rejection is recorded', async () => {
    const s = setup()
    const ids: string[] = []
    const put = s.plans.put
    s.plans.put = (plan: Parameters<typeof put>[0]) => { const stored = put(plan); ids.push(stored.id); return stored }
    failing(s, 'preflight_completed')
    expect(await code(s.preflight('editor', {}))).toBe('CATALOG_AUDIT_UNAVAILABLE')
    expect(ids).toHaveLength(1)
    expect(s.plans.take(ids[0])).toBeNull()
    expect(allAnchorsGone(s.native)).toBe(true)
    expect(s.store.events.filter(e => e.event_type === 'preflight_rejected').map(e => e.error_code)).toEqual(['CATALOG_AUDIT_UNAVAILABLE'])
    expect(s.cluster.helmCalls).toEqual([])
    expect(s.logged).toEqual([{ event: 'CATALOG_AUDIT_WRITE_FAILED', operationId: s.store.events[0].operation_id, type: 'preflight_completed' }])
  })

  // An unclear commit: the database wrote the event, but the Console saw a failure (for example a connection lost after
  // COMMIT). The Console cannot tell, so it answers 503 as for a failed write. v1.2.6 G3: after recovery every recorded
  // start has exactly one durable outcome, and no plan from an audit error is usable.
  const unclear = (s: S, type: string) => {
    const event = s.store.event
    s.store.event = async (e: Record<string, unknown>) => { const written = await event(e); if (e.type === type) throw new Error('connection lost after commit'); return written }
  }
  const outcomesOf = (s: S, op: string) => s.store.events.filter(e => e.operation_id === op && ['preflight_completed', 'preflight_rejected'].includes(e.event_type))
    .map(e => [e.event_type, e.error_code])
  const everyStartClosedOnce = (s: S) => operationsOf(s, ['preflight_started']).every(op => outcomesOf(s, op).length === 1)
  const plansOf = (s: S) => {
    const ids: string[] = []
    const put = s.plans.put
    s.plans.put = (plan: Parameters<typeof put>[0]) => { const stored = put(plan); ids.push(stored.id); return stored }
    return ids
  }
  it('unclear commit of the start: 503; recovery records exactly one rejection, once, and executes nothing', async () => {
    const s = setup()
    unclear(s, 'preflight_started')
    expect(await code(s.preflight('editor', {}))).toBe('CATALOG_AUDIT_UNAVAILABLE')
    const op = s.store.events[0].operation_id
    expect(outcomesOf(s, op)).toEqual([])
    await s.service.interrupt()
    await s.service.interrupt()
    expect(outcomesOf(s, op)).toEqual([['preflight_rejected', 'INTERRUPTED']])
    expect(s.store.events.find(e => e.event_type === 'preflight_rejected')).toMatchObject({ actor_id: s.store.events[0].actor_id, service_account: 'ok-dev-editor' })
    expect(s.logged).toContainEqual({ event: 'CATALOG_PREFLIGHT_RECOVERED', operationId: op })
    expect(s.cluster.helmCalls).toEqual([])
    expect(allAnchorsGone(s.native)).toBe(true)
  })
  it('unclear commit of the rejection: 503 although the rejection is recorded; recovery adds nothing', async () => {
    const s = setup()
    unclear(s, 'preflight_rejected')
    expect(await code(s.preflight('outsider', {}))).toBe('CATALOG_AUDIT_UNAVAILABLE')
    await s.service.interrupt()
    expect(s.store.events.map(e => e.event_type)).toEqual(['preflight_started', 'preflight_rejected'])
  })
  it('unclear commit of the completion: no usable plan and exactly one outcome, the completion (no contradicting rejection)', async () => {
    const s = setup()
    const ids = plansOf(s)
    unclear(s, 'preflight_completed')
    expect(await code(s.preflight('editor', {}))).toBe('CATALOG_AUDIT_UNAVAILABLE')
    const op = s.store.events[0].operation_id
    expect(outcomesOf(s, op)).toEqual([['preflight_completed', null]])
    await s.service.interrupt()
    expect(outcomesOf(s, op)).toEqual([['preflight_completed', null]])
    expect(ids).toHaveLength(1)
    expect(await code(s.confirm('editor', ids[0]))).toBe('CATALOG_PLAN_STALE')
    expect(allAnchorsGone(s.native)).toBe(true)
    expect(s.cluster.helmCalls).toEqual([])
  })
  it('failed rejection writes (S-8 census shapes: start; start, anchor_absent): recovery closes each start with one rejection', async () => {
    const s = setup()
    const original = s.store.event
    failing(s, 'preflight_rejected')
    expect(await code(s.preflight('admin', {}))).toBe('CATALOG_AUDIT_UNAVAILABLE')
    expect(await code(s.preflight('editor', { environment: 'nope' }))).toBe('CATALOG_AUDIT_UNAVAILABLE')
    const shape = (op: string) => s.store.events.filter(e => e.operation_id === op).map(e => e.event_type)
    const [mappingOp, inputOp] = operationsOf(s, ['preflight_started'])
    expect([shape(mappingOp), shape(inputOp)]).toEqual([['preflight_started'], ['preflight_started', 'anchor_absent']])
    // While the database still refuses, recovery fails quietly and is retried on the next read.
    await s.service.interrupt()
    expect(everyStartClosedOnce(s)).toBe(false)
    s.store.event = original
    await s.service.interrupt()
    expect([shape(mappingOp), shape(inputOp)]).toEqual([['preflight_started', 'preflight_rejected'], ['preflight_started', 'anchor_absent', 'preflight_rejected']])
    expect(everyStartClosedOnce(s)).toBe(true)
  })
  it('completion and rejection both unrecordable: no usable plan; after the outage recovery records one rejection', async () => {
    const s = setup()
    const ids = plansOf(s)
    const original = s.store.event
    failing(s, 'preflight_completed')
    const event = s.store.event
    s.store.event = async (e: Record<string, unknown>) => { if (e.type === 'preflight_rejected') throw new Error('database unavailable'); return event(e) }
    expect(await code(s.preflight('editor', {}))).toBe('CATALOG_AUDIT_UNAVAILABLE')
    expect(await code(s.confirm('editor', ids[0]))).toBe('CATALOG_PLAN_STALE')
    s.store.event = original
    await s.service.interrupt()
    expect(outcomesOf(s, s.store.events[0].operation_id)).toEqual([['preflight_rejected', 'INTERRUPTED']])
    expect(everyStartClosedOnce(s)).toBe(true)
    expect(s.cluster.helmCalls).toEqual([])
  })
  it('recovery never closes a preflight still running in this process; it ends with its own single outcome', async () => {
    const s = setup()
    let release: () => void = () => {}
    const gate = new Promise<void>(resolve => { release = resolve })
    const resolveRef = s.git.connector.resolve
    s.git.connector.resolve = async (...args: Parameters<typeof resolveRef>) => { await gate; return resolveRef(...args) }
    const pending = s.preflight('editor', {})
    while (!s.store.events.length) await new Promise(resolve => setTimeout(resolve, 1))
    await s.service.interrupt()
    expect(s.store.events.map(e => e.event_type)).toEqual(['preflight_started'])
    release()
    const plan = await pending
    expect(outcomesOf(s, s.store.events[0].operation_id)).toEqual([['preflight_completed', null]])
    expect(await s.confirm('editor', plan.planId)).toMatchObject({ state: 'Deployed', outcome: 'succeeded' })
    expect(s.cluster.helmCalls).toHaveLength(1)
  })
  it('confirmation with an unclear claim commit: nothing runs; recovery marks the record NeedsAttention once; the plan is spent', async () => {
    const s = setup()
    const plan = await s.preflight('editor', {})
    const claimInstall = s.store.claimInstall
    s.store.claimInstall = async (...args: Parameters<typeof claimInstall>) => { await claimInstall(...args); throw new Error('connection lost after commit') }
    expect(await code(s.confirm('editor', plan.planId))).not.toBe('resolved')
    s.store.claimInstall = claimInstall
    await s.service.interrupt()
    await s.service.interrupt()
    const [record] = [...s.store.records.values()]
    expect(record).toMatchObject({ state: 'NeedsAttention', claiming_operation: null })
    expect(s.types(record.id)).toEqual(['operation_started', 'interrupted'])
    expect(await code(s.confirm('editor', plan.planId))).toBe('CATALOG_PLAN_STALE')
    expect(s.cluster.helmCalls).toEqual([])
  })
  it('confirmation with an unclear or failed outcome commit: Helm ran once, one terminal event, never a second run', async () => {
    for (const committed of [true, false]) {
      const s = setup()
      const plan = await s.preflight('editor', {})
      const finish = s.store.finish
      s.store.finish = async (...args: Parameters<typeof finish>) => { if (committed) await finish(...args); throw new Error('connection lost') }
      expect(await code(s.confirm('editor', plan.planId))).toBe('CATALOG_OUTCOME_UNRECORDED')
      s.store.finish = finish
      await s.service.interrupt()
      const [record] = [...s.store.records.values()]
      const terminal = s.types(record.id).filter(type => ['operation_outcome', 'interrupted'].includes(type))
      expect(terminal, String(committed)).toEqual([committed ? 'operation_outcome' : 'interrupted'])
      expect(record.state).toBe(committed ? 'Deployed' : 'NeedsAttention')
      expect(await code(s.confirm('editor', plan.planId))).toBe('CATALOG_PLAN_STALE')
      expect(s.cluster.helmCalls).toHaveLength(1)
    }
  })

  it('a rejected preflight on a deployment stays out of its history, start and anchors included; the actor and Super Admins see it', async () => {
    const s = setup()
    const first = await s.installed()
    s.cluster.forbidden.add('team-a')
    expect(await code(s.preflight('viewer', { action: 'upgrade', deploymentId: first.deploymentId, ref: 'v2' }))).toBe('CATALOG_KUBERNETES_REFUSED')
    s.cluster.forbidden.delete('team-a')
    const refusedOp = s.store.events.find(e => e.event_type === 'preflight_rejected')!.operation_id
    expect(s.store.events.filter(e => e.operation_id === refusedOp && e.deployment_id === first.deploymentId).length).toBeGreaterThan(1)
    const history = await s.service.history({ scope: () => true, deploymentId: first.deploymentId })
    expect(history.events.some((e: { operationId: string }) => e.operationId === refusedOp)).toBe(false)
    expect(history.events.map((e: { type: string }) => e.type)).toContain('operation_outcome')
    expect(await s.service.rejected({ context: contextOf('viewer'), superAdmin: false })).toHaveLength(1)
    expect(await s.service.rejected({ context: contextOf('editor'), superAdmin: false })).toHaveLength(0)
    expect(await s.service.rejected({ context: contextOf('root'), superAdmin: true })).toHaveLength(1)
  })
})

describe('ended deployments and stale requests (#374)', () => {
  type S = ReturnType<typeof setup>
  const uninstalled = async (s: S) => {
    const first = await s.installed()
    const plan = await s.preflight('editor', { action: 'uninstall', deploymentId: first.deploymentId })
    expect(await s.confirm('editor', plan.planId, 'podinfo')).toMatchObject({ state: 'Uninstalled', outcome: 'succeeded' })
    return first.deploymentId as string
  }
  // Helm pauses inside the confirmation until released: the record is claimed (transitional) meanwhile.
  const pausedHelm = (s: S) => {
    let entered!: () => void
    let release!: () => void
    const inside = new Promise<void>(resolve => { entered = resolve })
    const gate = new Promise<void>(resolve => { release = resolve })
    const execute = s.helm.execute.bind(s.helm)
    s.helm.execute = async (...args: Parameters<typeof execute>) => { entered(); await gate; return execute(...args) }
    return { inside, release }
  }

  it('a stale preview of an uninstalled deployment reports the terminal state, is audited for the actor and changes nothing', async () => {
    const s = setup()
    const id = await uninstalled(s)
    const helmCalls = s.cluster.helmCalls.length
    const before = s.store.events.length
    expect(await code(s.preflight('editor', { action: 'uninstall', deploymentId: id }))).toBe('CATALOG_RELEASE_UNINSTALLED')
    expect(await code(s.preflight('editor', { action: 'upgrade', deploymentId: id, ref: 'v2' }))).toBe('CATALOG_RELEASE_UNINSTALLED')
    const added = s.store.events.slice(before)
    expect(added.map(e => e.event_type)).toEqual(['preflight_started', 'anchor_absent', 'preflight_rejected', 'preflight_started', 'anchor_absent', 'preflight_rejected'])
    for (const e of added.filter(e => e.event_type === 'preflight_rejected')) {
      expect(e).toMatchObject({ deployment_id: id, error_code: 'CATALOG_RELEASE_UNINSTALLED', actor_id: 'Local:editor', service_account: 'ok-dev-editor' })
    }
    expect(added.some(e => ['operation_started', 'token_issued', 'anchor_created'].includes(e.event_type))).toBe(false)
    expect(s.cluster.helmCalls.length).toBe(helmCalls)
    expect(s.cluster.objects.size).toBe(0)
    expect(allAnchorsGone(s.native)).toBe(true)
    expect((await s.store.get(id))!.state).toBe('Uninstalled')
    // Status and history stay readable: both operations with their outcomes, the stale previews only for the actor.
    const history = await s.service.history({ scope: () => true, deploymentId: id })
    expect(history.events.filter((e: { type: string }) => e.type === 'operation_outcome').map((e: { outcome: string }) => e.outcome)).toEqual(['succeeded', 'succeeded'])
    expect(await s.service.rejected({ context: contextOf('editor'), superAdmin: false })).toHaveLength(2)
  })
  it('a stale confirmation after another uninstall is refused before the claim with the terminal state; no second uninstall', async () => {
    const s = setup()
    const first = await s.installed()
    const a = await s.preflight('editor', { action: 'uninstall', deploymentId: first.deploymentId })
    const b = await s.preflight('editor', { action: 'uninstall', deploymentId: first.deploymentId })
    await s.confirm('editor', a.planId, 'podinfo')
    const uninstalls = s.cluster.helmCalls.filter(c => c.action === 'uninstall').length
    const before = s.store.events.length
    expect(await code(s.confirm('editor', b.planId, 'podinfo'))).toBe('CATALOG_RELEASE_UNINSTALLED')
    expect(s.cluster.helmCalls.filter(c => c.action === 'uninstall').length).toBe(uninstalls)
    expect(s.store.events.length).toBe(before)
    expect((await s.store.get(first.deploymentId))!.state).toBe('Uninstalled')
  })
  it('a genuinely running operation still refuses previews and confirmations with CATALOG_OPERATION_IN_PROGRESS', async () => {
    const s = setup()
    const first = await s.installed()
    const upgrade = await s.preflight('editor2', { action: 'upgrade', deploymentId: first.deploymentId, ref: 'v2' })
    const plan = await s.preflight('editor', { action: 'uninstall', deploymentId: first.deploymentId })
    const helm = pausedHelm(s)
    const running = s.confirm('editor', plan.planId, 'podinfo')
    await helm.inside
    expect((await s.store.get(first.deploymentId))!.state).toBe('Uninstalling')
    expect(await code(s.preflight('editor2', { action: 'upgrade', deploymentId: first.deploymentId, ref: 'v2' }))).toBe('CATALOG_OPERATION_IN_PROGRESS')
    expect(await code(s.confirm('editor2', upgrade.planId, 'podinfo'))).toBe('CATALOG_OPERATION_IN_PROGRESS')
    helm.release()
    expect(await running).toMatchObject({ state: 'Uninstalled', outcome: 'succeeded' })
    expect(s.cluster.helmCalls.filter(c => c.action !== 'uninstall' && c.action !== 'install')).toHaveLength(0)
    expect(await code(s.preflight('editor2', { action: 'upgrade', deploymentId: first.deploymentId, ref: 'v2' }))).toBe('CATALOG_RELEASE_UNINSTALLED')
  })
  it('NeedsAttention still asks for a re-check; a failed install is reported as ended, not as running', async () => {
    const s = setup()
    const first = await s.installed()
    const plan = await s.preflight('editor', { action: 'uninstall', deploymentId: first.deploymentId })
    s.cluster.failNext = 'uninstall-blocked'
    expect((await s.confirm('editor', plan.planId, 'podinfo')).state).toBe('NeedsAttention')
    expect(await code(s.preflight('editor', { action: 'uninstall', deploymentId: first.deploymentId }))).toBe('CATALOG_RECHECK_REQUIRED')
    const row = s.store.records.get(first.deploymentId) as { state: string }
    row.state = 'Failed'
    expect(await code(s.preflight('editor', { action: 'upgrade', deploymentId: first.deploymentId, ref: 'v2' }))).toBe('CATALOG_RELEASE_FAILED')
    expect(s.store.events.at(-1)).toMatchObject({ event_type: 'preflight_rejected', error_code: 'CATALOG_RELEASE_FAILED' })
  })
})

describe('fixed target namespace (server authoritative, independent of the UI)', () => {
  const FIXED = { 'apps/podinfo/openkubes-app.yaml': APP_YAML.replace('namespace: selectable', 'namespace: team-a') }
  it('refuses an install outside the app\'s namespace and without access to it; audited; no writes', async () => {
    const s = setup({ commits: { [C1]: podinfoFiles('v1', FIXED) }, tags: { v1: C1 } })
    const error = await s.preflight('editor', { namespace: 'team-b' }).catch(caught => caught)
    expect(error).toMatchObject({ status: 422, code: 'CATALOG_CONTRACT_REFUSED' })
    expect(error.details.join(' ')).toMatch(/spec\.install\.namespace is team-a/)
    s.cluster.forbidden.add('team-a')
    expect(await code(s.preflight('editor', { namespace: 'team-a' }))).toBe('CATALOG_KUBERNETES_REFUSED')
    s.cluster.forbidden.delete('team-a')
    expect(s.store.events.filter(e => e.event_type === 'preflight_rejected').map(e => [e.namespace, e.error_code]))
      .toEqual([['team-b', 'CATALOG_CONTRACT_REFUSED'], ['team-a', 'CATALOG_KUBERNETES_REFUSED']])
    expect(s.cluster.objects.size).toBe(0)
    expect(s.cluster.helmCalls).toHaveLength(0)
    expect(allAnchorsGone(s.native)).toBe(true)
    // The allowed target still works.
    expect((await s.preflight('editor', { namespace: 'team-a' })).namespace).toBe('team-a')
  })
})

describe('interruption and re-check', () => {
  it('S19: an operation not running here becomes NeedsAttention from database facts; editor2 re-check resolves; viewer and admin cannot', async () => {
    const s = setup()
    const first = await s.installed()
    const plan = await s.preflight('editor', { action: 'upgrade', deploymentId: first.deploymentId, ref: 'v2', environment: 'prod' })
    // Simulate a restart after Helm completed and before the outcome: the record is claimed by an operation no process runs.
    const finish = s.store.finish
    s.store.finish = async () => { throw new Error('process ended') }
    expect(await code(s.confirm('editor', plan.planId, 'podinfo'))).toBe('CATALOG_OUTCOME_UNRECORDED')
    s.store.finish = finish
    const helmBefore = s.cluster.helmCalls.length
    const listed = await s.service.list({ scope: () => true })
    expect(listed[0].state).toBe('NeedsAttention')
    expect(s.cluster.helmCalls.length).toBe(helmBefore)
    expect(s.types(first.deploymentId)).toContain('interrupted')
    expect(await code(s.recheck('admin', first.deploymentId))).toBe('CATALOG_NO_PERSONAL_MAPPING')
    s.cluster.forbidden.add('team-a')
    expect(await code(s.recheck('viewer', first.deploymentId))).toBe('CATALOG_KUBERNETES_REFUSED')
    s.cluster.forbidden.delete('team-a')
    const resolved = await s.recheck('editor2', first.deploymentId)
    expect(resolved).toMatchObject({ state: 'Deployed', match: 'target' })
    expect((await s.store.get(first.deploymentId))!).toMatchObject({ state: 'Deployed', revision: 2, commit: C2 })
    expect(allAnchorsGone(s.native)).toBe(true)
  })
  it('S19 (before Helm): interruption before Helm resolves to the previous state', async () => {
    const s = setup()
    const first = await s.installed()
    const plan = await s.preflight('editor', { action: 'upgrade', deploymentId: first.deploymentId, ref: 'v2' })
    const execute = s.helm.execute
    s.helm.execute = async () => { throw new Error('process ended before Helm') }
    s.store.finish = async () => { throw new Error('database gone') }
    await s.confirm('editor', plan.planId, 'podinfo').catch(() => {})
    s.helm.execute = execute
    await s.service.interrupt()
    expect((await s.store.get(first.deploymentId))!.state).toBe('NeedsAttention')
    expect((await s.recheck('editor2', first.deploymentId))).toMatchObject({ state: 'Deployed', match: 'previous' })
  })
  it('history is scoped and excludes rejected preflights; rejected preflights only for the actor or a Super Admin', async () => {
    const s = setup()
    const first = await s.installed()
    await s.preflight('admin', {}).catch(() => {})
    expect(await code(s.service.history({ scope: () => false, deploymentId: first.deploymentId }))).toBe('NOT_FOUND')
    const history = await s.service.history({ scope: () => true, deploymentId: first.deploymentId })
    expect(history.events.map((e: { type: string }) => e.type)).not.toContain('preflight_rejected')
    expect(JSON.stringify(history)).not.toMatch(/token-|anchorName|anchorUid|-cred-|tokenJti/)
    expect(await s.service.rejected({ context: contextOf('editor'), superAdmin: false })).toHaveLength(0)
    expect(await s.service.rejected({ context: contextOf('admin'), superAdmin: false })).toHaveLength(1)
    expect(await s.service.rejected({ context: contextOf('root'), superAdmin: true })).toHaveLength(1)
  })
})

describe('token hygiene (simulated)', () => {
  it('S24: overlong and insufficient lifetime refuse before any app write; anchors deleted', async () => {
    for (const reason of ['overlong', 'insufficient-lifetime', 'claims-mismatch']) {
      const s = setup()
      s.native.behaviour.mint = reason
      expect(await code(s.preflight('editor', {}))).toMatch(/^CATALOG_TOKEN_/)
      expect(allAnchorsGone(s.native)).toBe(true)
    }
  })
  it('S24: a lost anchor create leaves cleanup_required with an unknown UID that is never deleted by name', async () => {
    const s = setup()
    s.native.behaviour.mint = 'anchor-unknown'
    await s.preflight('editor', {}).catch(() => {})
    expect(s.store.events.filter(e => e.event_type === 'cleanup_required').map(e => e.error_code)).toEqual(['anchor-unknown'])
    await s.service.reconcileAnchors()
    expect(s.native.log.filter(line => line.startsWith('delete'))).toEqual([])
  })
  it('S24: a failed delete is retried by UID by the reconciler', async () => {
    const s = setup()
    s.native.behaviour.deleteResult = 'pending'
    await s.preflight('editor', {})
    expect(s.native.anchors.size).toBe(1)
    s.native.behaviour.deleteResult = null
    await s.service.reconcileAnchors()
    expect(s.native.anchors.size).toBe(0)
    await s.service.reconcileAnchors()
    expect(s.native.log.filter(line => line.startsWith('delete'))).toHaveLength(2)
  })
  it('the Helm token is the personal token, never shared', async () => {
    const s = setup()
    await s.installed()
    expect(s.cluster.helmCalls[0].env!.token).toMatch(/^token-ok-dev-editor-/)
  })
})
