// The campaign uses fresh exports of the actual builder and recovery inputs.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = fileURLToPath(new URL('./', import.meta.url))
const source = fileURLToPath(new URL('../../', import.meta.url))
const release = JSON.parse(readFileSync(join(here, 'release.json')))
const bootstrap = 'ok-shared-bootstrap-recovery'
const producer = 'Service/observed-state-producer'
const parent = (role) => release[role].image.split('@')[1]
const child = (role) => release[role].platforms['linux/amd64']
const reference = (role) => release[role].image.split('@')[0] + '@' + child(role)
const deployImage = (obj) => obj.spec.template.spec.containers[0].image

function stage(root) {
  const deploy = join(root, 'deploy/kubernetes')
  for (const name of ['overlays', 'base', 'build-ok170-g0-package.mjs', 'ok170-gates.mjs', 'verify-recovery-image.sh',
    'recovery-image.mjs', 'recovery-render.mjs', 'render-ok-shared-recovery.mjs']) {
    cpSync(join(source, name), join(deploy, name), { recursive: true })
  }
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
  assert.equal(deployImage(read(out, 'C0_ROLLBACK.json')), release.C0.image)
  assert.equal(deployImage(read(out, 'P0_MANIFEST.json')), release.P0.image)
  const images = read(out, 'expected-images.json')
  assert.ok(images['Deployment/ok-console'].imageIDs.includes(parent('C0')))
  assert.ok(images['Deployment/observed-state-producer'].imageIDs.includes(parent('P0')))
}

function admission(root, ownership) {
  const result = build(root, verifierFlags(root, ownership))
  assert.equal(result.status, 0, result.stderr)
  const files = read(root, 'package/manifest.json').requiredAdmissions.artifacts
  assert.equal(files.includes('HANDOVER_UNDO_ARTIFACT.json'), ownership === 'pre-h')
  for (const file of ['WITHDRAW.json', 'WITHDRAW_RESTORE.json', 'EMERGENCY_C_MANIFEST.json', 'recovery/bootstrap-deployment.json']) {
    assert.equal(files.includes(file), ownership === 'post-h', file)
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
  ['candidate-deploy-child', image, "  liveImageRole(role) ? image : \`${image.split('@')[0]}@${platforms['linux/amd64']}\`".replaceAll('\\', ''), '  image', candidateBuild],
  ['live-deploy-index', image, 'liveImageRole(role) ? image : ', '', liveBuild],
  ['live-runtime-index', image, "  if (liveImageRole(role)) imageIDs.push(image.split('@')[1])", '', liveBuild],
  ['candidate-runtime-child-only', image, "if (liveImageRole(role)) imageIDs.push", 'if (true) imageIDs.push', candidateBuild],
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
  ['builder-post-h-admission', builder, "  if (flags.ownership === 'post-h') {", '  {', (root) => admission(root, 'pre-h')],
  ['builder-rendered-admission', builder, "    if (recovery.status === 'rendered') requiredAdmissions.push('recovery/bootstrap-deployment.json', 'recovery/post-recovery-deployment.json')", '', (root) => admission(root, 'post-h')],
]

export async function pinMutations(matches, uniqueMutationSite) {
  let failed = false
  const deny = readFileSync(join(source, image), 'utf8').split('\n')
    .filter((line) => /\['(?:9049ce6a|3700f53f|2390f2b9|7fc4c605|e462147f|8ec367fb|sha-4dd41e7)/.test(line)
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
    const deploy = stage(root)
    const path = join(deploy, file)
    try {
      const text = readFileSync(path, 'utf8')
      const from = typeof search === 'string' ? search : text.match(search)?.[0]
      const offset = uniqueMutationSite(text, { id, file, from })
      const line = text.slice(0, offset).split('\n').length
      await check(root, deploy)
      const mutated = join(root, 'mutated')
      const mutantDeploy = stage(mutated)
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
