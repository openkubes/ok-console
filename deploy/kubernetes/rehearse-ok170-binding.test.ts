// @vitest-environment node
import { it, expect } from 'vitest'
import { mkdtempSync, rmSync, readFileSync, statSync, existsSync, appendFileSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import * as binding from './rehearse-ok170/binding.mjs'
import * as q9 from './rehearse-ok170/q9.mjs'
import { bindingPlan } from './rehearse-ok170/expectations.mjs'
import { bindingCases, q9Fixture, packageFixture, pipelineFixture, rejects, sourceRevision } from './fixtures/ok170-rehearsal/binding-cases.mjs'

const api = { ...binding, ...q9 }
function withDir(run: (dir: string) => void) {
  const dir = mkdtempSync(join(tmpdir(), 'ok170-binding-test-'))
  try { run(dir) } finally { rmSync(dir, { recursive: true, force: true }) }
}
for (const row of bindingCases) it(row.id, () => withDir((dir) => row.run(api, dir)))

it('Q9 passes on the recorded C1/C1R/P1 publish evidence with exact tool invocations and an empty Docker config', () => withDir((dir) => {
  const f = q9Fixture(dir)
  const result = f.q9(api)
  expect(result.sourceRevision).toBe(sourceRevision)
  expect(Object.keys(result.roles)).toEqual(['C1', 'C1R', 'P1'])
  for (const role of ['C1', 'C1R', 'P1']) {
    const r = result.roles[role], e = f.roles[role]
    expect(r).toEqual({ image: e.image, platform: 'linux/amd64', child: e.platforms['linux/amd64'], releaseTag: e.provenance.releaseTag, revision: e.provenance.revision, runUrl: f.frozenRunUrls[role], signatures: 1, attestations: { slsa: 1, spdx: 1 } })
  }
  const c1 = f.roles.C1, repo = 'openkubes/ok-console', workflow = '.github/workflows/publish-dev-image.yaml', ref = 'refs/tags/' + c1.provenance.releaseTag
  expect(f.calls.map((c) => [c.executable, ...c.args]).slice(0, 6)).toEqual([
    ['git', '-C', dir, 'rev-parse', 'HEAD'],
    ['skopeo', 'inspect', '--raw', 'docker://' + c1.image],
    ['skopeo', 'inspect', 'docker://ghcr.io/openkubes/ok-console@' + c1.platforms['linux/amd64']],
    ['cosign', 'verify', '--certificate-identity', `https://github.com/${repo}/${workflow}@${ref}`, '--certificate-oidc-issuer', 'https://token.actions.githubusercontent.com', '--output', 'json', c1.image],
    ['gh', 'attestation', 'verify', 'oci://' + c1.image, '--repo', repo, '--signer-workflow', `${repo}/${workflow}`, '--source-ref', ref, '--source-digest', c1.provenance.revision, '--predicate-type', 'https://slsa.dev/provenance/v1', '--format', 'json'],
    ['gh', 'attestation', 'verify', 'oci://' + c1.image, '--repo', repo, '--signer-workflow', `${repo}/${workflow}`, '--source-ref', ref, '--source-digest', c1.provenance.revision, '--predicate-type', 'https://spdx.dev/Document/v2.3', '--format', 'json'],
  ])
  // The producer is checked against its own publisher.
  expect(f.calls.some((c) => c.executable === 'gh' && c.args.includes('openkubes/openkubes/.github/workflows/publish-console-observed-state-producer.yaml'))).toBe(true)
  // Signature tools read a private empty Docker config (stale GHCR credentials fail with 'token denied'); it is removed afterwards.
  const signing = f.calls.filter((c) => c.executable === 'cosign' || c.executable === 'gh')
  expect(signing).toHaveLength(9)
  for (const c of signing) { expect(c.dockerConfig).not.toBe('/stale-ghcr-credentials'); expect(c.dockerConfigBody).toBe('{}\n') }
  expect(existsSync(signing[0].dockerConfig!)).toBe(false)
  expect(f.calls.filter((c) => c.executable === 'skopeo').every((c) => c.dockerConfig === '/stale-ghcr-credentials')).toBe(true)
}))

it('the default Q9 runner closes stdin and is time-bounded', () => {
  const r = q9.defaultRun(process.execPath, ['-e', 'process.stdin.on("data",()=>{}).on("end",()=>process.stdout.write("eof"))'], process.env)
  expect(r.status).toBe(0); expect(r.stdout.toString()).toBe('eof')
  expect(q9.defaultRun.toString()).toContain('timeout: 180_000')
})

it('Q9 stops at the first failing role before any later role is queried', () => withDir((dir) => {
  const f = q9Fixture(dir, (f) => { f.roles.C1.cosign[0].optional.githubWorkflowRef = 'refs/tags/other' })
  rejects(() => f.q9(api), 'STOP q9 C1 cosign-claims')
  expect(f.calls.some((c) => c.args.join(' ').includes(f.roles.P1.image))).toBe(false)
}))

it('frozenRunUrls is optional in the run config and exact when present', async () => {
  const { validateConfig } = await import('./rehearse-ok170/config.mjs')
  const base = { kubeconfig: '/k', expectedServer: 'https://a', expectedKubeSystemUid: 'u', nodePrefix: 'n', forbiddenServers: ['https://b'], liveBaseline: { kubelet: 'v', containerd: 'c' }, referenceFieldsDir: 'r', releaseJson: 'r', identifiersJson: 'i', reviewedCheckout: 'c', oidc: { clientId: 'c', clientSecretFile: 's', caFile: 'a', testIdentitiesFile: 't', subjectMappingsFile: 'm' }, ingressAddress: '1', ingressCaFile: 'ca' }
  expect(() => validateConfig(structuredClone(base))).not.toThrow()
  const urls = { C1: 'https://github.com/openkubes/ok-console/actions/runs/1', C1R: 'https://github.com/openkubes/ok-console/actions/runs/2', P1: 'https://github.com/openkubes/openkubes/actions/runs/3' }
  expect(() => validateConfig({ ...structuredClone(base), frozenRunUrls: urls })).not.toThrow()
  expect(() => validateConfig({ ...structuredClone(base), frozenRunUrls: { ...urls, C0: urls.C1 } })).toThrow('STOP config keys')
  expect(() => validateConfig({ ...structuredClone(base), frozenRunUrls: { ...urls, P1: urls.P1 + '/attempts/1' } })).toThrow('STOP config frozenRunUrls')
})

it('verifies every bound artifact of the final packages and returns the bindings', () => withDir((dir) => {
  const p = packageFixture(api, dir)
  expect(binding.verifyPackageBindings(p.expectations, p.final)).toEqual(p.bindings)
  // Generated inputs, manifest and checksums may differ; expected-images.json may differ across packages.
  expect(() => binding.assertFinalMatchesBootstrap(p.final, p.bootstrap)).not.toThrow()
  expect(() => binding.assertCrossPackage(p.final)).not.toThrow()
  expect(() => binding.assertGeneratedInputs(p.expectations, p.final)).not.toThrow()
}))

it('binding plan: PH, PU, the P0 undo dry-run and every apply/admit/re-admit; RB only when the recovery renders', () => {
  const plan = (s: string) => Object.fromEntries(Object.entries(bindingPlan(s)).map(([phase, packages]) => [phase, Object.keys(packages).sort()]))
  const rendered = plan('rendered'), blocked = plan('blocked')
  expect(rendered.p0).toContain('HANDOVER_UNDO_ARTIFACT'); expect(bindingPlan('rendered').p0.HANDOVER_UNDO_ARTIFACT).toBe('g0-pre-h')
  expect(new Set(Object.values(bindingPlan('rendered').p0))).toEqual(new Set(['g0-pre-h']))
  expect(Object.keys(rendered).sort()).toEqual(['g1', 'g2r', 'g3-forward', 'g3-restore', 'g3-rollback', 'g3-withdraw', 'p0', 'p0b', 'ph', 'pu', 'rb', 're'])
  expect(Object.keys(blocked)).not.toContain('rb')
  expect(rendered.ph).toEqual(['HANDOVER_ARTIFACT']); expect(rendered.pu).toEqual(['HANDOVER_UNDO_ARTIFACT', 'WITHDRAW'])
  expect(rendered['g3-withdraw']).toContain('WITHDRAW')
  expect(rendered.p0).toContain('recovery/bootstrap-deployment'); expect(blocked.p0).not.toContain('recovery/bootstrap-deployment')
})

it('deltas compare by value: reformatting a package deltas.json passes', () => withDir((dir) => {
  const p = packageFixture(api, dir), file = join(p.final, 'packages', 'rollback', 'deltas.json')
  writeFileSync(file, JSON.stringify(JSON.parse(readFileSync(file, 'utf8'))))
  expect(() => binding.assertGeneratedInputs(p.expectations, p.final)).not.toThrow()
}))

it('prepareRun: check-target, Q9, seed, bootstrap build, oracle twice, final build, then binding; q9.json private', () => withDir((dir) => {
  const f = pipelineFixture(api, dir)
  const result = binding.prepareRun(f.config, f.output, f.steps, { nonce: f.nonce })
  expect(f.calls).toEqual(['checkTarget', 'q9', 'seed', 'build bootstrap-packages', 'expectations expectations-1', 'expectations expectations-2', 'build packages'])
  expect(result.nonce).toBe(f.nonce)
  const digest = (file: string) => createHash('sha256').update(readFileSync(join(result.packages, file))).digest('hex')
  expect(result.packageRecordSha256).toBe(digest('package-record.json'))
  expect(result.packageStageSha256).toBe(digest('SHA256SUMS'))
  expect(result.overlayRenderSha256).toBe(createHash('sha256').update('fixture render').digest('hex'))
  expect(Object.keys(result.bindings)).toContain('ph')
  expect(statSync(f.output).mode & 0o777).toBe(0o700)
  expect(statSync(join(f.output, 'q9.json')).mode & 0o777).toBe(0o600)
  expect(readFileSync(join(f.output, 'q9.json'), 'utf8')).not.toContain(f.nonce)
}))

it('prepareRun: a Q9 miss stops before the seed', () => withDir((dir) => {
  const f = pipelineFixture(api, dir, { q9: true })
  rejects(() => binding.prepareRun(f.config, f.output, f.steps, { nonce: f.nonce }), 'STOP q9 C1 cosign')
  expect(f.calls).toEqual(['checkTarget', 'q9'])
}))

it('prepareRun: the seed imageID STOP no longer passes; it stops before the package build', () => withDir((dir) => {
  const f = pipelineFixture(api, dir, { seedThrow: 'STOP seed imageID-form' })
  rejects(() => binding.prepareRun(f.config, f.output, f.steps, { nonce: f.nonce }), 'STOP seed imageID-form')
  expect(f.calls).toEqual(['checkTarget', 'q9', 'seed'])
}))

it('prepareRun: any other runtime-inventory failure recorded by the seed stops before the package build', () => withDir((dir) => {
  const f = pipelineFixture(api, dir, { seedRecord: { failedStep: 'runtime inventory', imageIDs: [] } })
  rejects(() => binding.prepareRun(f.config, f.output, f.steps, { nonce: f.nonce }), 'STOP seed failed runtime inventory')
  expect(f.calls).toEqual(['checkTarget', 'q9', 'seed'])
}))

it('prepareRun: non-deterministic oracle output stops before the final build', () => withDir((dir) => {
  const f = pipelineFixture(api, dir, { nondeterministic: true })
  rejects(() => binding.prepareRun(f.config, f.output, f.steps, { nonce: f.nonce }), 'STOP pipeline determinism inputs/pre-h/deltas.json')
  expect(f.calls.at(-1)).toBe('expectations expectations-2')
}))

it('prepareRun: a binding that does not match the final package stops at binding, exit-2 class', () => withDir((dir) => {
  const f = pipelineFixture(api, dir, { staleBinding: true })
  let error: (Error & { code?: string }) | undefined
  try { binding.prepareRun(f.config, f.output, f.steps, { nonce: f.nonce }) } catch (e) { error = e as Error }
  expect(error?.message).toBe('STOP binding g1 C1_UPGRADE')
  expect(error?.code).toBeUndefined()
  expect(f.calls.at(-1)).toBe('build packages')
}))
it('prepareRun: a final artifact that differs from the bootstrap build stops at the identity check before binding', () => withDir((dir) => {
  const f = pipelineFixture(api, dir)
  const build = f.steps.buildPackages
  f.steps.buildPackages = (c: unknown, out: string, inputs: string) => { build(c, out, inputs); if (out.endsWith('/packages')) for (const tree of ['packages', 'rehearsal-packages']) appendFileSync(join(out, tree, 'g0-post-h', 'C1_UPGRADE.json'), ' ') }
  let error: (Error & { code?: string }) | undefined
  try { binding.prepareRun(f.config, f.output, f.steps, { nonce: f.nonce }) } catch (e) { error = e as Error }
  // The final-vs-bootstrap identity check sees it first; binding would refuse it next.
  expect(error?.message).toBe('STOP pipeline bootstrap artifact packages/g0-post-h/C1_UPGRADE.json')
  expect(error?.code).toBeUndefined()
}))
