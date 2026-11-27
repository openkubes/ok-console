import assert from 'node:assert/strict'
import { readFileSync, writeFileSync, existsSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
const ns = 'openkubes-console'
const object = (kind, name, content = {}) => ({ apiVersion: kind === 'Deployment' ? 'apps/v1' : kind === 'Ingress' ? 'networking.k8s.io/v1' : 'v1', kind, metadata: { name, ...(kind === 'Namespace' ? {} : { namespace: ns }) }, ...content })
const apply = (manager, fieldsV1) => ({ manager, operation: 'Apply', fieldsType: 'FieldsV1', fieldsV1 })
const update = (manager, fieldsV1, subresource) => ({ manager, operation: 'Update', fieldsType: 'FieldsV1', fieldsV1, ...(subresource ? { subresource } : {}) })
const nameField = { 'f:metadata': { 'f:labels': { 'f:app.kubernetes.io/name': {} } } }
export function seedFixture(m, f) {
  delete f.config.pullSecretFile
  let clock = 0
  const settings = { missing: '', notReady: false, badFidelity: false, badImage: '', badReplicas: false, badPods: false, keycloakFailure: false, ingressFailure: false }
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
    if (ref.kind === 'Deployment') ref.metadata.managedFields.push(update('kube-controller-manager', { 'f:status': { 'f:readyReplicas': {}, 'f:replicas': {}, 'f:updatedReplicas': {} } }, 'status'))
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
    if (patchFile) { assert.equal(input, undefined); input = readFileSync(patchFile.slice('--patch-file='.length), 'utf8') }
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
      return a.includes('-o') ? JSON.stringify(current) : ''
    }
    if (a[0] === 'patch') {
      const o = lookup(a[1])
      for (const op of JSON.parse(input)) {
        const parts = op.path.slice(1).split('/').map((s) => s.replaceAll('~1', '/').replaceAll('~0', '~'))
        const last = parts.pop(); let parent = o
        for (const part of parts) parent = parent[part]
        if (Array.isArray(parent)) { if (op.op === 'remove') parent.splice(Number(last), 1); else if (op.op === 'add') parent.splice(Number(last), 0, op.value); else parent[Number(last)] = op.value }
        else if (op.op === 'remove') delete parent[last]; else parent[last] = op.value
      }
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
      if (a.includes('ok170-keycloak-probe') && settings.keycloakFailure) throw new Error('transport failure')
      if (!a.includes('ok170-keycloak-probe') && settings.ingressFailure) throw new Error('transport failure')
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
          pods.push(object('Pod', name + '-' + i, { metadata: { name: name + '-' + i, namespace: ns, labels: { 'app.kubernetes.io/name': name } }, spec: { nodeName: 'ok170-node-1', containers: [{ name: container, image: release[role].image }] }, status: { containerStatuses: [{ name: container, ready: true, imageID: settings.badImage || release[role].image.split('@')[0] + '@' + release[role].platforms['linux/amd64'] }] } }))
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
      if (reference) result.metadata.managedFields = structuredClone(reference.metadata.managedFields)
      if (settings.badFidelity && name.startsWith('Service')) result.metadata.managedFields[0].fieldsV1['f:spec']['f:selector'] = { 'f:one-path': {} }
      if (current.kind === 'Deployment') result.status = { readyReplicas: settings.badReplicas ? 0 : current.spec.replicas, updatedReplicas: current.spec.replicas, replicas: current.spec.replicas }
      return JSON.stringify(result)
    }
    throw new Error('unhandled stub command')
  }
  const execute = () => m.seed(f.config, out, { nonce: 'nonce', run, inherited: {}, now: () => clock, sleep: (ms) => { clock += ms } })
  return { settings, render, refs, state, calls, run, out, execute }
}
const reject = (fn, message) => assert.throws(fn, (e) => e.message.includes(message))
export const seedCases = []
const add = (id, fn) => seedCases.push({ id, fn })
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
add('seed-image-id', (m, f) => {
  const release = JSON.parse(readFileSync(f.config.releaseJson)).C0
  for (const id of [release.image, release.platforms['linux/amd64'], 'sha256:' + 'f'.repeat(64), 'wrong/repository@' + release.platforms['linux/amd64'], undefined]) reject(() => m.assertImageID(m.imageIDForm(id, release, 'linux/amd64')), 'STOP seed imageID-form')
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
