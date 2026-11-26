// @vitest-environment node

import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { cpSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import fixture from './fixtures/ok170-release.json'
import { findRejectedImage, parse } from './recovery-image.mjs'

const deploy = fileURLToPath(new URL('./', import.meta.url))
const dir = mkdtempSync(join(tmpdir(), 'ok170-package-test-'))
const builder = 'build-ok170-g0-package.mjs'
const rejected = {
  consoleIndex: '5ddb683f54a41922dbe16a8817c59c4e057e860c' + '474895a18ae8c346f98cf903',
  producerIndex: '5c967e2b1e744cff9f6d5fdc290569d02f5624' + 'cacee80527a748df020d5f035c',
  consoleTag: 'dev-breakglass-v0.1.0-rc.' + '30',
  producerTag: 'console-observer-dev-v0.1.0-rc.' + '21',
  consoleShaTag: 'sha-93c99385426ea3a2f52e77aeda83b' + '85301288d6c',
  producerShaTag: 'sha-96027be2d8eefd9a20d13a96d021' + 'fde351ea43e9',
}
const digest = (c: string) => `sha256:${c.repeat(64)}`
const consoleImage = (d: string) => `ghcr.io/openkubes/ok-console@${d}`
const producerImage = (d: string) => `ghcr.io/openkubes/observed-state-producer@${d}`
const sha256 = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex')

afterAll(() => rmSync(dir, { recursive: true, force: true }))

function build(input: string | object, args: string[] = [], scripts = deploy) {
  const run = mkdtempSync(join(dir, 'build-'))
  const path = join(run, 'release.json')
  const out = join(run, 'package')
  writeFileSync(path, typeof input === 'string' ? input : JSON.stringify(input))
  const result = spawnSync(process.execPath, [join(scripts, builder), '--release', path, '--out', out, ...args], { encoding: 'utf8' })
  return { ...result, out }
}

const read = (path: string, name: string) => JSON.parse(readFileSync(join(path, `${name}.json`), 'utf8'))
const render = (name: string) => parse('yaml', execFileSync('kubectl', ['kustomize', join(deploy, 'overlays', name)], { encoding: 'utf8' }), 'invalid test render')
const invalid = (input: unknown) => input as never

const cases: [string, (value: typeof fixture) => void, string][] = [
  ['missing C1R', (v) => { Reflect.deleteProperty(v, 'C1R') }, 'missing: C1R'],
  ['extra release key', (v) => { Object.assign(v, { extra: true }) }, 'extra: extra'],
  ['wrong entry type', (v) => { v.C1 = invalid([]) }, 'C1 must be an object'],
  ['extra image key', (v) => { Object.assign(v.C1, { extra: true }) }, 'extra: extra'],
  ['missing provenance key', (v) => { Reflect.deleteProperty(v.C1.provenance, 'releaseTag') }, 'missing: releaseTag'],
  ['wrong provenance type', (v) => { v.C1.provenance = invalid(null) }, 'C1.provenance must be an object'],
  ['wrong source revision type', (v) => { v.sourceRevision = invalid(4) }, 'sourceRevision'],
  ['short image revision', (v) => { v.C0.provenance.revision = '1234' }, 'C0.provenance.revision'],
  ['wrong image type', (v) => { v.C1.image = invalid(3) }, 'C1: image'],
  ['tag-only image', (v) => { v.C1.image = 'ghcr.io/openkubes/ok-console:fixture' }, 'C1: image'],
  ['wrong repository', (v) => { v.C1.image = producerImage(digest('1')) }, 'C1: image'],
  ['non-hex digest', (v) => { v.P1.image = producerImage(digest('g')) }, 'P1: image'],
  ['all-zero digest', (v) => { v.C1.image = consoleImage(digest('0')) }, 'C1: image index'],
  ['wrong platforms type', (v) => { v.C1.platforms = invalid([]) }, 'C1: platforms must map platform names to child digests (object required)'],
  ['missing amd64', (v) => { v.C1.platforms = invalid({}) }, 'C1: platforms must map linux/amd64'],
  ['foreign platform', (v) => { Object.assign(v.C1.platforms, { 'windows/amd64': digest('a') }) }, 'C1: platforms must map only'],
  ['invalid child digest', (v) => { v.C1.platforms['linux/amd64'] = invalid(false) }, 'C1: platforms must map to valid'],
  ['zero child digest', (v) => { v.C1.platforms['linux/amd64'] = digest('0') }, 'C1: platform child'],
  ['child equals its index', (v) => { v.C1.platforms['linux/amd64'] = digest('1') }, 'C1: platforms must map to children different from the index'],
  ['duplicate platform children', (v) => { Object.assign(v.C1.platforms, { 'linux/arm64': v.C1.platforms['linux/amd64'] }) }, 'C1: platforms must map to distinct'],
  ['wrong tag type', (v) => { v.C1.provenance.releaseTag = invalid(true) }, 'C1.provenance.releaseTag'],
  ['wrong bootstrap tag family', (v) => { v.C1R.provenance.releaseTag = 'unrelated' }, 'C1R.provenance.releaseTag'],
  ['rejected console index', (v) => { v.C1.image = consoleImage(`sha256:${rejected.consoleIndex}`) }, 'C1.image contains rejected'],
  ['rejected producer index', (v) => { v.P1.image = producerImage(`sha256:${rejected.producerIndex}`) }, 'P1.image contains rejected'],
  ['rejected platform child', (v) => { v.C0.platforms['linux/amd64'] = `sha256:${rejected.consoleIndex}` }, 'C0.platforms.linux/amd64 contains rejected'],
  ['rejected console release tag', (v) => { v.C1.provenance.releaseTag = rejected.consoleTag }, 'C1.provenance.releaseTag contains rejected'],
  ['rejected producer release tag', (v) => { v.P1.provenance.releaseTag = rejected.producerTag }, 'P1.provenance.releaseTag contains rejected'],
  ['rejected console SHA tag', (v) => { v.C1.provenance.releaseTag = rejected.consoleShaTag }, 'C1.provenance.releaseTag contains rejected'],
  ['rejected producer SHA tag', (v) => { v.P1.provenance.releaseTag = rejected.producerShaTag }, 'P1.provenance.releaseTag contains rejected'],
  ['rejected tag in image', (v) => { v.C1.image = `ghcr.io/openkubes/ok-console:${rejected.consoleTag}` }, 'C1.image contains rejected'],
  ['C1R child equals C1 child', (v) => { v.C1R.platforms['linux/amd64'] = v.C1.platforms['linux/amd64'] }, 'C1R.image and C1R.platforms must not overlap'],
  ['C1R index equals C1 child', (v) => { v.C1R.image = consoleImage(v.C1.platforms['linux/amd64']) }, 'C1R.image and C1R.platforms must not overlap'],
  ['revision mismatch', (v) => { v.C1R.provenance.revision = 'e'.repeat(40) }, 'C1R.provenance.revision must equal'],
]

describe('OK-170 release and verifier inputs', () => {
  it.each(cases)('rejects %s', (name, mutate, message) => {
    const input = structuredClone(fixture)
    mutate(input)
    const result = build(input)
    expect(result.status).not.toBe(0)
    expect(result.stderr).toContain(message)
    console.log(`${name}: exit=${result.status} ${result.stderr.trim()}`)
  })

  it('rejects missing required CLI options', () => {
    const result = spawnSync(process.execPath, [join(deploy, builder), '--release', join(deploy, 'fixtures/ok170-release.json')], { encoding: 'utf8' })
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('Usage:')
  })

  it('rejects duplicate release JSON keys', () => {
    const result = build(`{"C1R":null,${JSON.stringify(fixture).slice(1)}`)
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('release.json must be valid JSON without duplicate keys')
  })

  it.each(Object.entries(rejected))('recognizes the independent %s denylist value', (_name, value) => {
    expect(findRejectedImage(`image: example@${value}`)).toBe(value)
  })

  const verifierInput = (name: string, value: object | null) => {
    const path = join(mkdtempSync(join(dir, 'verifier-')), `${name}.json`)
    writeFileSync(path, JSON.stringify(value))
    return [`--${name}`, path]
  }

  it.each([
    ['deltas', null, 'must be an object'],
    ['allowlist', null, 'must be an object'],
    ['deltas', { 'Service/foreign': [] }, 'Service/foreign'],
    ['deltas', { 'Namespace/openkubes-console': [] }, 'Namespace/openkubes-console'],
    ['allowlist', {}, 'must name exactly the admitted objects'],
  ] as const)('rejects invalid %s input %j', (name, input, message) => {
    const result = build(fixture, verifierInput(name, input))
    expect(result.status).toBe(1)
    expect(result.stderr).toContain(message)
  })

  it('includes both supplied verifier files with the verifier object keys', () => {
    const live = render('ok-shared-live') as { kind: string, metadata: { name: string } }[]
    const allowlist = Object.fromEntries(live.filter(({ kind }) => ['Deployment', 'Service', 'ConfigMap', 'Ingress'].includes(kind))
      .map(({ kind, metadata }) => [`${kind}/${metadata.name}`, [{ manager: 'ok-172-live', operation: 'Apply' }]]))
    const deltas = { 'Deployment/ok-console': [{ path: '/spec/replicas', value: 2 }] }
    const result = build(fixture, [...verifierInput('allowlist', allowlist), ...verifierInput('deltas', deltas)])
    expect(result.stderr).toBe('')
    expect(result.status).toBe(0)
    expect(read(result.out, 'deltas')).toEqual(deltas)
    expect(read(result.out, 'allowlist')).toEqual(allowlist)
    expect(readFileSync(join(result.out, 'SHA256SUMS'), 'utf8')).toMatch(/\.\/allowlist\.json\n[\s\S]*\.\/deltas\.json\n/)
  })

  it('rejects a rejected image identifier in a supplied verifier file', () => {
    const result = build(fixture, verifierInput('deltas', {
      'Deployment/ok-console': [{ path: '/spec/template/spec/containers/0/image', value: consoleImage(`sha256:${rejected.consoleIndex}`) }],
    }))
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('deltas.json contains rejected image identifier')
  })
})

describe('OK-170 package artifacts', () => {
  let out: string
  beforeAll(() => {
    const result = build(fixture)
    expect(result.stderr).toBe('')
    expect(result.status).toBe(0)
    out = result.out
  })

  it('refuses to overwrite an existing output directory', () => {
    const old = readFileSync(join(out, 'SHA256SUMS'), 'utf8')
    const result = build({ ...fixture, sourceRevision: 'e'.repeat(40) }, ['--out', out])
    expect(result.status).toBe(1)
    expect(result.stderr).toMatch(/EEXIST.*mkdir/)
    expect(readFileSync(join(out, 'SHA256SUMS'), 'utf8')).toBe(old)
  })

  it('binds the exact gate bytes and every package file in verifier checksum order', () => {
    const manifest = read(out, 'manifest')
    expect(manifest.sourceRevision).toBe(fixture.sourceRevision)
    expect(manifest.GATE_SHA256).toBe(sha256(readFileSync(join(deploy, 'ok170-gates.mjs'))))
    const sums = readFileSync(join(out, 'SHA256SUMS'), 'utf8')
    expect(sums).toBe(readdirSync(out).filter((path) => path !== 'SHA256SUMS').sort()
      .map((path) => `${sha256(readFileSync(join(out, path)))}  ./${path}\n`).join(''))
    for (const name of ['deltas.json', 'allowlist.json']) expect(readdirSync(out)).not.toContain(name)
  })

  it('emits the G0 runtime-identity object keyed by Deployment with the child digests', () => {
    expect(read(out, 'expected-images')).toEqual({
      'Deployment/ok-console': { container: 'console', image: fixture.C0.image, imageIDs: [fixture.C0.platforms['linux/amd64']] },
      'Deployment/observed-state-producer': { container: 'producer', image: fixture.P0.image, imageIDs: [fixture.P0.platforms['linux/amd64']] },
    })
  })

  it('emits identity-only handover, exact breakglass undo, and a selector-only withdrawal', () => {
    const identity = { apiVersion: 'v1', kind: 'Service', metadata: { name: 'observed-state-producer', namespace: 'openkubes-console' } }
    const find = (overlay: string) => render(overlay).find((o: typeof identity) => o.kind === identity.kind && o.metadata.name === identity.metadata.name)
    const service = find('ok-shared-live')
    expect(read(out, 'HANDOVER_ARTIFACT')).toEqual(identity)
    expect(read(out, 'HANDOVER_UNDO_ARTIFACT')).toEqual(find('ok-shared-breakglass'))
    expect(read(out, 'WITHDRAW_RESTORE')).toEqual(service)
    expect(read(out, 'WITHDRAW')).toEqual({ ...service, spec: { ...service.spec, selector: { 'openkubes.io/ok170-fault': 'unavailable' } } })
  })

  it('keeps both upgrades per object and preserves the other rendered fields', () => {
    const live = render('ok-shared-live')
    const console = live.find((o: { kind: string, metadata: { name: string } }) => o.kind === 'Deployment' && o.metadata.name === 'ok-console')
    console.spec.template.spec.containers.find((c: { name: string }) => c.name === 'console').image = fixture.C1.image
    expect(read(out, 'C1_UPGRADE')).toEqual(console)
    const producer = live.find((o: { kind: string, metadata: { name: string } }) => o.kind === 'Deployment' && o.metadata.name === 'observed-state-producer')
    const app = producer.spec.template.spec.containers.find((c: { name: string }) => c.name === 'producer')
    app.image = fixture.P1.image
    expect(read(out, 'P1_MANIFEST')).toEqual(producer)
    expect(read(out, 'EMERGENCY_P_MANIFEST')).toEqual(producer)
    app.image = fixture.P0.image
    expect(read(out, 'P0_MANIFEST')).toEqual(producer)
    expect(read(out, 'C1_UPGRADE_CONFIGMAP')).toEqual(live.find((o: { metadata: { name: string } }) => o.metadata.name === 'observed-state-producer-cluster-observations'))
  })

  it('limits same-epoch control to one template annotation and allocates distinct transition identifiers', () => {
    const base = read(out, 'C1_UPGRADE')
    const control = read(out, 'SAME_EPOCH_CONTROL')
    const metadata = control.spec.template.metadata
    expect(metadata.annotations['openkubes.io/ok170-rollout-control']).toBeTruthy()
    expect(metadata.annotations['kubectl.kubernetes.io/restartedAt']).toBeUndefined()
    delete metadata.annotations['openkubes.io/ok170-rollout-control']
    if (!Object.keys(metadata.annotations).length) delete metadata.annotations
    expect(control).toEqual(base)
    expect(read(out, 'SAME_EPOCH_RESTORE')).toEqual(base)

    const epochs = new Set()
    const revisions = new Set()
    for (const [artifact, image] of [
      ['C1_UPGRADE', fixture.C1.image], ['C0_ROLLBACK', fixture.C0.image],
      ['C1_FORWARD', fixture.C1.image], ['EMERGENCY_C_MANIFEST', fixture.C1.image],
    ]) {
      const deployment = read(out, artifact)
      const app = deployment.spec.template.spec.containers.find((c: { name: string }) => c.name === 'console')
      expect(app.image).toBe(image)
      const env = Object.fromEntries(app.env.map((entry: { name: string, value: string }) => [entry.name, entry.value]))
      epochs.add(env.OK_CONSOLE_SESSION_EPOCH)
      revisions.add(env.OK_CONSOLE_AUTHORIZATION_REVISION)
      app.image = fixture.C1.image
      app.env.find((e: { name: string }) => e.name === 'OK_CONSOLE_SESSION_EPOCH').value = 'ok-shared-phase-b1-1'
      app.env.find((e: { name: string }) => e.name === 'OK_CONSOLE_AUTHORIZATION_REVISION').value = 'ok-shared-bootstrap-v1'
      expect(deployment).toEqual(base)
    }
    expect(epochs.size).toBe(4)
    expect(revisions.size).toBe(4)
  })
})

it('records the unreleased bootstrap sentinel and omits recovery renders', () => {
  const result = build(fixture)
  expect(result.stderr).toBe('')
  expect(result.status).toBe(0)
  expect(read(result.out, 'manifest').recovery.status).toBe('blocked')
  expect(readdirSync(result.out)).not.toContain('recovery')
})

describe('OK-170 recovery in a scratch copy with reviewed pins', () => {
  const stage = mkdtempSync(join(dir, 'released-'))
  const scripts = join(stage, 'deploy/kubernetes')
  beforeAll(() => {
    cpSync(deploy, scripts, { recursive: true })
    const expectedPath = join(scripts, 'overlays/expected-digests.json')
    const expected = JSON.parse(readFileSync(expectedPath, 'utf8'))
    for (const [name, role] of [['ok-shared-breakglass', 'C1'], ['ok-shared-bootstrap-recovery', 'C1R']] as const) {
      const path = join(scripts, 'overlays', name, 'kustomization.yaml')
      const { image, platforms, provenance } = fixture[role]
      writeFileSync(path, readFileSync(path, 'utf8').replace(expected[name].image.split('@')[1], image.split('@')[1]))
      expected[name] = { image, platforms, ...(role === 'C1R' ? { provenance: { authMode: 'bootstrap', dataMode: 'bff', ...provenance } } : {}) }
    }
    writeFileSync(expectedPath, JSON.stringify(expected))
  })

  it('hashes both renderer outputs and extracts only the two matching Console objects deterministically', () => {
    const first = build(fixture, [], scripts)
    const second = build(fixture, [], scripts)
    expect(first.stderr).toBe('')
    expect(first.status).toBe(0)
    expect(second.status).toBe(0)
    expect(read(first.out, 'manifest').recovery.status).toBe('rendered')
    for (const [name, role] of [['bootstrap', 'C1R'], ['post-recovery', 'C1']] as const) {
      const path = `recovery/${name}.yaml`
      const bytes = readFileSync(join(first.out, path))
      expect(bytes.equals(readFileSync(join(second.out, path)))).toBe(true)
      const deployment = read(first.out, `recovery/${name}-deployment`)
      const rendered = parse('yaml', bytes.toString(), 'invalid recovery YAML')
      expect(deployment).toEqual(rendered.find((o: { kind: string, metadata: { name: string } }) => o.kind === 'Deployment' && o.metadata.name === 'ok-console'))
      expect(deployment.spec.template.spec.containers[0].image).toBe(fixture[role].image)
      expect(bytes.toString()).not.toContain('REPLACE_')
      expect(readFileSync(join(first.out, 'SHA256SUMS'), 'utf8')).toContain(`${sha256(bytes)}  ./${path}\n`)
    }
    expect(readFileSync(join(first.out, 'SHA256SUMS'), 'utf8')).toBe(readFileSync(join(second.out, 'SHA256SUMS'), 'utf8'))
  })

  it('rejects a release that differs from reviewed recovery images', () => {
    const input = structuredClone(fixture)
    input.C1.image = consoleImage(digest('6'))
    const result = build(input, [], scripts)
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('C1.image and platforms must match')
  })

  it('rejects a release that differs from reviewed bootstrap provenance', () => {
    const input = structuredClone(fixture)
    input.C1R.provenance.releaseTag = 'dev-v9.99'
    const result = build(input, [], scripts)
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('C1R.provenance must match')
  })
})

describe('OK-170 render prerequisites', () => {
  it.each([
    ['missing producer Deployment', '  - producer-deployment.yaml', '', 'exactly one Deployment/observed-state-producer', 'kustomization.yaml'],
    ['missing Console app container', '"name": "console"', '"name": "other"', 'exactly one console container', '../../base/deployment.json'],
    ['rejected image in overlay', /image: ghcr\.io\/openkubes\/observed-state-producer@sha256:[a-f0-9]{64}/, `image: ${producerImage(`sha256:${rejected.producerIndex}`)}`, 'ok-shared-live contains rejected image identifier', 'producer-deployment.yaml'],
    ['missing epoch variable', 'name: OK_CONSOLE_SESSION_EPOCH', 'name: OK_CONSOLE_UNUSED_EPOCH', 'expected one literal OK_CONSOLE_SESSION_EPOCH', 'kustomization.yaml'],
  ] as const)('rejects %s in the rendered input', (_name, find, replacement, message, file) => {
    const stage = mkdtempSync(join(dir, 'render-input-'))
    const scripts = join(stage, 'deploy/kubernetes')
    cpSync(deploy, scripts, { recursive: true })
    const path = join(scripts, 'overlays', 'ok-shared-live', file)
    const source = readFileSync(path, 'utf8')
    const changed = source.replace(find, replacement)
    expect(changed).not.toBe(source)
    writeFileSync(path, changed)
    const result = build(fixture, [], scripts)
    expect(result.status).toBe(1)
    expect(result.stderr).toContain(message)
  })
})
