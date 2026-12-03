// M5b b3: procedure Q9 before the seed (A10). Every miss is `STOP q9 <role> <check>`, a pre-change refusal (exit 2).
// Procedure Q9: "Published signed index digests, approved linux/amd64 children, source SHAs and run URLs equal the
// frozen identity; no labels-only source claim."
import { spawnSync } from 'node:child_process'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readJson } from './config.mjs'
import { stop as refuse, isRecord as record, sha256 } from './common.mjs'

export const issuer = 'https://token.actions.githubusercontent.com'
export const q9Roles = ['C1', 'C1R', 'P1']
// The publishing workflow per image repository (ok-console publish-dev-image; openkubes producer publisher).
export const publishers = {
  'ghcr.io/openkubes/ok-console': { repo: 'openkubes/ok-console', workflow: '.github/workflows/publish-dev-image.yaml' },
  'ghcr.io/openkubes/observed-state-producer': { repo: 'openkubes/openkubes', workflow: '.github/workflows/publish-console-observed-state-producer.yaml' },
}
export const predicates = { slsa: 'https://slsa.dev/provenance/v1', spdx: 'https://spdx.dev/Document/v2.3' }
const stop = (role, check) => refuse('q9', `${role} ${check}`)

/** Bounded, stdin closed, raw bytes. Tool output never enters a diagnostic. */
export function defaultRun(executable, args, env) {
  return spawnSync(executable, args, { env, stdio: ['ignore', 'pipe', 'pipe'], timeout: 180_000, maxBuffer: 64 * 1024 * 1024 })
}
const bytes = (value) => Buffer.isBuffer(value) ? value : Buffer.from(typeof value === 'string' ? value : '')
function output(run, role, check, executable, args, env) {
  const result = run(executable, args, env)
  if (!result || result.error || result.signal || result.status !== 0) stop(role, check) // guard: q9-command
  return bytes(result.stdout)
}
function json(raw, role, check) {
  try { return JSON.parse(raw.toString('utf8')) } catch { return stop(role, check) }
}
const platformKey = (p) => `${p.os}/${p.architecture}${p.variant ? '/' + p.variant : ''}`
const attestationManifest = (m) => m.annotations?.['vnd.docker.reference.type'] === 'attestation-manifest' && m.platform?.os === 'unknown' && m.platform?.architecture === 'unknown'

/** One role: index bytes, platform children, amd64 child, signature identity, SLSA + SPDX attestations, run URL. */
export function verifyRole(role, entry, frozenRunUrl, { run, env, signingEnv }) {
  if (!record(entry) || typeof entry.image !== 'string' || !record(entry.platforms) || !record(entry.provenance)) stop(role, 'release-entry') // guard: q9-entry
  const [repository, index, ...rest] = entry.image.split('@')
  const publisher = publishers[repository]
  if (!publisher || rest.length || !/^sha256:[a-f0-9]{64}$/.test(index ?? '')) stop(role, 'publisher') // guard: q9-publisher
  const { releaseTag, revision } = entry.provenance
  const ref = `refs/tags/${releaseTag}`

  // `skopeo inspect --raw "docker://$C1"`: the bytes the registry serves hash to the release index digest.
  const raw = output(run, role, 'index-inspect', 'skopeo', ['inspect', '--raw', `docker://${entry.image}`], env)
  if ('sha256:' + sha256(raw) !== index) stop(role, 'index-digest') // guard: q9-index-digest
  const manifests = json(raw, role, 'index-json').manifests
  if (!Array.isArray(manifests)) stop(role, 'index-manifests') // guard: q9-index-manifests
  const children = new Map()
  for (const m of manifests.filter((m) => !attestationManifest(m))) {
    if (!record(m.platform) || children.has(platformKey(m.platform))) stop(role, 'index-platforms') // guard: q9-index-platforms
    children.set(platformKey(m.platform), m.digest)
  }
  const amd64 = entry.platforms['linux/amd64']
  if (typeof amd64 !== 'string') stop(role, 'platform linux/amd64') // guard: q9-amd64-recorded
  for (const [platform, digest] of Object.entries(entry.platforms)) {
    if (children.get(platform) !== digest) stop(role, `platform ${platform}`) // guard: q9-platform
  }

  // `skopeo inspect "docker://$C1_CHILD"`: the approved child is a linux/amd64 image manifest.
  const child = json(output(run, role, 'child-inspect', 'skopeo', ['inspect', `docker://${repository}@${amd64}`], env), role, 'child-json')
  if (child.Digest !== amd64 || child.Os !== 'linux' || child.Architecture !== 'amd64') stop(role, 'child') // guard: q9-child

  // cosign: keyless signature on the index, by the publishing workflow at the release tag.
  const identity = `https://github.com/${publisher.repo}/${publisher.workflow}@${ref}`
  const signatures = json(output(run, role, 'cosign', 'cosign', ['verify', '--certificate-identity', identity, '--certificate-oidc-issuer', issuer, '--output', 'json', entry.image], signingEnv), role, 'cosign-json')
  if (!Array.isArray(signatures) || !signatures.length) stop(role, 'cosign-empty') // guard: q9-cosign-empty
  for (const s of signatures) {
    const claims = [s?.critical?.image?.['docker-manifest-digest'] === index, s?.critical?.identity?.['docker-reference'] === repository,
      s?.optional?.githubWorkflowSha === revision, s?.optional?.githubWorkflowRef === ref, s?.optional?.githubWorkflowRepository === publisher.repo]
    if (claims.includes(false)) stop(role, 'cosign-claims') // guard: q9-cosign-claims
  }

  // gh attestation verify: SLSA v1 and SPDX 2.3, bound to the signer workflow, the tag and the source commit.
  const runUrls = new Set(), counts = {}
  for (const [name, predicateType] of Object.entries(predicates)) {
    const args = ['attestation', 'verify', `oci://${entry.image}`, '--repo', publisher.repo, '--signer-workflow', `${publisher.repo}/${publisher.workflow}`,
      '--source-ref', ref, '--source-digest', revision, '--predicate-type', predicateType, '--format', 'json']
    const results = json(output(run, role, `attestation-${name}`, 'gh', args, signingEnv), role, `attestation-${name}-json`)
    if (!Array.isArray(results) || !results.length) stop(role, `attestation-${name}-empty`) // guard: q9-attestation-empty
    for (const r of results) {
      // The Fulcio certificate's claims come from the run's OIDC token, not from the workflow-written predicate.
      const certificate = r?.verificationResult?.signature?.certificate
      const signingRun = typeof certificate?.runInvocationURI === 'string' && /^(https:\/\/github\.com\/[^/]+\/[^/]+\/actions\/runs\/[1-9][0-9]*)\/attempts\/[1-9][0-9]*$/.exec(certificate.runInvocationURI)
      if (!signingRun || certificate.sourceRepositoryDigest !== revision || certificate.sourceRepositoryRef !== ref) stop(role, `attestation-${name}-certificate`) // guard: q9-attestation-certificate
      runUrls.add(signingRun[1])
      const statement = r?.verificationResult?.statement
      if (statement?.predicateType !== predicateType || !Array.isArray(statement.subject) || !statement.subject.some((s) => 'sha256:' + s?.digest?.sha256 === index)) stop(role, `attestation-${name}-subject`) // guard: q9-attestation-subject
      if (name !== 'slsa') continue
      const workflow = statement.predicate?.buildDefinition?.externalParameters?.workflow
      if (workflow?.ref !== ref || workflow?.repository !== `https://github.com/${publisher.repo}` || workflow?.path !== publisher.workflow) stop(role, 'attestation-slsa-workflow') // guard: q9-attestation-workflow
      const invocation = statement.predicate?.runDetails?.metadata?.invocationId
      const match = typeof invocation === 'string' && /^(https:\/\/github\.com\/[^/]+\/[^/]+\/actions\/runs\/[1-9][0-9]*)\/attempts\/[1-9][0-9]*$/.exec(invocation)
      if (!match || invocation !== certificate.runInvocationURI) stop(role, 'attestation-slsa-run') // guard: q9-attestation-run
    }
    counts[name] = results.length
  }
  if (runUrls.size !== 1 || [...runUrls][0] !== frozenRunUrl) stop(role, 'run-url') // guard: q9-run-url
  return { image: entry.image, platform: 'linux/amd64', child: amd64, releaseTag, revision, runUrl: frozenRunUrl, signatures: signatures.length, attestations: counts }
}

/** Value-free record of the checks; the caller writes it. */
export function q9(config, { run = defaultRun, inherited = process.env } = {}) {
  const release = readJson(config.releaseJson)
  if (!record(release)) stop('release', 'release-json') // guard: q9-release-json
  if (!config.frozenRunUrls) stop('release', 'run-urls-unfrozen') // guard: q9-run-urls-required
  const head = output(run, 'release', 'source-revision', 'git', ['-C', config.reviewedCheckout, 'rev-parse', 'HEAD'], inherited).toString('utf8').trim()
  if (head !== release.sourceRevision) stop('release', 'source-revision') // guard: q9-source-revision
  // A stale GHCR credential makes gh fail with "token denied" (2026-11-28): sign checks read anonymously.
  const dockerConfig = mkdtempSync(join(tmpdir(), 'ok170-q9-docker-'))
  try {
    writeFileSync(join(dockerConfig, 'config.json'), '{}\n', { mode: 0o600, flag: 'wx' })
    const signingEnv = { ...inherited, DOCKER_CONFIG: dockerConfig }
    const roles = {}
    for (const role of q9Roles) roles[role] = verifyRole(role, release[role], config.frozenRunUrls[role], { run, env: inherited, signingEnv })
    return { sourceRevision: head, roles }
  } finally { rmSync(dockerConfig, { recursive: true, force: true }) }
}
