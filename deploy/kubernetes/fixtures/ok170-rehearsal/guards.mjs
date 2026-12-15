// Shared negative cases: the deployment suite and guard-removal runner execute
// exactly the same assertions against the production modules.
import assert from 'node:assert/strict'
import { expectationCases } from './expectation-cases.mjs'
import { targetReadCases } from './target-read-cases.mjs'
import { requestTimeoutCase, processBoundCase, defaultSeedSetup } from './default-runner.mjs'
import { seedCases, liveSeedCases, seedProbeCases } from './seed-cases.mjs'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, cpSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL, fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'
const here = fileURLToPath(new URL('./', import.meta.url))
export const source = resolve(here, '../../rehearse-ok170')
// M5 campaign index. The source line is the canonical guard ID and each
// campaign checks its own case inventory before running removals.
const m5Sources = {
  'binding-cases': ['binding.mjs', 'q9.mjs', 'common.mjs'],
  'checks-cases': ['checks.mjs', 'session.mjs'],
  'phases-cases': ['phases.mjs'],
  'procedure-cases': ['procedure.mjs', 'procedure-observe.mjs', '../rehearse-ok170-disposable.sh'],
  'run-cases': ['run.mjs', 'packages.mjs', 'target.mjs', '../rehearse-ok170-disposable.sh', '../fixtures/ok170-rehearsal/mutate.mjs'],
  'session-ui-vitest': ['session-runner/runner.mjs'],
  'live-cases': ['live.mjs', 'live-config.mjs', 'session-runner/runner.mjs', 'session-runner/flows.mjs', 'session-runner/live-actions.mjs'],
}
// runner.mjs contains one inherited UI guard that is still exercised in Vitest.
export const guardCampaigns = Object.fromEntries(Object.entries(m5Sources).flatMap(([campaign, files]) =>
  files.flatMap((file) => [...readFileSync(join(source, file), 'utf8').matchAll(/\/\/ guard: ([\w-]+)/g)]
    .filter(([, id]) => file !== 'session-runner/runner.mjs'
      || (id === 'run-withdrawn-ui') === (campaign === 'session-ui-vitest'))
    .filter(([, id]) => !['packages.mjs', 'target.mjs'].includes(file) || id.startsWith('run-'))
    .filter(([, id]) => !file.endsWith('.sh') || id.startsWith(campaign === 'run-cases' ? 'run-' : 'procedure-'))
    .map(([, id]) => [id, id.startsWith('run-') && campaign !== 'session-ui-vitest' ? 'run-cases' : campaign]))))

export function uniqueMutationSite(code, { id, file, from }) {
  const offset = code.indexOf(from)
  if (!from || offset < 0 || code.indexOf(from, offset + 1) >= 0) {
    throw new Error(`mutation site must occur exactly once: ${id} in ${file}`)
  }
  return offset
}

export async function modules(directory = source) {
  return Object.assign({
    cli: resolve(directory, directory === source ? '../rehearse-ok170-disposable.sh' : 'rehearse-ok170-disposable.sh'),
    seedModuleUrl: pathToFileURL(join(directory, 'seed.mjs')).href,
  }, ...await Promise.all(['config', 'target', 'packages', 'seed', 'expectations', 'expectations-server'].map((name) => import(pathToFileURL(join(directory, `${name}.mjs`))))))
}
export const cases = [...seedCases, ...liveSeedCases, ...expectationCases, ...targetReadCases]
export const cliCases = []
const add = (id, fn) => (id.startsWith('cli-') ? cliCases : cases).push({ id, fn })
const reject = (fn, message) => assert.throws(fn, (error) => error.message.includes(message))
export function fixture(m) {
  const dir = mkdtempSync(join(tmpdir(), 'ok170-rehearse-'))
  const put = (name, value) => { const path = join(dir, name); writeFileSync(path, typeof value === 'string' ? value : JSON.stringify(value)); return path }
  const kube = { apiVersion: 'v1', kind: 'Config', clusters: [{ name: 'cluster', cluster: { server: 'https://192.0.2.1:6443', 'certificate-authority-data': 'Zml4dHVyZS1jYQ==' } }], users: [{ name: 'user', user: { token: 'planted-kube-token-170' } }], contexts: [{ name: m.context, context: { cluster: 'cluster', user: 'user' } }], 'current-context': m.context }
  const config = { kubeconfig: put('kube.json', kube), expectedServer: kube.clusters[0].cluster.server, expectedKubeSystemUid: 'expected-uid', nodePrefix: 'ok170-', forbiddenServers: ['https://192.0.2.2:6443'], liveBaseline: { kubelet: 'v1.34.1', containerd: '2.0.3' }, referenceFieldsDir: dir, releaseJson: join(here, 'release.json'), identifiersJson: join(here, 'identifiers.json'), reviewedCheckout: resolve(here, '../../../..'), oidc: { clientId: 'rehearsal-170', clientSecretFile: put('secret', 'planted-client-secret-170'), caFile: put('ca', 'planted-oidc-ca-170'), testIdentitiesFile: put('identities.json', [{ username: 'planted-identity-170', password: 'planted-password-170' }]), subjectMappingsFile: put('mappings', 'planted-subject-mapping-170') }, ingressAddress: '192.0.2.1', ingressCaFile: put('ingressca', 'planted-ingress-ca-170'), pullSecretFile: put('pull', { auths: { registry: { password: 'planted-pull-secret-170', auth: 'planted-pull-auth-170', identitytoken: 'planted-pull-identitytoken-170', username: 'public-pull-user-170' } } }) }
  put('objects.json', [])
  const configPath = put('config.json', config)
  const nodes = { items: [{ metadata: { name: 'ok170-node-1' } }] }
  const marker = { apiVersion: 'v1', kind: 'ConfigMap', metadata: { name: 'ok170-rehearsal-marker', namespace: 'kube-system', uid: 'marker-uid' }, data: { runNonce: 'nonce' } }
  const calls = []
  const run = (_config, args, input) => {
    calls.push({ args, input })
    if (args[0] === 'config') return JSON.stringify(kube)
    if (args[0] === 'create') return JSON.stringify({ ...JSON.parse(input), metadata: { ...JSON.parse(input).metadata, uid: 'created-uid' } })
    if (args.includes('kube-system') && args.includes('namespace')) return 'expected-uid'
    if (args.includes('nodes')) return JSON.stringify(nodes)
    if (args.includes('configmap') && args.includes('--ignore-not-found')) return ''
    if (args.includes('configmap')) return JSON.stringify(marker)
    if (args.includes('--raw') && args[0] === 'get') return JSON.stringify({ resources: [{ name: 'configmaps', kind: 'ConfigMap', namespaced: true }] })
    return ''
  }
  const pkg = join(dir, 'pkg'); mkdirSync(pkg)
  const manifest = { release: JSON.parse(readFileSync(config.releaseJson)), GATE_SHA256: 'gate', checkpoint: 'g0', ownership: 'pre-h', overlay: 'ok-shared-live', artifactOverlay: 'ok-shared-live', verifierInputs: { artifactsOnly: false, ...Object.fromEntries(m.inputNames.map((name) => [name, name + '.json'])) }, recovery: { status: 'blocked' } }
  const writePackage = () => {
    writeFileSync(join(pkg, 'manifest.json'), JSON.stringify(manifest))
    cpSync(config.identifiersJson, join(pkg, 'identifiers.json'))
    for (const name of m.inputNames) writeFileSync(join(pkg, name + '.json'), '{}')
    m.writeSums(pkg)
  }
  writePackage()
  const tools = { 'ok170-gates.mjs': { sha256: 'gate' } }
  const verify = () => m.verifyPackage(pkg, config, 'g0', 'pre-h', tools)
  const original = join(dir, 'original'), copy = join(dir, 'copy'); mkdirSync(original); mkdirSync(copy)
  const deployment = { apiVersion: 'apps/v1', kind: 'Deployment', metadata: { name: 'ok-console', namespace: 'openkubes-console' }, spec: { template: { spec: { containers: [{ name: 'console', image: 'image', env: [{ name: 'OK_CONSOLE_OIDC_CLIENT_ID', value: 'ok-console' }] }] } } } }
  const writeDeployment = (value = deployment) => {
    writeFileSync(join(original, 'C1_UPGRADE.json'), JSON.stringify(value))
    const patched = structuredClone(value)
    if (patched.spec.template.spec.containers[0]?.env?.[0]) patched.spec.template.spec.containers[0].env[0].value = config.oidc.clientId
    writeFileSync(join(copy, 'C1_UPGRADE.json'), JSON.stringify(patched))
  }
  writeDeployment()
  const prove = () => m.verifyDeviation(original, copy, config.oidc.clientId)
  return { dir, put, kube, config, configPath, nodes, marker, run, calls, pkg, manifest, writePackage, verify, original, copy, deployment, writeDeployment, prove }
}
add('target-request-timeout', requestTimeoutCase)
add('target-process-timeout', processBoundCase)
add('target-process-kill', processBoundCase)
add('config-keys', (m, f) => { f.config.extra = true; reject(() => m.validateConfig(f.config), 'config keys') })
add('config-string', (m, f) => { f.config.nodePrefix = null; reject(() => m.validateConfig(f.config), 'config string') })
add('config-forbidden', (m, f) => { f.config.forbiddenServers = {}; reject(() => m.validateConfig(f.config), 'config forbiddenServers') })
add('config-run-urls', (m, f) => { f.config.frozenRunUrls = { C1: 'https://github.com/openkubes/ok-console/actions/runs/1', C1R: 'https://github.com/openkubes/ok-console/actions/runs/2', P1: 'https://example.com/openkubes/openkubes/actions/runs/3' }; reject(() => m.validateConfig(f.config), 'config frozenRunUrls') })
add('config-url', (m, f) => { f.config.expectedServer = 'http://unsafe'; reject(() => m.validateConfig(f.config), 'config server URL') })
add('config-client', (m, f) => { f.config.oidc.clientId = 'bad client'; reject(() => m.validateConfig(f.config), 'config clientId') })
for (const [id, change, message] of [
  ['config-file', (f) => { f.config.ingressCaFile = f.dir }, 'config supplied file'],
  ['config-directory', (f) => { f.config.referenceFieldsDir = f.config.ingressCaFile }, 'config directory'],
  ['config-objects', (f) => { rmSync(join(f.dir, 'objects.json')) }, 'config objects.json'],
]) add(id, (m, f) => { change(f); f.put('changed.json', f.config); reject(() => m.loadConfig(join(f.dir, 'changed.json')), message) })
add('target-kubectl-env', (m, f) => reject(() => m.targetEnvironment(f.config, { KUBECTL_KUBERC: 'true' }), 'KUBECTL environment'))
add('target-kube-env', (m, f) => reject(() => m.targetEnvironment(f.config, { KUBECONFIG: f.config.kubeconfig + ':other' }), 'KUBECONFIG environment'))
add('target-command', (m, f) => { m.checkTarget(f.config, { setup: true, run: f.run, inherited: {} }); reject(() => m.kubectl(f.config, ['get'], undefined, { PATH: '/absent' }), 'kubectl command failed') })
for (const [id, mutate, message] of [
  ['target-counts', (d) => d.users.push(d.users[0]), 'one cluster user context'],
  ['target-context', (d) => { d.contexts[0].context.user = 'foreign' }, 'context binding'],
  ['target-insecure', (d) => { d.clusters[0].cluster['insecure-skip-tls-verify'] = true }, 'insecure TLS'],
  ['target-ca', (d) => { delete d.clusters[0].cluster['certificate-authority-data'] }, 'CA data required'],
  ['target-server', (d) => { d.clusters[0].cluster.server = 'https://foreign' }, 'server mismatch'],
]) add(id, (m, f) => { if (id === 'target-counts') { for (const key of ['clusters', 'users', 'contexts']) { const d = structuredClone(f.kube); d[key].push(d[key][0]); reject(() => m.checkKubeconfig(f.config, d), message) } } else { mutate(f.kube); reject(() => m.checkKubeconfig(f.config, f.kube), message) } })
add('target-forbidden', (m, f) => { for (const server of ['https://PRODUCTION.invalid/', 'https://production.invalid:443/path']) { f.config.forbiddenServers = ['https://production.invalid']; f.config.expectedServer = server; f.kube.clusters[0].cluster.server = server; reject(() => m.checkKubeconfig(f.config, f.kube), 'forbidden server') } })
add('target-document', (m, f) => { f.put('kube.json', JSON.stringify(f.kube) + '\n---\n' + JSON.stringify(f.kube)); reject(() => m.checkTarget(f.config, { setup: true, inherited: {}, run: f.run }), 'single kubeconfig document') })
add('target-uid', (m, f) => { f.config.expectedKubeSystemUid = 'wrong'; reject(() => m.checkTarget(f.config, { setup: true, inherited: {}, run: f.run }), 'kube-system UID') })
add('target-empty', (m, f) => { f.nodes.items = []; reject(() => m.checkTarget(f.config, { setup: true, inherited: {}, run: f.run }), 'empty nodes') })
add('target-prefix', (m, f) => { f.nodes.items[0].metadata.name = 'foreign-node'; reject(() => m.checkTarget(f.config, { setup: true, inherited: {}, run: f.run }), 'node prefix') })
add('target-marker', (m, f) => reject(() => m.checkTarget(f.config, { inherited: {}, run: f.run, nonce: 'wrong' }), 'marker nonce'))
add('target-existing', (m, f) => reject(() => m.assertSetupAbsent(f.config, [], (c, a, i) => a[1]?.startsWith('ConfigMap/') ? '{}' : f.run(c, a, i)), 'setup object exists'))
add('target-identity', (m, f) => reject(() => m.recordCreatedObject(join(f.dir, 'records'), { kind: 'Namespace', metadata: { name: 'bad/name', uid: 'uid' } }), 'object identity'))
add('target-created-uid', (m, f) => { delete f.marker.metadata.uid; reject(() => m.recordCreatedObject(join(f.dir, 'records'), f.marker), 'created UID required') })
add('target-duplicate', (m, f) => { const p = join(f.dir, 'records'); m.recordCreatedObject(p, f.marker); reject(() => m.recordCreatedObject(p, f.marker), 'duplicate created record') })
add('target-create-nonce', (m, f) => reject(() => m.createMarker(f.config, '', join(f.dir, 'records'), f.run), 'marker nonce required'))
function deletion(m, f, change, discovery = false) {
  const record = { apiVersion: 'v1', kind: 'ConfigMap', name: 'owned', namespace: 'openkubes-console', uid: 'owned-uid' }
  const records = [record]; change(records)
  f.put('records', records)
  const run = (c, args, input) => args.includes('ConfigMap/owned') ? JSON.stringify({ metadata: { uid: 'owned-uid' } }) : discovery && args[0] === 'get' && args.includes('--raw') ? '{"resources":[]}' : f.run(c, args, input)
  m.deleteCreatedObjects(f.config, join(f.dir, 'records'), 'nonce', run)
}
add('target-records', (m, f) => { f.put('records', {}); reject(() => m.deleteCreatedObjects(f.config, join(f.dir, 'records'), 'nonce', f.run), 'created records') })
add('target-record-uid', (m, f) => reject(() => deletion(m, f, (records) => { delete records[0].uid }), 'record UID required'))
add('target-delete-uid', (m, f) => reject(() => deletion(m, f, (records) => { records[0].uid = 'replaced' }), 'delete UID mismatch'))
add('target-discovery', (m, f) => reject(() => deletion(m, f, () => {}, true), 'delete discovery'))
add('package-regular', (m, f) => { const result = spawnSync('ln', ['-s', 'manifest.json', join(f.pkg, 'link')]); assert.equal(result.status, 0); reject(() => m.writeSums(f.pkg), 'non-regular output') })
add('package-command', (m, f) => { writeFileSync(join(f.pkg, 'manifest.json'), 'corrupt'); reject(f.verify, 'tool refused') })
add('package-env', (m) => reject(() => m.packageEnvironment({ OK170_OVERLAY: 'ok-shared-live' }), 'inherited overlay or manager'))
add('package-output', (m, f) => reject(() => m.buildPackages(f.config, f.dir, here, { inherited: {} }), 'output exists'))
add('binding-paths', (m, f) => { writeFileSync(join(f.pkg, 'SHA256SUMS'), 'bad\n'); reject(f.verify, 'checksum paths') })
add('binding-coverage', (m, f) => { writeFileSync(join(f.pkg, 'extra'), 'extra'); reject(f.verify, 'checksum coverage') })
for (const [id, mutate, message] of [
  ['binding-release', (v) => { v.release = {} }, 'binding release'],
  ['binding-gate', (v) => { v.GATE_SHA256 = 'wrong' }, 'gate hash'],
  ['binding-checkpoint', (v) => { v.checkpoint = 'forward' }, 'binding checkpoint'],
  ['binding-ownership', (v) => { v.ownership = 'post-h' }, 'binding ownership'],
  ['binding-overlay', (v) => { v.overlay = 'other' }, 'binding overlay'],
  ['binding-inputs', (v) => { v.verifierInputs.artifactsOnly = true }, 'verifier inputs'],
  ['binding-recovery', (v) => { v.recovery.status = 'unknown' }, 'recovery status'],
]) add(id, (m, f) => { mutate(f.manifest); f.writePackage(); reject(f.verify, message) })
add('binding-tools', (m, f) => { const tools = m.toolBindings(f.config); tools['ok170-gates.mjs'].sha256 = 'wrong'; reject(() => m.verifyToolBindings(f.config, tools), 'tools changed during build') })
add('binding-identifiers', (m, f) => { writeFileSync(join(f.pkg, 'identifiers.json'), '{}'); m.writeSums(f.pkg); reject(f.verify, 'binding identifiers') })
add('deviation-container', (m, f) => { f.deployment.spec.template.spec.containers[0].name = 'other'; f.writeDeployment(); reject(() => m.patchDeployment(f.deployment, f.config.oidc.clientId), 'console container') })
add('deviation-literal', (m, f) => { f.deployment.spec.template.spec.containers[0].env[0].valueFrom = { secretKeyRef: { name: 'secret', key: 'key' } }; f.writeDeployment(); reject(() => m.patchDeployment(f.deployment, f.config.oidc.clientId), 'literal client ID') })
add('deviation-inventory', (m, f) => { writeFileSync(join(f.copy, 'extra'), 'extra'); reject(f.prove, 'file inventory') })
add('deviation-content', (m, f) => { const v = JSON.parse(readFileSync(join(f.copy, 'C1_UPGRADE.json'))); v.spec.template.spec.containers[0].image = 'wrong'; writeFileSync(join(f.copy, 'C1_UPGRADE.json'), JSON.stringify(v)); reject(f.prove, 'unexpected or missing change') })
add('deviation-bytes', (m, f) => { writeFileSync(join(f.original, 'note'), 'same'); writeFileSync(join(f.copy, 'note'), 'wrong'); reject(f.prove, 'non-document changed') })
add('deviation-render', (m, f) => {
  const bin = join(f.dir, 'bin'); mkdirSync(bin)
  writeFileSync(join(bin, 'kubectl'), '#!/bin/sh\necho "[]"\n', { mode: 0o700 })
  reject(() => m.generateOverlay(f.config, join(f.dir, 'overlay'), { PATH: bin }), 'render Deployment')
})
add('secret-output', (m, f) => { writeFileSync(join(f.copy, 'leak'), 'planted-client-secret-170'); reject(() => m.scanSecrets(f.copy, f.config), 'secret output rejected') })
add('secret-session-needles', (m, f) => {
  const response = Buffer.from(JSON.stringify({ diagnostic: 'planted-password-170' }))
  assert.throws(() => m.scanSecrets(response, f.config, { sessionEvidence: true }), { message: 'STOP secret output rejected' })
})
add('secret-session-output', (m, f) => {
  for (const value of [
    { cookie: '__Host-ok_console_session=planted' },
    { callback: 'https://console.ok-shared.internal/callback?code=planted' },
  ]) {
    assert.throws(() => m.scanSecrets(Buffer.from(JSON.stringify(value)), f.config, { sessionEvidence: true }), { message: 'STOP secret output rejected' })
  }
})
add('target-path', (m, f) => { for (const path of [null, 'relative', f.config.kubeconfig + ':other']) reject(() => m.targetEnvironment({ ...f.config, kubeconfig: path }, {}), 'absolute single kubeconfig') })
add('config-forbidden-empty', (m, f) => { f.config.forbiddenServers = []; reject(() => m.validateConfig(f.config), 'forbiddenServers empty') })
add('target-url', (m) => { for (const url of ['http://host', 'https://user@host', 'https://:pass@host', 'https://host?q=1', 'https://host#fragment']) reject(() => m.serverUrl(url), 'server URL') })
add('target-dns', (m) => reject(() => m.lookupHost('unresolvable.invalid'), 'DNS lookup failed'))
add('target-hash', (m, f) => { m.checkTarget(f.config, { setup: true, inherited: {}, run: f.run }); f.put('kube.json', JSON.stringify(f.kube) + ' '); reject(() => m.kubectl(f.config, ['config', 'view'], undefined, { PATH: process.env.PATH }), 'kubeconfig changed') })
add('target-override', (m, f) => { for (const key of ['proxy-url', 'tls-server-name']) { const doc = structuredClone(f.kube); doc.clusters[0].cluster[key] = 'override'; reject(() => m.checkKubeconfig(f.config, doc), 'TLS override') } })
add('target-required-nonce', (m, f) => { for (const nonce of [undefined, '', ' \n\t', {}]) reject(() => m.checkTarget(f.config, { nonce, run: f.run, inherited: {} }), 'marker nonce required') })
add('target-address', (m, f) => { for (const lookup of [() => ['192.0.2.7'], (host) => host === '192.0.2.1' ? [] : ['192.0.2.7'], (host) => host === '192.0.2.2' ? [] : ['192.0.2.7']]) reject(() => m.checkTarget(f.config, { setup: true, run: f.run, inherited: {}, lookup }), 'forbidden server address') })
add('target-differential', (m, f) => { for (const field of ['user', 'ca']) { const resolved = structuredClone(f.kube); if (field === 'user') resolved.users[0].user.token = 'foreign'; else resolved.clusters[0].cluster['certificate-authority-data'] = 'b3RoZXI='; reject(() => m.checkTarget(f.config, { setup: true, inherited: {}, run: (c, a, i) => a[0] === 'config' ? JSON.stringify(resolved) : f.run(c, a, i) }), 'kubectl config differential') } })
for (const [id, action] of [
  ['target-setup-check', (m, f) => m.assertSetupAbsent(f.config, [], f.run)],
  ['target-create-check', (m, f) => m.createMarker(f.config, 'nonce', join(f.dir, 'records'), f.run)],
  ['target-delete-check', (m, f) => { f.put('records', []); m.deleteCreatedObjects(f.config, join(f.dir, 'records'), 'nonce', f.run) }],
]) add(id, (m, f) => { f.config.expectedKubeSystemUid = 'foreign'; reject(() => action(m, f), 'kube-system UID'); assert.equal(f.calls.some((call) => ['create', 'delete'].includes(call.args[0])), false) })
add('deviation-container-proof', (m, f) => { f.deployment.spec.template.spec.containers[0].name = 'other'; f.writeDeployment(); reject(f.prove, 'console container') })
add('deviation-literal-proof', (m, f) => { f.deployment.spec.template.spec.containers[0].env[0].valueFrom = {}; f.writeDeployment(); reject(f.prove, 'literal client ID') })
add('deviation-residual', (m, f) => {
  // clientId equal to an original value cannot demonstrate any reduction.
  f.config.oidc.clientId = 'ok-console'; f.writeDeployment()
  reject(f.prove, 'original client ID count')
})
add('deviation-env', (m, f) => {
  const spec = f.deployment.spec.template.spec
  spec.containers.push({ name: 'sidecar', env: [{ name: 'OK_CONSOLE_OIDC_CLIENT_ID', value: 'ok-console' }] })
  f.writeDeployment(); reject(f.prove, 'original client ID remains')
  spec.containers.pop()
  spec.initContainers = [{ name: 'init', env: [{ name: 'OK_CONSOLE_OIDC_CLIENT_ID', value: 'ok-console' }] }]
  f.writeDeployment(); reject(f.prove, 'original client ID remains')
  delete spec.initContainers
  spec.containers.push({ name: 'sidecar', env: [{ name: 'OK_CONSOLE_OIDC_CLIENT_ID', value: f.config.oidc.clientId, valueFrom: {} }] })
  f.writeDeployment(); reject(f.prove, 'original client ID remains')
})
add('target-invalidate', (m, f) => {
  f.nodes.items = []
  reject(() => m.checkTarget(f.config, { setup: true, run: f.run, inherited: {} }), 'empty nodes')
  reject(() => m.kubectl(f.config, ['get'], undefined, { PATH: '/absent' }), 'kubeconfig changed or unchecked')
  f.nodes.items = [{ metadata: { name: 'ok170-node-1' } }]
  m.checkTarget(f.config, { setup: true, run: f.run, inherited: {} })
  f.nodes.items = []
  reject(() => m.checkTarget(f.config, { setup: true, run: f.run, inherited: {} }), 'empty nodes')
  reject(() => m.kubectl(f.config, ['get', 'nodes'], undefined, { PATH: '/absent' }), 'kubeconfig changed or unchecked')
})
add('target-stable', (m, f) => {
  const run = (c, a, i) => { if (a.includes('configmap')) f.put('kube.json', JSON.stringify(f.kube) + ' '); return f.run(c, a, i) }
  reject(() => m.checkTarget(f.config, { setup: true, run, inherited: {} }), 'kubeconfig changed during check')
  reject(() => m.kubectl(f.config, ['get'], undefined, { PATH: '/absent' }), 'kubeconfig changed or unchecked')
})
add('secret-empty', (m, f) => { writeFileSync(f.config.oidc.clientSecretFile, ' \n\t'); reject(() => m.scanSecrets(f.copy, f.config), 'empty credential input') })
add('secret-kube-empty', (m, f) => { f.kube.users[0].user.token = '  '; f.put('kube.json', f.kube); reject(() => m.scanSecrets(f.copy, f.config), 'empty credential input') })
add('secret-client', (m, f) => { f.put('credential-output', 'unused'); writeFileSync(join(f.copy, 'leak'), 'planted-client-secret-170'); reject(() => m.scanSecrets(f.copy, f.config), 'secret output rejected') })
add('secret-identities', (m, f) => {
  writeFileSync(join(f.copy, 'public'), 'planted-identity-170 planted-subject-mapping-170 planted-oidc-ca-170 planted-ingress-ca-170 public-pull-user-170')
  m.scanSecrets(f.copy, f.config)
  writeFileSync(join(f.copy, 'leak'), 'planted-password-170')
  reject(() => m.scanSecrets(f.copy, f.config), 'secret output rejected')
})
add('secret-pull', (m, f) => {
  for (const value of ['planted-pull-secret-170', 'planted-pull-auth-170', 'planted-pull-identitytoken-170']) {
    writeFileSync(join(f.copy, 'leak'), value); reject(() => m.scanSecrets(f.copy, f.config), 'secret output rejected')
  }
})
// The CLI and default-runner regression cases share the PATH fixture.
function stubKubectl(f) {
  const bin = join(f.dir, 'bin'); mkdirSync(bin, { recursive: true })
  writeFileSync(join(bin, 'kubectl'), `#!${process.execPath}
const {readFileSync,writeFileSync,existsSync,appendFileSync,unlinkSync}=require('node:fs')
const a=process.argv.slice(4), state=${JSON.stringify(join(f.dir, 'stub-marker'))}
appendFileSync(${JSON.stringify(join(f.dir, 'stub-calls'))}, JSON.stringify(a)+'\\n')
if(a[0]==='config') console.log(${JSON.stringify(JSON.stringify(f.kube))})
else if(a.includes('namespace')) console.log('expected-uid')
else if(a.includes('nodes')) console.log(${JSON.stringify(JSON.stringify(f.nodes))})
else if(a[0]==='create') {
 const o=JSON.parse(readFileSync(0,'utf8')); o.metadata.uid='created-uid'
 writeFileSync(state,JSON.stringify(o)); console.log(JSON.stringify(o))
} else if(a[0]==='delete') {
 const options=JSON.parse(readFileSync(0,'utf8'))
 if(options.preconditions.uid!==JSON.parse(readFileSync(state)).metadata.uid) process.exit(9)
 unlinkSync(state); console.log('{}')
} else if(a.includes('--raw')) console.log('{"resources":[{"name":"configmaps","kind":"ConfigMap","namespaced":true}]}')
else if(a.includes('configmap') || a.includes('ConfigMap/ok170-rehearsal-marker')) console.log(existsSync(state)?readFileSync(state,'utf8'):a.includes('--ignore-not-found')?'':${JSON.stringify(JSON.stringify(f.marker))})
else console.log('')
`, { mode: 0o700 })
  return bin
}
function cliRun(m, f, args, nonce) {
  const bin = stubKubectl(f)
  const env = { ...process.env, PATH: bin + ':' + process.env.PATH }; delete env.KUBECONFIG; delete env.OK170_RUN_NONCE
  if (nonce !== undefined) env.OK170_RUN_NONCE = nonce
  return spawnSync('bash', [m.cli, 'check-target', f.configPath, ...args], { env, encoding: 'utf8' })
}
add('cli-post-setup', (m, f) => {
  const result = cliRun(m, f, ['--post-setup'], 'wrong')
  assert.equal(result.status, 2); assert.match(result.stderr, /STOP target marker nonce/)
  const good = cliRun(m, f, ['--post-setup'], 'nonce'); assert.equal(good.status, 0, good.stderr); assert.equal(good.stdout.trim(), 'TARGET OK')
})
add('cli-empty-nonce', (m, f) => {
  for (const nonce of [undefined, '', ' \n\t']) { const result = cliRun(m, f, ['--post-setup'], nonce); assert.equal(result.status, 2); assert.match(result.stderr, /STOP target marker nonce required/) }
})
add('cli-arguments', (m, f) => {
  for (const args of [['--other'], ['--post-setup', 'extra']]) { const result = cliRun(m, f, args, 'nonce'); assert.equal(result.status, 2); assert.match(result.stderr, /STOP usage/) }
})
add('target-kubectl-write-check', (m, f) => { m.checkTarget(f.config, { setup: true, inherited: {}, run: f.run }); reject(() => m.kubectl(f.config, ['create', '-f', '-'], '{}', { PATH: '/absent' }), 'marker nonce required') })
add('target-setup-marker', (m, f) => reject(() => m.checkTarget(f.config, { setup: true, inherited: {}, run: (c, a, i) => a.includes('configmap') ? JSON.stringify(f.marker) : f.run(c, a, i) }), 'setup marker exists'))
add('deviation-format', (m, f) => { writeFileSync(join(f.original, 'note.json'), '{}'); writeFileSync(join(f.copy, 'note.json'), '{ }'); reject(f.prove, 'changed file without client ID diff') })
function builderRefusal(m, f, secret = false) {
  const checkout = join(f.dir, 'checkout'), tools = join(checkout, 'deploy/kubernetes')
  mkdirSync(tools, { recursive: true })
  for (const name of m.toolNames) writeFileSync(join(tools, name), name === 'build-ok170-g0-package.mjs' ? `import {readFileSync} from 'node:fs'; process.stderr.write(${secret ? 'readFileSync(process.env.SECRET_FILE)' : JSON.stringify('builder-specific-refusal')}); process.exit(1)` : 'fixture')
  f.config.reviewedCheckout = checkout
  let caught
  try { m.buildPackages(f.config, join(f.dir, 'out'), f.dir, { inherited: { PATH: process.env.PATH, SECRET_FILE: f.config.oidc.clientSecretFile } }) } catch (failure) { caught = failure }
  assert.ok(caught, 'builder refusal must propagate')
  return caught
}
add('package-diagnostic', (m, f) => { assert.ok(builderRefusal(m, f).diagnostic.includes('builder-specific-refusal')); const other = fixture(m); try { const message = builderRefusal(m, other, true).diagnostic; assert.ok(message.includes('diagnostic withheld')); assert.ok(!message.includes('planted-client-secret-170')) } finally { rmSync(other.dir, { recursive: true, force: true }) } })
add('package-retained', (m, f) => { const error = builderRefusal(m, f); assert.ok(error.staging); assert.ok(existsSync(error.staging)); assert.equal(error.message, 'STOP package tool refused'); })
export const r4Cases = [{ id: 'r4-default-seed', fn: defaultSeedSetup }]
const r4 = (id, fn) => r4Cases.push({ id, fn })
for (const action of ['setup', 'create', 'delete']) r4(`r4-default-${action}`, (m, f) => {
  const bin = stubKubectl(f), saved = { ...process.env }
  try {
    process.env.PATH = bin + ':' + saved.PATH
    delete process.env.KUBECONFIG
    const records = join(f.dir, 'records')
    if (action === 'setup') m.assertSetupAbsent(f.config, [])
    if (action === 'create') {
      assert.doesNotThrow(() => m.createMarker(f.config, 'nonce', records))
      assert.equal(JSON.parse(readFileSync(records))[0].uid, 'created-uid')
      assert.equal(JSON.parse(readFileSync(join(f.dir, 'stub-marker'))).data.runNonce, 'nonce')
    }
    if (action === 'delete') {
      writeFileSync(join(f.dir, 'stub-marker'), JSON.stringify(f.marker))
      m.recordCreatedObject(records, f.marker)
      m.deleteCreatedObjects(f.config, records, 'nonce')
      assert.equal(existsSync(join(f.dir, 'stub-marker')), false)
    }
    const calls = readFileSync(join(f.dir, 'stub-calls'), 'utf8').trim().split('\n').map(JSON.parse)
    assert.equal(calls[0][0], 'config')
    if (action !== 'setup') assert.ok(calls.some((a) => a[0] === action))
  } finally { for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key]; Object.assign(process.env, saved) }
})
for (const site of ['required', 'marker', 'create']) r4(`r4-nonce-${site}`, (m, f) => {
  const nonce = ' \n\t'
  f.marker.data.runNonce = nonce
  const call = site === 'required' ? () => m.checkTarget(f.config, { nonce, run: f.run, inherited: {} })
    : site === 'marker' ? () => m.verifyMarker(f.config, nonce, f.run, {})
    : () => m.createMarker(f.config, nonce, join(f.dir, 'records'), f.run)
  reject(call, site === 'marker' ? 'STOP target marker nonce' : 'STOP target marker nonce required')
})
r4('r4-cli-nonce', (m, f) => {
  const result = cliRun(m, f, ['--post-setup'], ' \n\t')
  assert.equal(result.status, 2)
  assert.equal(result.stderr.trim(), 'STOP target marker nonce required (CLI)')
})
for (const file of ['client', 'identities', 'pull']) for (const form of ['raw', 'trim', 'base64']) r4(`r4-whole-${file}-${form}`, (m, f) => {
  const path = file === 'client' ? f.config.oidc.clientSecretFile : file === 'identities' ? f.config.oidc.testIdentitiesFile : f.config.pullSecretFile
  // Escaped credential bytes keep whole-file base64 distinct from field encodings.
  if (file === 'pull') writeFileSync(path, JSON.stringify({ auths: { registry: { password: 'pull-\"credential-\\value\n-170' } } }))
  const raw = ' \n' + readFileSync(path, 'utf8') + '\n '
  writeFileSync(path, raw)
  writeFileSync(join(f.copy, 'leak'), form === 'base64' ? Buffer.from(raw).toString('base64') : form === 'trim' ? raw.trim() : raw)
  reject(() => m.scanSecrets(f.copy, f.config), 'STOP secret output rejected')
})
r4('r4-identity-extra', (m, f) => {
  writeFileSync(f.config.oidc.testIdentitiesFile, JSON.stringify([{ username: 'public-user', password: 'private-password', token: 'private-token' }]))
  writeFileSync(join(f.copy, 'leak'), 'private-token')
  reject(() => m.scanSecrets(f.copy, f.config), 'STOP secret output rejected')
})
for (const key of ['password', 'auth', 'identitytoken', 'registrytoken']) r4(`r4-pull-${key}`, (m, f) => {
  const value = key === 'auth' ? Buffer.from('public-user:private:password').toString('base64') : 'private-' + key
  writeFileSync(f.config.pullSecretFile, JSON.stringify({ auths: { registry: { [key]: value } } }))
  writeFileSync(join(f.copy, 'leak'), key === 'auth' ? 'private:password' : value)
  reject(() => m.scanSecrets(f.copy, f.config), 'STOP secret output rejected')
})
for (const [id, value] of [['opaque', 'opaque-private-file'], ['legacy', { registry: { auth: 'private-auth' } }], ['empty-auths', { auths: {} }], ['username-only', { auths: { registry: { username: 'public-user' } } }]]) r4(`r4-pull-empty-${id}`, (m, f) => {
  writeFileSync(f.config.pullSecretFile, typeof value === 'string' ? value : JSON.stringify(value))
  reject(() => m.scanSecrets(f.copy, f.config), 'STOP secret empty credential input')
})
for (const [id, value] of [['null', null], ['object', {}], ['scalar', 'opaque'], ['entry-null', [null]], ['entry-array', [[]]], ['entry-scalar', ['opaque']]]) r4(`r4-identities-shape-${id}`, (m, f) => {
  writeFileSync(f.config.oidc.testIdentitiesFile, JSON.stringify(value))
  reject(() => m.scanSecrets(f.copy, f.config), 'STOP secret credential input shape')
})
for (const [id, value] of [['null', null], ['array', []], ['auths-null', { auths: null }], ['auths-array', { auths: [] }], ['auths-scalar', { auths: 'opaque' }], ['entry-null', { auths: { r: null } }], ['entry-array', { auths: { r: [] } }], ['entry-scalar', { auths: { r: 'opaque' } }]]) r4(`r4-pull-shape-${id}`, (m, f) => {
  writeFileSync(f.config.pullSecretFile, JSON.stringify(value))
  reject(() => m.scanSecrets(f.copy, f.config), 'STOP secret credential input shape')
})
for (const file of ['identities', 'pull']) r4(`r4-empty-${file}`, (m, f) => {
  writeFileSync(file === 'pull' ? f.config.pullSecretFile : f.config.oidc.testIdentitiesFile, ' \n\t')
  reject(() => m.scanSecrets(f.copy, f.config), 'STOP secret empty credential input')
})
for (const [id, regression] of [
  ['target-default-reader', 'r4-default-create'],
  ['secret-identities-whole', 'r4-whole-identities-base64'],
  ['secret-identities-shape', 'r4-identities-shape-null'],
  ['secret-identity-shape', 'r4-identities-shape-entry-null'],
  ['secret-identity-extra', 'r4-identity-extra'],
  ['secret-pull-whole', 'r4-whole-pull-base64'],
  ['secret-pull-shape', 'r4-pull-shape-null'],
  ['secret-auths-shape', 'r4-pull-shape-auths-null'],
  ['secret-auth-shape', 'r4-pull-shape-entry-null'],
  ['secret-auth-password', 'r4-pull-auth'],
  ['secret-pull-empty', 'r4-pull-empty-opaque'],
  ['cli-required-nonce', 'r4-cli-nonce'],
]) add(id, r4Cases.find((item) => item.id === regression).fn)
export async function runCase(id, directory) {
  const m = await modules(directory), f = fixture(m)
  try { await [...cases, ...cliCases, ...r4Cases, ...seedProbeCases].find((item) => item.id === id).fn(m, f) } finally { rmSync(f.dir, { recursive: true, force: true }) }
}
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try { await runCase(process.argv[2], process.argv[3]); console.log(`PASS ${process.argv[2]}`) }
  catch (error) { console.error(`${error.name}: ${error.message}`); process.exitCode = 1 }
}
