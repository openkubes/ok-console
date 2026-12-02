// Shared recovery image schema and strict JSON/YAML parser, extracted from the #171 renderer.
// Offline checks prove the record is well-formed, distinct from the recorded break-glass image and that the unreleased sentinel blocks rendering. They do not prove which build an image is. Bootstrap build identity (auth-mode=bootstrap label, GitHub build attestation from publish-dev-image, exact platform map) is established only by `verify-recovery-image.sh registry` against the staged release tree, and its output is attached to the reviewed release PR.
import { readFile } from 'node:fs/promises'
import { spawnSync } from 'node:child_process'
import { resolve } from 'node:path'

export const CONSOLE_IMAGE = 'ghcr.io/openkubes/ok-console'
export const UNRELEASED_DIGEST = `sha256:${'0'.repeat(64)}`
export const expectedDigestsPath = 'deploy/kubernetes/overlays/expected-digests.json'
export const overlays = { bootstrap: 'ok-shared-bootstrap-recovery', postRecovery: 'ok-shared-breakglass' }
const digestPattern = /^sha256:[a-f0-9]{64}$/
// python3 + PyYAML (also required by the read-only verifier) parse YAML and reject duplicate JSON keys,
// which JSON.parse would silently collapse to the last value.
const parser = `
import json, sys, yaml
mode, text = sys.argv[1], sys.stdin.read()
def strict(pairs):
    keys = [k for k, _ in pairs]
    if len(keys) != len(set(keys)):
        raise ValueError("duplicate key")
    return dict(pairs)
try:
    value = json.loads(text, object_pairs_hook=strict) if mode == "json" else [d for d in yaml.safe_load_all(text) if d is not None]
except Exception:
    sys.exit(3)
json.dump(value, sys.stdout)
`
export const parse = (mode, text, failure) => {
  const result = spawnSync('python3', ['-c', parser, mode], { input: text, encoding: 'utf8' })
  if (result.error || result.status === 1) throw new Error('python3 with PyYAML is required.')
  if (result.status !== 0) throw new Error(failure)
  return JSON.parse(result.stdout)
}
export const isRecord = (value) => typeof value === 'object' && value !== null && !Array.isArray(value)
export const sameKeys = (value, keys) => isRecord(value) && JSON.stringify(Object.keys(value).sort()) === JSON.stringify([...keys].sort())

export const recoveryState = (entry) => entry.image.split('@')[1] === UNRELEASED_DIGEST ? 'unreleased' : 'released'

export function validateImageEntry(entry, name, repository, allowSentinel = false) {
  const [imageRepository, indexDigest, extra] = typeof entry.image === 'string' ? entry.image.split('@') : []
  if (imageRepository !== repository || !digestPattern.test(indexDigest ?? '') || extra !== undefined) {
    throw new Error(`${name}: image must be ${repository}@sha256:<64 hex>.`) // guard: image
  }
  const sentinel = allowSentinel && indexDigest === UNRELEASED_DIGEST
  if (!allowSentinel && indexDigest === UNRELEASED_DIGEST) throw new Error(`${name}: ${name === overlays.postRecovery ? 'breakglass' : 'image'} index must not be the zero sentinel.`) // guard: zero-index
  if (!isRecord(entry.platforms)) throw new Error(`${name}: platforms must map platform names to child digests (object required).`) // guard: platforms-type
  const platforms = Object.entries(entry.platforms)
  if (sentinel && platforms.length !== 0) throw new Error(`${name}: sentinel platforms must be {}.`) // guard: platforms-sentinel
  if (!sentinel) {
    if (!platforms.some(([platform]) => platform === 'linux/amd64')) throw new Error(`${name}: platforms must map linux/amd64 (required).`) // guard: platforms-required
    if (platforms.some(([platform]) => !/^linux\/(?:amd64|arm64)$/.test(platform))) throw new Error(`${name}: platforms must map only linux/amd64 or linux/arm64.`) // guard: platforms-name
    if (platforms.some(([, child]) => typeof child !== 'string' || !digestPattern.test(child))) throw new Error(`${name}: platforms must map to valid sha256 child digests.`) // guard: platforms-digest
    if (platforms.some(([, child]) => child === UNRELEASED_DIGEST)) throw new Error(`${name}: platform child must not be the zero sentinel.`) // guard: zero-child
    if (platforms.some(([, child]) => child === indexDigest)) throw new Error(`${name}: platforms must map to children different from the index.`) // guard: platforms-index
    if (new Set(platforms.map(([, child]) => child)).size !== platforms.length) throw new Error(`${name}: platforms must map to distinct child digests.`) // guard: platforms-distinct
  }
  return sentinel
}

// The live rollback pair reuses its recorded references. New releases deploy
// the amd64 child while their index remains the signed release identity.
export const liveImageRole = (role) => role === 'C0' || role === 'P0'
export const deploymentImage = ({ image, platforms }, role) =>
  liveImageRole(role) ? image : `${image.split('@')[0]}@${platforms['linux/amd64']}`

export function runtimeImage(container, entry, role) {
  const image = deploymentImage(entry, role)
  const imageIDs = Object.values(entry.platforms)
  if (liveImageRole(role)) imageIDs.push(image.split('@')[1])
  return { container, image, imageIDs }
}

export const imageDigests = (entry) => [entry.image.split('@')[1], ...Object.values(entry.platforms)]
export const commitRevision = (value) => typeof value === 'string' && /^[a-f0-9]{40}$/.test(value)
export const bootstrapReleaseTag = (value) => typeof value === 'string' && /^dev-v[0-9][0-9A-Za-z.-]{0,63}$/.test(value)

// Split literals so the source itself is covered by the deploy/ scan.
const rejectedDigests = [
  ['5ddb683f54a41922dbe16a8817c59c4e05', '7e860c474895a18ae8c346f98cf903'],
  ['13ce8b6413f633196e085d6d96e6c822', 'd8c474e52a10d15961d1c83f2562f327'],
  ['9deb19eceb7b7f68955785194ac80c5c', '15cfbcdbdde4a21f738c67c0c91b86d5'],
  ['5c967e2b1e744cff9f6d5fdc290569d02', 'f5624cacee80527a748df020d5f035c'],
  ['b704e612d261c8b5bc241bfe9f389326', 'e640c2380e8a1643e3c7168fc92c7a7a'],
  ['0401ded404bab89a27c4c26dc4764017', '5f08da1489649d2ac0e83adb04c74f53'],
  ['9049ce6a2a620471d2acdd2b7ddf7d6a', '599891cd1ec701ffd8d76d0b104f1e54'],
  ['3700f53fa39f826d42948ed7a7420b5a', '7b9249676c11d2578fb3d1fced9785cf'],
  ['2390f2b9c0d1d61caa8dcafce74caa4a', 'c0e6aadbb2286ce510cd7944d2dd2012'],
  ['7fc4c605450a7841e52ea2ffbb1aebf4', 'dd6473740af64aa0d864abda9cf96a2a'],
  ['e462147fb0d476b451bf21bcfa87ef8d', 'c4d476600cea869f03cd75f06130674e'],
  ['8ec367fb6f51cf100864ce4da850499f', '5fade09535bd353b8f84547bdabd97d4'],
].map((parts) => parts.join(''))
const rejectedTags = [
  ['dev-breakglass-v0.1.0-', 'rc.30'],
  ['dev-breakglass-v0.1.0-', 'rc.31'],
  ['dev-v0.1.0-', 'rc.20'],
  ['sha-4dd41e7d2c8ab844655e', '63a748f7f2290c4355b9'],
  ['console-observer-dev-v0.1.0-', 'rc.21'],
  ['sha-93c99385426ea3a2f52e', '77aeda83b85301288d6c'],
  ['sha-96027be2d8eefd9a20d', '13a96d021fde351ea43e9'],
].map((parts) => parts.join(''))

const rejectedTagPatterns = rejectedTags.map((identifier) => [
  identifier, new RegExp(`(?:^|[^0-9A-Za-z_.-])${identifier.replaceAll('.', '\\.')}(?![0-9A-Za-z_.-])`, 'i'),
])
export function findRejectedImage(text) {
  const normalized = text.toLowerCase()
  return rejectedDigests.find((digest) => normalized.includes(digest))
    ?? rejectedTagPatterns.find(([, pattern]) => pattern.test(text))?.[0]
}

function rejectRecoveryImage(value, field) {
  const rejected = findRejectedImage(value)
  if (rejected) throw new Error(`${field} contains rejected image identifier ${rejected}.`) // guard: recovery-rejected-image
}

export const validateExpectedDigests = (parsed) => {
  const names = Object.values(overlays)
  if (!sameKeys(parsed, names)) throw new Error(`${expectedDigestsPath} must name exactly ${names.join(' and ')}.`) // guard: entries
  for (const name of names) {
    const entry = parsed[name]
    const bootstrap = name === overlays.bootstrap
    const keys = bootstrap || (isRecord(entry) && Object.hasOwn(entry, 'provenance'))
      ? ['image', 'platforms', 'provenance'] : ['image', 'platforms']
    if (!sameKeys(entry, keys)) throw new Error(`${name}: entry must have exactly ${keys.join(' and ')}.`) // guard: entry-keys
    const sentinel = validateImageEntry(entry, name, CONSOLE_IMAGE, bootstrap)
    if (keys.includes('provenance')) {
      const provenance = entry.provenance
      const authMode = bootstrap ? 'bootstrap' : 'breakglass'
      if (!sameKeys(provenance, ['authMode', 'dataMode', 'releaseTag', 'revision'])) throw new Error(`${name}: provenance keys must be exactly authMode, dataMode, releaseTag, revision.`) // guard: provenance-keys
      if (sentinel) {
        if (Object.values(provenance).some((value) => value !== null)) throw new Error('Unreleased bootstrap provenance values must all be null.') // guard: sentinel-provenance
      } else {
        if (provenance.authMode !== authMode) throw new Error(`Released ${authMode} authMode must be ${authMode}.`) // guard: auth-mode
        if (provenance.dataMode !== 'bff') throw new Error(`Released ${authMode} dataMode must be bff.`) // guard: data-mode
        if (!commitRevision(provenance.revision)) throw new Error('revision must be a full 40-character commit SHA.') // guard: revision
        if (bootstrap && !bootstrapReleaseTag(provenance.releaseTag)) throw new Error('releaseTag must be a dev-v* tag.') // guard: release-tag
        if (!bootstrap && !(typeof provenance.releaseTag === 'string' && /^dev-breakglass-v[0-9][0-9A-Za-z.-]{0,63}$/.test(provenance.releaseTag))) throw new Error('releaseTag must be a dev-breakglass-v* tag.') // guard: breakglass-release-tag
      }
    }
  }
  const breakglass = new Set(imageDigests(parsed[overlays.postRecovery]))
  if (imageDigests(parsed[overlays.bootstrap]).some((digest) => breakglass.has(digest))) throw new Error('Bootstrap and break-glass index/child digests must not overlap.') // guard: overlap
  return parsed
}

export const loadExpectedDigests = async (root = '.') => {
  let text
  try { text = await readFile(resolve(root, expectedDigestsPath), 'utf8') }
  catch { throw new Error(`${expectedDigestsPath} is missing.`) }
  const expected = validateExpectedDigests(parse('json', text, `${expectedDigestsPath} is not valid JSON or repeats a key.`))
  return expected
}

export const requireReleasedRecovery = (expected) => {
  if (recoveryState(expected[overlays.bootstrap]) === 'unreleased') throw new Error('No bootstrap-built recovery image has been released. Complete the separately authorized bootstrap recovery image release step in docs/evidence/ok-170/maintenance-procedure.md before rendering.') // guard: sentinel-gate
  for (const [name, entry] of Object.entries(expected)) {
    for (const digest of imageDigests(entry)) rejectRecoveryImage(digest, name)
    if (entry.provenance) {
      rejectRecoveryImage(entry.provenance.releaseTag, `${name}.provenance.releaseTag`)
      rejectRecoveryImage(`sha-${entry.provenance.revision}`, `${name}.provenance.revision`)
    }
  }
}

export const validateOverlayPin = async (name, expected, root = '.') => {
  const overlay = `deploy/kubernetes/overlays/${name}`
  const [kustomization] = parse('yaml', await readFile(resolve(root, overlay, 'kustomization.yaml'), 'utf8'), `${overlay}/kustomization.yaml is not valid YAML.`)
  const pins = (Array.isArray(kustomization?.images) ? kustomization.images : []).filter((entry) => entry?.name === CONSOLE_IMAGE)
  rejectRecoveryImage(JSON.stringify(pins), `${overlay}/kustomization.yaml`)
  if (pins.length !== 1 || (pins[0].newName ?? CONSOLE_IMAGE) !== CONSOLE_IMAGE || pins[0].newTag !== undefined
    || (pins[0].digest ?? null) !== expected[name].platforms['linux/amd64']) {
    throw new Error(`${overlay}/kustomization.yaml does not pin the linux/amd64 child in ${expectedDigestsPath}.`) // guard: overlay-pin
  }
}
