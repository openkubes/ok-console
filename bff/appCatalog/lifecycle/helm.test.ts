import { chmod, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { classify, createGate, createHelm, HelmError } from './helm.mjs'

let root: string
let binary: string
const behaviour = (spec: Record<string, unknown>) => writeFile(join(root, 'behaviour.json'), JSON.stringify(spec))
const calls = async () => (await readFile(join(root, 'calls.jsonl'), 'utf8')).trim().split('\n').map(line => JSON.parse(line))

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), 'helm-fake-'))
  binary = join(root, 'helm')
  // Records argv and env, then acts as told by behaviour.json for the subcommand.
  await writeFile(binary, `#!${process.execPath}
const fs = require('fs'), path = require('path')
const dir = path.dirname(process.argv[1])
fs.appendFileSync(path.join(dir, 'calls.jsonl'), JSON.stringify({ args: process.argv.slice(2), env: process.env }) + '\\n')
const spec = JSON.parse(fs.readFileSync(path.join(dir, 'behaviour.json'), 'utf8'))[process.argv[2]] || {}
if (spec.sleep) { setTimeout(() => {}, spec.sleep); return }
if (spec.stdout) process.stdout.write(spec.stdout)
if (spec.stderr) process.stderr.write(spec.stderr)
process.exitCode = spec.code || 0
`)
  await chmod(binary, 0o755)
})
afterAll(async () => { await rm(root, { recursive: true, force: true }) })

const credential = { apiServer: 'https://api.example.test:6443', ca: '-----BEGIN CERTIFICATE-----\nx\n-----END CERTIFICATE-----\n', token: 'tok-SECRET-value' }

describe('Helm runner', () => {
  it('renders without any Kubernetes credential and with Helm homes in the operation directory', async () => {
    await behaviour({ template: { stdout: 'kind: ConfigMap\n' } })
    const helm = createHelm({ binary, workRoot: join(root, 'work') })
    const { dir, dispose } = await helm.workspace()
    const out = await helm.render(dir, { release: 'podinfo', chartDir: '/chart', namespace: 'team-a', valuesFiles: ['/v1.yaml', '/v2.yaml'],
      kubeVersion: 'v1.35.0', apiVersions: ['v1', 'apps/v1'] })
    expect(out).toBe('kind: ConfigMap\n')
    const [call] = (await calls()).slice(-1)
    expect(call.args).toEqual(['template', 'podinfo', '/chart', '--namespace', 'team-a', '--kube-version', 'v1.35.0', '-f', '/v1.yaml', '-f', '/v2.yaml', '--api-versions', 'v1,apps/v1'])
    expect(call.env.KUBECONFIG).toBe('/dev/null')
    expect(Object.keys(call.env).filter((key: string) => key.startsWith('HELM_KUBE'))).toEqual([])
    expect(call.env.HELM_CACHE_HOME.startsWith(dir)).toBe(true)
    expect(call.env.HOME.startsWith(dir)).toBe(true)
    await dispose()
    await expect(stat(dir)).rejects.toThrow()
  })

  it('installs the confirmed chart with --no-hooks and the token only in the environment', async () => {
    await behaviour({ install: { stdout: 'ok' }, upgrade: { stdout: 'ok' }, uninstall: { stdout: 'ok' } })
    const helm = createHelm({ binary, workRoot: join(root, 'work') })
    const { dir, dispose } = await helm.workspace()
    for (const action of ['install', 'upgrade', 'uninstall']) {
      await helm.execute(dir, { action, release: 'podinfo', chartDir: '/confirmed', namespace: 'team-a', deploymentId: 'd-1', credential })
    }
    const recent = (await calls()).slice(-3)
    expect(recent[0].args).toEqual(['install', 'podinfo', '/confirmed', '--no-hooks', '--server-side=true', '--wait=legacy', '--rollback-on-failure', '--timeout', '3m', '--labels', 'catalog.openkubes.io/deployment=d-1'])
    expect(recent[1].args[0]).toBe('upgrade')
    expect(recent[1].args).toContain('--no-hooks')
    expect(recent[2].args).toEqual(['uninstall', 'podinfo', '--no-hooks', '--wait=legacy', '--cascade=foreground', '--timeout', '3m'])
    for (const call of recent) {
      expect(call.args.join(' ')).not.toContain('tok-SECRET-value')
      expect(call.env.HELM_KUBETOKEN).toBe('tok-SECRET-value')
      expect(call.env.HELM_KUBEAPISERVER).toBe(credential.apiServer)
      expect(call.env.HELM_NAMESPACE).toBe('team-a')
      expect(await readFile(call.env.HELM_KUBECAFILE, 'utf8')).toBe(credential.ca)
    }
    await dispose()
  })

  it('classifies errors without returning Helm text', async () => {
    await behaviour({ history: { code: 1, stderr: 'Error: release: not found' }, get: { code: 1, stderr: 'secrets is forbidden: User "system:serviceaccount:x" cannot list resource' } })
    const helm = createHelm({ binary, workRoot: join(root, 'work') })
    const { dir, dispose } = await helm.workspace()
    expect(await helm.history(dir, { release: 'podinfo', namespace: 'team-a', credential })).toBeNull()
    const error = await helm.manifest(dir, { release: 'podinfo', namespace: 'team-a', revision: 1, credential }).catch((caught: HelmError) => caught)
    expect(error).toBeInstanceOf(HelmError)
    expect(error.code).toBe('FORBIDDEN')
    expect(error.message).not.toContain('system:serviceaccount')
    await dispose()
  })

  it('parses history', async () => {
    await behaviour({ history: { stdout: JSON.stringify([{ revision: 2, status: 'deployed', chart: 'podinfo-1.0.0', app_version: '1', updated: 't' },
      { revision: 1, status: 'superseded', chart: 'podinfo-1.0.0' }]) } })
    const helm = createHelm({ binary, workRoot: join(root, 'work') })
    const { dir, dispose } = await helm.workspace()
    expect((await helm.history(dir, { release: 'podinfo', namespace: 'team-a', credential }))!.map((item: { revision: number }) => item.revision)).toEqual([1, 2])
    await dispose()
  })

  it('kills Helm at the hard deadline', async () => {
    // The same kill path serves the 390 s / 210 s execution deadlines; a read with a short deadline exercises it.
    await behaviour({ history: { sleep: 30_000 } })
    const helm = createHelm({ binary, workRoot: join(root, 'work') })
    const { dir, dispose } = await helm.workspace()
    const started = Date.now()
    const error = await helm.history(dir, { release: 'podinfo', namespace: 'team-a', credential, deadlineMs: 300 }).catch((caught: HelmError) => caught)
    expect(error.code).toBe('HELM_DEADLINE')
    expect(error.killed).toBe(true)
    expect(Date.now() - started).toBeLessThan(5000)
    await dispose()
  })

  it('refuses an incomplete credential before starting Helm', async () => {
    const helm = createHelm({ binary, workRoot: join(root, 'work') })
    const { dir, dispose } = await helm.workspace()
    await expect(helm.execute(dir, { action: 'install', release: 'r', chartDir: '/c', namespace: 'team-a', deploymentId: 'd', credential: { ...credential, token: '' } }))
      .rejects.toMatchObject({ code: 'CREDENTIAL_MISSING' })
    await dispose()
  })
})

describe('gate', () => {
  it('runs one task at a time and refuses beyond the queue', async () => {
    const gate = createGate({ queue: 1, waitMs: 1000 })
    let release!: () => void
    const first = gate.run(() => new Promise<void>(resolve => { release = resolve }))
    const second = gate.run(async () => 'second')
    await expect(gate.run(async () => 'third')).rejects.toMatchObject({ code: 'CATALOG_BUSY' })
    release()
    await first
    expect(await second).toBe('second')
  })
  it('times out waiting callers', async () => {
    const gate = createGate({ queue: 2, waitMs: 50 })
    let release!: () => void
    const first = gate.run(() => new Promise<void>(resolve => { release = resolve }))
    await expect(gate.run(async () => 'late')).rejects.toMatchObject({ code: 'CATALOG_BUSY' })
    release()
    await first
    expect(gate.busy).toBe(false)
  })
})

describe('classify', () => {
  it.each([
    ['Error: UPGRADE FAILED: another operation (install/upgrade/rollback) is in progress', 'RELEASE_PENDING'],
    ['Error: INSTALLATION FAILED: cannot re-use a name that is still in use', 'ALREADY_EXISTS'],
    ['Error: context deadline exceeded', 'HELM_TIMEOUT'],
    ['admission webhook "x" denied the request', 'ADMISSION_DENIED'],
    ['something else', 'HELM_FAILED'],
  ])('%s → %s', (text, code) => { expect(classify(text)).toBe(code) })
})
