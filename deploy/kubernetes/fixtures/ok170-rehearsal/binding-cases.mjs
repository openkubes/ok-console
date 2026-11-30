// M5b invalid-input cases: one per guard site in binding.mjs, q9.mjs and common.mjs. Each case passes on the
// production module and must fail (assertion) when its guard line is removed: `node binding-cases.mjs --mutations`.
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, symlinkSync, existsSync, appendFileSync, unlinkSync, renameSync, cpSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname, resolve } from 'node:path'
import { createHash } from 'node:crypto'
import { pathToFileURL, fileURLToPath } from 'node:url'
import { packagePlan, writeSums } from '../../rehearse-ok170/packages.mjs'
import { writeExpectations, expectationBytes, bindingPlan } from '../../rehearse-ok170/expectations.mjs'

const here = dirname(fileURLToPath(import.meta.url))
export const sourceDir = resolve(here, '../../rehearse-ok170')
export const guardedFiles = ['binding.mjs', 'q9.mjs', 'common.mjs']
const sha = (b) => createHash('sha256').update(b).digest('hex')
const evidence = JSON.parse(readFileSync(join(here, 'q9-evidence.json'), 'utf8')).roles
export const sourceRevision = 'a'.repeat(40)

/** Throws an AssertionError unless fn throws exactly `message`. */
export function rejects(fn, message) {
  let error
  try { fn() } catch (e) { error = e }
  assert.equal(error?.message, message)
}

// ---------- Q9 fixture: recorded registry/sigstore output, tool stubs that enforce their own flags ----------
export function q9Fixture(dir, mutate = () => {}) {
  const roles = structuredClone(evidence)
  const release = { sourceRevision }
  for (const [role, e] of Object.entries(roles)) release[role] = { image: e.image, platforms: e.platforms, provenance: e.provenance }
  const f = {
    roles, release, head: sourceRevision, calls: [],
    frozenRunUrls: Object.fromEntries(Object.entries(roles).map(([r, e]) => [r, e.slsa[0].verificationResult.statement.predicate.runDetails.metadata.invocationId.replace(/\/attempts\/\d+$/, '')])),
    // Per-call overrides: (call) => result | undefined
    override: () => undefined,
    child: (digest) => ({ Digest: digest, Os: 'linux', Architecture: 'amd64' }),
  }
  mutate(f)
  const releaseJson = join(dir, 'release.json')
  writeFileSync(releaseJson, JSON.stringify(f.release))
  f.config = { releaseJson, reviewedCheckout: dir, ...(f.frozenRunUrls ? { frozenRunUrls: f.frozenRunUrls } : {}) }
  const ok = (stdout) => ({ status: 0, stdout: Buffer.from(typeof stdout === 'string' ? stdout : JSON.stringify(stdout)), stderr: Buffer.alloc(0) })
  const fail = { status: 1, stdout: Buffer.alloc(0), stderr: Buffer.from('denied') }
  const flag = (args, name) => args[args.indexOf(name) + 1]
  const roleOf = (image) => Object.entries(f.roles).find(([, e]) => e.image === image)?.[0]
  f.run = (executable, args, env) => {
    const call = { executable, args, dockerConfig: env?.DOCKER_CONFIG, dockerConfigBody: env?.DOCKER_CONFIG && existsSync(join(env.DOCKER_CONFIG, 'config.json')) ? readFileSync(join(env.DOCKER_CONFIG, 'config.json'), 'utf8') : undefined }
    f.calls.push(call)
    const custom = f.override(call)
    if (custom) return custom
    if (executable === 'git') return ok(f.head + '\n')
    if (executable === 'skopeo' && args[1] === '--raw') {
      const role = roleOf(args[2].replace('docker://', ''))
      return role ? ok(f.roles[role].index) : fail
    }
    if (executable === 'skopeo') {
      const [repository, digest] = args[1].replace('docker://', '').split('@')
      const known = Object.values(f.roles).some((e) => e.image.startsWith(repository + '@') && Object.values(e.platforms).includes(digest))
      return known ? ok(f.child(digest)) : fail
    }
    const role = roleOf(args.at(-1)) ?? roleOf(args[2]?.replace('oci://', ''))
    if (!role) return fail
    const e = f.roles[role], cert = e.cosign[0]?.optional ?? evidence[role].cosign[0].optional
    if (executable === 'cosign') {
      // cosign enforces identity and issuer itself.
      if (flag(args, '--certificate-identity') !== evidence[role].cosign[0].optional.Subject || flag(args, '--certificate-oidc-issuer') !== evidence[role].cosign[0].optional.Issuer) return fail
      return ok(e.cosign)
    }
    if (executable === 'gh') {
      // gh enforces repo, signer workflow, source ref/digest and predicate type itself.
      const repo = cert.githubWorkflowRepository, workflow = evidence[role].slsa[0].verificationResult.statement.predicate.buildDefinition.externalParameters.workflow
      if (flag(args, '--repo') !== repo || flag(args, '--signer-workflow') !== `${repo}/${workflow.path}` || flag(args, '--source-ref') !== workflow.ref || flag(args, '--source-digest') !== evidence[role].cosign[0].optional.githubWorkflowSha) return fail
      const type = flag(args, '--predicate-type')
      return type === 'https://slsa.dev/provenance/v1' ? ok(e.slsa) : type === 'https://spdx.dev/Document/v2.3' ? ok(e.spdx) : fail
    }
    return fail
  }
  f.q9 = (m) => m.q9(f.config, { run: f.run, inherited: { PATH: process.env.PATH, DOCKER_CONFIG: '/stale-ghcr-credentials' } })
  return f
}
/** Replace a role's index bytes and keep the release digest consistent with them. */
export function reindex(f, role, transform) {
  const index = transform(JSON.parse(f.roles[role].index)), raw = JSON.stringify(index)
  const digest = 'sha256:' + sha(raw)
  f.roles[role].index = raw
  f.roles[role].image = f.roles[role].image.split('@')[0] + '@' + digest
  f.release[role].image = f.roles[role].image
  for (const c of f.roles[role].cosign) c.critical.image['docker-manifest-digest'] = digest
  for (const a of [...f.roles[role].slsa, ...f.roles[role].spdx]) a.verificationResult.statement.subject[0].digest.sha256 = digest.slice(7)
}

// ---------- package / expectations fixture ----------
export function packageFixture(m, dir, { status = 'rendered', overlayRender = { sha256: sha('fixture render') } } = {}) {
  const required = bindingPlan(status)
  const artifacts = [...new Set(Object.values(required).flatMap((p) => Object.keys(p)))].sort()
  const body = (name) => JSON.stringify({ kind: 'Fixture', name }) + '\n'
  const build = (root, variant) => {
    for (const [name] of packagePlan) for (const tree of ['packages', 'rehearsal-packages']) {
      const p = join(root, tree, name); mkdirSync(join(p, 'recovery'), { recursive: true })
      for (const a of artifacts) writeFileSync(join(p, a + '.json'), body(a))
      writeFileSync(join(p, 'expected-images.json'), JSON.stringify({ package: name }))
      writeFileSync(join(p, 'manifest.json'), JSON.stringify({ recovery: { status }, variant }))
      writeFileSync(join(p, 'SHA256SUMS'), variant)
      for (const input of m.inputFiles) writeFileSync(join(p, input), variant === 'final' ? expectationBytes({ [name]: input }) : '{}\n')
      if (tree === 'rehearsal-packages') writeFileSync(join(p, 'original-SHA256SUMS'), variant)
    }
    mkdirSync(join(root, 'overlay'), { recursive: true }); writeFileSync(join(root, 'overlay', 'kustomization.yaml'), 'resources: []\n')
    writeFileSync(join(root, 'package-record.json'), '{}\n')
    writeSums(root)
  }
  const final = join(dir, 'packages'), bootstrap = join(dir, 'bootstrap-packages')
  build(final, 'final'); build(bootstrap, 'bootstrap')
  const bindings = Object.fromEntries(Object.entries(required).map(([phase, packages]) => [phase, Object.fromEntries(Object.entries(packages).map(([n, pkg]) => [n, { package: pkg, sha256: sha(body(n)) }]))]))
  const inputs = Object.fromEntries(packagePlan.map(([name, , , inputDir]) => [inputDir, { deltas: { [name]: 'deltas.json' }, allowlist: { [name]: 'allowlist.json' } }]))
  const writeTree = (path, value = bindings) => writeExpectations(path, { inputs, expectations: { 'package-bindings.json': value, ...(overlayRender === false ? {} : { 'overlay-render.json': overlayRender }) } })
  const expectations = join(dir, 'expectations-1'); writeTree(expectations)
  /** Rewrite expectations/ with new content and fresh, consistent checksums. */
  const reseal = (mutate) => {
    const next = structuredClone(bindings); mutate(next)
    rmSync(expectations, { recursive: true }); writeTree(expectations, next)
  }
  return { final, bootstrap, expectations, bindings, required, reseal, writeTree, body }
}

// ---------- prepareRun fixture: fake steps that write real fixture trees ----------
export function pipelineFixture(m, dir, faults = {}) {
  const source = join(dir, 'source'); mkdirSync(source)
  const pkg = packageFixture(m, source, { overlayRender: faults.overlayRender })
  if (faults.staleBinding) pkg.reseal((b) => { b.g1.C1_UPGRADE.sha256 = 'e'.repeat(64) })
  const calls = []
  const steps = {
    checkTarget: () => { calls.push('checkTarget'); if (faults.target) throw new Error('STOP target fixture') },
    q9: () => { calls.push('q9'); if (faults.q9) throw new Error('STOP q9 C1 cosign'); return { roles: {} } },
    seed: (_c, out) => {
      calls.push('seed'); mkdirSync(out)
      if (faults.seedThrow) { writeFileSync(join(out, 'seed-record.json'), JSON.stringify({ failedStep: 'runtime inventory' })); throw new Error(faults.seedThrow) }
      writeFileSync(join(out, 'seed-record.json'), JSON.stringify(faults.seedRecord ?? { imageIDs: [] }))
    },
    buildPackages: (_c, out) => { calls.push('build ' + out.split('/').at(-1)); cpSync(out.endsWith('bootstrap-packages') ? pkg.bootstrap : pkg.final, out, { recursive: true }) },
    serverExpectations: (_c, _p, out) => { calls.push('expectations ' + out.split('/').at(-1)); cpSync(pkg.expectations, out, { recursive: true }); if (faults.nondeterministic && out.endsWith('-2')) appendFileSync(join(out, 'inputs', 'pre-h', 'deltas.json'), ' ') },
  }
  return { steps, calls, config: { reviewedCheckout: dir }, output: join(dir, 'run'), nonce: 'f'.repeat(32) }
}

// ---------- cases ----------
export const bindingCases = []
// Guards whose absence still refuses, through a non-STOP error: shape guards (TypeError on the next access) and
// filesystem guards (EEXIST/ENOENT from the next call). Fail-closed either way; the guard adds the STOP diagnostic.
export const crashGuards = ['q9-entry', 'q9-index-manifests', 'q9-release-json', 'q9-run-urls-required', 'binding-sums-absent', 'binding-output-new']
const add = (id, run) => bindingCases.push({ id, run })
const q9Stop = (m, f, message) => rejects(() => f.q9(m), message)
const fresh = (dir, name) => { const p = join(dir, name); mkdirSync(p); return p }

add('q9-command', (m, dir) => { const f = q9Fixture(dir, (f) => { f.override = (c) => c.executable === 'skopeo' && c.args[1] === '--raw' ? { status: 1, stdout: Buffer.from(f.roles.C1.index) } : undefined }); q9Stop(m, f, 'STOP q9 C1 index-inspect') })
add('q9-entry', (m, dir) => { const f = q9Fixture(dir, (f) => { f.release.C1.image = 42 }); q9Stop(m, f, 'STOP q9 C1 release-entry') })
add('q9-publisher', (m, dir) => { const f = q9Fixture(dir, (f) => { f.release.C1.image = f.release.C1.image.replace('ok-console', 'ok-console-fork') }); q9Stop(m, f, 'STOP q9 C1 publisher') })
add('q9-index-digest', (m, dir) => { const f = q9Fixture(dir, (f) => { f.roles.C1.index += '\n' }); q9Stop(m, f, 'STOP q9 C1 index-digest') })
add('q9-index-manifests', (m, dir) => { const f = q9Fixture(dir, (f) => reindex(f, 'C1R', (i) => ({ schemaVersion: i.schemaVersion, mediaType: i.mediaType }))); q9Stop(m, f, 'STOP q9 C1R index-manifests') })
add('q9-index-platforms', (m, dir) => {
  const f = q9Fixture(dir, (f) => reindex(f, 'P1', (i) => ({ ...i, manifests: [...i.manifests, { ...i.manifests[0], digest: 'sha256:' + '9'.repeat(64) }] })))
  q9Stop(m, f, 'STOP q9 P1 index-platforms')
})
add('q9-amd64-recorded', (m, dir) => { const f = q9Fixture(dir, (f) => { delete f.release.C1.platforms['linux/amd64'] }); q9Stop(m, f, 'STOP q9 C1 platform linux/amd64') })
add('q9-platform', (m, dir) => { const f = q9Fixture(dir, (f) => { f.release.C1R.platforms['linux/arm64'] = 'sha256:' + '1'.repeat(64) }); q9Stop(m, f, 'STOP q9 C1R platform linux/arm64') })
add('q9-child', (m, dir) => { const f = q9Fixture(dir, (f) => { f.child = (d) => ({ Digest: d, Os: 'linux', Architecture: 'arm64' }) }); q9Stop(m, f, 'STOP q9 C1 child') })
add('q9-cosign-empty', (m, dir) => { const f = q9Fixture(dir, (f) => { f.roles.P1.cosign = [] }); q9Stop(m, f, 'STOP q9 P1 cosign-empty') })
add('q9-cosign-claims', (m, dir) => { const f = q9Fixture(dir, (f) => { f.roles.C1.cosign[0].optional.githubWorkflowSha = 'b'.repeat(40) }); q9Stop(m, f, 'STOP q9 C1 cosign-claims') })
add('q9-attestation-empty', (m, dir) => { const f = q9Fixture(dir, (f) => { f.roles.C1R.slsa = [] }); q9Stop(m, f, 'STOP q9 C1R attestation-slsa-empty') })
add('q9-attestation-subject', (m, dir) => { const f = q9Fixture(dir, (f) => { f.roles.P1.spdx[0].verificationResult.statement.subject[0].digest.sha256 = '0'.repeat(64) }); q9Stop(m, f, 'STOP q9 P1 attestation-spdx-subject') })
add('q9-attestation-workflow', (m, dir) => { const f = q9Fixture(dir, (f) => { f.roles.C1.slsa[0].verificationResult.statement.predicate.buildDefinition.externalParameters.workflow.path = '.github/workflows/verify.yaml' }); q9Stop(m, f, 'STOP q9 C1 attestation-slsa-workflow') })
add('q9-attestation-run', (m, dir) => {
  // The workflow-written predicate names another run than the certificate (OIDC) does.
  const f = q9Fixture(dir, (f) => { f.roles.C1.slsa[0].verificationResult.statement.predicate.runDetails.metadata.invocationId = 'https://github.com/openkubes/ok-console/actions/runs/7/attempts/1' })
  q9Stop(m, f, 'STOP q9 C1 attestation-slsa-run')
})
add('q9-attestation-certificate', (m, dir) => {
  const digest = q9Fixture(fresh(dir, 'digest'), (f) => { f.roles.C1.spdx[0].verificationResult.signature.certificate.sourceRepositoryDigest = 'b'.repeat(40) })
  q9Stop(m, digest, 'STOP q9 C1 attestation-spdx-certificate')
  const run = q9Fixture(fresh(dir, 'run'), (f) => { f.roles.P1.slsa[0].verificationResult.signature.certificate.runInvocationURI = 'https://github.com/openkubes/openkubes/actions/runs/46027252323' })
  q9Stop(m, run, 'STOP q9 P1 attestation-slsa-certificate')
})
add('q9-release-json', (m, dir) => { const f = q9Fixture(dir); writeFileSync(f.config.releaseJson, 'null'); q9Stop(m, f, 'STOP q9 release release-json') })
add('q9-run-url', (m, dir) => {
  const other = q9Fixture(fresh(dir, 'frozen'), (f) => { f.frozenRunUrls.P1 = 'https://github.com/openkubes/openkubes/actions/runs/1' })
  q9Stop(m, other, 'STOP q9 P1 run-url')
  // Two SLSA attestations from different runs are not one frozen identity.
  const two = q9Fixture(fresh(dir, 'two'), (f) => { const a = structuredClone(f.roles.C1.slsa[0]), uri = 'https://github.com/openkubes/ok-console/actions/runs/7/attempts/1'; a.verificationResult.statement.predicate.runDetails.metadata.invocationId = uri; a.verificationResult.signature.certificate.runInvocationURI = uri; f.roles.C1.slsa.push(a) })
  q9Stop(m, two, 'STOP q9 C1 run-url')
})
add('q9-run-urls-required', (m, dir) => { const f = q9Fixture(dir, (f) => { f.frozenRunUrls = undefined }); q9Stop(m, f, 'STOP q9 release run-urls-unfrozen') })
add('q9-source-revision', (m, dir) => { const f = q9Fixture(dir, (f) => { f.head = 'c'.repeat(40) }); q9Stop(m, f, 'STOP q9 release source-revision') })

add('common-tree-regular', (m, dir) => {
  const p = packageFixture(m, dir)
  const target = join(p.final, 'rehearsal-packages', 'forward', 'C1_UPGRADE.json'), copy = target + '.real'
  renameSync(target, copy); symlinkSync(copy, target)
  rejects(() => m.assertCrossPackage(p.final), 'STOP pipeline non-regular C1_UPGRADE.json')
})
add('common-tree-root', (m, dir) => {
  // A symlink to the very same tree would otherwise compare equal.
  const p = packageFixture(m, dir); symlinkSync(p.expectations, join(dir, 'linked'))
  rejects(() => m.assertDeterministic(p.expectations, join(dir, 'linked')), 'STOP pipeline tree absent')
  rejects(() => m.assertDeterministic(p.expectations, join(dir, 'absent')), 'STOP pipeline tree absent')
})
add('common-symlink-ancestor', (m, dir) => {
  const real = fresh(dir, 'real'); symlinkSync(real, join(dir, 'link'))
  const f = pipelineFixture(m, fresh(dir, 'p'))
  rejects(() => m.prepareRun(f.config, join(dir, 'link', 'run'), f.steps, { nonce: f.nonce }), 'STOP pipeline symlink output')
  assert.deepEqual(f.calls, [])
})
add('binding-sums-absent', (m, dir) => { const p = packageFixture(m, dir); unlinkSync(join(p.expectations, 'expectations', 'SHA256SUMS')); rejects(() => m.verifyPackageBindings(p.expectations, p.final), 'STOP binding checksums absent') })
add('binding-sums-line', (m, dir) => {
  const p = packageFixture(m, dir), sums = join(p.expectations, 'expectations', 'SHA256SUMS')
  // A duplicate valid row (otherwise deduplicated by the map and passing), then a malformed row.
  const valid = readFileSync(sums, 'utf8')
  writeFileSync(sums, valid + valid.split('\n')[0] + '\n')
  rejects(() => m.verifyPackageBindings(p.expectations, p.final), 'STOP binding checksum line')
  writeFileSync(sums, valid + 'not a checksum line\n')
  rejects(() => m.verifyPackageBindings(p.expectations, p.final), 'STOP binding checksum line')
})
add('binding-sums-coverage', (m, dir) => { const p = packageFixture(m, dir); writeFileSync(join(p.expectations, 'expectations', 'extra.json'), '{}\n'); rejects(() => m.verifyPackageBindings(p.expectations, p.final), 'STOP binding checksum coverage') })
add('binding-sums-hash', (m, dir) => {
  const p = packageFixture(m, dir), file = join(p.expectations, 'expectations', 'package-bindings.json')
  const tampered = JSON.parse(readFileSync(file, 'utf8')); tampered.g1.C1_UPGRADE.sha256 = 'e'.repeat(64)
  writeFileSync(file, expectationBytes(tampered))
  rejects(() => m.verifyPackageBindings(p.expectations, p.final), 'STOP binding checksum package-bindings.json')
})
add('binding-file', (m, dir) => {
  const p = packageFixture(m, dir)
  rmSync(p.expectations, { recursive: true }); writeExpectations(p.expectations, { expectations: { 'other.json': {} } })
  rejects(() => m.verifyPackageBindings(p.expectations, p.final), 'STOP binding package-bindings absent')
})
add('binding-phases', (m, dir) => { const p = packageFixture(m, dir); p.reseal((b) => { delete b.ph }); rejects(() => m.verifyPackageBindings(p.expectations, p.final), 'STOP binding phases') })
add('binding-coverage', (m, dir) => { const p = packageFixture(m, dir); p.reseal((b) => { delete b.g1.C1_UPGRADE }); rejects(() => m.verifyPackageBindings(p.expectations, p.final), 'STOP binding g1 C1_UPGRADE unbound') })
add('binding-phase-entries', (m, dir) => { const p = packageFixture(m, dir); p.reseal((b) => { b.g1 = [] }); rejects(() => m.verifyPackageBindings(p.expectations, p.final), 'STOP binding g1 entries') })
add('binding-unplanned', (m, dir) => {
  // A bound artifact the plan does not schedule for the phase, with a correct hash of a real file.
  const p = packageFixture(m, dir)
  writeFileSync(join(p.final, 'rehearsal-packages', 'g0-post-h', 'EXTRA_ARTIFACT.json'), p.body('EXTRA_ARTIFACT'))
  p.reseal((b) => { b.g1.EXTRA_ARTIFACT = { package: 'g0-post-h', sha256: sha(p.body('EXTRA_ARTIFACT')) } })
  rejects(() => m.verifyPackageBindings(p.expectations, p.final), 'STOP binding g1 EXTRA_ARTIFACT unplanned')
})
add('binding-package', (m, dir) => {
  // Same bytes, wrong package: P0 evaluates g0-pre-h, not g0-post-h.
  const p = packageFixture(m, dir); p.reseal((b) => { b.p0.C1_UPGRADE.package = 'g0-post-h' })
  rejects(() => m.verifyPackageBindings(p.expectations, p.final), 'STOP binding p0 C1_UPGRADE package')
})
add('binding-entry', (m, dir) => { const p = packageFixture(m, dir); p.reseal((b) => { b.g1.C1_UPGRADE.sha256 = 'XYZ' }); rejects(() => m.verifyPackageBindings(p.expectations, p.final), 'STOP binding g1 C1_UPGRADE entry') })
add('binding-path', (m, dir) => {
  // A symlinked package directory with identical bytes: the leaf is a regular file, only the ancestor check refuses.
  const p = packageFixture(m, dir), target = join(p.final, 'rehearsal-packages', 'g0-pre-h'), copy = join(dir, 'same-bytes-package')
  renameSync(target, copy); symlinkSync(copy, target)
  rejects(() => m.verifyPackageBindings(p.expectations, p.final), 'STOP binding p0 C0_ROLLBACK path')
})
add('binding-hash', (m, dir) => {
  const p = packageFixture(m, dir)
  appendFileSync(join(p.final, 'rehearsal-packages', 'g0-post-h', 'C1_UPGRADE.json'), ' ')
  rejects(() => m.verifyPackageBindings(p.expectations, p.final), 'STOP binding g1 C1_UPGRADE')
})
add('binding-seed-failed-step', (m, dir) => {
  writeFileSync(join(dir, 'seed-record.json'), JSON.stringify({ failedStep: 'runtime inventory', imageIDs: [] }))
  rejects(() => m.requireSeedPass(dir), 'STOP seed failed runtime inventory')
})
add('binding-determinism-inventory', (m, dir) => {
  const p = packageFixture(m, dir), second = join(dir, 'expectations-2'); p.writeTree(second)
  writeFileSync(join(second, 'expectations', 'extra.json'), '{}\n')
  rejects(() => m.assertDeterministic(p.expectations, second), 'STOP pipeline determinism inventory')
})
add('binding-determinism-bytes', (m, dir) => {
  const p = packageFixture(m, dir), second = join(dir, 'expectations-2'); p.writeTree(second)
  appendFileSync(join(second, 'inputs', 'pre-h', 'deltas.json'), ' ')
  rejects(() => m.assertDeterministic(p.expectations, second), 'STOP pipeline determinism inputs/pre-h/deltas.json')
})
add('binding-bootstrap-inventory', (m, dir) => { const p = packageFixture(m, dir); unlinkSync(join(p.final, 'packages', 'forward', 'C1_UPGRADE.json')); rejects(() => m.assertFinalMatchesBootstrap(p.final, p.bootstrap), 'STOP pipeline bootstrap inventory packages/forward') })
add('binding-package-dirs', (m, dir) => {
  const p = packageFixture(m, dir)
  mkdirSync(join(p.final, 'packages', 'unplanned')) // empty: no file reveals it
  rejects(() => m.assertCrossPackage(p.final), 'STOP pipeline package directories packages')
})
add('binding-package-root', (m, dir) => {
  // A symlinked package root (lstat on the root itself; readdir would follow it).
  const p = packageFixture(m, dir), moved = join(dir, 'moved-packages')
  renameSync(join(p.final, 'packages'), moved); symlinkSync(moved, join(p.final, 'packages'))
  rejects(() => m.assertCrossPackage(p.final), 'STOP pipeline package root packages')
})
add('binding-cross-inventory', (m, dir) => { const p = packageFixture(m, dir); writeFileSync(join(p.final, 'rehearsal-packages', 'forward', 'EXTRA.json'), '{}'); rejects(() => m.assertCrossPackage(p.final), 'STOP pipeline cross-package inventory rehearsal-packages/forward') })
add('binding-bootstrap-bytes', (m, dir) => { const p = packageFixture(m, dir); appendFileSync(join(p.final, 'packages', 'rollback', 'C0_ROLLBACK.json'), ' '); rejects(() => m.assertFinalMatchesBootstrap(p.final, p.bootstrap), 'STOP pipeline bootstrap artifact packages/rollback/C0_ROLLBACK.json') })
add('binding-bootstrap-overlay', (m, dir) => { const p = packageFixture(m, dir); appendFileSync(join(p.final, 'overlay', 'kustomization.yaml'), '# drift\n'); rejects(() => m.assertFinalMatchesBootstrap(p.final, p.bootstrap), 'STOP pipeline bootstrap overlay') })
add('binding-cross-package', (m, dir) => { const p = packageFixture(m, dir); appendFileSync(join(p.final, 'rehearsal-packages', 'forward', 'C1_UPGRADE.json'), ' '); rejects(() => m.assertCrossPackage(p.final), 'STOP pipeline cross-package rehearsal-packages/forward/C1_UPGRADE.json') })
add('binding-inputs-deltas', (m, dir) => { const p = packageFixture(m, dir); writeFileSync(join(p.final, 'packages', 'rollback', 'deltas.json'), '{"other": 1}\n'); rejects(() => m.assertGeneratedInputs(p.expectations, p.final), 'STOP pipeline deltas rollback') })
add('binding-inputs-allowlist', (m, dir) => {
  const p = packageFixture(m, dir), file = join(p.final, 'packages', 'g0-pre-h', 'allowlist.json')
  writeFileSync(file, JSON.stringify(JSON.parse(readFileSync(file, 'utf8'))))
  rejects(() => m.assertGeneratedInputs(p.expectations, p.final), 'STOP pipeline allowlist g0-pre-h')
})
add('binding-output-new', (m, dir) => { const f = pipelineFixture(m, dir); mkdirSync(f.output); rejects(() => m.prepareRun(f.config, f.output, f.steps, { nonce: f.nonce }), 'STOP pipeline output exists'); assert.deepEqual(f.calls, []) })
add('binding-nonce', (m, dir) => { const f = pipelineFixture(m, dir); rejects(() => m.prepareRun(f.config, f.output, f.steps, { nonce: 'short' }), 'STOP pipeline nonce'); assert.deepEqual(f.calls, []) })

add('binding-overlay-render', (m, dir) => {
  for (const [index, overlayRender] of [false, null, [], {}, { sha256: 7 }, { sha256: 'bad' }, { sha256: sha('fixture render'), extra: true }].entries()) {
    const f = pipelineFixture(m, fresh(dir, String(index)), { overlayRender })
    rejects(() => m.prepareRun(f.config, f.output, f.steps, { nonce: f.nonce }), 'STOP binding overlay render digest')
  }
})

add('binding-package-record', (m, dir) => {
  const f = pipelineFixture(m, dir)
  const build = f.steps.buildPackages
  f.steps.buildPackages = (config, output) => {
    build(config, output)
    if (output.endsWith('/packages')) {
      unlinkSync(join(output, 'package-record.json'))
      writeSums(output)
    }
  }
  rejects(() => m.prepareRun(f.config, f.output, f.steps, { nonce: f.nonce }), 'STOP pipeline package record absent')
})

/** Guard-removal proof: each tagged line removed in a private copy; its case must fail by assertion. */
export async function mutations() {
  const rows = ['| Guard site | Case | Outcome |', '|---|---|---|']
  let failed = false
  const sites = guardedFiles.flatMap((file) => readFileSync(join(sourceDir, file), 'utf8').split('\n').flatMap((line, index) => {
    const match = /\/\/ guard: ([\w-]+)$/.exec(line); return match ? [{ file, index, id: match[1] }] : []
  }))
  assert.deepEqual(sites.map((s) => s.id).sort(), bindingCases.map((c) => c.id).sort(), 'guard/case inventory')
  for (const site of sites) {
    const dir = mkdtempSync(join(tmpdir(), 'ok170-binding-mutation-'))
    try {
      const copy = join(dir, 'rehearse-ok170'); cpSync(sourceDir, copy, { recursive: true })
      symlinkSync(resolve(sourceDir, '../recovery-image.mjs'), join(dir, 'recovery-image.mjs'))
      const lines = readFileSync(join(copy, site.file), 'utf8').split('\n'); lines[site.index] = ''
      writeFileSync(join(copy, site.file), lines.join('\n'))
      const m = { ...await import(pathToFileURL(join(copy, 'binding.mjs'))), ...await import(pathToFileURL(join(copy, 'q9.mjs'))) }
      const work = mkdtempSync(join(tmpdir(), 'ok170-binding-case-'))
      let outcome = 'SURVIVED'
      try { bindingCases.find((c) => c.id === site.id).run(m, work) } catch (error) {
        // KILLED: the wrong input passed or reached a different STOP. CRASH: it reached a non-STOP error (fail-closed,
        // but the guard's own diagnostic is what is proven); allowed only for the listed type guards.
        const actual = error.actual
        outcome = error.code !== 'ERR_ASSERTION' ? 'UNRELATED ' + error.message : typeof actual === 'string' && !actual.startsWith('STOP ') ? (crashGuards.includes(site.id) ? 'CRASH (type guard)' : 'CRASH') : 'KILLED'
      }
      finally { rmSync(work, { recursive: true, force: true }) }
      if (outcome !== 'KILLED' && outcome !== 'CRASH (type guard)') failed = true
      rows.push(`| ${site.file}:${site.index + 1} | ${site.id} | ${outcome} |`)
    } finally { rmSync(dir, { recursive: true, force: true }) }
  }
  console.log(rows.join('\n'))
  console.log(`${rows.filter((r) => r.endsWith('| KILLED |')).length} KILLED, ${rows.filter((r) => r.includes('CRASH (type guard)')).length} type-guard CRASH, ${rows.filter((r) => / (SURVIVED|UNRELATED|CRASH \|)/.test(r)).length} failing, of ${sites.length}`)
  if (failed) process.exitCode = 1
}
if (process.argv[1] === fileURLToPath(import.meta.url) && process.argv[2] === '--mutations') await mutations()
