// Round-1 vectors, exercised through the full target check and real kubectl config
// resolution. Cluster reads use the same deterministic fixture; no cluster is contacted.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { readFileSync, writeFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { modules, fixture } from './guards.mjs'
const m = await modules()
function test(name, fn) {
  const f = fixture(m)
  try { fn(f); console.log(`PASS ${name}`) } finally { rmSync(f.dir, { recursive: true, force: true }) }
}
function resolvedConfig(config, args) {
  const result = spawnSync('kubectl', ['--context', m.context, ...args], { env: { PATH: process.env.PATH, KUBECONFIG: config.kubeconfig, KUBECTL_KUBERC: 'false' }, encoding: 'utf8' })
  assert.equal(result.status, 0, result.stderr)
  return result.stdout
}
function refused(fn, expected = 'STOP ') {
  assert.throws(fn, (error) => { if (expected === 'STOP ') assert.ok(error.message.startsWith(expected), error.message); else if (expected === 'STOP target kubectl config differential') assert.equal(error.message, expected); else assert.ok(error.message.includes(expected), error.message); console.log(error.message); return true })
}
for (const [name, extra] of [
  ['case-insensitive insecure key', '    Insecure-Skip-TLS-Verify: true'],
  ['case-variant Server second', '    Server: https://192.0.2.2:6443'],
  ['duplicate server key', '    server: https://192.0.2.2:6443'],
  ['merge-key insecure', '    <<: {insecure-skip-tls-verify: true}'],
]) test(`m1-kubeconfig-differential ${name}`, (f) => {
  const yaml = `apiVersion: v1\nkind: Config\nclusters:\n- name: cluster\n  cluster:\n    server: ${f.config.expectedServer}\n    certificate-authority-data: Zml4dHVyZS1jYQ==\n${extra}\nusers:\n- name: user\n  user:\n    token: planted-kube-token-170\ncontexts:\n- name: ${m.context}\n  context:\n    cluster: cluster\n    user: user\ncurrent-context: ${m.context}\n`
  writeFileSync(f.config.kubeconfig, yaml)
  refused(() => m.checkTarget(f.config, { setup: true, inherited: {}, run: (c, a, i) => a[0] === 'config' ? resolvedConfig(c, a) : f.run(c, a, i) }), name.startsWith('case-') ? 'STOP target kubectl config differential' : 'STOP ')
})
test('m1-kubeconfig-differential KUBECONFIG list', (f) => {
  f.config.kubeconfig = f.put('kube:list', readFileSync(f.config.kubeconfig))
  refused(() => m.checkTarget(f.config, { setup: true, inherited: {}, run: f.run }), 'absolute single kubeconfig')
})
for (const nonce of [undefined, 'this-run']) test(`m1-marker-forbidden nonce=${nonce}`, (f) => {
  f.marker.data.runNonce = 'other-run'
  refused(() => m.deleteCreatedObjects(f.config, f.put('records', []), nonce, f.run), 'marker nonce')
  assert.equal(f.calls.some((call) => call.args[0] === 'delete'), false)
})
for (const server of ['https://LIVE.invalid/', 'https://live.invalid:443', 'https://live.invalid/path']) test(`forbidden-server ${server}`, (f) => {
  f.config.expectedServer = server; f.config.forbiddenServers = ['https://live.invalid']
  f.kube.clusters[0].cluster.server = server
  refused(() => m.checkKubeconfig(f.config, f.kube), 'forbidden server')
})
test('forbidden-server DNS alias', (f) => refused(() => m.checkTarget(f.config, { setup: true, inherited: {}, run: f.run, lookup: () => ['192.0.2.8'] }), 'forbidden server address'))
for (const secret of ['x', 'pw12345', 'abc"def\\ghi-170']) test(`m1-secret-scan length=${secret.length}`, (f) => {
  writeFileSync(f.config.oidc.clientSecretFile, secret)
  for (const value of [secret, JSON.stringify(secret).slice(1, -1), Buffer.from(secret).toString('base64')]) {
    writeFileSync(join(f.copy, 'leak'), value)
    refused(() => m.scanSecrets(f.copy, f.config), 'secret output rejected')
  }
})
test('m1-secret-scan public kubeconfig metadata', (f) => {
  f.kube.clusters[0].name = 'ok-shared'; f.kube.contexts[0].context.cluster = 'ok-shared'
  writeFileSync(f.config.kubeconfig, JSON.stringify(f.kube))
  writeFileSync(join(f.copy, 'public'), 'ok-shared ' + m.context + ' ' + f.config.expectedServer + ' Zml4dHVyZS1jYQ==')
  m.scanSecrets(f.copy, f.config)
})
