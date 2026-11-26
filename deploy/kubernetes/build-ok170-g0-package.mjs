#!/usr/bin/env node

import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isDeepStrictEqual, parseArgs } from 'node:util'
import {
  CONSOLE_IMAGE, bootstrapReleaseTag, commitRevision, findRejectedImage, imageDigests,
  isRecord, loadExpectedDigests, overlays, parse, recoveryState, sameKeys, validateImageEntry,
} from './recovery-image.mjs'
import { renderRecovery } from './render-ok-shared-recovery.mjs'

const root = fileURLToPath(new URL('../../', import.meta.url))
const namespace = 'openkubes-console'
const producer = 'observed-state-producer'
const producerImage = `ghcr.io/openkubes/${producer}`
const repositories = { C1: CONSOLE_IMAGE, C1R: CONSOLE_IMAGE, P1: producerImage, C0: CONSOLE_IMAGE, P0: producerImage }
const admissionKinds = new Set(['Deployment', 'Service', 'ConfigMap', 'Ingress'])
const rolloutControl = 'openkubes.io/ok170-rollout-control'
const sha256 = (data) => createHash('sha256').update(data).digest('hex')
const json = (data) => `${JSON.stringify(data, null, 2)}\n`
const sortedJson = (value) => Array.isArray(value) ? value.map(sortedJson) : isRecord(value)
  ? Object.fromEntries(Object.keys(value).sort().map((key) => [key, sortedJson(value[key])])) : value

async function readJson(path, field) {
  return parse('json', await readFile(path, 'utf8'), `${field} must be valid JSON without duplicate keys.`)
}

function exactKeys(value, keys, field) {
  if (sameKeys(value, keys)) return
  const actual = isRecord(value) ? Object.keys(value) : []
  const missing = keys.filter((key) => !actual.includes(key))
  const extra = actual.filter((key) => !keys.includes(key))
  throw new Error(`${field} must be an object with exactly ${keys.join(', ')} (missing: ${missing.join(', ') || 'none'}; extra: ${extra.join(', ') || 'none'}).`)
}

function rejectImage(value, field) {
  const rejected = typeof value === 'string' && findRejectedImage(value)
  if (rejected) throw new Error(`${field} contains rejected image identifier ${rejected}.`)
}

function validateRelease(release) {
  exactKeys(release, ['sourceRevision', ...Object.keys(repositories)], 'release.json')
  if (!commitRevision(release.sourceRevision)) throw new Error('sourceRevision must be a full 40-character commit SHA.')
  for (const [role, repository] of Object.entries(repositories)) {
    const entry = release[role]
    exactKeys(entry, ['image', 'platforms', 'provenance'], role)
    exactKeys(entry.provenance, ['releaseTag', 'revision'], `${role}.provenance`)
    rejectImage(entry.image, `${role}.image`)
    rejectImage(entry.provenance.releaseTag, `${role}.provenance.releaseTag`)
    validateImageEntry(entry, role, repository)
    for (const [platform, digest] of Object.entries(entry.platforms)) rejectImage(digest, `${role}.platforms.${platform}`)
    const { releaseTag, revision } = entry.provenance
    if (!commitRevision(revision)) throw new Error(`${role}.provenance.revision must be a full 40-character commit SHA.`)
    if (typeof releaseTag !== 'string' || !/^[\w][\w.-]{0,127}$/.test(releaseTag)) {
      throw new Error(`${role}.provenance.releaseTag must be a valid image tag.`)
    }
    if (role === 'C1R' && !bootstrapReleaseTag(releaseTag)) throw new Error('C1R.provenance.releaseTag must be a dev-v* tag.')
  }
  if (release.C1R.provenance.revision !== release.C1.provenance.revision) {
    throw new Error('C1R.provenance.revision must equal C1.provenance.revision.')
  }
  const c1Digests = new Set(imageDigests(release.C1))
  if (imageDigests(release.C1R).some((digest) => c1Digests.has(digest))) {
    throw new Error('C1R.image and C1R.platforms must not overlap C1 index or child digests.')
  }
  return sortedJson(release)
}

function render(overlay) {
  const yaml = execFileSync('kubectl', ['kustomize', `deploy/kubernetes/overlays/${overlay}`], { cwd: root, encoding: 'utf8' })
  rejectImage(yaml, overlay)
  return parse('yaml', yaml, `${overlay} render must be valid YAML.`)
}

function objectFrom(objects, kind, name) {
  const matches = objects.filter((object) => object?.kind === kind && object.metadata?.name === name
    && object.metadata.namespace === namespace)
  if (matches.length !== 1) throw new Error(`Render must contain exactly one ${kind}/${name} in ${namespace}.`)
  return matches[0]
}

function deploymentWithImage(deployment, container, entry, identifiers = {}) {
  const artifact = structuredClone(deployment)
  const matches = artifact.spec.template.spec.containers.filter((app) => app.name === container)
  if (matches.length !== 1) throw new Error(`Deployment/${deployment.metadata.name} must contain exactly one ${container} container.`)
  const [app] = matches
  app.image = entry.image
  for (const [name, value] of Object.entries(identifiers)) {
    const entries = app.env.filter((env) => env.name === name)
    if (entries.length !== 1 || typeof entries[0].value !== 'string') throw new Error(`Deployment/${deployment.metadata.name}: expected one literal ${name}.`)
    entries[0].value = value
  }
  return artifact
}

function identifiersFor(row, key) {
  return {
    OK_CONSOLE_SESSION_EPOCH: `ok-shared-ok170-${row}-${key}`,
    OK_CONSOLE_AUTHORIZATION_REVISION: `ok-shared-ok170-auth-${row}-${key}`,
  }
}

function runtimeImage(container, { image, platforms }) {
  return { container, image, imageIDs: Object.values(platforms) }
}

async function addVerifierInputs(files, flags, live) {
  const admitted = new Set(live.filter(({ kind }) => admissionKinds.has(kind))
    .map(({ kind, metadata }) => `${kind}/${metadata.name}`))
  for (const flag of ['deltas', 'allowlist']) {
    if (flags[flag] === undefined) continue
    const name = `${flag}.json`
    const input = await readJson(flags[flag], name)
    if (!isRecord(input)) throw new Error(`${name} must be an object.`)
    for (const id of Object.keys(input)) {
      if (!admitted.has(id)) throw new Error(`${name} names an object the overlay does not admit: ${id}.`)
    }
    if (flag === 'allowlist' && Object.keys(input).length !== admitted.size) {
      throw new Error('allowlist.json must name exactly the admitted objects.')
    }
    files.set(name, json(sortedJson(input)))
  }
}

async function addRecovery(files, release, key) {
  const expected = await loadExpectedDigests(root)
  if (recoveryState(expected[overlays.bootstrap]) === 'unreleased') {
    return { status: 'blocked', reason: 'The reviewed bootstrap recovery image is still the unreleased sentinel.' }
  }
  for (const [role, name] of [['C1R', overlays.bootstrap], ['C1', overlays.postRecovery]]) {
    const { image, platforms, provenance } = expected[name]
    if (image !== release[role].image || !isDeepStrictEqual(platforms, release[role].platforms)) {
      throw new Error(`${role}.image and platforms must match the reviewed ${name} recovery record.`)
    }
    if (provenance && (provenance.releaseTag !== release[role].provenance.releaseTag
      || provenance.revision !== release[role].provenance.revision)) {
      throw new Error(`${role}.provenance must match the reviewed ${name} recovery record.`)
    }
  }
  const values = {
    bootstrapEpoch: `ok-shared-bootstrap-${key}`,
    bootstrapAuthorizationRevision: `ok-shared-bootstrap-auth-${key}`,
    postRecoveryEpoch: `ok-shared-post-recovery-${key}`,
    postRecoveryAuthorizationRevision: `ok-shared-breakglass-${key}`,
  }
  const { bootstrapManifest, postRecoveryManifest, imageDigests } = await renderRecovery(expected, values, root)
  for (const [name, raw] of [['bootstrap', bootstrapManifest], ['post-recovery', postRecoveryManifest]]) {
    files.set(`recovery/${name}.yaml`, raw)
    files.set(`recovery/${name}-deployment.json`, json(objectFrom(parse('yaml', raw, `Invalid ${name} render.`), 'Deployment', 'ok-console')))
  }
  files.set('recovery/recovery-evidence.json', json({ imageDigests, ...values, singleUse: true }))
  return { status: 'rendered' }
}

async function build(flags) {
  const release = validateRelease(await readJson(flags.release, 'release.json'))
  const key = sha256(json(release)).slice(0, 24)
  const live = render('ok-shared-live')
  const breakglass = render(overlays.postRecovery)
  const console = objectFrom(live, 'Deployment', 'ok-console')
  const producerDeployment = objectFrom(live, 'Deployment', producer)
  const service = objectFrom(live, 'Service', producer)
  const c1 = deploymentWithImage(console, 'console', release.C1)
  const p1 = deploymentWithImage(producerDeployment, 'producer', release.P1)
  const control = structuredClone(c1)
  const template = control.spec.template.metadata
  template.annotations = { ...template.annotations, [rolloutControl]: key }
  const artifacts = {
    P1_MANIFEST: p1,
    P0_MANIFEST: deploymentWithImage(producerDeployment, 'producer', release.P0),
    C1_UPGRADE: c1,
    C1_UPGRADE_CONFIGMAP: objectFrom(live, 'ConfigMap', `${producer}-cluster-observations`),
    HANDOVER_ARTIFACT: { apiVersion: 'v1', kind: 'Service', metadata: { name: producer, namespace } },
    HANDOVER_UNDO_ARTIFACT: objectFrom(breakglass, 'Service', producer),
    WITHDRAW: { ...service, spec: { ...service.spec, selector: { 'openkubes.io/ok170-fault': 'unavailable' } } },
    WITHDRAW_RESTORE: service,
    C0_ROLLBACK: deploymentWithImage(console, 'console', release.C0, identifiersFor('rollback', key)),
    C1_FORWARD: deploymentWithImage(console, 'console', release.C1, identifiersFor('forward', key)),
    EMERGENCY_P_MANIFEST: p1,
    EMERGENCY_C_MANIFEST: deploymentWithImage(console, 'console', release.C1, identifiersFor('emergency', key)),
    SAME_EPOCH_CONTROL: control,
    SAME_EPOCH_RESTORE: c1,
  }
  const files = new Map(Object.entries(artifacts).map(([name, artifact]) => [`${name}.json`, json(artifact)]))
  files.set('expected-images.json', json({
    'Deployment/ok-console': runtimeImage('console', release.C0),
    [`Deployment/${producer}`]: runtimeImage('producer', release.P0),
  }))
  await addVerifierInputs(files, flags, live)
  const recovery = await addRecovery(files, release, key)
  files.set('manifest.json', json({
    sourceRevision: release.sourceRevision,
    GATE_SHA256: sha256(await readFile(new URL('./ok170-gates.mjs', import.meta.url))),
    release,
    recovery,
  }))

  const paths = [...files.keys()].sort()
  for (const path of paths) rejectImage(files.get(path), path)
  files.set('SHA256SUMS', paths.map((path) => `${sha256(files.get(path))}  ./${path}\n`).join(''))

  await mkdir(flags.out, { mode: 0o700 })
  if (recovery.status === 'rendered') await mkdir(join(flags.out, 'recovery'), { mode: 0o700 })
  for (const [path, contents] of files) await writeFile(join(flags.out, path), contents, { mode: 0o600, flag: 'wx' })
}

try {
  const { values } = parseArgs({ options: {
    release: { type: 'string' }, out: { type: 'string' }, deltas: { type: 'string' }, allowlist: { type: 'string' },
  } })
  if (!values.release || !values.out) {
    throw new Error('Usage: node deploy/kubernetes/build-ok170-g0-package.mjs --release <release.json> --out <new-directory> [--deltas <deltas.json>] [--allowlist <allowlist.json>]')
  }
  await build(values)
} catch (error) {
  console.error(error.message)
  process.exitCode = 1
}
