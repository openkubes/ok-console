#!/usr/bin/env node

import { execFileSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isDeepStrictEqual, parseArgs } from 'node:util'
import {
  CONSOLE_IMAGE, bootstrapReleaseTag, commitRevision, deploymentImage, findRejectedImage, imageDigests, runtimeImage,
  isRecord, loadExpectedDigests, overlays, parse, recoveryState, sameKeys, validateImageEntry, validateOverlayPin,
} from './recovery-image.mjs'
import { renderRecovery } from './recovery-render.mjs'

const root = fileURLToPath(new URL('../../', import.meta.url))
const namespace = 'openkubes-console'
const producer = 'observed-state-producer'
const producerService = `Service/${producer}`
const ownershipManagers = {
  'pre-h': ['ok-172-live', 'ok-173-breakglass'],
  'post-h': ['ok-172-live'],
}
const selectedManagers = { 'release-selected': 'ok-172-live', 'undo-selected': 'ok-173-breakglass' }
const handoverAllowlists = { 'pre-h-allowlist': 'pre-h', 'post-h-allowlist': 'post-h' }
const handoverInputs = [...Object.keys(selectedManagers), ...Object.keys(handoverAllowlists)]
const verifierInputs = ['deltas', 'allowlist', ...handoverInputs]
const producerImage = `ghcr.io/openkubes/${producer}`
const repositories = { C1: CONSOLE_IMAGE, C1R: CONSOLE_IMAGE, P1: producerImage, C0: CONSOLE_IMAGE, P0: producerImage }
const admissionKinds = new Set(['Deployment', 'Service', 'ConfigMap', 'Ingress'])
const rolloutControl = 'openkubes.io/ok170-rollout-control'
const epoch = 'OK_CONSOLE_SESSION_EPOCH'
const authorizationRevision = 'OK_CONSOLE_AUTHORIZATION_REVISION'
const rows = ['transition', 'rollback', 'forward', 'emergency', 'retry']
const liveOverlay = 'ok-shared-live'
const recoveryPrefixes = {
  bootstrapEpoch: 'ok-shared-bootstrap',
  bootstrapAuthorizationRevision: 'ok-shared-bootstrap-auth',
  postRecoveryEpoch: 'ok-shared-post-recovery',
  postRecoveryAuthorizationRevision: 'ok-shared-breakglass',
}
const identifierPrefixes = {
  ...Object.fromEntries(rows.flatMap((row) => [
    [`${row}Epoch`, `ok-shared-ok170-${row}`],
    [`${row}AuthorizationRevision`, `ok-shared-ok170-auth-${row}`],
  ])),
  ...recoveryPrefixes,
  rolloutControl: 'ok-shared-ok170-rollout-control',
}
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
const checkpoints = {
  g0: ['C0', 'P0'],
  'post-upgrade': ['C1', 'P1'],
  rollback: ['C0', 'P0'],
  forward: ['C1', 'P1'],
}
const tagFamilies = {
  C1: (tag) => /^dev-breakglass-v[0-9][0-9A-Za-z.-]{0,63}$/.test(tag),
  C1R: bootstrapReleaseTag,
  P1: (tag) => /^console-observer-dev-v[0-9][0-9A-Za-z.-]{0,63}$/.test(tag),
}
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
    rejectImage(entry.provenance.releaseTag, `${role}.provenance.releaseTag`) // guard: builder-release-tag-rejected
    validateImageEntry(entry, role, repository)
    for (const [platform, digest] of Object.entries(entry.platforms)) rejectImage(digest, `${role}.platforms.${platform}`)
    const { releaseTag, revision } = entry.provenance
    if (!commitRevision(revision)) throw new Error(`${role}.provenance.revision must be a full 40-character commit SHA.`)
    rejectImage(`sha-${revision}`, `${role}.provenance.revision`) // guard: builder-release-revision-rejected
    if (typeof releaseTag !== 'string' || !/^[\w][\w.-]{0,127}$/.test(releaseTag)) {
      throw new Error(`${role}.provenance.releaseTag must be a valid image tag.`)
    }
    if (tagFamilies[role] && !tagFamilies[role](releaseTag)) {
      throw new Error(`${role}.provenance.releaseTag must match the ${role} release tag family.`)
    }
  }
  if (release.C1R.provenance.revision !== release.C1.provenance.revision) {
    throw new Error('C1R.provenance.revision must equal C1.provenance.revision.')
  }
  for (const [left, right] of [['C1', 'C0'], ['C1R', 'C0'], ['C1R', 'C1'], ['P1', 'P0']]) {
    if (left === 'P1' && isDeepStrictEqual(release.P1, release.P0)) continue // guard: builder-identical-producer
    const other = new Set(imageDigests(release[right]))
    if (imageDigests(release[left]).some((digest) => other.has(digest))) {
      throw new Error(`${left}.image and ${left}.platforms must not overlap ${right} index or child digests.`)
    }
  }
  return sortedJson(release)
}

function parseRender(yaml, overlay) {
  if (yaml.includes('REPLACE_')) throw new Error(`${overlay} render contains an unresolved REPLACE_ placeholder.`)
  rejectImage(yaml, overlay)
  return parse('yaml', yaml, `${overlay} render must be valid YAML.`)
}

function renderYaml(overlay) {
  return execFileSync('kubectl', ['kustomize', `deploy/kubernetes/overlays/${overlay}`], { cwd: root, encoding: 'utf8' })
}

function render(overlay) {
  return parseRender(renderYaml(overlay), overlay)
}

function objectFrom(objects, kind, name) {
  const matches = objects.filter((object) => object?.kind === kind && object.metadata?.name === name
    && object.metadata.namespace === namespace)
  if (matches.length !== 1) throw new Error(`Render must contain exactly one ${kind}/${name} in ${namespace}.`)
  return matches[0]
}

function appContainer(deployment, container) {
  const matches = deployment.spec?.template?.spec?.containers?.filter((app) => app.name === container) ?? []
  if (matches.length !== 1) throw new Error(`Deployment/${deployment.metadata.name} must contain exactly one ${container} container.`)
  return matches[0]
}

function literalEnv(app, name) {
  const entries = (app.env ?? []).filter((env) => env.name === name)
  if (entries.length !== 1 || typeof entries[0].value !== 'string' || !entries[0].value || Object.hasOwn(entries[0], 'valueFrom')) {
    throw new Error(`Deployment/ok-console: expected one literal ${name}.`)
  }
  return entries[0]
}

function withImage(deployment, container, entry) {
  const artifact = structuredClone(deployment)
  appContainer(artifact, container).image = deploymentImage(entry)
  return artifact
}

function withTransition(deployment, identifiers, row) {
  const artifact = structuredClone(deployment)
  const console = appContainer(artifact, 'console')
  literalEnv(console, epoch).value = identifiers[`${row}Epoch`]
  literalEnv(console, authorizationRevision).value = identifiers[`${row}AuthorizationRevision`]
  return artifact
}

function validateIdentifiers(identifiers, baseline) {
  exactKeys(identifiers, Object.keys(identifierPrefixes), 'identifiers.json')
  const values = Object.values(identifiers)
  if (values.some((value) => Object.values(baseline).includes(value))) {
    throw new Error('identifiers.json must not reuse the rendered E0/A0 values.')
  }
  const suffixes = new Set()
  for (const [key, prefix] of Object.entries(identifierPrefixes)) {
    const value = identifiers[key]
    if (typeof value !== 'string' || !value.startsWith(`${prefix}-`) || !uuid.test(value.slice(prefix.length + 1))) {
      throw new Error(`identifiers.json ${key} must have the form ${prefix}-<UUIDv4>.`)
    }
    suffixes.add(value.slice(prefix.length + 1))
  }
  if (suffixes.size !== values.length) throw new Error('identifiers.json UUID suffixes must be distinct.')
  return sortedJson(identifiers)
}

function validateDeltas(entries, id) {
  if (!Array.isArray(entries)) throw new Error(`deltas.json ${id} must be an array.`)
  const paths = []
  for (const entry of entries) {
    if (!isRecord(entry) || typeof entry.path !== 'string'
      || !/^\/(spec|data|binaryData|immutable|metadata\/(labels|annotations|finalizers|ownerReferences))(\/|$)/.test(entry.path)
      || /~(?![01])/.test(entry.path)
      || Object.hasOwn(entry, 'value') === Object.hasOwn(entry, 'deleted')
      || (Object.hasOwn(entry, 'deleted') && entry.deleted !== true)
      || !Object.keys(entry).every((key) => ['path', 'value', 'deleted'].includes(key))) {
      throw new Error(`deltas.json ${id} has an invalid delta entry.`)
    }
    const { path } = entry
    if (paths.some((other) => other === path || other.startsWith(`${path}/`) || path.startsWith(`${other}/`))) {
      throw new Error(`deltas.json ${id} has overlapping delta paths.`)
    }
    paths.push(path)
  }
}

function validateAllowlist(entries, id) {
  if (!Array.isArray(entries) || entries.length === 0) throw new Error(`allowlist.json ${id} must be a non-empty array.`)
  for (const entry of entries) {
    if (!isRecord(entry) || !Object.keys(entry).every((key) => ['manager', 'operation', 'subresource', 'required'].includes(key))
      || typeof entry.manager !== 'string' || !entry.manager.trim() || !['Apply', 'Update'].includes(entry.operation)
      || (Object.hasOwn(entry, 'subresource') && typeof entry.subresource !== 'string')
      || (Object.hasOwn(entry, 'required') && typeof entry.required !== 'boolean')) {
      throw new Error(`allowlist.json ${id} has an invalid allowlist entry.`)
    }
  }
}

function validateServiceAllowlist(entries, ownership, name) {
  const managers = ownershipManagers[ownership]
  const expected = managers.map((manager) => ({ manager, operation: 'Apply', required: true }))
  if (!Array.isArray(entries) || entries.length !== expected.length
    || !expected.every((owner) => entries.some((entry) => isDeepStrictEqual(entry, owner)))) {
    throw new Error(`${name} ${producerService} must contain exactly the ${ownership} managers (${managers.join(', ')}), each with operation Apply, required: true and no subresource.`)
  }
}

// Match ok170-gates.mjs token(): only the JSON object in a k: token is canonicalized.
function canonicalToken(token, name) {
  if (typeof token !== 'string' || !/^(f:|k:|v:|i:).+/.test(token)) throw new Error(`${name}: invalid fieldsV1 token.`)
  if (token.startsWith('k:') || token.startsWith('v:')) {
    const label = token.startsWith('k:') ? 'key' : 'value'
    let value
    try { value = JSON.parse(token.slice(2)) } catch { throw new Error(`${name}: invalid fieldsV1 ${label}.`) }
    if (token.startsWith('k:')) {
      if (!isRecord(value) || Object.keys(value).length === 0) throw new Error(`${name}: invalid fieldsV1 key.`)
      return `k:${JSON.stringify(sortedJson(value))}`
    }
  }
  if (token.startsWith('i:') && !/^i:\d+$/.test(token)) throw new Error(`${name}: invalid fieldsV1 index.`)
  return token
}

function selectedPaths(input, manager, name) {
  exactKeys(input, [producerService], name)
  const selected = input[producerService]
  exactKeys(selected, ['manager', 'paths'], `${name} ${producerService}`)
  if (selected.manager !== manager) throw new Error(`${name} manager must be ${manager}.`)
  if (!Array.isArray(selected.paths) || selected.paths.length === 0) throw new Error(`${name}: invalid selected paths.`)
  const paths = selected.paths.map((path) => {
    if (!Array.isArray(path)) throw new Error(`${name}: invalid selected path.`)
    return JSON.stringify(path.map((token) => canonicalToken(token, name)))
  })
  if (new Set(paths).size !== paths.length) throw new Error(`${name}: duplicate selected path.`)
  return paths.sort()
}

async function addHandoverInputs(files, flags) {
  const selected = {}
  for (const flag of handoverInputs) {
    const name = `${flag}.json`
    const contents = await readFile(flags[flag], 'utf8')
    const input = parse('json', contents, `${name} must be valid JSON without duplicate keys.`)
    if (Object.hasOwn(selectedManagers, flag)) {
      selected[flag] = selectedPaths(input, selectedManagers[flag], name)
    } else {
      exactKeys(input, [producerService], name)
      validateServiceAllowlist(input[producerService], handoverAllowlists[flag], name)
    }
    files.set(name, contents)
  }
  if (!isDeepStrictEqual(selected['undo-selected'], selected['release-selected'])) {
    throw new Error('undo-selected.json paths must equal release-selected.json paths after token canonicalization.')
  }
}

function admittedObjects(objects) {
  const admitted = new Set()
  for (const { kind, metadata } of objects) {
    if (!admissionKinds.has(kind)) continue
    const id = `${kind}/${metadata?.name}`
    if ((metadata?.namespace ?? namespace) !== namespace || !/^[a-z0-9][a-z0-9.-]*$/.test(metadata?.name ?? '') || admitted.has(id)) {
      throw new Error(`Invalid or duplicate admitted object in the overlay: ${id}.`)
    }
    admitted.add(id)
  }
  return admitted
}

async function addVerifierInputs(files, flags, admitted) {
  if (flags['artifacts-only']) return
  for (const [flag, validate] of [['deltas', validateDeltas], ['allowlist', validateAllowlist]]) {
    const name = `${flag}.json`
    const input = await readJson(flags[flag], name)
    if (!isRecord(input)) throw new Error(`${name} must be an object.`)
    for (const [id, entries] of Object.entries(input)) {
      if (!admitted.has(id)) throw new Error(`${name} names an object the overlay does not admit: ${id}.`)
      validate(entries, id)
    }
    if (flag === 'allowlist' && Object.keys(input).length !== admitted.size) {
      throw new Error('allowlist.json must name exactly the admitted objects.')
    }
    if (flag === 'allowlist') validateServiceAllowlist(input[producerService], flags.ownership, name)
    if (flag === 'deltas' && flags.ownership === 'pre-h' && !isDeepStrictEqual(input[producerService], [])) {
      throw new Error(`${name} must contain an empty ${producerService} delta for pre-h.`)
    }
    files.set(name, json(sortedJson(input)))
  }
  await addHandoverInputs(files, flags)
}

function verifyRecoveryRecord(entry, role, name, { image, platforms, provenance }) {
  if (image !== entry.image || !isDeepStrictEqual(platforms, entry.platforms)) {
    throw new Error(`${role}.image and platforms must match the reviewed ${name} recovery record.`)
  }
  if (provenance.releaseTag !== entry.provenance.releaseTag || provenance.revision !== entry.provenance.revision) throw new Error(`${role}.provenance must match the reviewed ${name} recovery record.`) // guard: builder-recovery-provenance
}

async function addRecovery(files, release, identifiers, expected) {
  verifyRecoveryRecord(release.C1, 'C1', overlays.postRecovery, expected[overlays.postRecovery])
  if (recoveryState(expected[overlays.bootstrap]) === 'unreleased') {
    return { status: 'blocked', reason: 'The reviewed bootstrap recovery image is still the unreleased sentinel.' }
  }
  verifyRecoveryRecord(release.C1R, 'C1R', overlays.bootstrap, expected[overlays.bootstrap])
  const values = Object.fromEntries(Object.keys(recoveryPrefixes).map((key) => [key, identifiers[key]]))
  const { bootstrapManifest, postRecoveryManifest, imageDigests: recoveryImages } = await renderRecovery(expected, values, root)
  for (const [name, overlay, raw] of [
    ['bootstrap', overlays.bootstrap, bootstrapManifest], ['post-recovery', overlays.postRecovery, postRecoveryManifest],
  ]) {
    files.set(`recovery/${name}.yaml`, raw)
    files.set(`recovery/${name}-deployment.json`, json(objectFrom(parseRender(raw, overlay), 'Deployment', 'ok-console')))
  }
  files.set('recovery/recovery-evidence.json', json({ imageDigests: recoveryImages, ...values, singleUse: true }))
  return { status: 'rendered' }
}

async function build(flags) {
  const release = validateRelease(await readJson(flags.release, 'release.json'))
  const { overlay = liveOverlay, checkpoint = 'g0' } = flags
  if (!/^[a-z0-9][a-z0-9.-]*$/.test(overlay)) throw new Error('--overlay must name a directory under deploy/kubernetes/overlays.')
  if (!Object.hasOwn(checkpoints, checkpoint)) throw new Error('--checkpoint must be g0, post-upgrade, rollback, or forward.')
  if (flags.ownership === 'pre-h' && checkpoint !== 'g0') throw new Error('--ownership pre-h requires --checkpoint g0.') // guard: builder-pre-h-checkpoint
  const live = render(liveOverlay)
  const console = objectFrom(live, 'Deployment', 'ok-console')
  const producerDeployment = objectFrom(live, 'Deployment', producer)
  const service = objectFrom(live, 'Service', producer)
  const breakglass = overlays.postRecovery
  const breakglassYaml = renderYaml(breakglass)
  rejectImage(breakglassYaml, breakglass)
  const expected = await loadExpectedDigests(root)
  await validateOverlayPin(breakglass, expected, root)
  const undoService = objectFrom(parse('yaml', breakglassYaml, `${breakglass} render must be valid YAML.`), 'Service', producer)
  if (json(undoService).includes('REPLACE_')) {
    throw new Error(`${breakglass} Service/${producer} contains an unresolved REPLACE_ placeholder.`)
  }
  const consoleApp = appContainer(console, 'console')
  for (const [role, app] of [['C0', consoleApp], ['P0', appContainer(producerDeployment, 'producer')]]) {
    const image = deploymentImage(release[role])
    if (image !== app.image) throw new Error(`G0 live ${role} ${image} differs from the tracked ok-shared-live pin ${app.image}: drift stops execution (procedure L72); reconcile the tracked pin in a reviewed change first`)
  }
  const baseline = { [epoch]: literalEnv(consoleApp, epoch).value, [authorizationRevision]: literalEnv(consoleApp, authorizationRevision).value }
  const identifiers = validateIdentifiers(await readJson(flags.identifiers, 'identifiers.json'), baseline)
  const c1 = withImage(console, 'console', release.C1)
  const p1 = withImage(producerDeployment, 'producer', release.P1)
  const control = structuredClone(c1)
  const template = control.spec.template.metadata
  template.annotations = { ...template.annotations, [rolloutControl]: identifiers.rolloutControl }
  const artifacts = {
    P1_MANIFEST: p1,
    P0_MANIFEST: withImage(producerDeployment, 'producer', release.P0),
    C1_UPGRADE: c1,
    C1_UPGRADE_CONFIGMAP: objectFrom(live, 'ConfigMap', `${producer}-cluster-observations`),
    HANDOVER_ARTIFACT: { apiVersion: 'v1', kind: 'Service', metadata: { name: producer, namespace } },
    HANDOVER_UNDO_ARTIFACT: undoService,
    WITHDRAW: { ...service, spec: { ...service.spec, selector: { 'openkubes.io/ok170-fault': 'unavailable' } } },
    WITHDRAW_RESTORE: service,
    C0_ROLLBACK: withTransition(withImage(console, 'console', release.C0), identifiers, 'rollback'),
    C1_FORWARD: withTransition(c1, identifiers, 'forward'),
    EMERGENCY_P_MANIFEST: p1,
    EMERGENCY_C_MANIFEST: withTransition(c1, identifiers, 'emergency'),
    EMERGENCY_C_RETRY: withTransition(c1, identifiers, 'retry'),
    SAME_EPOCH_CONTROL: control,
    SAME_EPOCH_RESTORE: c1,
  }
  const files = new Map(Object.entries(artifacts).map(([name, artifact]) => [`${name}.json`, json(artifact)]))
  const [c, p] = checkpoints[checkpoint]
  const expectedImages = {
    'Deployment/ok-console': runtimeImage('console', release[c]),
    [`Deployment/${producer}`]: runtimeImage('producer', release[p]),
  }
  const admitted = admittedObjects(overlay === liveOverlay ? live : render(overlay))
  exactKeys(expectedImages, [...admitted].filter((id) => id.startsWith('Deployment/')), `expected-images.json for ${overlay}`)
  files.set('expected-images.json', json(expectedImages))
  await addVerifierInputs(files, flags, admitted)
  files.set('identifiers.json', json(identifiers))
  const recovery = await addRecovery(files, release, identifiers, expected)
  const { clientVersion, kustomizeVersion } = JSON.parse(execFileSync('kubectl', ['version', '--client', '-o', 'json'], { cwd: root, encoding: 'utf8' }))
  if (!clientVersion?.gitVersion || !kustomizeVersion) {
    throw new Error('kubectl version --client must report both the kubectl client and kustomize versions.')
  }
  const requiredAdmissions = [
    'P1_MANIFEST.json', 'P0_MANIFEST.json', 'C1_UPGRADE.json', 'C0_ROLLBACK.json', 'C1_FORWARD.json',
    'SAME_EPOCH_CONTROL.json', 'SAME_EPOCH_RESTORE.json',
  ]
  if (flags.ownership === 'pre-h') requiredAdmissions.push('HANDOVER_UNDO_ARTIFACT.json')
  if (flags.ownership === 'post-h') requiredAdmissions.push('WITHDRAW.json', 'WITHDRAW_RESTORE.json') // guard: builder-post-h-admission
  requiredAdmissions.push('EMERGENCY_P_MANIFEST.json', 'EMERGENCY_C_MANIFEST.json', 'EMERGENCY_C_RETRY.json')
  if (recovery.status === 'rendered') requiredAdmissions.push('recovery/bootstrap-deployment.json', 'recovery/post-recovery-deployment.json')
  files.set('manifest.json', json({
    sourceRevision: release.sourceRevision,
    sourceRevisionVerification: 'Claim from release.json. Verify against REVIEWED_CHECKOUT before approval.',
    renderVersions: { kubectl: clientVersion.gitVersion, kustomize: kustomizeVersion },
    checkpoint,
    ownership: flags.ownership ?? null,
    c0p0Source: {
      g0: 'G0 live read; runtime-identity checks C0/P0 at G0.',
      'post-upgrade': 'G0 live read retained for restoration; runtime-identity checks C1/P1 after upgrade.',
      rollback: 'G0 live read; runtime-identity checks the restored C0/P0 pair.',
      forward: 'G0 live read retained for restoration; runtime-identity checks the restored C1/P1 pair.',
    }[checkpoint],
    requiredAdmissions: flags['artifacts-only'] ? null : { checkpointObjects: [...admitted].sort(), artifacts: requiredAdmissions },
    overlay,
    artifactOverlay: liveOverlay,
    baseline,
    identifierRows: { transition: 'allocated-only', retry: 'EMERGENCY_C_RETRY.json' },
    verifierInputs: {
      artifactsOnly: flags['artifacts-only'],
      ...Object.fromEntries(verifierInputs.map((flag) => [flag, files.has(`${flag}.json`) ? `${flag}.json` : null])),
    },
    provisionalArtifacts: {
      'C1_UPGRADE_CONFIGMAP.json': 'Pending the G0 delta and a procedure decision on its apply step.',
    },
    GATE_SHA256: sha256(await readFile(new URL('./ok170-gates.mjs', import.meta.url))),
    release,
    recovery,
  }))

  const paths = [...files.keys()].sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)))
  for (const path of paths) rejectImage(files.get(path), path)
  files.set('SHA256SUMS', paths.map((path) => `${sha256(files.get(path))}  ./${path}\n`).join(''))

  await mkdir(flags.out, { mode: 0o700 })
  if (recovery.status === 'rendered') await mkdir(join(flags.out, 'recovery'), { mode: 0o700 })
  for (const [path, contents] of files) await writeFile(join(flags.out, path), contents, { mode: 0o600, flag: 'wx' })
}

try {
  const { values, tokens } = parseArgs({ tokens: true, options: {
    release: { type: 'string' }, identifiers: { type: 'string' }, out: { type: 'string' },
    ...Object.fromEntries(verifierInputs.map((flag) => [flag, { type: 'string' }])),
    ownership: { type: 'string' }, 'artifacts-only': { type: 'boolean', default: false },
    overlay: { type: 'string' }, checkpoint: { type: 'string' }, 'new-identifiers': { type: 'string' },
  } })
  const options = new Set()
  for (const { name } of tokens) {
    if (options.has(name)) throw new Error(`Repeated option --${name}.`) // guard: builder-repeated-flag
    options.add(name)
  }
  if (values['new-identifiers'] !== undefined) {
    if (tokens.length !== 1) throw new Error('--new-identifiers must be used alone.')
    const identifiers = Object.fromEntries(Object.entries(identifierPrefixes).map(([key, prefix]) => [key, `${prefix}-${randomUUID()}`]))
    await writeFile(values['new-identifiers'], json(identifiers), { mode: 0o600, flag: 'wx' })
  } else {
    if (!values.release || !values.identifiers || !values.out) {
      throw new Error(`Usage: node deploy/kubernetes/build-ok170-g0-package.mjs --release <release.json> --identifiers <ledger.json> --out <new-directory> [--checkpoint <name>] [--overlay <name>] (--artifacts-only | --ownership pre-h|post-h ${verifierInputs.map((flag) => `--${flag} <${flag}.json>`).join(' ')})`)
    }
    for (const flag of ['ownership', ...verifierInputs]) {
      if (values['artifacts-only'] && values[flag] !== undefined) {
        throw new Error(`--artifacts-only cannot be combined with --${flag}.`)
      }
      if (!values['artifacts-only'] && !values[flag]) throw new Error(`--${flag} is required unless --artifacts-only is set.`)
    }
    if (!values['artifacts-only'] && !Object.hasOwn(ownershipManagers, values.ownership)) {
      throw new Error('--ownership must be pre-h or post-h.')
    }
    await build(values)
  }
} catch (error) {
  console.error(error.message)
  process.exitCode = 1
}
