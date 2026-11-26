// @vitest-environment node
import { spawnSync } from 'node:child_process'
import { readFileSync, writeFileSync, mkdirSync, rmSync, existsSync, cpSync } from 'node:fs'
import { join } from 'node:path'
import { setImmediate } from 'node:timers/promises'
import { afterEach, describe, expect, it } from 'vitest'
import { cases, modules, fixture, runCase } from './fixtures/ok170-rehearsal/guards.mjs'

const m = await modules()
afterEach(() => setImmediate())
describe('OK-170 M1 guard refusals', () => {
  for (const item of cases) it(item.id, async () => { await runCase(item.id) })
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
    m.assertSetupAbsent(f.config, [{ apiVersion: 'rbac.authorization.k8s.io/v1', kind: 'ClusterRole', metadata: { name: 'role' } }], () => '')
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
      expect(() => m.assertSetupAbsent(f.config, objects, (_c: object, args: string[]) => args[1] === selected ? '{}' : '')).toThrow('setup object exists')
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
    expect(() => m.verifyDeviation(f.original, copy, f.config.oidc.clientId)).toThrow('missing change')
  } finally { rmSync(f.dir, { recursive: true, force: true }) }
})
it('planted values from every credential file are refused, including nested/base64 kubeconfig values', () => {
  const f = fixture(m)
  try {
    for (const secret of ['planted-kube-token-170', 'Zml4dHVyZS1jYQ==', 'planted-client-secret-170', 'planted-oidc-ca-170', 'planted-identity-170', 'planted-password-170', 'planted-subject-mapping-170', 'planted-ingress-ca-170', 'planted-pull-secret-170']) {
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
    writeFileSync(join(bin, 'kubectl'), `#!${process.execPath}\nconst a=process.argv.slice(2); if(process.env.KUBECONFIG!==${JSON.stringify(f.config.kubeconfig)})process.exit(9); console.log(a.includes('nodes')?${JSON.stringify(JSON.stringify(f.nodes))}:'expected-uid')\n`, { mode: 0o700 })
    const env = { ...process.env, PATH: `${bin}:${process.env.PATH}` }; delete env.KUBECONFIG
    const result = spawnSync('bash', [script, 'check-target', f.configPath], { env, encoding: 'utf8' })
    expect(result.status, result.stderr).toBe(0)
    expect(result.stdout.trim()).toBe('TARGET OK')
  } finally { rmSync(f.dir, { recursive: true, force: true }) }
})
it('unmodified builder creates all five bound packages, copies and a single-patch usable overlay', () => {
  const f = fixture(m)
  try {
    const output = join(f.dir, 'output'), inputs = join(f.config.reviewedCheckout, 'deploy/kubernetes/fixtures/ok170-rehearsal/inputs')
    const result = m.buildPackages(f.config, output, inputs, { inherited: { PATH: process.env.PATH } })
    expect(Object.keys(result.packages)).toEqual(m.packagePlan.map((item: string[]) => item[0]))
    expect(result.verifier).toBe(join(f.config.reviewedCheckout, 'deploy/kubernetes/verify-ok-shared-readonly.sh'))
    const overlay = JSON.parse(readFileSync(join(output, 'overlay/kustomization.yaml'), 'utf8'))
    expect(overlay.patches).toHaveLength(1)
    expect(JSON.parse(overlay.patches[0].patch)).toHaveLength(1)
    const render = spawnSync('kubectl', ['kustomize', result.overlay], { encoding: 'utf8' })
    expect(render.status, render.stderr).toBe(0)
    expect(render.stdout).toContain('value: rehearsal-170')
    expect(spawnSync('sha256sum', ['-c', 'SHA256SUMS'], { cwd: output }).status).toBe(0)
    m.scanSecrets(output, f.config)
    // A rejected release is passed to the real builder; refusal prevents publication.
    const release = JSON.parse(readFileSync(f.config.releaseJson, 'utf8')); release.C1.image = 'ghcr.io/openkubes/ok-console:latest'
    f.config.releaseJson = f.put('bad-release.json', release)
    expect(() => m.buildPackages(f.config, join(f.dir, 'refused'), inputs, { inherited: { PATH: process.env.PATH } })).toThrow('tool refused')
    expect(existsSync(join(f.dir, 'refused'))).toBe(false)
  } finally { rmSync(f.dir, { recursive: true, force: true }) }
}, 120000)
