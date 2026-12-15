// @vitest-environment node

import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { cpSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setImmediate } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import fixture from './fixtures/ok170-release.json'
import rehearsalRelease from './fixtures/ok170-rehearsal/release.json'
import { stageRehearsalBuilder } from './fixtures/ok170-rehearsal/pin-cases.mjs'
import { sentinelEntry } from './fixtures/releasedRecovery'
import { findRejectedImage, parse } from './recovery-image.mjs'

const deploy = fileURLToPath(new URL('./', import.meta.url))
const dir = mkdtempSync(join(tmpdir(), 'ok170-package-test-'))
let baselineScripts: string
let renderedAllowlist: Record<string, object[]>
const producerService = 'Service/observed-state-producer'
const verifierFlags = ['deltas', 'allowlist', 'release-selected', 'undo-selected', 'pre-h-allowlist', 'post-h-allowlist']
const liveOwner = { manager: 'ok-172-live', operation: 'Apply', required: true }
const breakglassOwner = { ...liveOwner, manager: 'ok-173-breakglass' }
const preH = [liveOwner, breakglassOwner]
const postH = [liveOwner]
const releasePaths = [['f:spec', 'k:{"b":[{"y":2,"x":1}],"a":1}'], ['f:spec', 'v:{"a":1}'], ['i:01'], []]
const undoPaths = [[], ['i:01'], ['f:spec', 'v:{"a":1}'], ['f:spec', 'k:{ "a":1,"b":[{"x":1,"y":2}]}']]
const selected = (paths: unknown, manager = liveOwner.manager) => ({ [producerService]: { manager, paths } })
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
const childImage = (entry: typeof fixture.C0 | typeof fixture.P0 | typeof fixture.C1 | typeof fixture.P1 | typeof fixture.C1R) =>
  entry.image.split('@')[0] + '@' + entry.platforms['linux/amd64']
const sha256 = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex')

afterAll(() => rmSync(dir, { recursive: true, force: true }))
// Let Vitest deliver worker updates between synchronous CLI fixtures.
afterEach(() => setImmediate())

const cli = (args: string[], scripts = deploy, options = {}) =>
  spawnSync(process.execPath, [join(scripts, builder), ...args], { encoding: 'utf8', ...options })

const read = (path: string, name: string) => JSON.parse(readFileSync(join(path, `${name}.json`), 'utf8'))
const ledgerPath = join(dir, 'ledger.json')
beforeAll(() => {
  baselineScripts = scratchTree('baseline')
  const live = render('ok-shared-live') as { kind: string, metadata: { name: string } }[]
  renderedAllowlist = Object.fromEntries(live.filter(({ kind }) => ['Deployment', 'Service', 'ConfigMap', 'Ingress'].includes(kind))
    .map(({ kind, metadata }) => [`${kind}/${metadata.name}`, [{ manager: 'ok-172-live', operation: 'Apply' }]]))
  const result = cli(['--new-identifiers', ledgerPath])
  expect(result.status, result.stderr).toBe(0)
})

function scratchTree(name: string, bootstrapReleased = false) {
  const scripts = join(mkdtempSync(join(dir, `${name}-`)), 'deploy/kubernetes')
  cpSync(deploy, scripts, { recursive: true })
  const expectedPath = join(scripts, 'overlays/expected-digests.json')
  const expected = read(join(scripts, 'overlays'), 'expected-digests')
  if (!bootstrapReleased) expected['ok-shared-bootstrap-recovery'] = sentinelEntry
  const records = [['ok-shared-breakglass', 'C1'], ['ok-shared-bootstrap-recovery', 'C1R']] as const
  for (const [name, role] of bootstrapReleased ? records : records.slice(0, 1)) {
    const path = join(scripts, 'overlays', name, 'kustomization.yaml')
    const { image, platforms, provenance } = fixture[role]
    writeFileSync(path, readFileSync(path, 'utf8').replace(expected[name].platforms['linux/amd64'], platforms['linux/amd64']))
    const authMode = role === 'C1R' ? 'bootstrap' : 'breakglass'
    expected[name] = { image, platforms, provenance: { authMode, dataMode: 'bff', ...provenance } }
  }
  writeFileSync(expectedPath, JSON.stringify(expected))
  return scripts
}

function build(input: string | object, args: string[] = [], scripts = baselineScripts, artifactsOnly = true, options = {}, identifiers = ledgerPath) {
  const run = mkdtempSync(join(dir, 'build-'))
  const path = join(run, 'release.json')
  const out = join(run, 'package')
  writeFileSync(path, typeof input === 'string' ? input : JSON.stringify(input))
  const result = cli(['--release', path, '--out', out, '--identifiers', identifiers, ...(artifactsOnly ? ['--artifacts-only'] : []), ...args], scripts, options)
  return { ...result, out }
}

function refuse(result: ReturnType<typeof cli>, message: string) {
  console.log(`exit=${result.status} ${result.stderr.trim()}`)
  expect(result.status).toBe(1)
  expect(result.stderr).toContain(message)
}

function verifierInput(name: string, value: unknown) {
  const path = join(mkdtempSync(join(dir, 'verifier-')), `${name}.json`)
  writeFileSync(path, JSON.stringify(value))
  return [`--${name}`, path]
}

function verifierArgs(ownership: 'pre-h' | 'post-h' = 'post-h', overrides: Record<string, unknown> = {}, omit?: string) {
  const inputs: Record<string, unknown> = {
    deltas: ownership === 'pre-h' ? { [producerService]: [] } : {},
    allowlist: { ...renderedAllowlist, [producerService]: ownership === 'pre-h' ? preH : postH },
    'release-selected': selected(releasePaths),
    'undo-selected': selected(undoPaths, breakglassOwner.manager),
    'pre-h-allowlist': { [producerService]: [...preH].reverse() },
    'post-h-allowlist': { [producerService]: postH },
    ...overrides,
  }
  return [
    ...(omit === 'ownership' ? [] : ['--ownership', ownership]),
    ...Object.entries(inputs).filter(([name]) => name !== omit).flatMap(([name, value]) => verifierInput(name, value)),
  ]
}

function buildVerifier(overrides: Record<string, unknown>) {
  return build(fixture, verifierArgs('post-h', overrides), baselineScripts, false)
}

const render = (name: string, scripts = deploy) => parse('yaml', execFileSync('kubectl', ['kustomize', join(scripts, 'overlays', name)], { encoding: 'utf8' }), 'invalid test render')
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
  ['swapped C1 and C1R', (v) => { [v.C1, v.C1R] = [v.C1R, v.C1] }, 'C1.provenance.releaseTag'],
  ['C1 tag with a non-numeric version', (v) => { v.C1.provenance.releaseTag = 'dev-breakglass-vX' }, 'C1.provenance.releaseTag'],
  ['C1 tag with an underscore', (v) => { v.C1.provenance.releaseTag = 'dev-breakglass-v1_test' }, 'C1.provenance.releaseTag'],
  ['P1 tag with a non-numeric version', (v) => { v.P1.provenance.releaseTag = 'console-observer-dev-vX' }, 'P1.provenance.releaseTag'],
  ['P1 tag with a version longer than 64 characters', (v) => { v.P1.provenance.releaseTag = 'console-observer-dev-v' + '1'.repeat(65) }, 'P1.provenance.releaseTag'],
  ['wrong producer tag family', (v) => { v.P1.provenance.releaseTag = 'dev-v0.1.0' }, 'P1.provenance.releaseTag'],
  ['C1 index equals C0 index', (v) => { v.C1.image = v.C0.image }, 'C1.image and C1.platforms must not overlap C0'],
  ['P1 index equals P0 index with different platforms', (v) => { v.P1 = { ...v.P0, platforms: v.P1.platforms } }, 'P1.image and P1.platforms must not overlap P0'],
  ['P1 and P0 differ only in provenance', (v) => { v.P1 = { ...v.P0, provenance: { ...v.P0.provenance, revision: '9'.repeat(40) } } }, 'P1.image and P1.platforms must not overlap P0'],
  ['C1R child equals C0 index', (v) => { v.C1R.platforms['linux/amd64'] = v.C0.image.split('@')[1] }, 'C1R.image and C1R.platforms must not overlap C0'],
  ['P1 child equals P0 child', (v) => { v.P1.platforms['linux/amd64'] = v.P0.platforms['linux/amd64'] }, 'P1.image and P1.platforms must not overlap P0'],
  ['wrong bootstrap tag family', (v) => { v.C1R.provenance.releaseTag = 'unrelated' }, 'C1R.provenance.releaseTag'],
  ['rejected console index', (v) => { v.C1.image = consoleImage(`sha256:${rejected.consoleIndex}`) }, 'C1.image contains rejected'],
  ['rejected producer index', (v) => { v.P1.image = producerImage(`sha256:${rejected.producerIndex}`) }, 'P1.image contains rejected'],
  ['rejected platform child', (v) => { v.C0.platforms['linux/amd64'] = `sha256:${rejected.consoleIndex}` }, 'C0.platforms.linux/amd64 contains rejected'],
  ['rejected console release tag', (v) => { v.C1.provenance.releaseTag = rejected.consoleTag }, 'C1.provenance.releaseTag contains rejected'],
  ['rejected producer release tag', (v) => { v.P1.provenance.releaseTag = rejected.producerTag }, 'P1.provenance.releaseTag contains rejected'],
  ['rejected console SHA tag', (v) => { v.C1.provenance.releaseTag = rejected.consoleShaTag }, 'C1.provenance.releaseTag contains rejected'],
  ['rejected producer revision', (v) => { v.P1.provenance.revision = rejected.producerShaTag.slice(4) }, 'P1.provenance.revision contains rejected'],
  ['rejected producer SHA tag', (v) => { v.P1.provenance.releaseTag = rejected.producerShaTag }, 'P1.provenance.releaseTag contains rejected'],
  ['rejected tag in image', (v) => { v.C1.image = `ghcr.io/openkubes/ok-console:${rejected.consoleTag}` }, 'C1.image contains rejected'],
  ['C1R child equals C1 child', (v) => { v.C1R.platforms['linux/amd64'] = v.C1.platforms['linux/amd64'] }, 'C1R.image and C1R.platforms must not overlap'],
  ['C1R index equals C1 child', (v) => { v.C1R.image = consoleImage(v.C1.platforms['linux/amd64']) }, 'C1R.image and C1R.platforms must not overlap'],
  ['revision mismatch', (v) => { v.C1R.provenance.revision = 'e'.repeat(40) }, 'C1R.provenance.revision must equal'],
]

describe('OK-170 explicit identifier ledger', () => {
  it('generates a second disjoint ledger with all 15 keys', () => {
    const second = join(dir, 'second-ledger.json')
    const result = cli(['--new-identifiers', second])
    expect(result.status, result.stderr).toBe(0)
    const first = read(dir, 'ledger')
    const other = read(dir, 'second-ledger')
    expect(Object.keys(first)).toHaveLength(15)
    expect(Object.keys(other)).toEqual(Object.keys(first))
    expect(new Set([...Object.values(first), ...Object.values(other)]).size).toBe(30)
  })

  it('refuses an existing ledger and preserves its bytes', () => {
    const original = readFileSync(ledgerPath, 'utf8')
    refuse(cli(['--new-identifiers', ledgerPath]), 'EEXIST')
    expect(readFileSync(ledgerPath, 'utf8')).toBe(original)
  })

  it('refuses to combine generation with build options', () => {
    const path = join(dir, 'mixed-ledger.json')
    refuse(cli(['--new-identifiers', path, '--artifacts-only']), 'must be used alone')
    expect(existsSync(path)).toBe(false)
  })

  it('rejects a ledger with duplicate UUID suffixes across different prefixes', () => {
    const first = read(dir, 'ledger') as Record<string, string>
    const suffix = first.forwardEpoch.slice(-36)
    const ledger = Object.fromEntries(Object.entries(first).map(([key, value]) => [key, value.slice(0, -36) + suffix]))
    const path = join(dir, 'duplicate-suffixes.json')
    writeFileSync(path, JSON.stringify(ledger))
    refuse(build(fixture, [], baselineScripts, true, {}, path), 'UUID suffixes must be distinct')
  })

  it.each([
    ['E0 value', { rollbackEpoch: 'ok-shared-phase-b1-1' }, 'must not reuse the rendered E0/A0'],
    ['A0 value', { rollbackEpoch: 'ok-shared-bootstrap-v1' }, 'must not reuse the rendered E0/A0'],
    ['extra key', { extra: 'extra' }, 'extra: extra'],
    ['missing key', { retryEpoch: undefined }, 'missing: retryEpoch'],
    ['wrong type', { rolloutControl: 3 }, 'rolloutControl must have the form'],
    ['wrong UUID format', { rolloutControl: 'ok-shared-ok170-rollout-control-abc' }, 'rolloutControl must have the form'],
  ] as const)('rejects a ledger with %s', (_name, changes, message) => {
    const ledger = { ...read(dir, 'ledger'), ...changes }
    const path = join(mkdtempSync(join(dir, 'invalid-ledger-')), 'identifiers.json')
    writeFileSync(path, JSON.stringify(ledger))
    refuse(build(fixture, [], baselineScripts, true, {}, path), message)
  })

  it('requires a ledger for a build', () => {
    const result = cli(['--release', join(deploy, 'fixtures/ok170-release.json'), '--out', join(dir, 'no-ledger'), '--artifacts-only'])
    refuse(result, 'Usage:')
  })
})

it('runs the recovery CLI through an absolute symlinked path and refuses the sentinel', () => {
  const link = join(dir, 'linked-deployment')
  symlinkSync(baselineScripts, link, 'dir')
  const out = join(dir, 'symlinked-recovery')
  const result = spawnSync(process.execPath, [join(link, 'render-ok-shared-recovery.mjs'), out], {
    cwd: join(baselineScripts, '../..'), encoding: 'utf8',
  })
  refuse(result, 'No bootstrap-built recovery image has been released')
  expect(existsSync(out)).toBe(false)
})

describe('OK-170 release and verifier inputs', () => {
  it.each(cases)('rejects %s', (name, mutate, message) => {
    const input = structuredClone(fixture)
    mutate(input)
    const result = build(input)
    expect(result.status).not.toBe(0)
    expect(result.stderr).toContain(message)
    console.log(`${name}: exit=${result.status} ${result.stderr.trim()}`)
  })

  it.each(['index', 'arm64', 'foreign-repository'] as const)('stops on a tracked C0 pin using %s', (variant) => {
    const scripts = scratchTree('live-pin-' + variant)
    const path = join(scripts, 'overlays/ok-shared-live/kustomization.yaml')
    const source = readFileSync(path, 'utf8')
    const entry = fixture.C0
    const amd64 = entry.platforms['linux/amd64']
    const pin = variant === 'index' ? entry.image.split('@')[1] : entry.platforms['linux/arm64']
    const changed = variant === 'foreign-repository'
      ? source.replace('digest: ' + amd64, 'newName: ghcr.io/example/foreign-console\n    digest: ' + amd64)
      : source.replace('digest: ' + amd64, 'digest: ' + pin)
    expect(changed).not.toBe(source)
    writeFileSync(path, changed)
    const result = build(fixture, [], scripts)
    refuse(result, `G0 live C0 ${childImage(entry)} differs from the tracked ok-shared-live pin`)
    expect(existsSync(result.out)).toBe(false)
  })

  it('rejects missing required CLI options', () => {
    const result = spawnSync(process.execPath, [join(deploy, builder), '--release', join(deploy, 'fixtures/ok170-release.json')], { encoding: 'utf8' })
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('Usage:')
  })

  it('rejects duplicate selected JSON keys that the gate collapses', () => {
    const args = verifierArgs('pre-h', { 'undo-selected': selected([['f:spec', 'f:selector']], breakglassOwner.manager) })
    const path = args[args.indexOf('--release-selected') + 1]
    const fields = { 'f:spec': { 'f:selector': {} } }
    const snapshot = {
      apiVersion: 'v1', kind: 'Service', metadata: {
        name: 'observed-state-producer', namespace: 'openkubes-console', uid: 'test-svc', resourceVersion: '1',
        managedFields: [liveOwner, breakglassOwner].map(({ manager, operation }) =>
          ({ manager, operation, apiVersion: 'v1', fieldsType: 'FieldsV1', fieldsV1: fields })),
      },
      spec: { selector: { app: 'producer' } },
    }
    const first = JSON.stringify(selected([['f:ignored']])).slice(0, -1)
    const second = JSON.stringify(selected([['f:spec', 'f:selector']])).slice(1)
    writeFileSync(path, `${first},${second}`)
    const { out, ...result } = build(fixture, args, baselineScripts, false)
    refuse(result, 'release-selected.json must be valid JSON without duplicate keys')
    expect(existsSync(out)).toBe(false)
    const bin = mkdtempSync(join(dir, 'gate-bin-'))
    const snapshotPath = join(bin, 'snapshot.json')
    const artifact = join(bin, 'artifact.json')
    writeFileSync(snapshotPath, JSON.stringify(snapshot))
    writeFileSync(artifact, JSON.stringify({ apiVersion: 'v1', kind: 'Service', metadata: { name: snapshot.metadata.name } }))
    writeFileSync(join(bin, 'kubectl'), `#!${process.execPath}
const { readFileSync } = require('node:fs')
const args = process.argv.slice(2)
const cmd = args[5]
if (cmd === 'version') console.log(JSON.stringify({ clientVersion: { gitVersion: 'v1.34.1' } }))
else {
  const live = JSON.parse(readFileSync(process.env.TEST_SNAPSHOT))
  if (cmd === 'apply' && args.includes('--dry-run=server') && args.includes('--field-manager=ok-173-breakglass')) {
    live.metadata.managedFields = live.metadata.managedFields.slice(0, 1)
  } else if (cmd !== 'get') process.exit(2)
  console.log(JSON.stringify(live))
}
`, { mode: 0o700 })
    const gate = spawnSync(process.execPath, [join(deploy, 'ok170-gates.mjs'), 'ownership-release',
      '--context', 'stub', '--namespace', 'openkubes-console', '--snapshot', snapshotPath,
      '--artifact', artifact, '--selected', path, '--manager', breakglassOwner.manager], {
      encoding: 'utf8', env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, TEST_SNAPSHOT: snapshotPath, KUBECTL_KUBERC: 'false' },
    })
    expect(gate.status, gate.stderr).toBe(0)
    expect(JSON.parse(gate.stdout.split('\n')[0])).toMatchObject([{ object: producerService, verdict: 'pass' }])
  })

  it('rejects duplicate release JSON keys', () => {
    const result = build(`{"C1R":null,${JSON.stringify(fixture).slice(1)}`)
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('release.json must be valid JSON without duplicate keys')
  })

  it.each(Object.entries(rejected))('recognizes the independent %s denylist value', (_name, value) => {
    expect(findRejectedImage(`image: example@${value}`)).toBe(value)
  })

  it.each([
    ['deltas', null, 'must be an object'],
    ['allowlist', null, 'must be an object'],
    ['deltas', { 'Service/foreign': [] }, 'Service/foreign'],
    ['deltas', { 'Namespace/openkubes-console': [] }, 'Namespace/openkubes-console'],
    ['allowlist', {}, 'must name exactly the admitted objects'],
  ] as const)('rejects invalid %s input %j', (name, input, message) => {
    const result = buildVerifier({ [name]: input })
    refuse(result, message)
  })

  it.each(['ownership', ...verifierFlags])('requires --%s for a pre-H package', (name) => {
    refuse(build(fixture, verifierArgs('pre-h', {}, name), baselineScripts, false), `--${name} is required unless --artifacts-only is set`)
  })

  it.each(verifierFlags.slice(2))('requires --%s for a post-H package', (name) => {
    refuse(build(fixture, verifierArgs('post-h', {}, name), baselineScripts, false), `--${name} is required unless --artifacts-only is set`)
  })

  it.each(['ownership', ...verifierFlags])('rejects --artifacts-only with --%s', (name) => {
    const result = build(fixture, [`--${name}`, 'unused'])
    refuse(result, `--artifacts-only cannot be combined with --${name}`)
    expect(existsSync(result.out)).toBe(false)
  })

  it('rejects an unknown ownership phase', () => {
    const args = verifierArgs()
    args[args.indexOf('--ownership') + 1] = 'unknown'
    refuse(build(fixture, args, baselineScripts, false), '--ownership must be pre-h or post-h')
  })

  it.each([
    ['object instead of array', {}, 'must be an array'],
    ['foreign path', [{ path: '/status/foo', value: 1 }], 'invalid delta entry'],
    ['invalid JSON pointer escape', [{ path: '/spec/~2', value: 1 }], 'invalid delta entry'],
    ['missing directive', [{ path: '/spec/replicas' }], 'invalid delta entry'],
    ['conflicting directives', [{ path: '/spec/replicas', value: 1, deleted: true }], 'invalid delta entry'],
    ['false deleted directive', [{ path: '/spec/replicas', deleted: false }], 'invalid delta entry'],
    ['extra key', [{ path: '/spec/replicas', value: 1, extra: true }], 'invalid delta entry'],
    ['overlapping paths', [{ path: '/spec', value: {} }, { path: '/spec/replicas', value: 1 }], 'overlapping delta paths'],
  ] as const)('rejects delta %s', (_name, input, message) => {
    refuse(buildVerifier({ deltas: { 'Deployment/ok-console': input } }), message)
  })

  it.each([
    ['empty array', [], 'must be a non-empty array'],
    ['null array', null, 'must be a non-empty array'],
    ['null entry', [null], 'invalid allowlist entry'],
    ['empty manager', [{ manager: ' ', operation: 'Apply' }], 'invalid allowlist entry'],
    ['wrong operation', [{ manager: 'test', operation: 'Delete' }], 'invalid allowlist entry'],
    ['wrong subresource type', [{ manager: 'test', operation: 'Apply', subresource: 1 }], 'invalid allowlist entry'],
    ['wrong required type', [{ manager: 'test', operation: 'Apply', required: 'false' }], 'invalid allowlist entry'],
    ['extra key', [{ manager: 'test', operation: 'Apply', extra: true }], 'invalid allowlist entry'],
  ] as const)('rejects allowlist %s', (_name, input, message) => {
    refuse(buildVerifier({ allowlist: { 'Deployment/ok-console': input } }), message)
  })

  it.each([rejected.consoleIndex, rejected.producerIndex])('recognizes an embedded rejected digest %s', (digest) => {
    expect(findRejectedImage(`prefix${digest.toUpperCase()}suffix`)).toBe(digest)
  })

  it.each([rejected.consoleTag, rejected.producerTag])('allows longer tag %s0', (tag) => {
    expect(findRejectedImage(`image: repo:${tag}0`)).toBeUndefined()
    expect(findRejectedImage(`image: repo:X${tag}`)).toBeUndefined()
    expect(findRejectedImage(`image: repo:${tag} `)).toBe(tag)
  })

  it.each(['pre-h', 'post-h'] as const)('includes and hashes every verifier input at g0 for %s', (ownership) => {
    const args = verifierArgs(ownership)
    const result = build(fixture, args, baselineScripts, false)
    expect(result.stderr).toBe('')
    expect(result.status).toBe(0)
    expect(read(result.out, 'manifest')).toMatchObject({
      checkpoint: 'g0', ownership,
      verifierInputs: { artifactsOnly: false, ...Object.fromEntries(verifierFlags.map((name) => [name, `${name}.json`])) },
    })
    const sums = readFileSync(join(result.out, 'SHA256SUMS'), 'utf8')
    for (const name of verifierFlags) {
      const input = readFileSync(args[args.indexOf(`--${name}`) + 1])
      const output = readFileSync(join(result.out, `${name}.json`))
      expect(JSON.parse(output.toString())).toEqual(JSON.parse(input.toString()))
      if (name !== 'deltas' && name !== 'allowlist') expect(output).toEqual(input)
      expect(sums).toContain(`${sha256(output)}  ./${name}.json
`)
    }
  })

  it('rejects a rejected image identifier in a supplied verifier file', () => {
    refuse(buildVerifier({ deltas: {
      'Deployment/ok-console': [{ path: '/spec/template/spec/containers/0/image', value: consoleImage(`sha256:${rejected.consoleIndex}`) }],
    } }), 'deltas.json contains rejected image identifier')
  })
})

describe('OK-170 handover inputs', () => {
  it.each([
    ['foreign object', { 'Service/foreign': selected(releasePaths)[producerService] }, 'must be an object with exactly Service/'],
    ['extra object', { ...selected(releasePaths), 'Service/foreign': {} }, 'extra: Service/foreign'],
    ['null selection', { [producerService]: null }, 'must be an object with exactly manager, paths'],
    ['extra selection field', { [producerService]: { ...selected(releasePaths)[producerService], extra: true } }, 'extra: extra'],
    ['missing paths', selected(undefined), 'missing: paths'],
    ['wrong manager', selected(releasePaths, breakglassOwner.manager), 'manager must be ok-172-live'],
    ['non-array paths', selected(null), 'invalid selected paths'],
    ['empty paths', selected([]), 'invalid selected paths'],
    ['non-array path', selected(['f:spec']), 'invalid selected path'],
    ['unknown token prefix', selected([['x:foo']]), 'invalid fieldsV1 token'],
    ['empty token suffix', selected([['f:']]), 'invalid fieldsV1 token'],
    ['non-string token', selected([[42]]), 'invalid fieldsV1 token'],
    ['invalid key JSON', selected([['k:{']]), 'invalid fieldsV1 key'],
    ['empty key object', selected([['k:{}']]), 'invalid fieldsV1 key'],
    ['array key', selected([['k:[1]']]), 'invalid fieldsV1 key'],
    ['invalid value JSON', selected([['v:broken']]), 'invalid fieldsV1 value'],
    ['invalid index', selected([['i:bad']]), 'invalid fieldsV1 index'],
    ['duplicate plain path', selected([['f:spec'], ['f:spec']]), 'duplicate selected path'],
    ['duplicate canonical key', selected([[releasePaths[0][1]], [undoPaths[3][1]]]), 'duplicate selected path'],
  ] as const)('rejects RELEASE_SELECTED with %s', (_name, input, reason) => {
    const result = buildVerifier({ 'release-selected': input })
    refuse(result, 'release-selected.json')
    expect(result.stderr).toContain(reason)
  })

  it('rejects the release manager in UNDO_SELECTED', () => {
    refuse(buildVerifier({ 'undo-selected': selected(undoPaths) }), 'undo-selected.json manager must be ok-173-breakglass')
  })

  it.each([
    ['unequal paths', [['f:spec']]],
    ['different v: token spelling', undoPaths.map((path) => path.map((token) => token.replace('v:{"a":1}', 'v:{ "a":1}')))],
    ['different i: token spelling', undoPaths.map((path) => path.map((token) => token.replace('i:01', 'i:1')))],
  ] as const)('rejects UNDO_SELECTED with %s', (_name, paths) => {
    refuse(buildVerifier({ 'undo-selected': selected(paths, breakglassOwner.manager) }), 'undo-selected.json paths must equal release-selected.json paths')
  })

  it.each(['pre-h-allowlist', 'post-h-allowlist'])('rejects foreign object in %s', (flag) => {
    const entries = flag === 'pre-h-allowlist' ? preH : postH
    refuse(buildVerifier({ [flag]: { [producerService]: entries, 'Service/foreign': entries } }),
      `${flag}.json must be an object with exactly ${producerService}`)
  })

  it.each([
    ['missing owner', [liveOwner]],
    ['duplicate owner', [liveOwner, liveOwner]],
    ['foreign owner', [liveOwner, { ...breakglassOwner, manager: 'foreign' }]],
    ['missing required', [{ manager: liveOwner.manager, operation: 'Apply' }, breakglassOwner]],
    ['false required', [{ ...liveOwner, required: false }, breakglassOwner]],
    ['wrong operation', [{ ...liveOwner, operation: 'Update' }, breakglassOwner]],
    ['subresource', [liveOwner, { ...breakglassOwner, subresource: '' }]],
    ['extra entry key', [liveOwner, { ...breakglassOwner, extra: true }]],
    ['null entries', null],
  ] as const)('rejects pre-H Service allowlists with %s', (_name, entries) => {
    refuse(buildVerifier({ 'pre-h-allowlist': { [producerService]: entries } }),
      `pre-h-allowlist.json ${producerService} must contain exactly the pre-h managers`)
    const args = verifierArgs('pre-h', { allowlist: { ...renderedAllowlist, [producerService]: entries } })
    if (entries === null) {
      refuse(build(fixture, args, baselineScripts, false), `allowlist.json ${producerService} must be a non-empty array`)
    } else if (entries.some((entry) => Object.hasOwn(entry, 'extra'))) {
      refuse(build(fixture, args, baselineScripts, false), `allowlist.json ${producerService} has an invalid allowlist entry`)
    } else {
      refuse(build(fixture, args, baselineScripts, false), `allowlist.json ${producerService} must contain exactly the pre-h managers`)
    }
  })

  it('rejects both owners in post-H Service allowlists', () => {
    refuse(buildVerifier({ 'post-h-allowlist': { [producerService]: preH } }),
      `post-h-allowlist.json ${producerService} must contain exactly the post-h managers`)
    refuse(buildVerifier({ allowlist: { ...renderedAllowlist, [producerService]: preH } }),
      `allowlist.json ${producerService} must contain exactly the post-h managers`)
  })

  it.each([
    ['missing Service entry', {}],
    ['non-empty Service entry', { [producerService]: [{ path: '/spec/selector', value: {} }] }],
  ])('rejects pre-H deltas with %s', (_name, deltas) => {
    refuse(build(fixture, verifierArgs('pre-h', { deltas }), baselineScripts, false),
      `deltas.json must contain an empty ${producerService} delta for pre-h`)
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
    const secondRelease = join(dir, 'overwrite-release.json')
    writeFileSync(secondRelease, JSON.stringify({ ...fixture, sourceRevision: 'f'.repeat(40) }))
    const result = cli(['--release', secondRelease, '--out', out, '--identifiers', ledgerPath, '--artifacts-only'], baselineScripts)
    expect(result.status).toBe(1)
    expect(result.stderr).toMatch(/EEXIST.*mkdir/)
    expect(readFileSync(join(out, 'SHA256SUMS'), 'utf8')).toBe(old)
  })

  it('binds the exact gate bytes and every package file in verifier checksum order', () => {
    const manifest = read(out, 'manifest')
    expect(manifest.sourceRevision).toBe(fixture.sourceRevision)
    expect(manifest.sourceRevisionVerification).toContain('REVIEWED_CHECKOUT')
    const versions = JSON.parse(execFileSync('kubectl', ['version', '--client', '-o', 'json'], { encoding: 'utf8' }))
    expect(manifest.renderVersions).toEqual({ kubectl: versions.clientVersion.gitVersion, kustomize: versions.kustomizeVersion })
    expect(manifest.verifierInputs).toEqual({
      artifactsOnly: true, ...Object.fromEntries(verifierFlags.map((name) => [name, null])),
    })
    expect(manifest.ownership).toBeNull()
    expect(manifest.c0p0Source).toBe('G0 live read; runtime-identity checks C0/P0 at G0.')
    expect(manifest.release.C0).toEqual(fixture.C0)
    expect(manifest.release.P0).toEqual(fixture.P0)
    expect(manifest.provisionalArtifacts['C1_UPGRADE_CONFIGMAP.json']).toContain('Pending the G0 delta')
    expect(manifest.overlay).toBe('ok-shared-live')
    expect(manifest.artifactOverlay).toBe('ok-shared-live')
    expect(manifest.identifierRows).toEqual({ transition: 'allocated-only', retry: 'EMERGENCY_C_RETRY.json' })
    expect(manifest.GATE_SHA256).toBe(sha256(readFileSync(join(deploy, 'ok170-gates.mjs'))))
    const sums = readFileSync(join(out, 'SHA256SUMS'), 'utf8')
    expect(sums).toBe(readdirSync(out).filter((path) => path !== 'SHA256SUMS').sort()
      .map((path) => `${sha256(readFileSync(join(out, path)))}  ./${path}\n`).join(''))
    for (const name of verifierFlags) expect(readdirSync(out)).not.toContain(`${name}.json`)
  })

  it('emits the G0 runtime identities with the recorded live reference and child digests', () => {
    expect(read(out, 'manifest').checkpoint).toBe('g0')
    expect(read(out, 'expected-images')).toEqual({
      'Deployment/ok-console': { container: 'console', image: childImage(fixture.C0), imageIDs: Object.values(fixture.C0.platforms) },
      'Deployment/observed-state-producer': { container: 'producer', image: childImage(fixture.P0), imageIDs: Object.values(fixture.P0.platforms) },
    })
  })

  it('emits identity-only handover, breakglass Service undo, and a selector-only withdrawal', () => {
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
    console.spec.template.spec.containers.find((c: { name: string }) => c.name === 'console').image = consoleImage(fixture.C1.platforms['linux/amd64'])
    expect(read(out, 'C1_UPGRADE')).toEqual(console)
    const producer = live.find((o: { kind: string, metadata: { name: string } }) => o.kind === 'Deployment' && o.metadata.name === 'observed-state-producer')
    const app = producer.spec.template.spec.containers.find((c: { name: string }) => c.name === 'producer')
    app.image = producerImage(fixture.P1.platforms['linux/amd64'])
    expect(read(out, 'P1_MANIFEST')).toEqual(producer)
    expect(read(out, 'EMERGENCY_P_MANIFEST')).toEqual(producer)
    app.image = childImage(fixture.P0)
    expect(read(out, 'P0_MANIFEST')).toEqual(producer)
    expect(read(out, 'C1_UPGRADE_CONFIGMAP')).toEqual(live.find((o: { metadata: { name: string } }) => o.metadata.name === 'observed-state-producer-cluster-observations'))
  })

  it('limits same-epoch control to one template annotation and allocates distinct transition identifiers', () => {
    const base = read(out, 'C1_UPGRADE')
    const control = read(out, 'SAME_EPOCH_CONTROL')
    const metadata = control.spec.template.metadata
    const ledger = read(dir, 'ledger')
    expect(read(out, 'identifiers')).toEqual(ledger)
    expect(metadata.annotations['openkubes.io/ok170-rollout-control']).toBe(ledger.rolloutControl)
    expect(metadata.annotations['kubectl.kubernetes.io/restartedAt']).toBeUndefined()
    delete metadata.annotations['openkubes.io/ok170-rollout-control']
    if (!Object.keys(metadata.annotations).length) delete metadata.annotations
    expect(control).toEqual(base)
    expect(read(out, 'SAME_EPOCH_RESTORE')).toEqual(base)

    const epochs = new Set()
    const revisions = new Set()
    for (const [artifact, image, row] of [
      ['C1_UPGRADE', consoleImage(fixture.C1.platforms['linux/amd64']), 'baseline'], ['C0_ROLLBACK', childImage(fixture.C0), 'rollback'],
      ['C1_FORWARD', consoleImage(fixture.C1.platforms['linux/amd64']), 'forward'], ['EMERGENCY_C_MANIFEST', consoleImage(fixture.C1.platforms['linux/amd64']), 'emergency'],
      ['EMERGENCY_C_RETRY', consoleImage(fixture.C1.platforms['linux/amd64']), 'retry'],
    ]) {
      const deployment = read(out, artifact)
      const app = deployment.spec.template.spec.containers.find((c: { name: string }) => c.name === 'console')
      expect(app.image).toBe(image)
      const env = Object.fromEntries(app.env.map((entry: { name: string, value: string }) => [entry.name, entry.value]))
      const baseline = read(out, 'manifest').baseline
      expect(env.OK_CONSOLE_SESSION_EPOCH).toBe(row === 'baseline' ? baseline.OK_CONSOLE_SESSION_EPOCH : ledger[`${row}Epoch`])
      expect(env.OK_CONSOLE_AUTHORIZATION_REVISION).toBe(row === 'baseline' ? baseline.OK_CONSOLE_AUTHORIZATION_REVISION : ledger[`${row}AuthorizationRevision`])
      epochs.add(env.OK_CONSOLE_SESSION_EPOCH)
      revisions.add(env.OK_CONSOLE_AUTHORIZATION_REVISION)
      app.image = consoleImage(fixture.C1.platforms['linux/amd64'])
      app.env.find((e: { name: string }) => e.name === 'OK_CONSOLE_SESSION_EPOCH').value = 'ok-shared-phase-b1-1'
      app.env.find((e: { name: string }) => e.name === 'OK_CONSOLE_AUTHORIZATION_REVISION').value = 'ok-shared-bootstrap-v1'
      expect(deployment).toEqual(base)
    }
    expect(epochs.size).toBe(5)
    expect(revisions.size).toBe(5)
    expect(readFileSync(join(out, 'SHA256SUMS'), 'utf8')).toContain('./EMERGENCY_C_RETRY.json\n')
    for (const path of readdirSync(out).filter((path) => path.endsWith('.json') && path !== 'identifiers.json')) {
      const contents = readFileSync(join(out, path), 'utf8')
      expect(contents, path).not.toContain(ledger.transitionEpoch)
      expect(contents, path).not.toContain(ledger.transitionAuthorizationRevision)
    }
  })
})

it.each([
  ['post-upgrade', 'C1', 'P1', 'G0 live read retained for restoration; runtime-identity checks C1/P1 after upgrade.'],
  ['rollback', 'C0', 'P0', 'G0 live read; runtime-identity checks the restored C0/P0 pair.'],
  ['forward', 'C1', 'P1', 'G0 live read retained for restoration; runtime-identity checks the restored C1/P1 pair.'],
] as const)('binds the %s checkpoint to %s/%s', (checkpoint, console, producer, source) => {
  const result = build(fixture, ['--checkpoint', checkpoint])
  expect(result.status, result.stderr).toBe(0)
  expect(read(result.out, 'manifest')).toMatchObject({ checkpoint, c0p0Source: source })
  const expected = read(result.out, 'expected-images')
  for (const [id, role, imageRef] of [
    ['Deployment/ok-console', console, consoleImage],
    [`Deployment/${producerService.split('/')[1]}`, producer, producerImage],
  ] as const) {
    const { platforms } = fixture[role]
    expect(expected[id].image).toBe(imageRef(platforms['linux/amd64']))
    expect(expected[id].imageIDs).toEqual(Object.values(platforms))
  }
})

it.each([
  ['--checkpoint', ['--checkpoint', 'g0', '--checkpoint=rollback']],
  ['--artifacts-only', ['--artifacts-only']],
] as const)('rejects repeated %s options', (flag, args) => {
  const result = build(fixture, [...args])
  refuse(result, `Repeated option ${flag}`)
  expect(existsSync(result.out)).toBe(false)
})

it.each(['post-upgrade', 'rollback', 'forward'])('refuses pre-H at the %s checkpoint', (checkpoint) => {
  const result = build(fixture, [...verifierArgs('pre-h'), '--checkpoint', checkpoint], baselineScripts, false)
  refuse(result, '--ownership pre-h requires --checkpoint g0')
  expect(existsSync(result.out)).toBe(false)
})

it.each(['pre-h', 'post-h'] as const)('lists required admissions for %s and renders the reviewed pair', (ownership) => {
  const scripts = stageRehearsalBuilder(mkdtempSync(join(dir, 'rehearsal-')))
  const result = build(rehearsalRelease, verifierArgs(ownership), scripts, false)
  expect(result.status, result.stderr).toBe(0)
  const manifest = read(result.out, 'manifest')
  expect(manifest.release).toEqual(rehearsalRelease)
  expect(manifest.recovery.status).toBe('rendered')
  const planned = [
    'P1_MANIFEST.json', 'P0_MANIFEST.json', 'C1_UPGRADE.json', 'C0_ROLLBACK.json', 'C1_FORWARD.json',
    'SAME_EPOCH_CONTROL.json', 'SAME_EPOCH_RESTORE.json',
  ]
  expect(manifest.requiredAdmissions).toEqual({
    checkpointObjects: Object.keys(renderedAllowlist).sort(),
    artifacts: [...planned, ...(ownership === 'pre-h' ? ['HANDOVER_UNDO_ARTIFACT.json'] : ['WITHDRAW.json', 'WITHDRAW_RESTORE.json']),
      'EMERGENCY_P_MANIFEST.json', 'EMERGENCY_C_MANIFEST.json', 'EMERGENCY_C_RETRY.json',
      'recovery/bootstrap-deployment.json', 'recovery/post-recovery-deployment.json'],
  })
  for (const file of manifest.requiredAdmissions.artifacts) expect(existsSync(join(result.out, file)), file).toBe(true)
  for (const [role, names] of [
    ['C1', ['C1_UPGRADE', 'C1_FORWARD', 'EMERGENCY_C_MANIFEST', 'EMERGENCY_C_RETRY',
      'SAME_EPOCH_CONTROL', 'SAME_EPOCH_RESTORE', 'recovery/post-recovery-deployment']],
    ['C1R', ['recovery/bootstrap-deployment']],
    ['P1', ['P1_MANIFEST', 'EMERGENCY_P_MANIFEST']],
  ] as const) {
    const entry = rehearsalRelease[role]
    const expected = entry.image.split('@')[0] + '@' + entry.platforms['linux/amd64']
    for (const name of names) expect(read(result.out, name).spec.template.spec.containers[0].image, name).toBe(expected)
  }
})

it('builds byte-identical producer manifests for an unchanged release', () => {
  const result = build({ ...fixture, P1: structuredClone(fixture.P0) })
  expect(result.status, result.stderr).toBe(0)
  const p1 = readFileSync(join(result.out, 'P1_MANIFEST.json'))
  for (const name of ['P0_MANIFEST', 'EMERGENCY_P_MANIFEST']) {
    expect(readFileSync(join(result.out, name + '.json')).equals(p1), name).toBe(true)
  }
  expect(read(result.out, 'P1_MANIFEST').spec.template.spec.containers[0].image).toBe(childImage(fixture.P0))
})

it('rejects an unknown checkpoint', () => {
  refuse(build(fixture, ['--checkpoint', 'unknown']), '--checkpoint must be')
})

it('rejects an overlay path outside the overlay directory', () => {
  refuse(build(fixture, ['--overlay', '../overlays/ok-shared-live']), '--overlay must name a directory')
})

it('rejects a kubectl client that omits its kustomize version', () => {
  const bin = mkdtempSync(join(dir, 'tool-versions-'))
  writeFileSync(join(bin, 'kubectl'), `#!${process.execPath}
const { spawnSync } = require('node:child_process')
const args = process.argv.slice(2)
if (args[0] === 'version') console.log(JSON.stringify({ clientVersion: { gitVersion: 'fixture' } }))
else process.exitCode = spawnSync('kubectl', args, {
  env: { ...process.env, PATH: process.env.OK170_TEST_REAL_PATH }, stdio: 'inherit',
}).status
`, { mode: 0o700 })
  refuse(build(fixture, [], baselineScripts, true, {
    env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, OK170_TEST_REAL_PATH: process.env.PATH },
  }), 'must report both the kubectl client and kustomize versions')
})

it('rejects a fake P0 pin even when it matches the verifier overlay', () => {
  const scripts = scratchTree('named-overlay')
  const target = join(scripts, 'overlays/window-overlay')
  cpSync(join(scripts, 'overlays/ok-shared-live'), target, { recursive: true })
  const path = join(target, 'kustomization.yaml')
  const actualP0 = producerImage(digest('7'))
  const producerPath = join(target, 'producer-deployment.yaml')
  writeFileSync(producerPath, readFileSync(producerPath, 'utf8').replace(childImage(fixture.P0), actualP0))
  const input = { ...fixture, P0: { ...fixture.P0, platforms: { ...fixture.P0.platforms, 'linux/amd64': digest('7') } } }
  const source = readFileSync(path, 'utf8').replace('ok-shared-phase-b1-1', 'ok-shared-window-baseline')
  writeFileSync(join(target, 'window-config.yaml'), 'apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: window-config\n')
  writeFileSync(path, source.replace('resources:\n', 'resources:\n  - window-config.yaml\n'))
  refuse(build(input, ['--overlay', 'window-overlay'], scripts), `G0 live P0 ${actualP0} differs from the tracked ok-shared-live pin`)
  const deltas = { 'ConfigMap/window-config': [] }
  const allowlist = { ...renderedAllowlist, [producerService]: postH, 'ConfigMap/window-config': postH }
  const result = build(fixture, ['--overlay', 'window-overlay', ...verifierArgs('post-h', { deltas, allowlist })], scripts, false)
  expect(result.status, result.stderr).toBe(0)
  const manifest = read(result.out, 'manifest')
  expect(manifest.overlay).toBe('window-overlay')
  expect(manifest.artifactOverlay).toBe('ok-shared-live')
  expect(manifest.baseline.OK_CONSOLE_SESSION_EPOCH).toBe('ok-shared-phase-b1-1')
  expect(read(result.out, 'P0_MANIFEST').spec.template.spec.containers[0].image).toBe(childImage(fixture.P0))
  expect(read(result.out, 'deltas')).toEqual({ 'ConfigMap/window-config': [] })
})

function scratchBreakglassService(label: string) {
  const scripts = scratchTree('breakglass-service')
  const path = join(scripts, 'overlays/ok-shared-breakglass/kustomization.yaml')
  writeFileSync(path, readFileSync(path, 'utf8') + `  - patch: |-
      apiVersion: v1
      kind: Service
      metadata:
        name: observed-state-producer
        namespace: openkubes-console
        labels:
          ok170-test: "${label}"
`)
  return scripts
}

it('uses the distinct breakglass Service for undo and the live Service for withdrawal restore', () => {
  const scripts = scratchBreakglassService('breakglass-only')
  const result = build(fixture, [], scripts)
  expect(result.status, result.stderr).toBe(0)
  const service = (overlay: string) => render(overlay, scripts).find((o: { kind: string, metadata: { name: string, namespace: string } }) =>
    o.kind === 'Service' && o.metadata.name === 'observed-state-producer' && o.metadata.namespace === 'openkubes-console')
  const undo = read(result.out, 'HANDOVER_UNDO_ARTIFACT')
  const restore = read(result.out, 'WITHDRAW_RESTORE')
  expect(undo.metadata.labels['ok170-test']).toBe('breakglass-only')
  expect(undo).toEqual(service('ok-shared-breakglass'))
  expect(restore).toEqual(service('ok-shared-live'))
  expect(restore.metadata.labels?.['ok170-test']).toBeUndefined()
})

it('rejects a REPLACE_ placeholder in the breakglass undo Service before writing the package', () => {
  const result = build(fixture, [], scratchBreakglassService('REPLACE_SERVICE_LABEL'))
  refuse(result, 'ok-shared-breakglass Service/observed-state-producer contains an unresolved REPLACE_ placeholder')
  expect(existsSync(result.out)).toBe(false)
})

it.each([
  ['a rejected image', `sha256:${rejected.consoleIndex}`, 'ok-shared-breakglass contains rejected image identifier'],
  ['an unreviewed image', digest('9'), 'ok-shared-breakglass/kustomization.yaml does not pin the linux/amd64 child in'],
] as const)('rejects a breakglass pin with %s while bootstrap is unreleased', (_name, replacement, reason) => {
  const scripts = scratchTree('breakglass-pin')
  const path = join(scripts, 'overlays/ok-shared-breakglass/kustomization.yaml')
  const pin = fixture.C1.platforms['linux/amd64']
  const source = readFileSync(path, 'utf8')
  expect(source).toContain(pin)
  writeFileSync(path, source.replace(pin, replacement))
  const result = build(fixture, [], scripts)
  refuse(result, reason)
  expect(existsSync(result.out)).toBe(false)
})

it('scans the breakglass Deployment beyond its tracked pin while bootstrap is unreleased', () => {
  const scripts = scratchTree('breakglass-render')
  const path = join(scripts, 'overlays/ok-shared-breakglass/deployment-breakglass.yaml')
  const source = readFileSync(path, 'utf8')
  writeFileSync(path, source.replace('spec:\n', `  annotations:\n    example.com/fixture: "sha256:${rejected.consoleIndex}"\nspec:\n`))
  refuse(build(fixture, [], scripts), 'ok-shared-breakglass contains rejected image identifier')
})

it('rejects the breakglass overlay as a verifier baseline even in artifacts-only mode', () => {
  refuse(build(fixture, ['--overlay', 'ok-shared-breakglass']), 'ok-shared-breakglass render contains an unresolved REPLACE_ placeholder')
})

it.each(['missing', 'extra'])('rejects a %s Deployment in the verifier overlay', (mismatch) => {
  const scripts = scratchTree('deployment-ids')
  const target = join(scripts, 'overlays/window-overlay')
  cpSync(join(scripts, 'overlays/ok-shared-live'), target, { recursive: true })
  const path = join(target, 'kustomization.yaml')
  const source = readFileSync(path, 'utf8')
  if (mismatch === 'missing') {
    writeFileSync(path, source.replace('  - producer-deployment.yaml\n', ''))
  } else {
    writeFileSync(join(target, 'another-deployment.yaml'), 'apiVersion: apps/v1\nkind: Deployment\nmetadata:\n  name: another-deployment\n')
    writeFileSync(path, source.replace('resources:\n', 'resources:\n  - another-deployment.yaml\n'))
  }
  refuse(build(fixture, ['--overlay', 'window-overlay'], scripts), 'expected-images.json for window-overlay must be an object with exactly')
})

it('rejects a valid ledger identifier that equals the live baseline E0', () => {
  const scripts = scratchTree('baseline-reuse')
  const path = join(scripts, 'overlays/ok-shared-live/kustomization.yaml')
  const source = readFileSync(path, 'utf8')
  writeFileSync(path, source.replace('ok-shared-phase-b1-1', read(dir, 'ledger').rollbackEpoch))
  refuse(build(fixture, [], scripts), 'must not reuse the rendered E0/A0')
})

it.each([
  ['swapped C1 and C1R image/platforms with provenance kept', (input: typeof fixture) => {
    const { image, platforms } = input.C1
    input.C1 = { ...input.C1R, provenance: input.C1.provenance }
    input.C1R = { image, platforms, provenance: input.C1R.provenance }
  }],
  ['unrelated C1 index', (input: typeof fixture) => { input.C1.image = consoleImage(digest('9')) }],
  ['unrelated C1 child digest', (input: typeof fixture) => { input.C1.platforms['linux/amd64'] = digest('9') }],
] as const)('rejects %s while bootstrap is unreleased', (_name, mutate) => {
  const input = structuredClone(fixture)
  mutate(input)
  refuse(build(input), 'C1.image and platforms must match the reviewed ok-shared-breakglass recovery record')
})

it('records the unreleased bootstrap sentinel and omits recovery renders', () => {
  const result = build(fixture)
  expect(result.stderr).toBe('')
  expect(result.status).toBe(0)
  expect(read(result.out, 'manifest').recovery.status).toBe('blocked')
  expect(readdirSync(result.out)).not.toContain('recovery')
})

describe('OK-170 recovery in a scratch copy with reviewed pins', () => {
  let scripts: string
  beforeAll(() => {
    scripts = scratchTree('released', true)
  })

  it('hashes both renderer outputs and extracts only the two matching Console objects deterministically', () => {
    const first = build(fixture, [], scripts)
    const second = build(fixture, [], scripts)
    expect(first.stderr).toBe('')
    expect(first.status).toBe(0)
    expect(second.status).toBe(0)
    expect(read(first.out, 'manifest').recovery.status).toBe('rendered')
    const ledger = read(dir, 'ledger')
    const evidence = read(first.out, 'recovery/recovery-evidence')
    for (const key of ['bootstrapEpoch', 'bootstrapAuthorizationRevision', 'postRecoveryEpoch', 'postRecoveryAuthorizationRevision']) {
      expect(evidence[key]).toBe(ledger[key])
    }
    for (const [name, role] of [['bootstrap', 'C1R'], ['post-recovery', 'C1']] as const) {
      const path = `recovery/${name}.yaml`
      const bytes = readFileSync(join(first.out, path))
      expect(bytes.equals(readFileSync(join(second.out, path)))).toBe(true)
      const deployment = read(first.out, `recovery/${name}-deployment`)
      const rendered = parse('yaml', bytes.toString(), 'invalid recovery YAML')
      expect(deployment).toEqual(rendered.find((o: { kind: string, metadata: { name: string } }) => o.kind === 'Deployment' && o.metadata.name === 'ok-console'))
      const app = deployment.spec.template.spec.containers[0]
      expect(app.image).toBe(consoleImage(fixture[role].platforms['linux/amd64']))
      const prefix = name === 'bootstrap' ? 'bootstrap' : 'postRecovery'
      expect(app.env).toContainEqual({ name: 'OK_CONSOLE_SESSION_EPOCH', value: ledger[`${prefix}Epoch`] })
      expect(app.env).toContainEqual({ name: 'OK_CONSOLE_AUTHORIZATION_REVISION', value: ledger[`${prefix}AuthorizationRevision`] })
      expect(bytes.toString()).not.toContain('REPLACE_')
      expect(readFileSync(join(first.out, 'SHA256SUMS'), 'utf8')).toContain(`${sha256(bytes)}  ./${path}\n`)
    }
    expect(readFileSync(join(first.out, 'SHA256SUMS'), 'utf8')).toBe(readFileSync(join(second.out, 'SHA256SUMS'), 'utf8'))
  }, 15_000)

  it('rejects a C1R child digest that differs from the released bootstrap record', () => {
    const input = structuredClone(fixture)
    input.C1R.platforms['linux/amd64'] = digest('9')
    refuse(build(input, [], scripts), 'C1R.image and platforms must match the reviewed ok-shared-bootstrap-recovery recovery record')
  })

  it('rejects a release that differs from reviewed bootstrap provenance', () => {
    const input = structuredClone(fixture)
    input.C1R.provenance.releaseTag = 'dev-v9.99'
    const result = build(input, [], scripts)
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('C1R.provenance must match')
  })

  it('rejects an unresolved placeholder in the final recovery render', () => {
    const tree = scratchTree('unresolved-recovery', true)
    const path = join(tree, 'overlays/ok-shared-breakglass/deployment-breakglass.yaml')
    const source = readFileSync(path, 'utf8')
    writeFileSync(path, source.replace('spec:\n', '  annotations:\n    example.com/fixture: REPLACE_lowercase\nspec:\n'))
    refuse(build(fixture, [], tree), 'ok-shared-breakglass render contains an unresolved REPLACE_ placeholder')
  })
})

it('rejects an admitted object with an invalid name', () => {
  const scripts = scratchTree('invalid-admission')
  const overlay = join(scripts, 'overlays/ok-shared-live')
  writeFileSync(join(overlay, 'admission-fixture.yaml'), [
    'apiVersion: v1', 'kind: ConfigMap', 'metadata:', '  name: invalid_name', '',
  ].join('\n'))
  const path = join(overlay, 'kustomization.yaml')
  const source = readFileSync(path, 'utf8')
  writeFileSync(path, source.replace('resources:\n', 'resources:\n  - admission-fixture.yaml\n'))
  refuse(build(fixture, [], scripts), 'Invalid or duplicate admitted object')
})

describe('OK-170 render prerequisites', () => {
  it.each([
    ['missing producer Deployment', '  - producer-deployment.yaml', '', 'exactly one Deployment/observed-state-producer', 'kustomization.yaml'],
    ['missing Console app container', '"name": "console"', '"name": "other"', 'exactly one console container', '../../base/deployment.json'],
    ['rejected image in overlay', /image: ghcr\.io\/openkubes\/observed-state-producer@sha256:[a-f0-9]{64}/, `image: ${producerImage(`sha256:${rejected.producerIndex}`)}`, 'ok-shared-live contains rejected image identifier', 'producer-deployment.yaml'],
    ['missing authorization revision variable', 'name: OK_CONSOLE_AUTHORIZATION_REVISION', 'name: OK_CONSOLE_UNUSED_AUTHORIZATION', 'expected one literal OK_CONSOLE_AUTHORIZATION_REVISION', 'kustomization.yaml'],
    ['empty epoch variable', 'value: ok-shared-phase-b1-1', 'value: ""', 'expected one literal OK_CONSOLE_SESSION_EPOCH', 'kustomization.yaml'],
    ['missing epoch variable', 'name: OK_CONSOLE_SESSION_EPOCH', 'name: OK_CONSOLE_UNUSED_EPOCH', 'expected one literal OK_CONSOLE_SESSION_EPOCH', 'kustomization.yaml'],
    ['unresolved placeholder', 'value: ok-shared-phase-b1-1', 'value: REPLACE_FIXTURE_EPOCH', 'ok-shared-live render contains an unresolved REPLACE_ placeholder', 'kustomization.yaml'],
  ] as const)('rejects %s in the rendered input', (_name, find, replacement, message, file) => {
    const scripts = scratchTree('render-input')
    const path = join(scripts, 'overlays', 'ok-shared-live', file)
    const source = readFileSync(path, 'utf8')
    const changed = source.replace(find, replacement)
    expect(changed).not.toBe(source)
    writeFileSync(path, changed)
    const result = build(fixture, [], scripts)
    refuse(result, message)
  })
})
