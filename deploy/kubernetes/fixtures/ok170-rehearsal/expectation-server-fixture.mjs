// A stateful kubectl stub, independent of the delta code. It adds defaults,
// controller revisions, and real kubectl conflict diagnostics. No expected delta
// or checkpoint result is passed to it.
import { mkdirSync, writeFileSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
export const conflictStderr = 'Warning: fixture admission warning\nerror: Apply failed with 1 conflict: conflict with "ok-173-breakglass": .spec.selector\n'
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
  const render = [{ apiVersion: 'v1', kind: 'Namespace', metadata: { name: 'openkubes-console', labels: { 'pod-security.kubernetes.io/enforce': 'restricted' } } }, svc, console, producer, cm]
  const svcFields = { 'f:spec': { 'f:selector': {}, 'f:ports': { 'k:{"port":443,"protocol":"TCP"}': { '.': {}, 'f:port': {}, 'f:protocol': {}, 'f:targetPort': {} } } } }
  const deployFields = { 'f:spec': { 'f:replicas': {}, 'f:template': { 'f:spec': { 'f:containers': { 'k:{"name":"app"}': { '.': {}, 'f:name': {}, 'f:image': {} } } } } } }
  const refs = [svc, console, producer, cm].map((o) => ({ ...clone(o), metadata: { ...o.metadata, managedFields: [owner(live, o.kind === 'Service' ? svcFields : o.kind === 'Deployment' ? deployFields : { 'f:data': { 'f:observations.json': {} } }, 'Apply', o.apiVersion)] } }))
  refs[0].metadata.managedFields.push(owner(bg, { 'f:spec': { 'f:selector': {} } }))
  refs[1].metadata.annotations = { 'kubectl.kubernetes.io/restartedAt': 'captured' }
  refs[1].metadata.managedFields.push(owner('kubectl-rollout', { 'f:metadata': { 'f:annotations': { '.': {}, 'f:kubectl.kubernetes.io/restartedAt': {} } } }, 'Update', 'apps/v1'))
  // Fidelity deliberately ignores the status entry; no Pod controller is needed.
  refs[1].metadata.managedFields.push({ ...owner('kube-controller-manager', { 'f:status': {} }, 'Update', 'apps/v1'), subresource: 'status' })
  const ingress = { apiVersion: 'networking.k8s.io/v1', kind: 'Ingress', metadata: { ...metadata('ok-console'), managedFields: [owner(live, { 'f:spec': {} }, 'Apply', 'networking.k8s.io/v1')] }, spec: {} }
  writeFileSync(join(dir, 'objects.json'), JSON.stringify([...refs.slice(1), ingress]))
  writeFileSync(join(dir, 'fields-only.json'), JSON.stringify([refs[0]]))
  const image = (o, value) => { const out = clone(o); out.spec.template.spec.containers[0].image = value; return out }
  const packages = { P0_MANIFEST: producer, P1_MANIFEST: image(producer, 'p1'), C1_UPGRADE: image(console, 'c1'), C0_ROLLBACK: console, C1_FORWARD: image(console, 'forward'), SAME_EPOCH_CONTROL: image(console, 'control'), SAME_EPOCH_RESTORE: image(console, 'c1'), WITHDRAW: { ...clone(svc), spec: { ...clone(svc.spec), selector: { fault: 'unavailable' } } }, WITHDRAW_RESTORE: svc, EMERGENCY_P_MANIFEST: image(producer, 'p0'), EMERGENCY_C_MANIFEST: image(console, 'emergency'), HANDOVER_ARTIFACT: { apiVersion: 'v1', kind: 'Service', metadata: metadata(svc.metadata.name) }, HANDOVER_UNDO_ARTIFACT: svc, EMERGENCY_C_RETRY: console, C1_UPGRADE_CONFIGMAP: cm, 'recovery/bootstrap-deployment': image(console, 'bootstrap'), 'recovery/post-recovery-deployment': image(console, 'post-recovery') }
  const calls = [], state = new Map(), partials = new Map()
  let clock = 0, coowned = true, quotaReads = 0, admissionReads = 0, tick = 0
  const output = join(dir, 'out'), config = { reviewedCheckout: dir, referenceFieldsDir: dir }
  const f = { packages, render, calls, state, output, options: { nonce: 'one', check: () => { calls.push({ args: ['check-target'] }) }, now: () => clock, sleep: () => { clock += 60000 }, log: (text) => calls.push({ log: text }) }, fault: '', recovery: 'rendered' }
  const result = (o) => ({ status: 0, stderr: '', stdout: JSON.stringify(o) })
  const merge = (a, b) => {
    if (Array.isArray(b)) {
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
    calls.push({ args, object: o && clone(o) })
    if (args[0] === 'kustomize') return { status: 0, stderr: '', stdout: (args[1].endsWith('ok-shared-breakglass') ? [svc] : f.render).map((o) => JSON.stringify(o)).join('\n---\n') }
    if (args[0] === 'create') return result({ ...o, metadata: { ...o.metadata, ...(f.fault === 'uid' ? {} : { uid: 'scratch-' + f.options.nonce }) } })
    if (args[0] === 'delete') return f.fault.includes('cleanup') ? { status: 1, stderr: 'denied' } : result({ deleted: true })
    if (args[0] === 'get' && args[1] === 'ResourceQuota/no-pods') return result({ status: { hard: { pods: quotaReads++ < (f.fault === 'quota' ? 2 : 1) ? '1' : '0' } } })
    if (args[0] === 'get') {
      const current = state.get(args[1])
      if (f.fault === 'fidelity') current.metadata.managedFields = clock < 180000 ? [] : clone(refs.find((r) => key(r) === args[1]).metadata.managedFields.filter((e) => !e.subresource))
      // Fresh controller metadata changes on every GET and is retained by dry-run.
      current.metadata.resourceVersion = String(++tick)
      if (current.kind === 'Deployment') current.metadata.annotations = { ...current.metadata.annotations, 'deployment.kubernetes.io/revision': String(tick) }
      admissionReads++
      return result(current)
    }
    if (args[0] === 'patch') {
      const current = state.get(args[1])
      for (const op of o) {
        const path = op.path.slice(1).split('/').map((s) => s.replaceAll('~1', '/').replaceAll('~0', '~')); let target = current
        for (const p of path.slice(0, -1)) target = target[p]
        if (op.op === 'remove') delete target[path.at(-1)]; else target[path.at(-1)] = op.value
      }
      current.metadata.managedFields = refs.find((r) => key(r) === args[1]).metadata.managedFields.filter((e) => !e.subresource)
      return result(current)
    }
    const objectKey = key(o), before = state.get(objectKey)
    if (dry && f.fault === 'success-warning') return { ...result(before), stderr: 'Warning: success is not gate success\n' }
    if (dry && f.fault === 'rejection') return { status: 1, stderr: 'server unavailable' }
    const changedSelector = o.kind === 'Service' && o.spec?.selector?.fault
    if (dry && (f.fault === 'single-conflict' && coowned && o.kind === 'Deployment' && o.spec.template.spec.containers[0].image === 'c1' || f.fault === 'verifier' || f.fault === 'scheduled' && o.kind === 'Deployment' && o.spec.template.spec.containers[0].image === 'p1' && !coowned || changedSelector && coowned || f.fault === 'managers')) {
      return { status: 1, stdout: '', stderr: f.fault === 'managers' ? 'Warning: fixture\nerror: Apply failed with 2 conflicts: conflicts with "a":\n- .spec.selector\nconflicts with "b": .spec.ports\n' : conflictStderr }
    }
    let after = merge(before, o)
    if (o.kind === 'Service') after.spec = { ...after.spec, clusterIP: '10.0.0.7', sessionAffinity: 'None' }
    if (o.kind === 'Deployment') after.spec.revisionHistoryLimit = 10
    after.metadata.uid = 'uid-' + objectKey
    if (dry && f.fault === 'pre-service' && o.kind === 'Service') after.spec.sessionAffinity = 'ClientIP'
    if (dry) {
      // Detect a dry-run performed without the immediately preceding fresh read.
      if (!admissionReads) throw new Error('stub expected a fresh GET')
      admissionReads = 0
      return result(after)
    }
    if (manager === bg && !o.spec) coowned = false
    const reference = refs.find((r) => key(r) === objectKey)
    after.metadata.managedFields = clone(reference.metadata.managedFields.filter((e) => !e.subresource && (coowned || e.manager !== bg)))
    const list = partials.get(objectKey) ?? []; list.push({ manager, o }); partials.set(objectKey, list)
    state.set(objectKey, after)
    return result(after)
  }
  f.options.run = run
  f.run = () => {
    for (const packageName of ['g0-pre-h', 'g0-post-h', 'post-upgrade', 'rollback', 'forward']) {
      const p = join(dir, 'rehearsal-packages', packageName); mkdirSync(join(p, 'recovery'), { recursive: true })
      for (const [name, o] of Object.entries(packages)) writeFileSync(join(p, name + '.json'), JSON.stringify(o))
      writeFileSync(join(p, 'manifest.json'), JSON.stringify({ recovery: { status: f.recovery } }))
    }
    return m.serverExpectations(config, dir, output, f.options)
  }
  return f
}
