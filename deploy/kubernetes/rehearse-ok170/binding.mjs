// M5b b1/b2: everything between "new output" and P0. Every refusal here is a pre-change STOP (exit 2): no phase has
// run. The phase runner (M5d/M5e) calls prepareRun and receives the verified bindings.
import { randomBytes } from 'node:crypto'
import { readFileSync, readdirSync, lstatSync, mkdirSync, chmodSync } from 'node:fs'
import { join, resolve, dirname } from 'node:path'
import { isDeepStrictEqual as equal } from 'node:util'
import { stop, isRecord as record, sha256, regularTree, refuseSymlinkAncestors, writePrivateJson } from './common.mjs'
import { packagePlan } from './packages.mjs'
import { bindingPlan } from './expectations.mjs'

export const packageNames = packagePlan.map(([name]) => name)
export const artifactPattern = /^(?:[A-Z][A-Z0-9_]*|recovery\/[a-z][a-z0-9-]*)$/
// Files that legitimately differ between the bootstrap and final builds: generated verifier inputs and what binds
// them (manifest, checksums). Everything else must be byte-identical.
export const inputFiles = ['deltas', 'allowlist', 'release-selected', 'undo-selected', 'pre-h-allowlist', 'post-h-allowlist'].map((n) => n + '.json')
const bindingFree = new Set([...inputFiles, 'manifest.json', 'SHA256SUMS', 'original-SHA256SUMS', 'original-manifest.sha256'])

export const tree = (root, scope = 'pipeline') => regularTree(root, scope)

/** SHA256SUMS covers exactly the other files of dir and every hash matches. */
export function verifySums(dir, scope = 'binding') {
  const files = tree(dir, scope)
  const sums = files.get('SHA256SUMS')
  if (!sums) stop(scope, 'checksums absent') // guard: binding-sums-absent
  const listed = new Map()
  for (const line of sums.toString('utf8').split('\n').filter(Boolean)) {
    const m = /^([a-f0-9]{64}) {2}\.\/([A-Za-z0-9_.\/-]+)$/.exec(line)
    if (!m || listed.has(m[2])) stop(scope, 'checksum line') // guard: binding-sums-line
    listed.set(m[2], m[1])
  }
  if (!equal([...listed.keys()].sort(), [...files.keys()].filter((p) => p !== 'SHA256SUMS').sort())) stop(scope, 'checksum coverage') // guard: binding-sums-coverage
  for (const [path, hash] of listed) if (sha256(files.get(path)) !== hash) stop(scope, `checksum ${path}`) // guard: binding-sums-hash
  return files
}

/**
 * b1: recompute every bound artifact from the final rehearsal packages. `expectationsDir` is the oracle output
 * (inputs/ + expectations/); `packagesDir` the final build output. Returns the bindings for the phase runner.
 */
export function verifyPackageBindings(expectationsDir, packagesDir) {
  return verifyArtifactBindings(verifySums(join(expectationsDir, 'expectations')), packagesDir)
}

function verifyArtifactBindings(files, packagesDir) {
  const raw = files.get('package-bindings.json')
  if (!raw) stop('binding', 'package-bindings absent') // guard: binding-file
  let bindings
  try { bindings = JSON.parse(raw.toString('utf8')) } catch { stop('binding', 'package-bindings JSON') }
  const status = JSON.parse(readFileSync(join(packagesDir, 'packages', 'g0-post-h', 'manifest.json'), 'utf8')).recovery?.status
  const required = bindingPlan(status)
  if (!record(bindings) || !equal(Object.keys(bindings).sort(), Object.keys(required).sort())) stop('binding', 'phases') // guard: binding-phases
  for (const [phase, packages] of Object.entries(required)) {
    if (!record(bindings[phase])) stop('binding', `${phase} entries`) // guard: binding-phase-entries
    const missing = Object.keys(packages).find((a) => !Object.hasOwn(bindings[phase], a))
    if (missing) stop('binding', `${phase} ${missing} unbound`) // guard: binding-coverage
    const extra = Object.keys(bindings[phase]).find((a) => !Object.hasOwn(packages, a))
    if (extra) stop('binding', `${phase} ${extra} unplanned`) // guard: binding-unplanned
  }
  const root = join(packagesDir, 'rehearsal-packages')
  for (const [phase, artifacts] of Object.entries(bindings)) {
    for (const [artifact, entry] of Object.entries(artifacts)) {
      if (!artifactPattern.test(artifact) || !record(entry) || !packageNames.includes(entry.package) || !/^[a-f0-9]{64}$/.test(entry.sha256 ?? '')) stop('binding', `${phase} ${artifact} entry`) // guard: binding-entry
      if (entry.package !== required[phase][artifact]) stop('binding', `${phase} ${artifact} package`) // guard: binding-package
      const path = join(root, entry.package, artifact + '.json')
      for (let p = path; p !== root && p !== dirname(p); p = dirname(p)) if (!lstatSync(p, { throwIfNoEntry: false }) || lstatSync(p).isSymbolicLink()) stop('binding', `${phase} ${artifact} path`) // guard: binding-path
      if (!lstatSync(path).isFile() || sha256(readFileSync(path)) !== entry.sha256) stop('binding', `${phase} ${artifact}`) // guard: binding-hash
    }
  }
  return bindings
}

/** b2 (live-run.sh seed rule replaced): only a seed that completed with rc 0 and no failed step continues. */
export function requireSeedPass(seedDir) {
  let seedRecord
  try { seedRecord = JSON.parse(readFileSync(join(seedDir, 'seed-record.json'), 'utf8')) } catch { stop('seed', 'record unreadable') }
  if (!record(seedRecord) || Object.hasOwn(seedRecord, 'failedStep')) stop('seed', `failed ${String(seedRecord?.failedStep)}`) // guard: binding-seed-failed-step
  return seedRecord
}

/** live-run.sh check 4: two oracle runs are byte-identical (names and bytes). */
export function assertDeterministic(first, second) {
  const a = tree(first), b = tree(second)
  if (!equal([...a.keys()], [...b.keys()])) stop('pipeline', 'determinism inventory') // guard: binding-determinism-inventory
  for (const [path, bytes] of a) if (!bytes.equals(b.get(path))) stop('pipeline', `determinism ${path}`) // guard: binding-determinism-bytes
}

/** Exactly the planned package directories under root. */
function packageDirectories(finalDir, root) {
  // Every entry (including empty directories and stray files), not only paths that hold files.
  if (!lstatSync(join(finalDir, root), { throwIfNoEntry: false })?.isDirectory()) stop('pipeline', `package root ${root}`) // guard: binding-package-root
  const entries = readdirSync(join(finalDir, root)).sort()
  if (!equal(entries, [...packageNames].sort()) || entries.some((name) => !lstatSync(join(finalDir, root, name)).isDirectory())) stop('pipeline', `package directories ${root}`) // guard: binding-package-dirs
}

/** live-run.sh check 6: the final build differs from the bootstrap build only in generated inputs and their binding. */
export function assertFinalMatchesBootstrap(finalDir, bootstrapDir) {
  for (const root of ['packages', 'rehearsal-packages']) {
    packageDirectories(finalDir, root); packageDirectories(bootstrapDir, root)
    for (const name of packageNames) {
      const a = tree(join(finalDir, root, name)), b = tree(join(bootstrapDir, root, name))
      if (!equal([...a.keys()], [...b.keys()])) stop('pipeline', `bootstrap inventory ${root}/${name}`) // guard: binding-bootstrap-inventory
      for (const [path, bytes] of a) {
        if (bindingFree.has(path)) continue
        if (!bytes.equals(b.get(path))) stop('pipeline', `bootstrap artifact ${root}/${name}/${path}`) // guard: binding-bootstrap-bytes
      }
    }
  }
  const overlay = [tree(join(finalDir, 'overlay')), tree(join(bootstrapDir, 'overlay'))]
  if (!equal([...overlay[0]], [...overlay[1]])) stop('pipeline', 'bootstrap overlay') // guard: binding-bootstrap-overlay
}

/** live-run.sh check 7: a same-named artifact is byte-identical in every package (expected-images.json excepted). */
export function assertCrossPackage(finalDir) {
  for (const root of ['packages', 'rehearsal-packages']) {
    packageDirectories(finalDir, root)
    const seen = new Map()
    let inventory
    for (const name of packageNames) {
      const files = tree(join(finalDir, root, name))
      // Every package of a build carries the same file names (run-9: identical across all five).
      if (inventory && !equal([...files.keys()], inventory)) stop('pipeline', `cross-package inventory ${root}/${name}`) // guard: binding-cross-inventory
      inventory = [...files.keys()]
      for (const [path, bytes] of files) {
        if (bindingFree.has(path) || path === 'expected-images.json') continue
        if (seen.has(path) && !bytes.equals(seen.get(path))) stop('pipeline', `cross-package ${root}/${name}/${path}`) // guard: binding-cross-package
        seen.set(path, bytes)
      }
    }
  }
}

/** live-run.sh checks 8-9: each package carries ITS OWN generated inputs: deltas deep-equal, allowlist byte-equal. */
export function assertGeneratedInputs(expectationsDir, finalDir) {
  for (const [name, , , inputDirectory] of packagePlan) {
    const generated = (file) => readFileSync(join(expectationsDir, 'inputs', inputDirectory, file))
    const packaged = (file) => readFileSync(join(finalDir, 'packages', name, file))
    if (!equal(JSON.parse(generated('deltas.json')), JSON.parse(packaged('deltas.json')))) stop('pipeline', `deltas ${name}`) // guard: binding-inputs-deltas
    if (!generated('allowlist.json').equals(packaged('allowlist.json'))) stop('pipeline', `allowlist ${name}`) // guard: binding-inputs-allowlist
  }
}

/**
 * e2 prefix: target, Q9, seed, package builds, expectations x2 and binding. A run
 * preflight builds and inspects the reusable bootstrap packages before setup.
 * Steps are injected (production modules by default in run.mjs); each refusal stops before the next step.
 */
export function prepareRun(config, output, steps, { nonce = randomBytes(16).toString('hex'), onOutput, preflightPackages, preflightFinal, bootstrapInputs = join(config.reviewedCheckout, 'deploy/kubernetes/fixtures/ok170-rehearsal/inputs') } = {}) {
  output = resolve(output)
  refuseSymlinkAncestors(output, 'pipeline')
  if (lstatSync(output, { throwIfNoEntry: false })) stop('pipeline', 'output exists') // guard: binding-output-new
  if (typeof nonce !== 'string' || !/^[a-f0-9]{32}$/.test(nonce)) stop('pipeline', 'nonce') // guard: binding-nonce
  mkdirSync(output, { mode: 0o700 }); chmodSync(output, 0o700)
  const at = (name) => join(output, name)
  const bootstrap = () => steps.buildPackages(config, at('bootstrap-packages'), bootstrapInputs)
  if (preflightPackages) {
    bootstrap()
    preflightPackages(at('bootstrap-packages'))
  }
  onOutput?.()
  steps.checkTarget(config, { setup: true })
  writePrivateJson(at('q9.json'), steps.q9(config))
  const q9Sha256 = sha256(readFileSync(at('q9.json')))
  steps.seed(config, at('seed'), { nonce })
  requireSeedPass(at('seed'))
  if (!preflightPackages) bootstrap()
  for (const n of [1, 2]) steps.serverExpectations(config, at('bootstrap-packages'), at(`expectations-${n}`), { nonce })
  assertDeterministic(at('expectations-1'), at('expectations-2'))
  steps.buildPackages(config, at('packages'), join(at('expectations-1'), 'inputs'))
  assertFinalMatchesBootstrap(at('packages'), at('bootstrap-packages'))
  assertCrossPackage(at('packages'))
  assertGeneratedInputs(at('expectations-1'), at('packages'))
  const oracle = verifySums(join(at('expectations-1'), 'expectations'))
  const bindings = verifyArtifactBindings(oracle, at('packages'))
  let overlayRender
  try { overlayRender = JSON.parse(oracle.get('overlay-render.json')) } catch { /* Require checksummed render metadata below. */ }
  if (!record(overlayRender) || Object.keys(overlayRender).length !== 1 || typeof overlayRender.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(overlayRender.sha256)) stop('binding', 'overlay render digest') // guard: binding-overlay-render
  const stage = verifySums(at('packages'), 'pipeline')
  const packageRecord = stage.get('package-record.json')
  if (!packageRecord) stop('pipeline', 'package record absent') // guard: binding-package-record
  preflightFinal?.(at('packages'), at('expectations-1'), at('expectations-2'))
  return {
    nonce, packages: at('packages'), expectations: at('expectations-1'), bindings,
    overlayRenderSha256: overlayRender?.sha256,
    q9Sha256,
    expectationsSha256: sha256(oracle.get('SHA256SUMS')),
    inputsSha256: sha256(verifySums(join(at('expectations-1'), 'inputs')).get('SHA256SUMS')),
    packageRecordSha256: sha256(packageRecord ?? Buffer.alloc(0)),
    packageStageSha256: sha256(stage.get('SHA256SUMS')),
  }
}
