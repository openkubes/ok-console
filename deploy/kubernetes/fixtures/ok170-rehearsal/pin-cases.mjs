// The campaign uses fresh exports of the actual builder and recovery inputs.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = fileURLToPath(new URL('./', import.meta.url))
const source = fileURLToPath(new URL('../../', import.meta.url))
const release = JSON.parse(readFileSync(join(here, 'release.json')))
const bootstrap = 'ok-shared-bootstrap-recovery'
const breakglass = 'ok-shared-breakglass'
const recordPath = 'overlays/expected-digests.json'
const verifier = 'verify-recovery-image.sh'
const producer = 'Service/observed-state-producer'
const parent = (role) => release[role].image.split('@')[1]
const child = (role) => release[role].platforms['linux/amd64']
const reference = (role) => release[role].image.split('@')[0] + '@' + child(role)
const deployImage = (obj) => obj.spec.template.spec.containers[0].image

// The builder requires C1/C1R to match the tracked record, which has moved on.
// The staged copy restores this release’s record, pins, and C0/P0 baseline.
export function stageRehearsalBuilder(root) {
  const deploy = join(root, 'deploy/kubernetes')
  for (const entry of [
    'overlays', 'base', 'build-ok170-g0-package.mjs', 'ok170-gates.mjs', 'verify-recovery-image.sh',
    'recovery-image.mjs', 'recovery-render.mjs', 'render-ok-shared-recovery.mjs',
    'verify-ok-shared-readonly.sh', 'fixtures/ok170-rehearsal/inputs',
  ]) {
    cpSync(join(source, entry), join(deploy, entry), { recursive: true })
  }
  const record = read(deploy, recordPath)
  for (const [name, role, authMode] of [[breakglass, 'C1', 'breakglass'], [bootstrap, 'C1R', 'bootstrap']]) {
    const path = join(deploy, 'overlays', name, 'kustomization.yaml')
    const pin = readFileSync(path, 'utf8')
    const trackedChild = record[name].platforms['linux/amd64']
    assert(pin.includes(trackedChild), `Staging ${name} requires its tracked linux/amd64 pin`)
    writeFileSync(path, pin.replace(trackedChild, child(role)))
    record[name] = { ...release[role], provenance: { authMode, dataMode: 'bff', ...release[role].provenance } }
  }
  put(deploy, recordPath, record)
  const live = join(deploy, 'overlays/ok-shared-live')
  const consolePin = join(live, 'kustomization.yaml')
  const producerPin = join(live, 'producer-deployment.yaml')
  const consoleText = readFileSync(consolePin, 'utf8')
  const stagedConsole = consoleText.replace(/digest: sha256:[a-f0-9]{64}/, `digest: ${child('C0')}`)
  assert(stagedConsole !== consoleText, 'Staging the Console C0 pin did not change the live overlay')
  const producerText = readFileSync(producerPin, 'utf8')
  const stagedProducer = producerText.replace(
    /image: ghcr\.io\/openkubes\/observed-state-producer@sha256:[a-f0-9]{64}/, `image: ${reference('P0')}`,
  )
  assert(stagedProducer !== producerText, 'Staging the producer P0 pin did not change the live overlay')
  writeFileSync(consolePin, stagedConsole)
  writeFileSync(producerPin, stagedProducer)
  return deploy
}

const read = (root, name) => JSON.parse(readFileSync(join(root, name)))
const put = (root, name, value) => {
  const path = join(root, name)
  writeFileSync(path, JSON.stringify(value))
  return path
}

function run(root, script, args, env = process.env) {
  const result = spawnSync(process.execPath, [join(root, 'deploy/kubernetes', script), ...args], { cwd: root, encoding: 'utf8', env })
  assert.ifError(result.error)
  return result
}

function build(root, flags = ['--artifacts-only'], releasePath = join(here, 'release.json')) {
  const out = join(root, 'package')
  return run(root, 'build-ok170-g0-package.mjs',
    ['--release', releasePath, '--identifiers', join(here, 'identifiers.json'), '--out', out, ...flags])
}

function blocked(root, result, reason) {
  assert.equal(result.status, 1)
  assert.ok(result.stderr.includes(reason), result.stderr)
  assert.equal(existsSync(join(root, 'package')), false)
}

function verifierFlags(root, ownership) {
  const liveOwner = { manager: 'ok-172-live', operation: 'Apply', required: true }
  const breakglass = { ...liveOwner, manager: 'ok-173-breakglass' }
  const render = spawnSync('kubectl', ['kustomize', join(source, 'overlays/ok-shared-live')], { encoding: 'utf8' })
  assert.equal(render.status, 0, render.stderr)
  const objects = spawnSync('python3', ['-c', 'import json, sys, yaml; print(json.dumps(list(yaml.safe_load_all(sys.stdin))))'],
    { encoding: 'utf8', input: render.stdout })
  assert.equal(objects.status, 0, objects.stderr)
  const keys = JSON.parse(objects.stdout).filter((obj) => ['ConfigMap', 'Deployment', 'Service', 'Ingress'].includes(obj?.kind))
    .map((obj) => obj.kind + '/' + obj.metadata.name)
  const preH = [liveOwner, breakglass], postH = [liveOwner]
  const files = {
    deltas: ownership === 'pre-h' ? { [producer]: [] } : {},
    allowlist: Object.fromEntries(keys.map((id) => [id, id === producer && ownership === 'pre-h' ? preH : postH])),
    'release-selected': { [producer]: { manager: liveOwner.manager, paths: [['f:spec', 'f:selector']] } },
    'undo-selected': { [producer]: { manager: breakglass.manager, paths: [['f:spec', 'f:selector']] } },
    'pre-h-allowlist': { [producer]: preH },
    'post-h-allowlist': { [producer]: postH },
  }
  return ['--ownership', ownership, ...Object.entries(files).flatMap(([name, contents]) => ['--' + name, put(root, name + '.json', contents)])]
}

const renderer = 'render-ok-shared-recovery.mjs'
const image = 'recovery-image.mjs'
const builder = 'build-ok170-g0-package.mjs'
const renderCheck = 'recovery-render.mjs'

function wrongPin(root, deploy) {
  const path = join(deploy, 'overlays', bootstrap, 'kustomization.yaml')
  writeFileSync(path, readFileSync(path, 'utf8').replace(child('C1R'), parent('C1R')))
  blocked(root, run(root, renderer, [join(root, 'package')]), 'does not pin the linux/amd64 child')
}

function wrongRender(root) {
  const real = spawnSync('sh', ['-c', 'command -v kubectl'], { encoding: 'utf8' }).stdout.trim()
  assert.ok(real)
  writeFileSync(join(root, 'kubectl'), `#!/bin/bash
set -Eeuo pipefail
"${real}" "$@" | sed -e 's@${child('C1R')}@${parent('C1R')}@g' -e 's@${child('C1')}@${parent('C1')}@g'
`, { mode: 0o700 })
  const result = run(root, renderer, [join(root, 'package')], { ...process.env, PATH: root + ':' + process.env.PATH })
  blocked(root, result, 'does not run exactly the linux/amd64 child')
}

function candidateBuild(root) {
  const out = join(root, 'package')
  const result = build(root, ['--artifacts-only', '--checkpoint', 'post-upgrade'])
  assert.equal(result.status, 0, result.stderr)
  assert.equal(deployImage(read(out, 'C1_FORWARD.json')), reference('C1'))
  assert.equal(deployImage(read(out, 'P1_MANIFEST.json')), reference('P1'))
  assert.equal(deployImage(read(out, 'recovery/bootstrap-deployment.json')), reference('C1R'))
  const images = read(out, 'expected-images.json')
  assert.deepEqual(images['Deployment/ok-console'].imageIDs, Object.values(release.C1.platforms))
  assert.deepEqual(images['Deployment/observed-state-producer'].imageIDs, Object.values(release.P1.platforms))
}

function liveBuild(root) {
  const result = build(root)
  assert.equal(result.status, 0, result.stderr)
  const out = join(root, 'package')
  assert.equal(deployImage(read(out, 'C0_ROLLBACK.json')), reference('C0'))
  assert.equal(deployImage(read(out, 'P0_MANIFEST.json')), reference('P0'))
  const images = read(out, 'expected-images.json')
  assert.deepEqual(images['Deployment/ok-console'].imageIDs, Object.values(release.C0.platforms))
  assert.deepEqual(images['Deployment/observed-state-producer'].imageIDs, Object.values(release.P0.platforms))
}

function admission(root, ownership) {
  const result = build(root, verifierFlags(root, ownership))
  assert.equal(result.status, 0, result.stderr)
  const { artifacts: files, checkpointObjects } = read(root, 'package/manifest.json').requiredAdmissions
  assert.equal(files.includes('HANDOVER_UNDO_ARTIFACT.json'), ownership === 'pre-h')
  for (const file of ['WITHDRAW.json', 'WITHDRAW_RESTORE.json']) assert.equal(files.includes(file), ownership === 'post-h', file)
  for (const file of ['EMERGENCY_P_MANIFEST.json', 'EMERGENCY_C_MANIFEST.json', 'EMERGENCY_C_RETRY.json',
    'recovery/bootstrap-deployment.json', 'recovery/post-recovery-deployment.json']) assert.ok(files.includes(file), file)
  for (const object of ['Ingress/ok-console', 'ConfigMap/observed-state-producer-cluster-observations']) {
    assert.ok(checkpointObjects.includes(object), object)
  }
}

function verify(root, args, env = process.env) {
  return spawnSync('bash', [join(root, 'deploy/kubernetes', verifier), ...args], { cwd: root, env, encoding: 'utf8' })
}

function noOverwrite(root, deploy) {
  const record = read(deploy, recordPath)
  record[bootstrap] = { image: record[bootstrap].image.split('@')[0] + '@sha256:' + '0'.repeat(64), platforms: {},
    provenance: { authMode: null, dataMode: null, releaseTag: null, revision: null } }
  put(deploy, recordPath, record)
  const result = build(root)
  assert.equal(result.status, 0, result.stderr)
  const sums = join(root, 'package', 'SHA256SUMS')
  const before = readFileSync(sums, 'utf8')
  const input = put(root, 'different-release.json', { ...release, sourceRevision: 'f'.repeat(40) })
  const second = build(root, ['--artifacts-only'], input)
  assert.equal(readFileSync(sums, 'utf8'), before)
  assert.match(second.stderr, /EEXIST.*mkdir/)
}

const tagCases = [
  'dev-breakglass-v0.1.0-' + 'rc.30',
  'dev-breakglass-v0.1.0-' + 'rc.31',
  'dev-v0.1.0-' + 'rc.20',
  'console-observer-dev-v0.1.0-' + 'rc.21',
]
const rejectedIndex = 'sha256:' + '7fc4c605450a7841e52ea2ffbb1aebf4' + 'dd6473740af64aa0d864abda9cf96a2a'
const rejectedChild = 'sha256:' + 'e462147fb0d476b451bf21bcfa87ef8d' + 'c4d476600cea869f03cd75f06130674e'
const rejectedRevision = '4dd41e7d2c8ab844655e' + '63a748f7f2290c4355b9'

function stageRecoveryBin(root, index, metadata, attestation) {
  const bin = join(root, 'bin')
  mkdirSync(bin, { recursive: true })
  for (const [name, data] of Object.entries({ index, metadata, attestation })) put(bin, name + '.json', data)
  for (const [name, script] of Object.entries({
    docker: 'case "$*" in *--raw*) cat "$data/index.json" ;; *) cat "$data/metadata.json" ;; esac',
    gh: 'cat "$data/attestation.json"',
    git: 'echo ' + release.C1R.provenance.revision,
  })) writeFileSync(join(bin, name), '#!/bin/bash\ndata=$(dirname "$0")\n' + script + '\n', { mode: 0o700 })
  return { ...process.env, PATH: bin + ':' + process.env.PATH }
}

function recoveryRefuses(root, deploy, field) {
  const record = read(deploy, recordPath)
  const name = field === 'breakglass-tag' || field === 'breakglass-family' ? breakglass : bootstrap
  const entry = record[name]
  const overlay = join(deploy, 'overlays', name, 'kustomization.yaml')
  const pin = readFileSync(overlay, 'utf8')
  const reasons = {
    'breakglass-family': 'releaseTag must be a dev-breakglass-v* tag',
    'rejected-pin': 'kustomization.yaml contains rejected image identifier',
  }
  if (field === 'index') entry.image = entry.image.split('@')[0] + '@' + rejectedIndex
  if (field === 'arm64') entry.platforms['linux/arm64'] = rejectedChild
  if (field === 'amd64' || field === 'rejected-pin') {
    writeFileSync(overlay, pin.replace(entry.platforms['linux/amd64'], rejectedChild))
    if (field === 'amd64') entry.platforms['linux/amd64'] = rejectedChild
  }
  if (field === 'breakglass-tag') entry.provenance.releaseTag = tagCases[1]
  if (field === 'breakglass-family') entry.provenance.releaseTag = 'dev-v1'
  if (field === 'bootstrap-tag') entry.provenance.releaseTag = tagCases[2]
  if (field === 'revision') entry.provenance.revision = rejectedRevision
  put(deploy, recordPath, record)
  const reason = reasons[field] ?? 'contains rejected image identifier'
  blocked(root, run(root, renderer, [join(root, 'package')]), reason)
  const env = stageRecoveryBin(root, {}, {}, [])
  const role = name === bootstrap ? 'bootstrap' : 'breakglass'
  for (const args of [['registry', role, entry.image], ['local', release.C1R.provenance.revision]]) {
    const result = verify(root, args, env)
    assert.equal(result.status, 1, result.stderr)
    assert.ok(result.stderr.includes(reason), result.stderr)
  }
}

function registryFixture(root, record, name, fault) {
  const { platforms, provenance } = record[name]
  const manifest = Object.entries(platforms).map(([platform, digest]) => {
    const [os, architecture] = platform.split('/')
    return { digest, platform: { os, architecture } }
  })
  if (fault === 'registry-map') manifest[0].digest = 'sha256:' + '8'.repeat(64)
  const index = { mediaType: 'application/vnd.oci.image.index.v1+json', manifests: manifest }
  const labels = { 'io.openkubes.console.auth-mode': provenance.authMode, 'io.openkubes.console.data-mode': 'bff',
    'org.opencontainers.image.revision': provenance.revision }
  const metadata = Object.fromEntries(Object.keys(platforms).map((platform) => [platform, { config: { Labels: { ...labels } } }]))
  const unsafe = metadata['linux/arm64'].config.Labels
  if (fault === 'registry-auth-label') unsafe['io.openkubes.console.auth-mode'] = 'bootstrap'
  if (fault === 'registry-data-label') unsafe['io.openkubes.console.data-mode'] = 'fixture'
  if (fault === 'registry-revision-label') unsafe['org.opencontainers.image.revision'] = 'e'.repeat(40)
  const tag = fault === 'registry-attestation-binding' ? record[bootstrap].provenance.releaseTag : provenance.releaseTag
  const attestation = [{ verificationResult: { statement: { predicate: { buildDefinition: {
    externalParameters: { workflow: { repository: 'https://github.com/openkubes/ok-console', ref: 'refs/tags/' + tag } },
    resolvedDependencies: [{ digest: { gitCommit: provenance.revision } }],
  } } } } }]
  return stageRecoveryBin(root, index, metadata, attestation)
}

function breakglassRegistry(root, deploy, fault) {
  const record = read(deploy, recordPath)
  const env = registryFixture(root, record, breakglass, fault)
  const result = verify(root, ['registry', 'breakglass', record[breakglass].image], env)
  const reasons = {
    'registry-map': 'index platform map does not equal',
    'registry-auth-label': 'auth-mode label is bootstrap',
    'registry-data-label': 'data-mode label is fixture',
    'registry-revision-label': 'revision label does not match',
    'registry-attestation-binding': 'no attestation binds',
  }
  assert.equal(result.status, 1, result.stdout + result.stderr)
  assert.ok(result.stderr.includes(reasons[fault]), result.stderr)
}

function registryRoleReferences(root, deploy) {
  const record = read(deploy, recordPath)
  for (const [role, name, other] of [['bootstrap', bootstrap, breakglass], ['breakglass', breakglass, bootstrap]]) {
    const env = registryFixture(root, record, name)
    const result = verify(root, ['registry', role, record[other].image], env)
    assert.equal(result.status, 1, result.stderr)
    assert.match(result.stderr, /the reference does not match the provenance image and digest/)
  }
}

function registryRoleSelection(root, deploy) {
  const record = read(deploy, recordPath)
  for (const [role, name] of [['bootstrap', bootstrap], ['breakglass', breakglass]]) {
    const env = registryFixture(root, record, name)
    const result = verify(root, ['registry', role, record[name].image], env)
    assert.equal(result.status, 0, result.stderr)
    assert.ok(result.stdout.startsWith('PASS: role=' + role + ' '), result.stdout)
  }
}

function missingBreakglassProvenance(root, deploy) {
  const record = read(deploy, recordPath)
  delete record[breakglass].provenance
  put(deploy, recordPath, record)
  const reason = breakglass + ': entry must have exactly image and platforms and provenance'
  blocked(root, run(root, renderer, [join(root, 'package')]), reason)
  const local = verify(root, ['local', release.C1R.provenance.revision], stageRecoveryBin(root, {}, {}, []))
  assert.equal(local.status, 1, local.stderr)
  assert.ok(local.stderr.includes(reason), local.stderr)
  blocked(root, build(root), reason)
}

function changedC1Provenance(root, deploy) {
  const record = read(deploy, recordPath)
  const original = { ...record[breakglass].provenance }
  for (const change of [{ releaseTag: 'dev-breakglass-v9.99' }, { revision: 'f'.repeat(40) }]) {
    record[breakglass].provenance = { ...original, ...change }
    put(deploy, recordPath, record)
    blocked(root, build(root), 'C1.provenance must match the reviewed ' + breakglass)
  }
}

async function tagBoundaries(_root, deploy) {
  const mod = await import(pathToFileURL(join(deploy, image)).href)
  for (const tag of tagCases) {
    assert.equal(mod.findRejectedImage('image: test:' + tag), tag)
    assert.equal(mod.findRejectedImage('Rejected ' + tag + '.'), tag)
    assert.equal(mod.findRejectedImage('Rejected ' + tag + '. Next sentence.'), tag)
    for (const suffix of [...'0123456789', '.1', '-extra', '_extra']) {
      assert.equal(mod.findRejectedImage('image: test:' + tag + suffix), undefined)
    }
  }
}

const cases = [
  ['recovery-overlay-child', image, "|| (pins[0].digest ?? null) !== expected[name].platforms['linux/amd64']", '', wrongPin],
  ['recovery-render-app-child', renderCheck, ' || app[0].image !== image', '', (root) => {
    // A foreign repo evades the independent all-Console-containers check.
    const real = spawnSync('sh', ['-c', 'command -v kubectl'], { encoding: 'utf8' }).stdout.trim()
    writeFileSync(join(root, 'kubectl'), `#!/bin/bash
set -Eeuo pipefail
"${real}" "$@" | sed 's@ghcr.io/openkubes/ok-console@ghcr.io/foreign/console@g'
`, { mode: 0o700 })
    blocked(root, run(root, renderer, [join(root, 'package')], { ...process.env, PATH: root + ':' + process.env.PATH }),
      'does not run exactly the linux/amd64 child')
  }],
  ['recovery-render-all-console-children', renderCheck, ' || consoleImages.some((reference) => reference !== image)', '', (root) => {
    const real = spawnSync('sh', ['-c', 'command -v kubectl'], { encoding: 'utf8' }).stdout.trim()
    writeFileSync(join(root, 'kubectl'), `#!/bin/bash
set -Eeuo pipefail
"${real}" "$@"
printf '%s\n' '---' 'kind: Pod' 'spec:' '  containers:' '  - name: extra' '    image: ${release.C1R.image}'
`, { mode: 0o700 })
    blocked(root, run(root, renderer, [join(root, 'package')], { ...process.env, PATH: root + ':' + process.env.PATH }),
      'does not run exactly the linux/amd64 child')
  }],
  ['recovery-render-index', renderCheck, 'const image = deploymentImage(expectedDigests[name])', 'const image = expectedDigests[name].image', wrongRender],
  ['deploy-child', image, "`${image.split('@')[0]}@${platforms['linux/amd64']}`", 'image', liveBuild],
  ['candidate-runtime-child-only', image, 'imageIDs: Object.values(entry.platforms)', "imageIDs: [...Object.values(entry.platforms), entry.image.split('@')[1]]", candidateBuild],
  ['runtime-child-only', image, 'imageIDs: Object.values(entry.platforms)', "imageIDs: [...Object.values(entry.platforms), entry.image.split('@')[1]]", liveBuild],
  ['builder-live-child-pin', builder, 'if (image !== app.image)', 'if (false)', (root) => {
    const path = join(root, 'deploy/kubernetes/overlays/ok-shared-live/kustomization.yaml')
    writeFileSync(path, readFileSync(path, 'utf8').replace(child('C0'), parent('C0')))
    blocked(root, build(root), 'differs from the tracked ok-shared-live pin')
  }],
  ['builder-identical-producer', builder, 'isDeepStrictEqual(release.P1, release.P0)) continue', 'false) continue', (root) => {
    const input = structuredClone(release)
    input.P1 = structuredClone(input.P0)
    const result = build(root, ['--artifacts-only'], put(root, 'equal-producer.json', input))
    assert.equal(result.status, 0, result.stderr)
  }],
  ['builder-partial-producer', builder, 'isDeepStrictEqual(release.P1, release.P0)) continue', 'release.P1.image === release.P0.image) continue', (root) => {
    const input = structuredClone(release)
    input.P1 = { ...input.P0, provenance: input.P1.provenance }
    blocked(root, build(root, ['--artifacts-only'], put(root, 'partial-producer.json', input)), 'must not overlap P0')
  }],
  ['builder-duplicate-json', image, 'if len(keys) != len(set(keys)):', 'if False:', (root) => {
    const path = join(root, 'release.json')
    writeFileSync(path, '{"C1R":null,' + JSON.stringify(release).slice(1))
    blocked(root, build(root, ['--artifacts-only'], path), 'valid JSON without duplicate keys')
  }],
  ['builder-repeated-flag', builder, /    if \(options\.has\(name\)\).*\/\/ guard: builder-repeated-flag/, '', (root) => {
    blocked(root, build(root, ['--artifacts-only', '--artifacts-only']), 'Repeated option --artifacts-only')
  }],
  ['builder-pre-h-checkpoint', builder, /  if \(flags\.ownership === 'pre-h' && checkpoint !== 'g0'\).*\/\/ guard: builder-pre-h-checkpoint/, '', (root) => {
    blocked(root, build(root, [...verifierFlags(root, 'pre-h'), '--checkpoint', 'post-upgrade']), '--ownership pre-h requires --checkpoint g0')
  }],
  ['builder-pre-h-undo-admission', builder, "  if (flags.ownership === 'pre-h') requiredAdmissions.push('HANDOVER_UNDO_ARTIFACT.json')", '', (root) => admission(root, 'pre-h')],
  ['builder-post-h-admission', builder, /  if \(flags\.ownership === 'post-h'\).*\/\/ guard: builder-post-h-admission/, '', (root) => admission(root, 'post-h')],
  ['builder-rendered-admission', builder, "  if (recovery.status === 'rendered') requiredAdmissions.push('recovery/bootstrap-deployment.json', 'recovery/post-recovery-deployment.json')", '', (root) => admission(root, 'pre-h')],
  ['builder-emergency-admissions', builder, "  requiredAdmissions.push('EMERGENCY_P_MANIFEST.json', 'EMERGENCY_C_MANIFEST.json', 'EMERGENCY_C_RETRY.json')", '', (root) => admission(root, 'pre-h')],
  ['builder-withdrawal-pre-h', builder, "if (flags.ownership === 'post-h') requiredAdmissions.push", 'requiredAdmissions.push', (root) => admission(root, 'pre-h')],
  ['builder-no-overwrite', builder, 'await mkdir(flags.out, { mode: 0o700 })', 'await mkdir(flags.out, { mode: 0o700, recursive: true })', noOverwrite],
  ['recovery-rejected-image', image, /  if \(rejected\).*\/\/ guard: recovery-rejected-image/, '  void rejected', (root, deploy) => {
    for (const field of ['index', 'arm64', 'amd64', 'bootstrap-tag', 'breakglass-tag', 'revision']) {
      const sub = join(root, field)
      const staged = stageRehearsalBuilder(sub)
      // Keep the mutated module in each independent staged case.
      cpSync(join(deploy, image), join(staged, image))
      recoveryRefuses(sub, staged, field)
    }
  }],
  ['recovery-rejected-pin', image, /  rejectRecoveryImage\(JSON\.stringify\(pins\).*/, '', (root, deploy) => recoveryRefuses(root, deploy, 'rejected-pin')],
  ['breakglass-release-tag', image, / +if \(!bootstrap.*\/\/ guard: breakglass-release-tag/, '', (root, deploy) => recoveryRefuses(root, deploy, 'breakglass-family')],
  ['rejected-tag-boundaries', image, /  identifier, new RegExp\(.*\),/, "  identifier, new RegExp(identifier, 'i'),", tagBoundaries],
  ['rejected-tag-sentence-end', image, String.raw`(?![0-9A-Za-z_-]|\\.[0-9A-Za-z])`, '(?![0-9A-Za-z_.-])', tagBoundaries],
  ['entry-keys', image, /  +if \(!sameKeys\(entry, keys\)\).*\/\/ guard: entry-keys/, '    void keys', missingBreakglassProvenance],
  ['builder-recovery-provenance', builder, /^.*\/\/ guard: builder-recovery-provenance$/m, '', changedC1Provenance],
  ['builder-release-tag-rejected', builder, /^.*\/\/ guard: builder-release-tag-rejected$/m, '', (root) => {
    const input = structuredClone(release)
    input.P1.provenance.releaseTag = tagCases[3]
    blocked(root, build(root, ['--artifacts-only'], put(root, 'release.json', input)), 'P1.provenance.releaseTag contains rejected')
  }],
  ['builder-release-revision-rejected', builder, /^.*\/\/ guard: builder-release-revision-rejected$/m, '', (root) => {
    const input = structuredClone(release)
    input.P1.provenance.revision = '96027be2d8eefd9a20d' + '13a96d021fde351ea43e9'
    blocked(root, build(root, ['--artifacts-only'], put(root, 'release.json', input)), 'P1.provenance.revision contains rejected')
  }],
  ['registry-role-reference', verifier, /^.*\/\/ guard: registry-role-reference$/m, '', registryRoleReferences],
  ['registry-role-selection', verifier, "role === 'bootstrap' ? overlays.bootstrap : overlays.postRecovery", 'overlays.bootstrap', registryRoleSelection],
  ['registry-role-usage', verifier, /^.*# guard: registry-role-usage$/m, '', (root) => {
    for (const args of [['registry', 'postRecovery', release.C1.image], ['registry', 'bootstrap', release.C1R.image, 'extra']]) {
      const result = verify(root, args, stageRecoveryBin(root, {}, {}, []))
      assert.equal(result.status, 2, result.stderr)
      assert.match(result.stderr, /usage:/)
    }
  }],
  ...['registry-map', 'registry-auth-label', 'registry-data-label', 'registry-revision-label', 'registry-attestation-binding']
    .map((id) => [id, verifier, new RegExp('^.*// guard: ' + id + '$', 'm'), '', (root, deploy) => breakglassRegistry(root, deploy, id)]),
]

export async function pinMutations(matches, uniqueMutationSite) {
  let failed = false
  const deny = readFileSync(join(source, image), 'utf8').split('\n')
    .filter((line) => /\['(?:13ce8b64|9deb19ec|b704e612|0401ded4|9049ce6a|3700f53f|2390f2b9|7fc4c605|e462147f|8ec367fb|sha-4dd41e7)/.test(line)
      || line.includes("'rc.31']") || line.includes("'rc.20']"))
    .map((line) => {
      const identifier = [...line.matchAll(/'([^']+)'/g)].map(([, chunk]) => chunk).join('')
      return ['rejected-' + identifier, image, line, '', async (_root, deploy) => {
        const mod = await import(pathToFileURL(join(deploy, image)).href)
        assert.equal(mod.findRejectedImage('fixture:' + identifier), identifier)
      }]
    })
  for (const [id, file, search, replacement, check] of [...cases, ...deny]) {
    if (!matches(id)) continue
    const root = mkdtempSync(join(tmpdir(), 'ok170-pin-mutation-'))
    const deploy = stageRehearsalBuilder(root)
    const path = join(deploy, file)
    try {
      const text = readFileSync(path, 'utf8')
      const from = typeof search === 'string' ? search : text.match(search)?.[0]
      const offset = uniqueMutationSite(text, { id, file, from })
      const line = text.slice(0, offset).split('\n').length
      await check(root, deploy)
      const mutated = join(root, 'mutated')
      const mutantDeploy = stageRehearsalBuilder(mutated)
      writeFileSync(join(mutantDeploy, file), text.replace(from, replacement))
      let error
      try { await check(mutated, mutantDeploy) } catch (failure) { error = failure }
      const killed = error?.code === 'ERR_ASSERTION'
      console.log(`${killed ? 'KILLED' : 'SURVIVED'} ${file}:${line} test=${id}`)
      if (!killed) { console.error(error); failed = true }
    } catch (error) {
      console.error(`BASELINE ${id}`, error)
      failed = true
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  }
  return failed
}
