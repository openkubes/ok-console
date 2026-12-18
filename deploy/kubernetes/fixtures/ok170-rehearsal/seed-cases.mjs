import assert from 'node:assert/strict'
import { execFile, execFileSync, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { createServer as createHttpServer } from 'node:http'
import { createServer } from 'node:https'
import { connect } from 'node:net'
import { performance } from 'node:perf_hooks'
import { readFileSync, writeFileSync, existsSync, mkdirSync, readdirSync, statSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { issueTestCertificate } from '../../../../bff/test-fixtures/certificates.mjs'
import { timedIdentityRead } from './target-read-cases.mjs'

const ns = 'openkubes-console'
const object = (kind, name, content = {}) => ({ apiVersion: kind === 'Deployment' ? 'apps/v1' : kind === 'Ingress' ? 'networking.k8s.io/v1' : 'v1', kind, metadata: { name, ...(kind === 'Namespace' ? {} : { namespace: ns }) }, ...content })
const apply = (manager, fieldsV1) => ({ manager, operation: 'Apply', fieldsType: 'FieldsV1', fieldsV1 })
const update = (manager, fieldsV1, subresource) => ({ manager, operation: 'Update', fieldsType: 'FieldsV1', fieldsV1, ...(subresource ? { subresource } : {}) })
const nameField = { 'f:metadata': { 'f:labels': { 'f:app.kubernetes.io/name': {} } } }
// FieldsV1 an SSA Apply of value would record: maps by field, named lists by k:{name}, other lists atomic.
const fieldsOf = (v) => {
  if (Array.isArray(v)) return v.length && v.every((x) => typeof x?.name === 'string') ? Object.fromEntries(v.map((x) => ['k:' + JSON.stringify({ name: x.name }), { '.': {}, ...fieldsOf(x) }])) : {}
  return v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([k, x]) => ['f:' + k, fieldsOf(x)])) : {}
}
// What the API server and admission webhooks add on read; none of it is in the render or the reference.
function addServerDefaults(o) {
  if (o.kind === 'Service') {
    Object.assign(o.spec, { clusterIP: '10.43.0.17', clusterIPs: ['10.43.0.17'], type: 'ClusterIP', sessionAffinity: 'None', ipFamilies: ['IPv4'], ipFamilyPolicy: 'SingleStack', internalTrafficPolicy: 'Cluster' })
    for (const port of o.spec.ports) port.protocol ??= 'TCP'
  }
  if (o.kind === 'Deployment') {
    o.metadata.annotations = { ...o.metadata.annotations, 'deployment.kubernetes.io/revision': o.metadata.annotations?.['deployment.kubernetes.io/revision'] ?? '1' }
    Object.assign(o.spec, { progressDeadlineSeconds: 600, revisionHistoryLimit: 10, strategy: { type: 'RollingUpdate', rollingUpdate: { maxSurge: '25%', maxUnavailable: '25%' } } })
    Object.assign(o.spec.template.spec, { restartPolicy: 'Always', dnsPolicy: 'ClusterFirst', schedulerName: 'default-scheduler', terminationGracePeriodSeconds: 30, securityContext: {} })
    for (const c of o.spec.template.spec.containers) Object.assign(c, { imagePullPolicy: 'IfNotPresent', terminationMessagePath: '/dev/termination-log', terminationMessagePolicy: 'File', resources: {} })
    for (const v of o.spec.template.spec.volumes ?? []) if (v.secret) v.secret.defaultMode = 420
  }
  if (o.kind === 'Cluster') { o.spec.storage.resizeInUseVolumes = true; o.spec.enableSuperuserAccess = false }
  if (o.kind === 'Namespace') { o.metadata.labels = { ...o.metadata.labels, 'kubernetes.io/metadata.name': o.metadata.name }; o.spec = { finalizers: ['kubernetes'] } }
}
export function seedFixture(m, f) {
  delete f.config.pullSecretFile
  let clock = 0
  const settings = { useIndex: false, missing: '', notReady: false, badFidelity: false, badImage: '', badReplicas: false, badPods: false, keycloakFailure: false, ingressFailure: false }
  const env = [ ['OK_CONSOLE_OIDC_CLIENT_ID', 'ok-console'], ['OK_CONSOLE_SESSION_ENVELOPE_PRIMARY_KEY_ID', 'session-key-v1'], ['OK_CONSOLE_ENVIRONMENT_ID', 'ok-shared'], ['OK_CONSOLE_TENANT_ID', 'platform'], ['OK_CONSOLE_DRY_RUN_URL', 'https://dry.example.invalid'] ].map(([name, value]) => ({ name, value }))
  const deployment = (name, container) => object('Deployment', name, { spec: { replicas: name === 'ok-console' ? 2 : 1, template: { metadata: { labels: { 'app.kubernetes.io/name': name } }, spec: { containers: [{ name: container, image: 'unseeded', env: structuredClone(env) }], volumes: [{ name: 'oidc', secret: { secretName: 'ok-console-oidc' } }] } } } })
  const serviceFields = { ...nameField, 'f:spec': { 'f:selector': {}, 'f:ports': { 'k:{"port":8443,"protocol":"TCP"}': { '.': {}, 'f:appProtocol': {}, 'f:name': {}, 'f:port': {}, 'f:protocol': {}, 'f:targetPort': {} } } } }
  const render = [object('Namespace', ns), deployment('ok-console', 'console'), deployment('observed-state-producer', 'producer'), object('Service', 'observed-state-producer', { spec: { selector: { app: 'producer' }, ports: [{ port: 8443, protocol: 'TCP', name: 'https', appProtocol: 'https', targetPort: 8443 }] } }), object('ConfigMap', 'observed-state-producer-cluster-observations', { data: { 'observations.json': '{}' } }), object('Ingress', 'ok-console', { spec: { ingressClassName: 'ok-ingress', tls: [{ secretName: 'ok-console-ingress-tls' }] } }), object('Cluster', 'ok-console-db', { spec: { storage: { storageClass: 'local-path' } } }), ...['observed-state-producer-server', 'ok-console-observed-state-client', 'ok-console-ingress'].map((name) => object('Certificate', name, { spec: { secretName: name + '-tls' } }))]
  for (const o of render) o.metadata.labels = { 'app.kubernetes.io/name': o.metadata.name }
  const refs = structuredClone(render.filter((o) => m.referenceNames.includes(o.kind + '/' + o.metadata.name)))
  for (const ref of refs) {
    let fields = nameField
    if (ref.kind === 'Service') fields = serviceFields
    if (ref.kind === 'ConfigMap') fields = { 'f:data': { 'f:observations.json': {} } }
    ref.metadata.managedFields = [apply('ok-172-live', fields)]
    if (ref.kind !== 'ConfigMap') ref.metadata.managedFields.unshift(apply('ok-173-breakglass', fields))
    if (ref.kind === 'Deployment') ref.metadata.managedFields.push(update('kube-controller-manager', { 'f:metadata': { 'f:annotations': { '.': {}, 'f:deployment.kubernetes.io/revision': {} } }, 'f:status': { 'f:readyReplicas': {}, 'f:replicas': {}, 'f:updatedReplicas': {} } }, 'status'))
    if (ref.kind === 'Deployment' && ref.metadata.name === 'ok-console') {
      ref.metadata.managedFields.unshift(apply('ok-170-preview', fields))
      ref.metadata.managedFields.push(update('kubectl-set', { 'f:spec': { 'f:template': { 'f:spec': { 'f:containers': { 'k:{"name":"console"}': { 'f:env': Object.fromEntries(['OK_CONSOLE_TENANT_ID', 'OK_CONSOLE_DRY_RUN_URL'].map((name) => ['k:' + JSON.stringify({ name }), { '.': {}, 'f:name': {}, 'f:value': {} }])) } } } } } }))
      ref.metadata.managedFields.push(update('kubectl-rollout', { 'f:spec': { 'f:template': { 'f:metadata': { 'f:annotations': { '.': {}, 'f:kubectl.kubernetes.io/restartedAt': {} } } } } }))
      ref.spec.template.metadata.annotations = { 'kubectl.kubernetes.io/restartedAt': '2026-11-26T00:00:00Z' }
    }
    if (ref.kind === 'Deployment') ref.status = { readyReplicas: ref.spec.replicas, replicas: ref.spec.replicas, updatedReplicas: ref.spec.replicas }
  }
  f.put('objects.json', { apiVersion: 'v1', kind: 'List', items: refs.filter((o) => o.kind !== 'Service') })
  f.put('fields-only.json', refs.filter((o) => o.kind === 'Service').map((o) => ({ apiVersion: o.apiVersion, kind: o.kind, metadata: o.metadata })))
  const state = new Map(), calls = [], release = JSON.parse(readFileSync(f.config.releaseJson)), out = join(f.dir, 'seed-output')
  let seq = 0
  const identity = (o) => o.kind + '/' + o.metadata.name
  const lookup = (r) => [...state.values()].find((o) => r.toLowerCase().split('/')[0].split('.')[0] === o.kind.toLowerCase() && r.split('/')[1] === o.metadata.name)
  const merge = (target, partial) => {
    for (const [k, v] of Object.entries(partial)) {
      if (v && typeof v === 'object' && !Array.isArray(v)) { target[k] ??= {}; merge(target[k], v) }
      else target[k] = structuredClone(v)
    }
  }
  const run = (c, args, input, inherited, options) => {
    // A patch arrives in a private --patch-file (kubectl cannot open /dev/stdin under spawnSync); record its content.
    const patchFile = args.find((x) => typeof x === 'string' && x.startsWith('--patch-file='))
    if (patchFile) {
      assert.ok(!args[1].startsWith('Secret/'), 'Secret must never enter a patch file')
      assert.equal(input, undefined)
      const file = patchFile.slice('--patch-file='.length)
      assert.equal(statSync(file).mode & 0o777, 0o600)
      assert.equal(statSync(join(file, '..')).mode & 0o777, 0o700)
      input = readFileSync(file, 'utf8')
      for (const value of ['planted-client-secret-170', 'planted-password-170', 'planted-oidc-ca-170']) assert.ok(!input.includes(value))
    }
    calls.push({ args: [...args], input, options })
    const a = args.filter((v) => !v.startsWith('--request-timeout='))
    if (a[0] === 'config') return JSON.stringify(f.kube)
    if (a.includes('namespace') && a.includes('kube-system')) return 'expected-uid'
    if (a.includes('nodes')) return JSON.stringify({ items: [{ metadata: { name: 'ok170-node-1', labels: { 'kubernetes.io/os': 'linux', 'kubernetes.io/arch': 'amd64' } } }] })
    if (a[0] === 'kustomize') return render.map((o) => JSON.stringify(o)).join('\n---\n')
    if (a[0] === 'create' || a[0] === 'apply') {
      const o = JSON.parse(input)
      let current = state.get(identity(o))
      if (!current) { current = structuredClone(o); current.metadata.uid = 'seed-uid-' + (++seq); state.set(identity(o), current) }
      else merge(current, o)
      if (settings.reorder && a.includes('--field-manager=ok-170-preview') && current.kind === 'Deployment') current.spec.template.spec.containers[0].env.reverse()
      return a.includes('-o') ? JSON.stringify(current) : ''
    }
    if (a[0] === 'patch') {
      if (settings.restoreRace && calls.filter((c) => c.args[0] === 'patch').length === 2) lookup(a[1]).spec.template.spec.containers[0].env.reverse()
      if (settings.patchFailure) throw new Error('STOP kubectl planted-client-secret-170')
      if (settings.race) { lookup(a[1]).spec.template.spec.containers[0].env.reverse(); settings.race = false }
      const o = structuredClone(lookup(a[1]))
      for (const op of JSON.parse(input)) {
        const parts = op.path.slice(1).split('/').map((s) => s.replaceAll('~1', '/').replaceAll('~0', '~'))
        const last = parts.pop(); let parent = o
        for (const part of parts) parent = parent[part]
        if (op.op === 'test') { assert.ok(Object.hasOwn(parent, last), 'JSON patch test path must exist'); assert.deepEqual(parent[last], op.value, 'JSON patch test'); continue }
        if (Array.isArray(parent)) { if (op.op === 'remove') parent.splice(Number(last), 1); else if (op.op === 'add') parent.splice(Number(last), 0, op.value); else parent[Number(last)] = op.value }
        else if (op.op === 'remove') delete parent[last]; else parent[last] = op.value
      }
      state.set(identity(o), o)
      return ''
    }
    if (a[0] === 'delete') {
      if (a.includes('--raw')) {
        const url = a[a.indexOf('--raw') + 1], name = url.split('/').pop()
        const plural = url.split('/').at(-2)
        const current = [...state.values()].find((o) => o.metadata.name === name && o.kind.toLowerCase() + 's' === plural)
        assert.equal(JSON.parse(input).preconditions.uid, current.metadata.uid)
        if (name !== 'ok170-rehearsal-marker') assert.ok(state.has('ConfigMap/ok170-rehearsal-marker'), 'marker must survive until last deletion')
        state.delete(identity(current))
      } else { const name = a.find((v) => v.startsWith('pod/')); state.delete('Pod/' + name.split('/')[1]) }
      return ''
    }
    if (a[0] === 'wait' || a[0] === 'rollout') return ''
    if (a[0] === 'exec') {
      assert.ok(a.includes('ok170-keycloak-probe'))
      if (settings.keycloakFailure) throw new Error('transport failure')
      return ''
    }
    if (a[0] === 'get') {
      if (a.includes('--raw')) {
        const api = a[a.indexOf('--raw') + 1]
        return JSON.stringify({ resources: [...new Map([...state.values()].filter((o) => (o.apiVersion.includes('/') ? '/apis/' : '/api/') + o.apiVersion === api).map((o) => [o.kind, { kind: o.kind, name: o.kind.toLowerCase() + 's', namespaced: Boolean(o.metadata.namespace) }])).values()] })
      }
      if (a.includes('configmap')) return state.has('ConfigMap/ok170-rehearsal-marker') ? JSON.stringify(state.get('ConfigMap/ok170-rehearsal-marker')) : ''
      if (a[1] === 'pods') {
        const pods = []
        for (const [name, container, role, count] of [['ok-console', 'console', 'C0', 2], ['observed-state-producer', 'producer', 'P0', 1]]) for (let i = 0; i < count; i++) {
          if (settings.badPods && name === 'ok-console' && i === 1) continue
          pods.push(object('Pod', name + '-' + i, { metadata: { name: name + '-' + i, namespace: ns, labels: { 'app.kubernetes.io/name': name } }, spec: { nodeName: 'ok170-node-1', containers: [{ name: container, image: release[role].image.split('@')[0] + '@' + release[role].platforms['linux/amd64'] }] }, status: { containerStatuses: [{ name: container, ready: true, imageID: (settings.useIndex ? release[role].image : settings.badImage) || release[role].image.split('@')[0] + '@' + release[role].platforms['linux/amd64'] }] } }))
        }
        return JSON.stringify({ items: pods })
      }
      const name = a[1]
      if (name === settings.missing) return '{}'
      if (/^(CustomResourceDefinition|ClusterIssuer|StorageClass|IngressClass)\//.test(name)) return JSON.stringify({ metadata: { name: name.split('/')[1] }, status: { conditions: [{ type: 'Ready', status: settings.notReady ? 'False' : 'True' }] } })
      const current = lookup(name)
      if (!current && a.includes('--ignore-not-found')) {
        if (name.startsWith('Secret/')) {
          const secret = object('Secret', name.split('/')[1]); secret.metadata.uid = 'controller-uid-' + secret.metadata.name; state.set(identity(secret), secret)
          return secret.metadata.uid
        }
        return ''
      }
      if (!current) throw new Error('missing object ' + name)
      if (a.some((v) => v.includes('jsonpath='))) return current.metadata.uid
      const result = structuredClone(current)
      const reference = refs.find((o) => identity(o) === identity(current))
      if (reference && a.includes('--show-managed-fields')) result.metadata.managedFields = structuredClone(reference.metadata.managedFields)
      if (settings.badFidelity && result.metadata.managedFields && name.startsWith('Service')) result.metadata.managedFields[0].fieldsV1['f:spec']['f:selector'] = { 'f:one-path': {} }
      if (current.kind === 'Deployment') result.status = { readyReplicas: settings.badReplicas ? 0 : current.spec.replicas, updatedReplicas: current.spec.replicas, replicas: current.spec.replicas }
      // Ownership remains unsettled until a second complete Update round repairs it.
      if (settings.reorder && calls.some((c) => c.args[0] === 'patch') && name.startsWith('Service') && calls.filter((c) => c.args[0] === 'patch' && c.args.includes('--field-manager=kubectl-set')).length < 8) result.metadata.managedFields = []
      if (settings.liveList !== undefined && current.kind === 'Deployment' && current.metadata.name === 'ok-console' && current.spec.template.metadata.annotations) result.spec.template.spec.containers[0].env = settings.liveList
      if (settings.corruptValues && current.kind === 'ConfigMap' && reference) result.data = { changed: 'value-must-not-be-logged' }
      if (settings.serverDefaults) {
        // Objects without a reference get the entry their rendered apply records (before defaults are added).
        if (!reference && a.includes('--show-managed-fields')) {
          const fieldsV1 = { 'f:metadata': { 'f:labels': fieldsOf(current.metadata.labels) }, ...Object.fromEntries(['spec', 'data'].filter((k) => current[k]).map((k) => ['f:' + k, fieldsOf(current[k])])) }
          if (settings.ownedDefault === current.kind) fieldsV1['f:spec']['f:storage']['f:resizeInUseVolumes'] = {}
          result.metadata.managedFields = [apply('ok-172-live', fieldsV1)]
        }
        addServerDefaults(result)
        if (current.kind === 'Deployment' && calls.some((c) => c.args[0] === 'rollout')) result.metadata.annotations['deployment.kubernetes.io/revision'] = '2'
      }
      if (settings.badNamespace && current.kind === 'Namespace') result.metadata.labels['app.kubernetes.io/name'] = 'drifted'
      return JSON.stringify(result)
    }
    throw new Error('unhandled stub command')
  }
  const ingressCalls = []
  const probeIngress = (config, inherited, port, observation) => {
    ingressCalls.push(config)
    if (settings.probeIngress) return settings.probeIngress(config, inherited, port, observation)
    const admitted = !settings.ingressFailure && ingressCalls.length > (settings.ingressFailures ?? 0)
    Object.assign(observation, { curlExitCode: 0, http_code: admitted ? '204' : '503' })
    return admitted
  }
  const execute = () => m.seed(f.config, out, { nonce: 'nonce', run, probeIngress, inherited: {}, now: () => clock, sleep: (ms) => { clock += ms } })
  return { settings, render, refs, state, calls, ingressCalls, run, out, execute }
}
const reject = (fn, message) => assert.throws(fn, (e) => e.message.includes(message))
export const seedCases = []
const add = (id, fn) => seedCases.push({ id, fn })
add('seed-identity-budget', (m, f) => {
  let clock = 0
  const waits = [], completed = []
  const run = (config, args, _input, inherited, options) => {
    m.checkTarget(config, { ...options, inherited, report: () => {},
      run(c, argv, input, env, limits) {
        const duration = argv[0] === 'config' ? 3400 : 0
        return timedIdentityRead(argv, limits, duration, (ms) => { clock += ms }) ?? f.run(c, argv, input, env)
      },
    })
    completed.push(clock)
  }
  const { command, timed } = m.seedTimedCommands(f.config, run, () => ({ nonce: 'nonce' }), {}, () => clock, {
    start() {},
    finish(wait) { waits.push(wait) },
  })
  assert.doesNotThrow(() => timed('outer', 60, () => timed('inner', 120, () => {
    for (let i = 0; i < 25; i++) command(['wait'])
  })))
  assert.equal(completed[17], 61_200)
  assert.equal(completed[24], 85_000)
  assert.deepEqual(waits, [
    { name: 'inner', budgetSeconds: 120, durationMs: 85_000, withinBudget: true },
    { name: 'outer', budgetSeconds: 60, durationMs: 85_000, withinBudget: false },
  ])
})
add('seed-secret-reference', (m) => {
  const forms = [ { volumes: [{ secret: { secretName: 'unknown' } }] }, { volumes: [{ projected: { sources: [{ secret: { name: 'unknown' } }] } }] }, { containers: [{ env: [{ valueFrom: { secretKeyRef: { name: 'unknown' } } }] }] }, { initContainers: [{ envFrom: [{ secretRef: { name: 'unknown' } }] }] }, { imagePullSecrets: [{ name: 'unknown' }] } ]
  for (const spec of forms) reject(() => m.discoverSecrets([object('Pod', 'pod', { spec })]), 'unknown Secret reference')
  for (const o of [object('Ingress', 'ing', { spec: { tls: [{ secretName: 'unknown' }] } }), object('Certificate', 'cert', { spec: { secretName: 'unknown' } })]) reject(() => m.discoverSecrets([o]), 'unknown Secret reference')
})
add('seed-render-secret', (m) => reject(() => m.discoverSecrets([object('Secret', 'secret')]), 'render contains Secret'))
add('seed-reference-value', (m) => reject(() => m.referencePartial(undefined, undefined, {}, []), 'missing reference value'))
add('seed-state-membership', (m) => { const paths = []; m.referencePartial(undefined, { a: 'state' }, { '.': {}, 'f:a': {} }, paths); assert.deepEqual(paths, ['["."]', '["f:a"]']) })
add('seed-fidelity', (m) => {
  const a = [apply('manager', { 'f:spec': { 'f:selector': {} } })], b = structuredClone(a)
  b[0].fieldsV1['f:spec']['f:selector']['f:one-path'] = {}
  const diff = m.fidelityDiff(a, b)
  assert.deepEqual(diff.entries[0].extra, ['["f:spec","f:selector","f:one-path"]'])
  reject(() => m.assertFidelity('Service/observed-state-producer', diff), 'STOP seed fidelity Service/observed-state-producer')
})
export function seedReleaseWithArm64(f) {
  const release = JSON.parse(readFileSync(f.config.releaseJson, 'utf8'))
  release.C0.platforms['linux/arm64'] = 'sha256:' + '7'.repeat(64)
  f.config.releaseJson = f.put('release-with-arm64.json', release)
  return release
}

const invalidImageID = (m, f, id) => {
  const { C0: release } = seedReleaseWithArm64(f)
  const [repository] = release.image.split('@')
  const refs = {
    arm64: `${repository}@${release.platforms['linux/arm64']}`,
    foreign: `${repository}@sha256:${'f'.repeat(64)}`,
    bare: release.platforms['linux/amd64'],
    wrongRepository: 'wrong/repository@' + release.platforms['linux/amd64'],
    missing: undefined,
  }
  if (id === 'arm64') {
    assert.deepEqual(m.imageIDForm(refs.arm64, release, 'linux/arm64', 'C0'), { form: 'platform-child', approved: true })
  }
  reject(() => m.assertImageID(m.imageIDForm(refs[id], release, 'linux/amd64', 'C0')), 'STOP seed imageID-form')
}
add('seed-image-id', (m, f) => {
  for (const id of ['arm64', 'foreign', 'bare', 'wrongRepository', 'missing']) invalidImageID(m, f, id)
})
add('seed-wrong-platform-child', (m, f) => invalidImageID(m, f, 'arm64'))
add('seed-foreign-child', (m, f) => invalidImageID(m, f, 'foreign'))
add('seed-live-index-form', (m, f) => {
  const release = JSON.parse(readFileSync(f.config.releaseJson))
  for (const role of ['C0', 'P0', 'C1', 'C1R', 'P1']) {
    const entry = release[role]
    const child = entry.image.split('@')[0] + '@' + entry.platforms['linux/amd64']
    assert.deepEqual(m.imageIDForm(child, entry, 'linux/amd64', role), { form: 'platform-child', approved: true })
    assert.deepEqual(m.imageIDForm(entry.image, entry, 'linux/amd64', role), { form: 'index', approved: false })
  }
  const s = seedFixture(m, f)
  s.settings.useIndex = true
  reject(s.execute, 'STOP seed imageID-form')
  assert.deepEqual(seedRecord(s).imageIDs.map(({ form, approved }) => ({ form, approved })), [{ form: 'index', approved: false }])
})
add('seed-marker-first', (m, f) => {
  const s = seedFixture(m, f); s.execute()
  m.deleteCreatedObjects(f.config, join(s.out, 'created-objects.json'), 'nonce', s.run)
  assert.equal(s.state.size, 0)
  assert.ok(s.calls.filter((c) => c.args[0] === 'delete').at(-1).args.includes('/api/v1/namespaces/kube-system/configmaps/ok170-rehearsal-marker'))
  for (const records of [[], [{ kind: 'Namespace', name: ns, uid: 'x' }], [{ kind: 'ConfigMap', name: 'ok170-rehearsal-marker', namespace: 'kube-system' }]]) reject(() => m.assertMarkerFirst(records, 'nonce'), 'marker must be records[0]') })
add('seed-pull-secret', (m, f) => reject(() => m.seed(f.config, join(f.dir, 'out'), { nonce: 'nonce', run: () => { throw new Error('offline boundary') } }), 'pull secret unsupported'))
add('seed-nonce', (m, f) => {
  delete f.config.pullSecretFile
  const saved = process.env.OK170_RUN_NONCE
  try {
    delete process.env.OK170_RUN_NONCE
    for (const nonce of [undefined, '', ' \n\t']) reject(() => m.seed(f.config, join(f.dir, 'out'), { nonce, run: () => { throw new Error('offline boundary') } }), 'marker nonce required')
  } finally {
    if (saved === undefined) delete process.env.OK170_RUN_NONCE
    else process.env.OK170_RUN_NONCE = saved
  }
})
add('seed-output', (m, f) => { delete f.config.pullSecretFile; reject(() => m.seed(f.config, f.dir, { nonce: 'nonce' }), 'output exists') })
add('seed-reference-inventory', (m, f) => { f.put('objects.json', { kind: 'List', items: [] }); f.put('fields-only.json', []); reject(() => m.loadReferences(f.config), 'reference inventory') })
add('seed-namespace', (m, f) => { const s = seedFixture(m, f); s.render.shift(); reject(s.execute, 'Namespace openkubes-console render') })
add('seed-prerequisite', (m, f) => { const s = seedFixture(m, f); s.settings.notReady = true; reject(s.execute, 'ClusterIssuer/ok-shared-internal-ca') })
add('seed-reference-object', (m, f) => {
  const s = seedFixture(m, f)
  delete s.refs.find((o) => o.kind === 'ConfigMap').metadata.managedFields
  f.put('objects.json', { kind: 'List', items: s.refs.filter((o) => o.kind !== 'Service') })
  reject(s.execute, 'reference object or managedFields')
})
add('seed-replicas', (m, f) => { const s = seedFixture(m, f); s.settings.badReplicas = true; reject(s.execute, 'replicas ok-console') })
add('seed-pods', (m, f) => { const s = seedFixture(m, f); s.settings.badPods = true; reject(s.execute, 'Pod count ok-console') })
export function assertPrivateOutput(m, f, s) {
  for (const name of readdirSync(s.out)) {
    const raw = readFileSync(join(s.out, name), 'utf8')
    for (const value of ['planted-client-secret-170', 'planted-subject-mapping-170', 'planted-oidc-ca-170', 'planted-ingress-ca-170', 'planted-password-170']) assert.ok(!raw.includes(value), name + ' must be value-free')
  }
  assert.equal(existsSync(join(s.out, 'client')), false)
}

export const liveSeedCases = [
  { id: 'seed-retry-record', fn(m, f) {
    const s = seedFixture(m, f)
    s.settings.ingressFailures = 1
    const record = s.execute()
    assert.equal(s.ingressCalls.length, 2)
    assert.ok(!Object.hasOwn(record, 'failedStep'))
    assert.deepEqual(record.waits.at(-1), {
      name: 'Ingress admitted', budgetSeconds: 180, durationMs: 1000, withinBudget: true, curlExitCode: 0, http_code: '204',
    })
  } },
  { id: 'seed-final-call', fn(m, f) { const s = seedFixture(m, f); s.settings.corruptValues = true; reject(s.execute, 'STOP seed final values ConfigMap/observed-state-producer-cluster-observations /data/observations.json'); const r = readFileSync(join(s.out, 'seed-record.json'), 'utf8'); assert.equal(JSON.parse(r).failedStep, 'final values'); assert.ok(!r.includes('value-must-not-be-logged')) } },
  { id: 'seed-restore-test', fn(m, f) { const s = seedFixture(m, f); s.settings.restoreRace = true; assert.throws(s.execute, /JSON patch test/); assert.equal(s.state.get('Deployment/ok-console').spec.template.spec.containers[0].env.length, 4) } },
  { id: 'seed-managed-fields', fn(m, f) {
    const s = seedFixture(m, f)
    assert.doesNotThrow(s.execute)
    const reads = s.calls.filter((c) => c.args[0] === 'get' && c.args.includes('json') && m.referenceNames.some((name) => name.split('/')[1] === c.args[1]?.split('/')[1]))
    assert.ok(reads.length > 5)
    assert.ok(reads.every((c) => c.args.includes('--show-managed-fields')))
  } },
  { id: 'seed-fresh-index', fn(m, f) {
    const s = seedFixture(m, f); s.settings.reorder = true
    try { s.execute() } catch (e) { assert.ok(e.message.startsWith('STOP seed final values'), e.message) }
    const patches = s.calls.filter((c) => c.args[0] === 'patch' && c.args.includes('--field-manager=kubectl-set'))
    assert.equal(patches.length, 8)
    for (const c of patches.filter((c) => JSON.parse(c.input).at(-1).op === 'remove')) {
      const ops = JSON.parse(c.input), op = ops.at(-1)
      assert.ok(ops.some((t) => t.op === 'test' && t.path === op.path + '/name'))
    }
    const env = s.state.get('Deployment/ok-console').spec.template.spec.containers[0].env
    assert.equal(new Set(env.map((e) => e.name)).size, 5)
    assert.equal(env.find((e) => e.name === 'OK_CONSOLE_TENANT_ID').value, 'platform')
  } },
  { id: 'seed-patch-test', fn(m, f) { const s = seedFixture(m, f); s.settings.race = true; assert.throws(s.execute, /JSON patch test/); assert.equal(s.state.get('Deployment/ok-console').spec.template.spec.containers[0].env.length, 5) } },
  { id: 'seed-distroless', fn(m, f) { const s = seedFixture(m, f); s.execute(); const pod = JSON.parse(s.calls.find((c) => c.args[0] === 'apply' && JSON.parse(c.input).kind === 'Pod').input); assert.equal(pod.spec.containers[0].command[0], '/nodejs/bin/node'); const execs = s.calls.filter((c) => c.args[0] === 'exec'); assert.equal(execs.length, 1); for (const c of execs) assert.equal(c.args[c.args.indexOf('--') + 1], '/nodejs/bin/node') } },
  { id: 'seed-patch-cleanup', fn(m, f) { const s = seedFixture(m, f); s.execute(); for (const c of s.calls.filter((c) => c.args[0] === 'patch')) { const file = c.args.find((a) => a.startsWith('--patch-file=')).slice(13); assert.equal(existsSync(file), false); assert.equal(existsSync(join(file, '..')), false) } } },
  { id: 'seed-failed-step', fn(m, f) { const s = seedFixture(m, f); s.settings.patchFailure = true; assert.throws(s.execute); const record = readFileSync(join(s.out, 'seed-record.json'), 'utf8'); assert.match(JSON.parse(record).failedStep, /^ownership patch kubectl-set /); assert.ok(!record.includes('planted-')); for (const c of s.calls.filter((c) => c.args[0] === 'patch')) { const file = c.args.find((a) => a.startsWith('--patch-file=')).slice(13); assert.equal(existsSync(file), false); assert.equal(existsSync(join(file, '..')), false) } } },
]

add('seed-final-values', (m) => {
  const expected = object('Deployment', 'ok-console', { spec: { env: [{ name: 'A', value: 'one' }, { name: 'B', value: 'two' }] } })
  m.assertFinalValues(expected, structuredClone(expected))
  // Top-level user fields outside spec/data are values too.
  for (const [kind, field, a, b] of [['ServiceAccount', 'automountServiceAccountToken', false, true], ['Role', 'rules', [{ verbs: ['get'] }], [{ verbs: ['get', 'list'] }]], ['RoleBinding', 'roleRef', { name: 'a' }, { name: 'b' }], ['RoleBinding', 'subjects', [{ name: 'a' }], [{ name: 'b' }]]]) {
    reject(() => m.assertFinalValues(object(kind, 'x', { [field]: a }), object(kind, 'x', { [field]: b })), `STOP seed final values ${kind}/x /${field}`)
    reject(() => m.assertFinalValues(m.finalProjection(object(kind, 'x', { [field]: a })), m.finalProjection(object(kind, 'x', { [field]: b }))), `STOP seed final values ${kind}/x /${field}`)
  }
  for (const [field, value] of Object.entries({ spec: { a: 1 }, data: { a: 'one' }, binaryData: { a: 'b25l' }, immutable: true })) {
    const a = object('ConfigMap', 'values', { [field]: value })
    for (const b of [object('ConfigMap', 'values'), object('ConfigMap', 'values', { [field]: null }), object('ConfigMap', 'values', { [field]: [] })]) reject(() => m.assertFinalValues(a, b), 'STOP seed final values ConfigMap/values /' + field)
    // A path only the server added passes while no manager owns it (status entries never count).
    m.assertFinalValues(object('ConfigMap', 'values'), a)
    m.assertFinalValues(object('ConfigMap', 'values'), { ...a, metadata: { ...a.metadata, managedFields: [update('controller', { ['f:' + field]: {} }, 'status')] } })
  }
  for (const [field, value] of Object.entries({ labels: { a: 'one' }, annotations: { a: 'one' }, finalizers: ['one', 'two'], ownerReferences: [{ uid: 'one' }] })) {
    const a = object('ConfigMap', 'values'); a.metadata[field] = value
    reject(() => m.assertFinalValues(a, object('ConfigMap', 'values')), 'STOP seed final values ConfigMap/values /metadata/' + field)
    m.assertFinalValues(object('ConfigMap', 'values'), a)
  }
  // A longer actual list is a value mismatch, never a server-only item, even when nothing owns the extra item.
  reject(() => m.assertFinalValues(object('ConfigMap', 'values', { spec: { list: ['a'] } }), object('ConfigMap', 'values', { spec: { list: ['a', 'b'] } })), 'STOP seed final values ConfigMap/values /spec/list')

  for (const env of [[{ name: 'A', value: 'wrong' }, expected.spec.env[1]], [...expected.spec.env].reverse(), [...expected.spec.env, expected.spec.env[0]], [], null, {}]) reject(() => m.assertFinalValues(expected, { ...expected, spec: { env } }), 'STOP seed final values Deployment/ok-console /spec/env')
})
// guard: seed-final-server-owned. A server-only path that a manager owns STOPs, naming the path and owners.
add('seed-final-server-owned', (m) => {
  for (const [field, value] of Object.entries({ spec: { a: 1 }, data: { a: 'one' }, binaryData: { a: 'b25l' }, immutable: true })) {
    const a = object('ConfigMap', 'values', { [field]: value })
    a.metadata.managedFields = [apply('ok-172-live', { ['f:' + field]: {} }), update('kubectl-edit', { ['f:' + field]: {} })]
    reject(() => m.assertFinalValues(object('ConfigMap', 'values'), a), 'STOP seed final values ConfigMap/values server-only path owned /' + field + ' by ok-172-live,kubectl-edit')
  }
  const labelled = object('ConfigMap', 'values'); labelled.metadata.labels = { 'a/b': 'one', c: 'two' }
  labelled.metadata.managedFields = [apply('ok-172-live', { 'f:metadata': { 'f:labels': { 'f:a/b': {} } } })]
  reject(() => m.assertFinalValues(object('ConfigMap', 'values', { metadata: { name: 'values', namespace: ns, labels: { c: 'two' } } }), labelled), 'STOP seed final values ConfigMap/values server-only path owned /metadata/labels/a~1b by ok-172-live')
  // Ownership is read from the live object (third argument): a projection carries no managedFields.
  const live = object('ConfigMap', 'values', { data: { a: 'one' } }); live.metadata.managedFields = [apply('ok-172-live', { 'f:data': { 'f:a': {} } })]
  const projected = object('ConfigMap', 'values', { data: { a: 'one' } })
  m.assertFinalValues(object('ConfigMap', 'values'), projected)
  reject(() => m.assertFinalValues(object('ConfigMap', 'values'), projected, live), 'server-only path owned /data by ok-172-live')
})
add('seed-owned-by', (m) => {
  const o = { metadata: { finalizers: ['x', 'y'], annotations: { rev: '1' } }, spec: { a: 1, b: 2, selector: { app: 'p' }, ports: [{ port: 80, protocol: 'TCP', nodePort: 30080 }], containers: [{ name: 'a', image: 'i' }, { name: 'b', image: 'j', imagePullPolicy: 'Always' }], list: [{ z: 1 }] } }
  const entries = [
    apply('map', { 'f:spec': { 'f:a': {} } }),
    apply('keyed', { 'f:spec': { 'f:containers': { 'k:{"name":"b"}': { '.': {}, 'f:name': {}, 'f:image': {} } }, 'f:ports': { 'k:{"port":80,"protocol":"TCP"}': { '.': {}, 'f:port': {}, 'f:protocol': {} } } } }),
    apply('set', { 'f:metadata': { 'f:finalizers': { 'v:"x"': {} } } }),
    apply('index', { 'f:spec': { 'f:list': { 'i:0': { 'f:z': {} } } } }),
    apply('atomic', { 'f:spec': { 'f:selector': {} } }),
    update('kube-controller-manager', { 'f:metadata': { 'f:annotations': { '.': {}, 'f:rev': {} } } }, 'status'),
  ]
  const owners = (...path) => m.ownedBy(o, entries, path)
  assert.deepEqual(owners('spec', 'a'), ['map'])
  assert.deepEqual(owners('spec', 'b'), [])
  assert.deepEqual(owners('spec'), ['map', 'keyed', 'index', 'atomic'])
  assert.deepEqual(owners('spec', 'containers', '1', 'image'), ['keyed'])
  assert.deepEqual(owners('spec', 'containers', '1', 'imagePullPolicy'), [])
  assert.deepEqual(owners('spec', 'containers', '0', 'image'), [])
  assert.deepEqual(owners('spec', 'ports', '0', 'protocol'), ['keyed'])
  assert.deepEqual(owners('spec', 'ports', '0', 'nodePort'), [])
  // i: tokens are positions, not values: a duplicate value at another index is not owned.
  assert.deepEqual(m.ownedBy({ spec: { list: ['x', 'x'] } }, [apply('index', { 'f:spec': { 'f:list': { 'i:0': {} } } })], ['spec', 'list', '1']), [])
  assert.deepEqual(m.ownedBy({ spec: { list: ['x', 'x'] } }, [apply('index', { 'f:spec': { 'f:list': { 'i:0': {} } } })], ['spec', 'list', '0']), ['index'])
  assert.deepEqual(owners('metadata', 'finalizers', '0'), ['set'])
  assert.deepEqual(owners('metadata', 'finalizers', '1'), [])
  assert.deepEqual(owners('spec', 'list', '0', 'z'), ['index'])
  assert.deepEqual(owners('spec', 'selector', 'app'), ['atomic'])
  assert.deepEqual(owners('spec', 'selector', 'app', 'deeper'), ['atomic'])
  assert.deepEqual(owners('metadata', 'annotations', 'rev'), [])
  assert.deepEqual(m.ownedBy(o, [{ ...entries.at(-1), subresource: undefined }], ['metadata', 'annotations', 'rev']), ['kube-controller-manager'])
  for (const none of [undefined, []]) assert.deepEqual(m.ownedBy(o, none, ['spec', 'a']), [])
})
add('seed-update-key', (m, f) => { const s = seedFixture(m, f); s.render[1].spec.template.spec.containers[0].env.push({ name: 'OK_CONSOLE_TENANT_ID', value: 'duplicate' }); reject(s.execute, 'Update list key') })

// Missing, null and non-list live values all stop before a patch can be submitted.
liveSeedCases.push({ id: 'seed-live-key-shapes', timeout: 15000, fn(m, f) {
  for (const list of [[], null, {}]) {
    const s = seedFixture(m, f); s.settings.liveList = list
    reject(s.execute, 'STOP seed Update list key')
    assert.equal(s.calls.filter((c) => c.args[0] === 'patch').length, 0)
    rmSync(s.out, { recursive: true, force: true })
  }
} })

// Server defaults, allocated clusterIP, CNPG webhook defaults and the Namespace label/finalizer are unowned
// server-only paths: the seed passes final values and reaches the runtime inventory and Ingress probe.
const seedRecord = (s) => JSON.parse(readFileSync(join(s.out, 'seed-record.json'), 'utf8'))
liveSeedCases.push({ id: 'seed-final-server-defaults', fn(m, f) {
  const s = seedFixture(m, f); s.settings.serverDefaults = true
  const record = s.execute()
  assert.ok(!Object.hasOwn(record, 'failedStep'))
  assert.equal(record.imageIDs.length, 3)
  assert.deepEqual(s.ingressCalls, [f.config])
  const read = (r) => JSON.parse(s.run(f.config, ['get', r, '-n', ns, '--show-managed-fields', '-o', 'json'], undefined, {}, {}))
  assert.equal(read('Service/observed-state-producer').spec.clusterIP, '10.43.0.17')
  assert.equal(read('Deployment/ok-console').metadata.annotations['deployment.kubernetes.io/revision'], '2')
  assert.equal(read('Cluster.postgresql.cnpg.io/ok-console-db').spec.storage.resizeInUseVolumes, true)
  assert.equal(read('Namespace/' + ns).metadata.labels['kubernetes.io/metadata.name'], ns)
} })
liveSeedCases.push({ id: 'seed-final-server-defaults-image', fn(m, f) {
  const s = seedFixture(m, f), release = JSON.parse(readFileSync(f.config.releaseJson, 'utf8'))
  s.settings.serverDefaults = true; s.settings.badImage = release.C1.image
  reject(s.execute, 'STOP seed imageID-form')
  assert.equal(seedRecord(s).failedStep, 'runtime inventory')
} })
liveSeedCases.push({ id: 'seed-final-server-defaults-owned', fn(m, f) {
  const s = seedFixture(m, f); s.settings.serverDefaults = true; s.settings.ownedDefault = 'Cluster'
  reject(s.execute, 'STOP seed final values Cluster/ok-console-db server-only path owned /spec/storage/resizeInUseVolumes by ok-172-live')
  assert.equal(seedRecord(s).failedStep, 'final values')
  assert.equal(seedRecord(s).imageIDs.length, 0)
} })
// Final values run before the runtime inventory (imageID) and the Ingress probe; the Namespace is checked first.
liveSeedCases.push({ id: 'seed-final-before-runtime', fn(m, f) {
  const s = seedFixture(m, f), release = JSON.parse(readFileSync(f.config.releaseJson, 'utf8'))
  s.settings.corruptValues = true; s.settings.badImage = release.C1.image
  reject(s.execute, 'STOP seed final values ConfigMap/observed-state-producer-cluster-observations /data/observations.json')
  assert.equal(seedRecord(s).failedStep, 'final values')
  assert.equal(seedRecord(s).imageIDs.length, 0)
} })
liveSeedCases.push({ id: 'seed-final-namespace-before-runtime', fn(m, f) {
  const s = seedFixture(m, f), release = JSON.parse(readFileSync(f.config.releaseJson, 'utf8'))
  s.settings.serverDefaults = true; s.settings.badNamespace = true; s.settings.badImage = release.C1.image
  reject(s.execute, 'STOP seed final values Namespace/openkubes-console /metadata/labels/app.kubernetes.io~1name')
  assert.equal(seedRecord(s).failedStep, 'final values Namespace/openkubes-console')
  assert.equal(seedRecord(s).imageIDs.length, 0)
} })
liveSeedCases.push({ id: 'seed-final-namespace-before-ingress', fn(m, f) {
  const s = seedFixture(m, f); s.settings.badNamespace = true
  reject(s.execute, 'STOP seed final values Namespace/openkubes-console /metadata/labels/app.kubernetes.io~1name')
  assert.equal(seedRecord(s).failedStep, 'final values Namespace/openkubes-console')
  assert.equal(s.ingressCalls.length, 0)
} })

const consoleHost = 'console.ok-shared.internal'
const keycloakHost = 'keycloak.ok-shared.internal'
const issuer = 'https://keycloak.ok-shared.internal/realms/openkubes'
const discovery = JSON.stringify({ issuer })
const probeTimeout = 13_000

function probeCertificates(dir, san, wrongCa) {
  for (const name of ['ca', 'server', ...(wrongCa ? ['foreign-ca'] : [])]) {
    execFileSync('openssl', ['req', '-new', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1',
      '-nodes', '-keyout', name + '.key', '-out', name + '.csr', '-subj', '/CN=' + name],
    { cwd: dir, stdio: 'ignore' })
    const selfSigned = name !== 'server'
    issueTestCertificate({
      root: dir, name, issuer: selfSigned ? name : 'ca', selfSigned,
      extensions: selfSigned ? 'basicConstraints=critical,CA:TRUE\nkeyUsage=critical,keyCertSign,cRLSign\n'
        : 'basicConstraints=CA:FALSE\nsubjectAltName=DNS:' + san + '\nextendedKeyUsage=serverAuth\n',
    })
  }
  return {
    caFile: join(dir, wrongCa ? 'foreign-ca.crt' : 'ca.crt'),
    tls: { key: readFileSync(join(dir, 'server.key')), cert: readFileSync(join(dir, 'server.crt')) },
  }
}

async function withProbeServer(tls, respond, run) {
  const sockets = new Set()
  const requests = []
  const server = createServer(tls, (req, res) => {
    requests.push([req.method, req.url, req.headers.host, req.socket.servername])
    respond(res, [...sockets].find((socket) => socket.remotePort === req.socket.remotePort))
  })
  server.on('connection', (socket) => {
    sockets.add(socket)
    socket.once('close', () => sockets.delete(socket))
  })
  try {
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    await run(server.address().port, requests)
  } finally {
    for (const socket of sockets) socket.destroy()
    await new Promise((resolve) => server.close(resolve))
  }
}

function runProbe(args, env, input) {
  return new Promise((resolve, reject) => {
    const child = execFile(process.execPath, args, { env, timeout: probeTimeout, killSignal: 'SIGKILL' },
      (error, stdout) => {
        if (error && !error.killed && typeof error.code !== 'number') reject(error)
        else resolve({ status: error ? (error.killed ? null : error.code) : 0, stdout })
      })
    if (input !== undefined) {
      child.stdin.on('error', reject)
      child.stdin.end(input)
    }
  })
}

function runIngress(m, config, env, port) {
  // The synchronous driver probe must run in a separate process from the HTTPS server.
  const script = `import { ingressAdmitted } from ${JSON.stringify(m.seedModuleUrl)}
const observation = {}
let admitted, stop
try { admitted = ingressAdmitted(${JSON.stringify(config)}, process.env, ${port}, observation) }
catch (error) { stop = error.message }
console.log(JSON.stringify({ admitted, stop, ...observation }))`
  return runProbe(['--input-type=module', '-e', script], env)
}

export const seedProbeCases = []
const ingressCase = (id, respond, admitted, { wrongCa = false, san = consoleHost, deadline = false } = {}) => {
  seedProbeCases.push({ id, timeout: 15_000, async fn(m, f) {
    const { caFile, tls } = probeCertificates(f.dir, san, wrongCa)
    const env = { PATH: process.env.PATH }
    const config = { ingressAddress: '127.0.0.1', ingressCaFile: caFile }
    await withProbeServer(tls, respond, async (port, requests) => {
      const start = performance.now()
      const result = await runIngress(m, config, env, port)
      assert.equal(result.status, 0, id + ' probe process must finish')
      assert.equal(JSON.parse(result.stdout).admitted, admitted, id + ' admission')
      if (deadline) assert.ok(performance.now() - start < 12_500, id + ' must honor curl max-time')
      const request = ['GET', '/health/live', consoleHost + ':' + port, consoleHost]
      assert.deepEqual(requests, wrongCa || san !== consoleHost ? [] : [request], id + ' request')
    })
  } })
}
const statusResponse = (status) => (res) => res.writeHead(status).end()
const stall = (res) => { res.writeHead(200, { 'Content-Length': '100' }); res.flushHeaders() }
ingressCase('seed-ingress-204', statusResponse(204), true)
ingressCase('seed-ingress-200', statusResponse(200), false)
ingressCase('seed-ingress-503', statusResponse(503), false)
ingressCase('seed-ingress-aborted-204', (res, socket) => {
  // curl treats a complete 204 as bodyless. Abort after it has parsed 204, during the header block.
  res.socket.write('HTTP/1.1 204 No Content\r\nContent-Length: 100\r\n')
  setTimeout(() => socket.resetAndDestroy(), 200)
}, false)
ingressCase('seed-ingress-wrong-ca', statusResponse(204), false, { wrongCa: true })
ingressCase('seed-ingress-san-mismatch', statusResponse(204), false, { san: 'foreign.internal' })
ingressCase('seed-ingress-stall', stall, false, { deadline: true })

seedProbeCases.push({ id: 'seed-ingress-proxy', timeout: 15_000, async fn(m, f) {
  const { caFile, tls } = probeCertificates(f.dir, consoleHost, false)
  const config = { ingressAddress: '127.0.0.1', ingressCaFile: caFile }
  await withProbeServer(tls, statusResponse(503), async (port, configured) => {
    await withProbeServer(tls, statusResponse(204), async (decoyPort, decoy) => {
      const proxy = createHttpServer()
      const tunnels = new Set()
      let connectCount = 0
      proxy.on('connect', (_request, socket, head) => {
        connectCount++
        tunnels.add(socket)
        const upstream = connect(decoyPort, '127.0.0.1', () => {
          socket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
          upstream.write(head)
          upstream.pipe(socket)
          socket.pipe(upstream)
        })
        socket.on('error', () => upstream.destroy())
        upstream.on('error', () => socket.destroy())
        socket.once('close', () => { tunnels.delete(socket); upstream.destroy() })
      })
      try {
        proxy.listen(0, '127.0.0.1')
        await once(proxy, 'listening')
        const env = { PATH: process.env.PATH, HTTPS_PROXY: 'http://127.0.0.1:' + proxy.address().port }
        const result = await runIngress(m, config, env, port)
        assert.equal(result.status, 0)
        assert.deepEqual(JSON.parse(result.stdout), { admitted: false, curlExitCode: 0, http_code: '503' })
        assert.deepEqual(configured, [['GET', '/health/live', consoleHost + ':' + port, consoleHost]])
        assert.equal(decoy.length, 0)
        assert.equal(connectCount, 0)
      } finally {
        for (const socket of tunnels) socket.destroy()
        await new Promise((resolve) => proxy.close(resolve))
      }
    })
  })
} })

// Capture the directory inside the curl process, before the driver's cleanup runs.
export function curlRecorder(dir, { reject = false } = {}) {
  const capture = join(dir, 'curl-capture.jsonl')
  writeFileSync(join(dir, 'curl'), `#!${process.execPath}
const fs = require('node:fs')
const path = require('node:path')
const env = process.env
const rc = env.CURL_HOME && fs.statSync(path.join(env.CURL_HOME, '.curlrc'), { throwIfNoEntry: false })
const argv = process.argv.slice(2)
const index = argv.indexOf('--capath')
const caPath = index === -1 ? undefined : argv[index + 1]
const stat = caPath && fs.statSync(caPath, { throwIfNoEntry: false })
fs.appendFileSync(${JSON.stringify(capture)}, JSON.stringify({
  argv, envKeys: Object.keys(env).sort(),
  env: { PATH: env.PATH, HOME: env.HOME, CURL_HOME: env.CURL_HOME, XDG_CONFIG_HOME: env.XDG_CONFIG_HOME },
  rc: rc && { size: rc.size, mode: rc.mode & 0o777 },
  caPath, caMode: stat && (stat.mode & 0o777), caEntries: stat?.isDirectory() ? fs.readdirSync(caPath) : null,
}) + '\\n')
process.stdout.write(${JSON.stringify(reject ? '000\n' : '204\n')})
process.exitCode = ${reject ? 60 : 0}
`, { mode: 0o700, flag: 'wx' })
  return {
    calls: () => readFileSync(capture, 'utf8').trimEnd().split('\n').map((line) => JSON.parse(line)),
    exec(args, options) {
      const result = spawnSync('curl', args, { env: { ...options.env, PATH: dir }, encoding: 'utf8' })
      if (result.error) throw result.error
      if (result.status !== 0) throw Object.assign(new Error('fixture curl rejected certificate'), { code: result.status })
      return result
    },
  }
}

export function assertCurlCaPath(call, pinnedCa) {
  assert.equal(call.argv[call.argv.indexOf('--cacert') + 1], pinnedCa)
  assert.ok(call.argv.includes('--capath') && call.caPath, 'curl must have an explicit CApath')
  assert.deepEqual(call.caEntries, [], 'curl CApath must be an existing empty directory at invocation')
  assert.equal(call.caMode, 0o700, 'curl CApath must be private')
  assert.equal(existsSync(call.caPath), false, 'curl CApath must be removed after use')
}

seedProbeCases.push({ id: 'seed-ingress-curl-argv', fn(m, f) {
  const recorder = curlRecorder(f.dir)
  const config = { ingressAddress: '127.0.0.1', ingressCaFile: f.config.ingressCaFile }
  const inherited = { PATH: f.dir, HOME: f.dir, CURL_HOME: f.dir, XDG_CONFIG_HOME: f.dir, HTTPS_PROXY: 'http://127.0.0.1:1' }
  assert.equal(m.ingressAdmitted(config, inherited), true)
  const [call] = recorder.calls()
  const { argv, env, envKeys, rc } = call
  assert.deepEqual(envKeys, ['CURL_HOME', 'HOME', 'PATH', 'XDG_CONFIG_HOME'])
  assert.equal(argv[0], '-q')
  assert.ok(argv.includes('--noproxy'), '--noproxy must be present even with a minimal env')
  assert.equal(argv[argv.indexOf('--noproxy') + 1], '*')
  assert.equal(argv.at(-1), 'https://' + consoleHost + '/health/live')
  assert.deepEqual(rc, { size: 0, mode: 0o600 })
  assert.notEqual(env.CURL_HOME, f.dir)
  assert.deepEqual(env, { PATH: f.dir, HOME: env.CURL_HOME, CURL_HOME: env.CURL_HOME, XDG_CONFIG_HOME: env.CURL_HOME })
  assertCurlCaPath(call, config.ingressCaFile)
} })

seedProbeCases.push({ id: 'seed-ingress-capath', fn(m, f) {
  const recorder = curlRecorder(f.dir, { reject: true })
  const observation = {}
  assert.equal(m.ingressAdmitted(f.config, { PATH: f.dir }, 443, observation), false)
  assert.deepEqual(observation, { curlExitCode: 60, http_code: '000' })
  const [call] = recorder.calls()
  assertCurlCaPath(call, f.config.ingressCaFile)
} })

seedProbeCases.push({ id: 'seed-ingress-system-ca', timeout: 15_000, async fn(_, f) {
  const { caFile: pinnedCa, tls } = probeCertificates(f.dir, consoleHost, true)
  const systemCa = join(f.dir, 'ca.crt')
  const systemPath = join(f.dir, 'system-ca')
  const emptyPath = join(f.dir, 'empty-ca')
  mkdirSync(systemPath, { mode: 0o700 })
  mkdirSync(emptyPath, { mode: 0o700 })
  writeFileSync(join(systemPath, 'ca.crt'), readFileSync(systemCa))
  execFileSync('openssl', ['rehash', systemPath])
  execFileSync('openssl', ['verify', '-no-CAfile', '-CApath', systemPath, join(f.dir, 'server.crt')])
  const curl = promisify(execFile)
  await withProbeServer(tls, statusResponse(204), async (port, requests) => {
    const args = ['-q', '-v', '--output', '/dev/null', '--write-out', '%{http_code}', '--noproxy', '*',
      '--resolve', consoleHost + ':' + port + ':127.0.0.1', 'https://' + consoleHost + ':' + port + '/health/live']
    const options = { env: { PATH: process.env.PATH }, timeout: 5_000 }
    const control = await curl('curl', [...args, '--cacert', pinnedCa, '--capath', systemPath], options)
    assert.equal(control.stdout, '204')
    assert.ok(control.stderr.includes('CApath: ' + systemPath), 'curl must use the populated CApath')
    await assert.rejects(curl('curl', [...args, '--cacert', pinnedCa, '--capath', emptyPath], options), (error) => {
      assert.equal(error.code, 60)
      assert.equal(error.stdout, '000')
      assert.ok(error.stderr.includes('CApath: ' + emptyPath), 'curl must use the empty CApath')
      return true
    })
    assert.equal(requests.length, 1, 'only the explicitly trusted control reaches HTTP')
    console.log('PASS seed-ingress-system-ca: populated CApath HTTP 204, empty CApath exit 60 HTTP 000')
  })
} })

seedProbeCases.push({ id: 'seed-ingress-curl-enoent', fn(m, f) {
  const s = seedFixture(m, f)
  s.settings.probeIngress = (config, _inherited, port, observation) => m.ingressAdmitted(config, { PATH: f.dir }, port, observation)
  assert.throws(s.execute, { message: 'STOP seed Ingress probe curl ENOENT' })
  assert.equal(s.ingressCalls.length, 1)
  const record = seedRecord(s)
  assert.equal(record.failedStep, 'Ingress admitted')
  assert.deepEqual(record.waits.at(-1), {
    name: 'Ingress admitted', budgetSeconds: 180, durationMs: 0, withinBudget: true, curlExitCode: null, http_code: null,
  })
} })

seedProbeCases.push({ id: 'seed-ingress-curl-77', timeout: 15_000, async fn(m, f) {
  const { tls } = probeCertificates(f.dir, consoleHost, false)
  // An existing CA file with invalid content: curl reports it as exit 77 on both curl 8.5 and the ubuntu-26.04 CI curl. A missing file is a
  // usage error (exit 2) on newer curl, which checks --cacert while parsing arguments.
  const caFile = join(f.dir, 'invalid-ca.pem')
  writeFileSync(caFile, 'not a certificate\n')
  const config = { ingressAddress: '127.0.0.1', ingressCaFile: caFile }
  await withProbeServer(tls, statusResponse(204), async (port, requests) => {
    const result = await runIngress(m, config, { PATH: process.env.PATH }, port)
    assert.equal(result.status, 0)
    assert.deepEqual(JSON.parse(result.stdout), { stop: 'STOP seed Ingress probe curl 77', curlExitCode: 77, http_code: '000' })
    assert.deepEqual(requests, [])
  })
} })

const keycloakCase = (id, respond, status, { wrongCa = false, san = keycloakHost, deadline = false } = {}) => {
  seedProbeCases.push({ id, timeout: 15_000, async fn(m, f) {
    const { caFile, tls } = probeCertificates(f.dir, san, wrongCa)
    await withProbeServer(tls, respond, async (port, requests) => {
      const start = performance.now()
      const result = await runProbe(['-e', m.keycloakProbeScript('127.0.0.1', port)], process.env, readFileSync(caFile))
      assert.equal(result.status, status, id + ' exit')
      if (deadline) assert.ok(performance.now() - start < 12_500, id + ' must honor the overall deadline')
      const request = ['GET', '/realms/openkubes/.well-known/openid-configuration', keycloakHost, keycloakHost]
      assert.deepEqual(requests, wrongCa || san !== keycloakHost ? [] : [request], id + ' request')
    })
  } })
}
const discoveryResponse = (status, body = discovery) => (res) => res.writeHead(status).end(body)
keycloakCase('seed-keycloak-valid', discoveryResponse(200), 0)
keycloakCase('seed-keycloak-503', discoveryResponse(503), 2)
keycloakCase('seed-keycloak-wrong-issuer', discoveryResponse(200, JSON.stringify({ issuer: 'https://foreign.internal' })), 2)
keycloakCase('seed-keycloak-malformed-json', discoveryResponse(200, '{'), 2)
keycloakCase('seed-keycloak-truncated', (res) => {
  res.writeHead(503, { 'Content-Length': '100' })
  res.write('abc')
  setTimeout(() => res.destroy(), 200)
}, 2)
keycloakCase('seed-keycloak-stall', stall, 2, { deadline: true })
keycloakCase('seed-keycloak-drip', (res) => {
  res.writeHead(200)
  res.write('{')
  const drip = setInterval(() => res.write(' '), 500)
  res.once('close', () => clearInterval(drip))
}, 2, { deadline: true })
keycloakCase('seed-keycloak-wrong-ca', discoveryResponse(200), 2, { wrongCa: true })
keycloakCase('seed-keycloak-san-mismatch', discoveryResponse(200), 2, { san: 'foreign.internal' })

seedProbeCases.push({ id: 'seed-keycloak-stdin-deadline', timeout: 15_000, async fn(m) {
  const start = performance.now()
  // No input argument keeps the child's stdin pipe open.
  const result = await runProbe(['-e', m.keycloakProbeScript('127.0.0.1')], process.env)
  assert.equal(result.status, 2, 'open stdin must exit 2 before the outer kill timeout')
  assert.ok(performance.now() - start < 12_500, 'open stdin must honor the overall deadline')
} })
