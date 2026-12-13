// @vitest-environment node
import { spawnSync } from 'node:child_process'
import { readFileSync, writeFileSync, mkdirSync, rmSync, existsSync, cpSync } from 'node:fs'
import { join } from 'node:path'
import { setImmediate } from 'node:timers/promises'
import { afterEach, describe, expect, it } from 'vitest'
import { cases, cliCases, r4Cases, modules, fixture, runCase } from './fixtures/ok170-rehearsal/guards.mjs'
import { expectationMutations } from './fixtures/ok170-rehearsal/expectation-cases.mjs'
import { proveRealisticRunEvidence, runCallsites } from './fixtures/ok170-rehearsal/run-cases.mjs'
import { stageRehearsalBuilder } from './fixtures/ok170-rehearsal/pin-cases.mjs'
import { phaseCallsites } from './fixtures/ok170-rehearsal/phases-cases.mjs'
import { readSource, uniqueMutationSite, variants } from './fixtures/ok170-rehearsal/mutate.mjs'

const m = await modules()
afterEach(() => setImmediate())
describe('OK-170 M1 guard refusals', () => {
  for (const item of [...cases, ...cliCases, ...r4Cases]) it(item.id, async () => { await runCase(item.id) }, item.timeout)
})
it('every rehearsal variant and expectation mutation site occurs exactly once', () => {
  for (const row of [...variants, ...expectationMutations, ...phaseCallsites, ...runCallsites]) {
    expect(() => uniqueMutationSite(readSource(row.file), row)).not.toThrow()
  }
})
it('rejects missing and repeated mutation sites with the case and filename', () => {
  const row = { id: 'sample-guard', file: 'sample.mjs', from: 'keep check' }
  const message = 'mutation site must occur exactly once: sample-guard in sample.mjs'
  expect(() => uniqueMutationSite('different check', row)).toThrow(message)
  expect(() => uniqueMutationSite('keep check; keep check', row)).toThrow(message)
})
it('valid config; every absent/extra key and wrong nested type is rejected', () => {
  const f = fixture(m)
  try {
    expect(m.loadConfig(f.configPath)).toEqual(f.config)
    for (const group of [[], ['oidc'], ['liveBaseline']]) {
      const target = group.length ? f.config[group[0]] : f.config
      for (const key of Object.keys(target).filter((key) => key !== 'pullSecretFile')) {
        const value = structuredClone(f.config), object = group.length ? value[group[0]] : value
        delete object[key]
        expect(() => m.validateConfig(value)).toThrow('STOP config keys')
      }
      const value = structuredClone(f.config), object = group.length ? value[group[0]] : value
      object.foreign = true
      expect(() => m.validateConfig(value)).toThrow('STOP config keys')
    }
    for (const key of ['oidc', 'liveBaseline']) for (const value of [null, [], 'wrong']) {
      expect(() => m.validateConfig({ ...f.config, [key]: value })).toThrow('STOP config keys')
    }
    delete f.config.pullSecretFile
    expect(m.validateConfig(f.config)).toBe(f.config)
  } finally { rmSync(f.dir, { recursive: true, force: true }) }
})
it('target happy path, marker creation and atomic UID delete', () => {
  const f = fixture(m)
  try {
    expect(m.checkTarget(f.config, { inherited: {}, run: f.run, nonce: 'nonce' }).kubeSystemUid).toBe('expected-uid')
    expect(m.targetEnvironment(f.config, { KUBECONFIG: f.config.kubeconfig, KUBECTL_KUBERC: 'false' }).KUBECONFIG).toBe(f.config.kubeconfig)
    m.assertSetupAbsent(f.config, [{ apiVersion: 'rbac.authorization.k8s.io/v1', kind: 'ClusterRole', metadata: { name: 'role' } }], f.run)
    const record = join(f.dir, 'created-objects.json')
    m.createMarker(f.config, 'nonce', record, f.run)
    expect(JSON.parse(readFileSync(record, 'utf8'))[0].uid).toBe('created-uid')
    const run = (config: object, args: string[], input?: string) => {
      if (args.includes('ConfigMap/ok170-rehearsal-marker')) return JSON.stringify({ metadata: { uid: 'created-uid' } })
      return f.run(config, args, input)
    }
    m.deleteCreatedObjects(f.config, record, 'nonce', run)
    const deletion = f.calls.find((call: { args: string[] }) => call.args[0] === 'delete')
    expect(deletion.args).toEqual(['delete', '--raw', '/api/v1/namespaces/kube-system/configmaps/ok170-rehearsal-marker', '-f', '-'])
    expect(JSON.parse(deletion.input).preconditions).toEqual({ uid: 'created-uid' })
  } finally { rmSync(f.dir, { recursive: true, force: true }) }
})
it('every setup identity is refused separately', () => {
  const f = fixture(m)
  try {
    const objects = ['ClusterRole', 'ClusterRoleBinding', 'Namespace'].map((kind) => ({ apiVersion: 'v1', kind, metadata: { name: kind.toLowerCase() } }))
    for (const selected of ['ConfigMap/ok170-rehearsal-marker', 'Namespace/openkubes-console', ...objects.map((o) => `${o.kind}/${o.metadata.name}`)]) {
      expect(() => m.assertSetupAbsent(f.config, objects, (_c: object, args: string[]) => args[1] === selected ? '{}' : f.run(_c, args))).toThrow('setup object exists')
    }
  } finally { rmSync(f.dir, { recursive: true, force: true }) }
})
it('copies patch top-level JSON and all recovery JSON/YAML Deployments; proofs retain manifest and originals', () => {
  const f = fixture(m)
  try {
    mkdirSync(join(f.original, 'recovery'))
    writeFileSync(join(f.original, 'recovery/bootstrap-deployment.json'), JSON.stringify(f.deployment))
    writeFileSync(join(f.original, 'recovery/bootstrap.yaml'), JSON.stringify(f.deployment) + '\n---\n' + JSON.stringify({ kind: 'Service', metadata: { name: 'untouched' } }))
    writeFileSync(join(f.original, 'manifest.json'), '{"GATE_SHA256":"unchanged"}\n')
    m.writeSums(f.original)
    const copy = join(f.dir, 'rehearsal')
    const proof = m.rehearsalCopy(f.original, copy, f.config.oidc.clientId)
    expect(proof.filter((item: { byteIdentical: boolean }) => !item.byteIdentical)).toHaveLength(3)
    expect(readFileSync(join(copy, 'original-SHA256SUMS'))).toEqual(readFileSync(join(f.original, 'SHA256SUMS')))
    expect(readFileSync(join(copy, 'manifest.json'))).toEqual(readFileSync(join(f.original, 'manifest.json')))
    expect(spawnSync('sha256sum', ['-c', 'SHA256SUMS'], { cwd: copy }).status).toBe(0)
    cpSync(join(f.original, 'C1_UPGRADE.json'), join(copy, 'C1_UPGRADE.json'))
    expect(() => m.verifyDeviation(f.original, copy, f.config.oidc.clientId)).toThrow('original client ID remains')
  } finally { rmSync(f.dir, { recursive: true, force: true }) }
})
it('planted credential values are refused, including nested/base64 kubeconfig values', () => {
  const f = fixture(m)
  try {
    for (const secret of ['planted-kube-token-170', 'planted-client-secret-170', 'planted-password-170', 'planted-pull-secret-170']) {
      writeFileSync(join(f.copy, 'leak'), secret)
      expect(() => m.scanSecrets(f.copy, f.config)).toThrow('STOP secret output rejected')
    }
  } finally { rmSync(f.dir, { recursive: true, force: true }) }
})
it('dispatcher refuses unknown commands and config keys with exit 2; target CLI uses only the configured file', () => {
  const f = fixture(m)
  try {
    const script = join(f.config.reviewedCheckout, 'deploy/kubernetes/rehearse-ok170-disposable.sh')
    expect(spawnSync('bash', [script, 'unknown']).status).toBe(2)
    writeFileSync(f.configPath, '{"extra":true}')
    expect(spawnSync('bash', [script, 'check-target', f.configPath]).status).toBe(2)
    writeFileSync(f.configPath, JSON.stringify(f.config))
    const bin = join(f.dir, 'bin'); mkdirSync(bin)
    writeFileSync(join(bin, 'kubectl'), `#!${process.execPath}\nconst a=process.argv.slice(2); if(process.env.KUBECONFIG!==${JSON.stringify(f.config.kubeconfig)})process.exit(9); console.log(a.includes('--ignore-not-found')?'':a.includes('config')?${JSON.stringify(JSON.stringify(f.kube))}:a.includes('nodes')?${JSON.stringify(JSON.stringify(f.nodes))}:'expected-uid')\n`, { mode: 0o700 })
    const env = { ...process.env, PATH: `${bin}:${process.env.PATH}` }; delete env.KUBECONFIG
    const result = spawnSync('bash', [script, 'check-target', f.configPath], { env, encoding: 'utf8' })
    expect(result.status, result.stderr).toBe(0)
    expect(result.stdout.trim()).toBe('TARGET OK')
  } finally { rmSync(f.dir, { recursive: true, force: true }) }
})
it('unmodified builder creates all five bound packages, copies and a single-patch usable overlay', () => {
  const f = fixture(m)
  try {
    f.config.reviewedCheckout = join(f.dir, 'checkout')
    stageRehearsalBuilder(f.config.reviewedCheckout)
    const output = join(f.dir, 'output'), inputs = join(f.config.reviewedCheckout, 'deploy/kubernetes/fixtures/ok170-rehearsal/inputs')
    const result = m.buildPackages(f.config, output, inputs, { inherited: { PATH: process.env.PATH } })
    const routed = {
      'g0-pre-h': { 'Service/observed-state-producer': [] },
      'g0-post-h': {},
      'post-upgrade': { 'Deployment/ok-console': [{ path: '/spec/template/spec/containers/0/image', value: 'fixture-post-upgrade' }] },
      rollback: { 'Deployment/ok-console': [{ path: '/spec/template/spec/containers/0/image', value: 'fixture-rollback' }] },
      forward: { 'Deployment/ok-console': [{ path: '/spec/template/spec/containers/0/image', value: 'fixture-forward' }] },
    }
    expect(Object.keys(result.packages)).toEqual(Object.keys(routed))
    for (const [name, expected] of Object.entries(routed)) {
      const deltas = JSON.parse(readFileSync(join(output, 'packages', name, 'deltas.json'), 'utf8'))
      expect(deltas).toEqual(expected)
      console.log(`package ${name} fixture_deltas=${JSON.stringify(deltas)}`)
    }
    expect(result.verifier).toBe(join(f.config.reviewedCheckout, 'deploy/kubernetes/verify-ok-shared-readonly.sh'))
    const overlay = JSON.parse(readFileSync(join(output, 'overlay/kustomization.yaml'), 'utf8'))
    expect(overlay.patches).toHaveLength(1)
    expect(JSON.parse(overlay.patches[0].patch)).toHaveLength(1)
    const render = spawnSync('kubectl', ['kustomize', result.overlay], { encoding: 'utf8' })
    expect(render.status, render.stderr).toBe(0)
    expect(render.stdout).toContain('value: rehearsal-170')
    expect(spawnSync('sha256sum', ['-c', 'SHA256SUMS'], { cwd: output }).status).toBe(0)
    m.scanSecrets(output, f.config)
    proveRealisticRunEvidence(f, output)
    // A rejected release is passed to the real builder; refusal prevents publication.
    const release = JSON.parse(readFileSync(f.config.releaseJson, 'utf8')); release.C1.image = 'ghcr.io/openkubes/ok-console:latest'
    f.config.releaseJson = f.put('bad-release.json', release)
    expect(existsSync(join(f.dir, 'refused'))).toBe(false)
    try { m.buildPackages(f.config, join(f.dir, 'refused-diagnostics'), inputs, { inherited: { PATH: process.env.PATH } }) } catch (error) {
      expect((error as Error).message).toBe('STOP package tool refused')
      expect((error as Error & { diagnostic: string }).diagnostic).toContain('C1: image must be')
    }
  } finally { rmSync(f.dir, { recursive: true, force: true }) }
}, 120000)
it('refuses to publish packages when a checkpoint inputs directory is missing', () => {
  const f = fixture(m)
  try {
    f.config.reviewedCheckout = join(f.dir, 'checkout')
    stageRehearsalBuilder(f.config.reviewedCheckout)
    const output = join(f.dir, 'output'), inputs = join(f.dir, 'inputs')
    cpSync(join(f.config.reviewedCheckout, 'deploy/kubernetes/fixtures/ok170-rehearsal/inputs'), inputs, { recursive: true })
    rmSync(join(inputs, 'post-upgrade'), { recursive: true })
    let refusal: (Error & { diagnostic?: string }) | undefined
    try { m.buildPackages(f.config, output, inputs, { inherited: { PATH: process.env.PATH } }) }
    catch (error) { refusal = error as typeof refusal }
    expect(refusal?.message).toBe('STOP package tool refused')
    expect(refusal?.diagnostic).toMatch(/ENOENT[^\n]*post-upgrade\/deltas\.json/)
    expect(existsSync(output)).toBe(false)
  } finally { rmSync(f.dir, { recursive: true, force: true }) }
}, 120000)
it('r2: credentials of every length and encoding are refused; kubeconfig names and CA are public', () => {
  const f = fixture(m)
  try {
    for (const secret of ['x', 'pw12345', 'abc"def\\ghi-170', '\nline\n']) {
      writeFileSync(f.config.oidc.clientSecretFile, secret)
      for (const form of [secret, JSON.stringify(secret).slice(1, -1), Buffer.from(secret).toString('base64'), [...secret].map((char) => '\\u' + char.charCodeAt(0).toString(16).padStart(4, '0')).join('')]) {
        writeFileSync(join(f.copy, 'leak'), form)
        expect(() => m.scanSecrets(f.copy, f.config)).toThrow('STOP secret output rejected')
      }
    }
    writeFileSync(f.config.oidc.clientSecretFile, 'private-secret-170')
    for (const key of ['client-key-data', 'client-certificate-data']) {
      f.kube.users[0].user[key] = Buffer.from('credential-data-170').toString('base64')
      writeFileSync(f.config.kubeconfig, JSON.stringify(f.kube))
      for (const form of ['credential-data-170', f.kube.users[0].user[key]]) {
        writeFileSync(join(f.copy, 'leak'), form)
        expect(() => m.scanSecrets(f.copy, f.config)).toThrow('STOP secret output rejected')
      }
    }
    f.kube.clusters[0].name = 'ok-shared'
    f.kube.contexts[0].context.cluster = 'ok-shared'
    writeFileSync(f.config.kubeconfig, JSON.stringify(f.kube))
    writeFileSync(join(f.copy, 'leak'), 'ok-shared ' + f.kube.clusters[0].cluster.server + ' Zml4dHVyZS1jYQ==')
    expect(() => m.scanSecrets(f.copy, f.config)).not.toThrow()
  } finally { rmSync(f.dir, { recursive: true, force: true }) }
})
it('r2: all post-setup checks and cleanup require nonce; each write follows its own identity check', () => {
  const f = fixture(m)
  try {
    const record = f.put('records', [])
    expect(() => m.deleteCreatedObjects(f.config, record, undefined, f.run)).toThrow('marker nonce required')
    expect(() => m.checkTarget(f.config, { run: f.run, inherited: {} })).toThrow('marker nonce required')
    f.calls.length = 0
    m.createMarker(f.config, 'nonce', record, f.run)
    const writeIndex = f.calls.findIndex((call: { args: string[] }) => call.args[0] === 'create')
    expect(f.calls.slice(0, writeIndex).map((call: { args: string[] }) => call.args[1])).toEqual(['view', 'namespace', 'nodes', 'configmap'])
    f.calls.length = 0
    m.deleteCreatedObjects(f.config, record, 'nonce', (c: object, a: string[], i?: string) => a.includes('ConfigMap/ok170-rehearsal-marker') ? JSON.stringify({ metadata: { uid: 'created-uid' } }) : f.run(c, a, i))
    const deleteIndex = f.calls.findIndex((call: { args: string[] }) => call.args[0] === 'delete')
    expect(deleteIndex).toBeGreaterThan(3)
    expect(f.calls.slice(0, deleteIndex).some((call: { args: string[] }) => call.args.includes('ok170-rehearsal-marker'))).toBe(true)
  } finally { rmSync(f.dir, { recursive: true, force: true }) }
})
it('r2: false insecure key, resolver failure and foreign marker are refused', () => {
  const f = fixture(m)
  try {
    f.kube.clusters[0].cluster['insecure-skip-tls-verify'] = false
    expect(() => m.checkKubeconfig(f.config, f.kube)).toThrow('insecure TLS')
    delete f.kube.clusters[0].cluster['insecure-skip-tls-verify']
    expect(() => m.checkTarget(f.config, { setup: true, run: f.run, inherited: {}, lookup: () => { throw new Error('STOP target DNS lookup failed') } })).toThrow('DNS lookup failed')
    f.marker.data.runNonce = 'foreign'
    expect(() => m.deleteCreatedObjects(f.config, f.put('records', []), 'nonce', f.run)).toThrow('marker nonce')
  } finally { rmSync(f.dir, { recursive: true, force: true }) }
})
it('r2: exported kubectl cannot write using an earlier pre-setup check', () => {
  const f = fixture(m)
  try {
    m.checkTarget(f.config, { setup: true, inherited: {}, run: f.run })
    expect(() => m.kubectl(f.config, ['create', '-f', '-'], '{}', { PATH: '/absent' })).toThrow('marker nonce required')
  } finally { rmSync(f.dir, { recursive: true, force: true }) }
})
it('r2: native kubectl writer performs a passing check in the same call before spawning create', () => {
  const f = fixture(m)
  try {
    const bin = join(f.dir, 'bin'); mkdirSync(bin)
    const journal = join(f.dir, 'verbs')
    writeFileSync(join(bin, 'kubectl'), `#!${process.execPath}
const {appendFileSync}=require('node:fs')
const a=process.argv.slice(2), verb=a[2]
appendFileSync(${JSON.stringify(journal)}, verb+'\\n')
if(verb==='config') console.log(${JSON.stringify(JSON.stringify(f.kube))})
else if(a.includes('namespace')) console.log('expected-uid')
else if(a.includes('nodes')) console.log(${JSON.stringify(JSON.stringify(f.nodes))})
else if(a.includes('configmap')) console.log(${JSON.stringify(JSON.stringify(f.marker))})
else if(verb==='create') console.log('{"metadata":{"uid":"created-uid"}}')
else process.exit(8)
`, { mode: 0o700 })
    m.checkTarget(f.config, { inherited: {}, run: f.run, nonce: 'nonce' })
    const result = m.kubectl(f.config, ['create', '-f', '-'], '{}', { PATH: bin }, { nonce: 'nonce' })
    expect(JSON.parse(result).metadata.uid).toBe('created-uid')
    expect(readFileSync(journal, 'utf8').trim().split('\n')).toEqual(['config', 'get', 'get', 'get', 'create'])
  } finally { rmSync(f.dir, { recursive: true, force: true }) }
})

it('r3: valueFrom added to the patched entry is refused', () => {
  const f = fixture(m)
  try {
    const patched = JSON.parse(readFileSync(join(f.copy, 'C1_UPGRADE.json'), 'utf8'))
    patched.spec.template.spec.containers[0].env[0].valueFrom = { secretKeyRef: { name: 'other', key: 'id' } }
    writeFileSync(join(f.copy, 'C1_UPGRADE.json'), JSON.stringify(patched))
    expect(f.prove).toThrow('original client ID remains')
  } finally { rmSync(f.dir, { recursive: true, force: true }) }
})

it('r4: kubeconfig differential reproducer rejects the exact cause', () => {
  const script = readFileSync(new URL('./fixtures/ok170-rehearsal/reproduce-r2.mjs', import.meta.url), 'utf8')
  expect(script).toContain("'STOP target kubectl config differential'")
  expect(script).not.toContain('m.kubectl(')
  expect(script).toContain('assert.equal(error.message, expected)')
})
