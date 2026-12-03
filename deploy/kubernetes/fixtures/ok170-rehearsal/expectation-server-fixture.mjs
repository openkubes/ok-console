// A stateful kubectl stub, independent of the delta code. It adds defaults,
// controller revisions, and real kubectl conflict diagnostics. No expected delta
// or checkpoint result is passed to it.
import { mkdirSync, writeFileSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
export const conflictStderr = readFileSync(new URL('./conflict-stderr-1.34.1-single.txt', import.meta.url), 'utf8')
export const multiConflictStderr = readFileSync(new URL('./conflict-stderr-1.34.1.txt', import.meta.url), 'utf8')
// The same kubectl v1.34.1 diagnostic shape for the atomic Service selector co-owned by break-glass (pre-H).
export const selectorConflictStderr = conflictStderr.replace('"kubectl-rollout" using apps/v1: .spec.template.metadata.annotations.kubectl.kubernetes.io/restartedAt', '"ok-173-breakglass" using v1: .spec.selector')
const live = 'ok-172-live', bg = 'ok-173-breakglass'
const clone = (o) => structuredClone(o)
const key = (o) => `${o.kind}/${o.metadata.name}`
const owner = (manager, fieldsV1, operation = 'Apply', apiVersion = 'v1') => ({ manager, operation, apiVersion, fieldsType: 'FieldsV1', fieldsV1 })
export function serverFixture(m, dir) {
  const metadata = (name) => ({ name, namespace: 'openkubes-console' })
  const svc = { apiVersion: 'v1', kind: 'Service', metadata: metadata('observed-state-producer'), spec: { selector: { app: 'producer' }, ports: [{ port: 443, protocol: 'TCP', targetPort: 8443 }] } }
  const deployment = (name, image) => ({ apiVersion: 'apps/v1', kind: 'Deployment', metadata: metadata(name), spec: { replicas: 1, template: { spec: { containers: [{ name: 'app', image }] } } } })
  const console = deployment('ok-console', 'c0'), producer = deployment('observed-state-producer', 'p0')
  const cm = { apiVersion: 'v1', kind: 'ConfigMap', metadata: metadata('observed-state-producer-cluster-observations'), data: { 'observations.json': '{}' } }
  const consoleService = { ...clone(svc), metadata: metadata('ok-console'), spec: { selector: { app: 'console' }, ports: [{ port: 80, protocol: 'TCP', targetPort: 8080 }] } }
  const configMap = (name) => ({ apiVersion: 'v1', kind: 'ConfigMap', metadata: metadata(name), data: { fixture: name } })
  const host = 'console.ok-shared.internal'
  const ingress = {
    apiVersion: 'networking.k8s.io/v1', kind: 'Ingress', metadata: metadata('ok-console'),
    spec: { ingressClassName: 'ok-ingress', rules: [{ host }], tls: [{ hosts: [host], secretName: 'ok-console-ingress-tls' }] },
  }
  const render = [
    { apiVersion: 'v1', kind: 'Namespace', metadata: { name: 'openkubes-console', labels: { 'pod-security.kubernetes.io/enforce': 'restricted', 'unrelated/label': 'omit' } } },
    svc, console, producer, cm, consoleService, ingress,
    configMap('observed-state-producer-ownership'), configMap('ok-console-postgres-migrations'),
  ]
  const svcFields = { 'f:spec': { 'f:selector': {}, 'f:ports': { 'k:{"port":443,"protocol":"TCP"}': { '.': {}, 'f:port': {}, 'f:protocol': {}, 'f:targetPort': {} } } } }
  const deployFields = { 'f:spec': { 'f:replicas': {}, 'f:template': { 'f:spec': { 'f:containers': { 'k:{"name":"app"}': { '.': {}, 'f:name': {}, 'f:image': {} } } } } } }
  const refs = [svc, console, producer, cm].map((o) => ({ ...clone(o), metadata: { ...o.metadata, managedFields: [owner(live, o.kind === 'Service' ? svcFields : o.kind === 'Deployment' ? deployFields : { 'f:data': { 'f:observations.json': {} } }, 'Apply', o.apiVersion)] } }))
  refs[0].metadata.managedFields.push(owner(bg, { 'f:spec': { 'f:selector': {} } }))
  refs[1].metadata.annotations = { 'kubectl.kubernetes.io/restartedAt': 'captured' }
  refs[1].metadata.managedFields.push(owner('kubectl-rollout', { 'f:metadata': { 'f:annotations': { '.': {}, 'f:kubectl.kubernetes.io/restartedAt': {} } } }, 'Update', 'apps/v1'))
  // Fidelity deliberately ignores the status entry; no Pod controller is needed.
  for (const ref of refs.filter((o) => o.kind === 'Deployment')) ref.metadata.managedFields.push({ ...owner('kube-controller-manager', { 'f:status': {} }, 'Update', 'apps/v1'), subresource: 'status' })
  refs.push({ ...clone(ingress), metadata: { ...ingress.metadata, managedFields: [owner(live, { 'f:spec': { 'f:ingressClassName': {}, 'f:rules': {}, 'f:tls': {} } }, 'Apply', ingress.apiVersion)] } })
  writeFileSync(join(dir, 'objects.json'), JSON.stringify(refs.slice(1)))
  writeFileSync(join(dir, 'fields-only.json'), JSON.stringify([refs[0]]))
  const image = (o, value) => { const out = clone(o); out.spec.template.spec.containers[0].image = value; return out }
  const packages = { P0_MANIFEST: producer, P1_MANIFEST: image(producer, 'p1'), C1_UPGRADE: image(console, 'c1'), C0_ROLLBACK: console, C1_FORWARD: image(console, 'forward'), SAME_EPOCH_CONTROL: image(console, 'control'), SAME_EPOCH_RESTORE: image(console, 'c1'), WITHDRAW: { ...clone(svc), spec: { ...clone(svc.spec), selector: { fault: 'unavailable' } } }, WITHDRAW_RESTORE: svc, EMERGENCY_P_MANIFEST: image(producer, 'p0'), EMERGENCY_C_MANIFEST: image(console, 'emergency'), HANDOVER_ARTIFACT: { apiVersion: 'v1', kind: 'Service', metadata: metadata(svc.metadata.name) }, HANDOVER_UNDO_ARTIFACT: svc, EMERGENCY_C_RETRY: console, C1_UPGRADE_CONFIGMAP: cm, 'recovery/bootstrap-deployment': image(console, 'bootstrap'), 'recovery/post-recovery-deployment': image(console, 'post-recovery') }
  const calls = [], state = new Map(), partials = new Map()
  let clock = 0, coowned = true, quotaReads = 0, admissionReads = 0, tick = 0, namespaceObject, deletionReads = 0, ownershipRounds = 0, serviceReads = 0
  const pending = new Map()
  const kube = { apiVersion: 'v1', kind: 'Config', clusters: [{ name: 'cluster', cluster: { server: 'https://192.0.2.1:6443', 'certificate-authority-data': 'Zml4dHVyZQ==' } }], users: [{ name: 'user', user: { token: 'fixture' } }], contexts: [{ name: 'ok-shared-admin@ok-shared', context: { cluster: 'cluster', user: 'user' } }], 'current-context': 'ok-shared-admin@ok-shared' }
  const output = join(dir, 'out'), config = { reviewedCheckout: dir, referenceFieldsDir: dir, kubeconfig: join(dir, 'kube.json'), expectedServer: 'https://192.0.2.1:6443', expectedKubeSystemUid: 'expected-uid', nodePrefix: 'ok170-', forbiddenServers: ['https://192.0.2.2:6443'] }
  writeFileSync(config.kubeconfig, JSON.stringify(kube))
  const f = { packages, render, refs, config, calls, state, output, options: { nonce: 'marker-one', scratchLabel: 'one', inherited: {}, now: () => clock, sleep: () => { clock += 1000 }, log: (text) => calls.push({ log: text }) }, fault: '', recovery: 'rendered', verifierDrift: new Set() }
  const result = (o) => ({ status: 0, stderr: '', stdout: JSON.stringify(o) })
  const merge = (a, b) => {
    if (Array.isArray(b)) {
      if (isDeepStrictEqual(a, b)) return clone(b)
      const out = clone(a ?? [])
      for (const item of b) { const index = out.findIndex((x) => item.name ? x.name === item.name : item.port ? x.port === item.port && x.protocol === item.protocol : false); if (index < 0) out.push(clone(item)); else out[index] = merge(out[index], item) }
      return out
    }
    if (b && typeof b === 'object') { const out = clone(a ?? {}); for (const [k, v] of Object.entries(b)) out[k] = k === 'selector' ? clone(v) : merge(out[k], v); return out }
    return b
  }
  const run = (_c, args, input) => {
    const patchFile = args.find((a) => a.startsWith('--patch-file='))?.slice('--patch-file='.length)
    const o = patchFile ? JSON.parse(readFileSync(patchFile, 'utf8')) : input && JSON.parse(input), dry = args.includes('--dry-run=server'), manager = args.find((a) => a.startsWith('--field-manager='))?.split('=')[1]
    const resource = args[1]?.replace(/^(Deployment|Service|ConfigMap|Ingress)\.[^/]+\//, '$1/')
    calls.push({ args, object: o && clone(o) })
    if (args[0] === 'config') return result(kube)
    if (args[1] === 'namespace' && args[2] === 'kube-system') return { status: 0, stderr: '', stdout: 'expected-uid' }
    if (args[1] === 'nodes') return result({ items: [{ metadata: { name: 'ok170-node' } }] })
    if (args[1] === 'configmap') return result({ data: { runNonce: f.fault === 'marker' ? 'other' : 'marker-one' } })
    if (args[0] === 'get' && args[1] === 'IngressClass/ok170-scratch-no-controller') {
      if (f.fault === 'ingress-class-denied') return { status: 1, stderr: 'Forbidden', stdout: '' }
      return { status: 0, stderr: '', stdout: f.fault === 'ingress-class-exists' ? 'ingressclass.networking.k8s.io/ok170-scratch-no-controller\n' : '' }
    }
    if (args[0] === 'get' && args[1]?.startsWith('Namespace/')) {
      if (f.fault === 'namespace-existing' && !namespaceObject) return result({ metadata: { uid: 'foreign' } })
      if (f.fault === 'cleanup-read' && deletionReads) return { status: 1, stderr: 'denied' }
      if (deletionReads && f.fault !== 'cleanup-timeout' && deletionReads++ >= 3) namespaceObject = undefined
      return namespaceObject ? result(namespaceObject) : { status: 0, stderr: '', stdout: '' }
    }
    if (args[0] === 'kustomize') return { status: 0, stderr: '', stdout: (args[1].endsWith('ok-shared-breakglass') ? [svc] : f.render).map((o) => JSON.stringify(o)).join('\n---\n') }
    if (args[0] === 'create') {
      const created = { ...o, metadata: { ...o.metadata, ...(f.fault === 'uid' ? {} : { uid: 'scratch-' + f.options.scratchLabel }) } }
      if (o.kind === 'Namespace') {
        namespaceObject = created
        if (f.fault === 'create-timeout') return { status: null, error: { code: 'ETIMEDOUT' }, stderr: '' }
      }
      return result(created)
    }
    if (args[0] === 'delete') { deletionReads = 1; return ['cleanup', 'rejection-cleanup'].includes(f.fault) ? { status: 1, stderr: 'denied' } : result({ deleted: true }) }
    if (args[0] === 'get' && args[1] === 'ResourceQuota/no-pods') return result({ status: { hard: { pods: quotaReads++ < (f.fault === 'quota' ? Infinity : 1) ? '1' : '0' } } })
    if (args[0] === 'get') {
      const current = state.get(resource)
      const reference = refs.find((r) => key(r) === resource)
      if (f.fault === 'fidelity' || f.fault === 'two-rounds' && (ownershipRounds < 3 || clock < 98500)) current.metadata.managedFields = []
      else if (f.fault === 'two-rounds' && reference) current.metadata.managedFields = clone(reference.metadata.managedFields.filter((e) => coowned || e.manager !== bg))
      if (resource === key(svc) && ++serviceReads >= 4 && f.fault === 'pre-owners') current.metadata.managedFields = current.metadata.managedFields.filter((e) => e.manager !== bg)
      // Fresh controller metadata changes on every GET and is retained by dry-run.
      current.metadata.resourceVersion = String(++tick)
      const update = pending.get(resource)
      if (update && ++update.reads >= 2 && f.fault !== 'deployment-settle') {
        current.metadata.annotations = { ...current.metadata.annotations, 'deployment.kubernetes.io/revision': String(current.metadata.generation) }
        current.status = { observedGeneration: current.metadata.generation }
        pending.delete(resource)
      }
      admissionReads++
      return result(current)
    }
    if (args[0] === 'patch') {
      const current = state.get(resource)
      for (const op of o) {
        const path = op.path.slice(1).split('/').map((s) => s.replaceAll('~1', '/').replaceAll('~0', '~')); let target = current
        for (const p of path.slice(0, -1)) target = target[p]
        if (op.op === 'test') { if (!isDeepStrictEqual(target[path.at(-1)], op.value)) throw new Error('JSON patch test'); continue }
        if (op.op === 'remove') delete target[path.at(-1)]; else target[path.at(-1)] = clone(op.value)
      }
      return result(current)
    }
    const objectKey = key(o), before = state.get(objectKey)
    if (dry && f.fault === 'success-warning') return { ...result(before), stderr: 'Warning: success is not gate success\n' }
    if (dry && f.fault === 'rejection') return { status: 1, stderr: 'server unavailable' }
    const changedSelector = o.kind === 'Service' && o.spec?.selector?.fault
    if (dry && (f.fault === 'single-conflict' && coowned && o.kind === 'Deployment' && o.spec.template.spec.containers[0].image === 'c1' || f.fault === 'verifier' || f.fault === 'scheduled' && o.kind === 'Deployment' && o.spec.template.spec.containers[0].image === 'p1' && !coowned || changedSelector && coowned || f.fault === 'managers')) {
      return { status: 1, stdout: '', stderr: f.fault === 'managers' ? multiConflictStderr : changedSelector && coowned ? selectorConflictStderr : conflictStderr }
    }
    let after = merge(before, o)
    if (f.listOrder && o.kind === 'Deployment' && o.metadata.name === 'ok-console' && !before) {
      const env = after.spec.template.spec.containers[0].env
      f.initialEnv = env.map((e) => e.name)
      if (env.some((e) => e.name === 'CAPTURED')) env.reverse()
    }
    if (o.kind === 'Service') after.spec = { ...after.spec, clusterIP: '10.0.0.7', sessionAffinity: 'None' }
    if (o.kind === 'Deployment') after.spec.revisionHistoryLimit = 10
    after.metadata.uid = 'uid-' + objectKey
    if (dry && f.fault === 'pre-service' && objectKey === key(svc)) after.spec.sessionAffinity = 'ClientIP'
    if (dry) {
      if (f.verifierDrift.has(objectKey)) after.metadata.labels = { 'fixture-drift': objectKey }
      if (pending.has(objectKey)) after.metadata.annotations['deployment.kubernetes.io/revision'] = 'unsettled-bump'
      if (f.fault === 'admission-uid') after.metadata.uid = 'replacement'
      // Detect a dry-run performed without the immediately preceding fresh read.
      if (!admissionReads) throw new Error('stub expected a fresh GET')
      admissionReads = 0
      return result(after)
    }
    if (manager === bg && !o.spec) {
      if (f.fault !== 'post-owners') coowned = false
      if (f.fault === 'post-projection') after.spec.selector = { changed: 'bad' }
    }
    if (objectKey === key(svc) && manager === live) ownershipRounds++
    const reference = refs.find((r) => key(r) === objectKey)
    after.metadata.managedFields = reference
      ? clone(reference.metadata.managedFields.filter((e) => (coowned || e.manager !== bg) && (!f.noStatus || !e.subresource)))
      : [owner(manager, {}, 'Apply', o.apiVersion)]
    if (f.scratchIngressStatus && o.kind === 'Ingress') after.metadata.managedFields.push({ ...owner('scratch-status', { 'f:status': {} }, 'Update', o.apiVersion), subresource: 'status' })
    const list = partials.get(objectKey) ?? []; list.push({ manager, o }); partials.set(objectKey, list)
    if (o.kind === 'Deployment') {
      after.metadata.generation = (before?.metadata.generation ?? 0) + 1
      after.status = clone(before?.status ?? { observedGeneration: 0 })
      pending.set(objectKey, { reads: 0 })
    }
    if (f.fault === 'final-values' && ownershipRounds >= 2 && o.kind === 'ConfigMap') after.data = { 'observations.json': 'corrupt' }
    state.set(objectKey, after)
    return result(after)
  }
  f.options.run = run
  f.run = () => {
    if (f.listOrder) {
      console.spec.template.spec.containers[0].env = [{ name: 'RENDERED', value: 'one' }]
      const ref = refs.find((o) => key(o) === 'Deployment/ok-console')
      ref.spec.template.spec.containers[0].env = [{ name: 'RENDERED', value: 'one' }, { name: 'CAPTURED', value: 'two' }]
      ref.metadata.managedFields[0].fieldsV1 = clone(ref.metadata.managedFields[0].fieldsV1)
      ref.metadata.managedFields[0].fieldsV1['f:spec']['f:template']['f:spec']['f:containers']['k:{"name":"app"}']['f:env'] = {
        'k:{"name":"CAPTURED"}': { '.': {}, 'f:name': {}, 'f:value': {} },
        'k:{"name":"RENDERED"}': { '.': {}, 'f:name': {}, 'f:value': {} },
      }
      writeFileSync(join(dir, 'objects.json'), JSON.stringify(refs.slice(1)))
    }
    writeFileSync(join(dir, 'fields-only.json'), JSON.stringify([refs[0]]))
    for (const packageName of ['g0-pre-h', 'g0-post-h', 'post-upgrade', 'rollback', 'forward']) {
      const p = join(dir, 'rehearsal-packages', packageName); mkdirSync(join(p, 'recovery'), { recursive: true })
      for (const [name, o] of Object.entries(packages)) writeFileSync(join(p, name + '.json'), JSON.stringify(o))
      writeFileSync(join(p, 'manifest.json'), JSON.stringify({ recovery: { status: f.recovery } }))
    }
    return m.serverExpectations(config, dir, output, f.options)
  }
  return f
}
