import { spawnSync } from 'node:child_process'
import { readFileSync, writeFileSync, readdirSync, lstatSync, mkdirSync, mkdtempSync, existsSync, renameSync, cpSync } from 'node:fs'
import { resolve, join, dirname, relative, basename } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { parse } from '../recovery-image.mjs'
import { stop, readJson, suppliedFiles } from './config.mjs'
import { prettyJson, regularTree, sha256 } from './common.mjs'

export const inputNames = ['deltas', 'allowlist', 'release-selected', 'undo-selected', 'pre-h-allowlist', 'post-h-allowlist']
// Package name, builder checkpoint, ownership state, verifier inputs directory.
export const packagePlan = [
  ['g0-pre-h', 'g0', 'pre-h', 'pre-h'],
  ['g0-post-h', 'g0', 'post-h', 'post-h'],
  ['post-upgrade', 'post-upgrade', 'post-h', 'post-upgrade'],
  ['rollback', 'rollback', 'post-h', 'rollback'],
  ['forward', 'forward', 'post-h', 'forward'],
]
export const toolNames = ['build-ok170-g0-package.mjs', 'ok170-gates.mjs', 'verify-ok-shared-readonly.sh', 'recovery-image.mjs', 'recovery-render.mjs']
export { sha256 } from './common.mjs'
function files(root, prefix = '') {
  return readdirSync(join(root, prefix)).sort().flatMap((name) => {
    const path = join(prefix, name)
    const stat = lstatSync(join(root, path))
    if (stat.isSymbolicLink() || (!stat.isDirectory() && !stat.isFile())) stop('package', 'non-regular output') // guard: package-regular
    return stat.isDirectory() ? files(root, path) : [path]
  })
}
function refuseCommand(result) {
  const error = new Error('STOP package tool refused')
  error.diagnostic = result.stderr || '' // guard: package-diagnostic
  throw error
}
function command(executable, args, options) {
  const result = spawnSync(executable, args, { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, ...options })
  if (result.error || result.status !== 0) refuseCommand(result) // guard: package-command
  return result.stdout
}
export function toolBindings(config) {
  const dir = join(config.reviewedCheckout, 'deploy/kubernetes')
  return Object.fromEntries(toolNames.map((name) => [name, { path: join(dir, name), sha256: sha256(readFileSync(join(dir, name))) }]))
}
export function verifyToolBindings(config, tools) {
  if (!isDeepStrictEqual(toolBindings(config), tools)) stop('binding', 'tools changed during build') // guard: binding-tools
}
export function verifyPackage(path, config, checkpoint, ownership, tools = toolBindings(config)) {
  const sums = readFileSync(join(path, 'SHA256SUMS'), 'utf8')
  const entries = sums.trimEnd().split('\n').map((line) => /^([a-f0-9]{64})  \.\/([A-Za-z0-9_./-]+)$/.exec(line))
  if (entries.some((entry) => !entry || entry[2].split('/').some((part) => part === '..' || part === '.' || !part))) stop('binding', 'checksum paths') // guard: binding-paths
  const names = entries.map((entry) => entry[2]).sort()
  if (!isDeepStrictEqual(names, files(path).filter((name) => name !== 'SHA256SUMS').sort())) stop('binding', 'checksum coverage') // guard: binding-coverage
  command('sha256sum', ['-c', 'SHA256SUMS'], { cwd: path })
  const manifest = readJson(join(path, 'manifest.json'))
  if (!isDeepStrictEqual(manifest.release, readJson(config.releaseJson))) stop('binding', 'release') // guard: binding-release
  if (!isDeepStrictEqual(readJson(join(path, 'identifiers.json')), readJson(config.identifiersJson))) stop('binding', 'identifiers') // guard: binding-identifiers
  if (manifest.GATE_SHA256 !== tools['ok170-gates.mjs'].sha256) stop('binding', 'gate hash') // guard: binding-gate
  if (manifest.checkpoint !== checkpoint) stop('binding', 'checkpoint') // guard: binding-checkpoint
  if (manifest.ownership !== ownership) stop('binding', 'ownership') // guard: binding-ownership
  if (manifest.overlay !== 'ok-shared-live' || manifest.artifactOverlay !== 'ok-shared-live') stop('binding', 'overlay') // guard: binding-overlay
  if (manifest.verifierInputs?.artifactsOnly !== false || inputNames.some((name) => manifest.verifierInputs[name] !== `${name}.json` || !existsSync(join(path, `${name}.json`)))) stop('binding', 'verifier inputs') // guard: binding-inputs
  if (!['blocked', 'rendered'].includes(manifest.recovery?.status)) stop('binding', 'recovery status') // guard: binding-recovery
  return { checkpoint, ownership, recovery: manifest.recovery.status, manifestSha256: sha256(readFileSync(join(path, 'manifest.json'))), sha256sums: sha256(sums) }
}
export function packageEnvironment(inherited = process.env) {
  if (Object.hasOwn(inherited, 'OK170_OVERLAY') || Object.hasOwn(inherited, 'OK170_FIELD_MANAGER')) stop('package', 'inherited overlay or manager') // guard: package-env
  return { ...inherited, OK170_OVERLAY: 'ok-shared-live', OK170_FIELD_MANAGER: 'ok-172-live' }
}
function documents(path, bytes) {
  return path.endsWith('.yaml') ? parse('yaml', bytes.toString(), 'STOP deviation YAML') : [parse('json', bytes.toString(), 'STOP deviation JSON')]
}
export function patchDeployment(object, clientId) {
  if (object?.kind !== 'Deployment' || object.metadata?.name !== 'ok-console') return
  const containers = object.spec?.template?.spec?.containers?.filter((item) => item.name === 'console') ?? []
  if (containers.length !== 1) stop('deviation', 'console container') // guard: deviation-container
  const entries = containers[0].env?.filter((item) => item.name === 'OK_CONSOLE_OIDC_CLIENT_ID') ?? []
  if (entries.length !== 1 || typeof entries[0].value !== 'string' || !entries[0].value || Object.hasOwn(entries[0], 'valueFrom')) stop('deviation', 'literal client ID') // guard: deviation-literal
  entries[0].value = clientId
}
function differences(before, after, path = []) {
  if (isDeepStrictEqual(before, after)) return []
  if (before === null || after === null || typeof before !== 'object' || typeof after !== 'object' || Array.isArray(before) !== Array.isArray(after)) return [{ path, before, after }]
  return [...new Set([...Object.keys(before), ...Object.keys(after)])].flatMap((key) => differences(before[key], after[key], [...path, key]))
}
export function verifyDeviation(original, copy, clientId) {
  const originalNames = files(original).filter((name) => name !== 'SHA256SUMS')
  const copyNames = files(copy).filter((name) => !['SHA256SUMS', 'original-SHA256SUMS', 'original-manifest.sha256'].includes(name))
  if (!isDeepStrictEqual(originalNames, copyNames)) stop('deviation', 'file inventory') // guard: deviation-inventory
  const proof = []
  for (const name of originalNames) {
    const before = readFileSync(join(original, name)), after = readFileSync(join(copy, name))
    let changes = []
    // Check semantic content even when bytes are identical: a missed Deployment patch must fail.
    if (name.endsWith('.json') || name.endsWith('.yaml')) {
      const docs = documents(name, before), actual = documents(name, after)
      changes = differences(docs, actual)
      const allowed = []
      docs.forEach((object, d) => {
        if (object?.kind !== 'Deployment' || object.metadata?.name !== 'ok-console') return
        const containers = object.spec?.template?.spec?.containers ?? []
        const indices = containers.flatMap((item, i) => item.name === 'console' ? [i] : [])
        if (indices.length !== 1) stop('deviation', 'console container') // guard: deviation-container-proof
        const c = indices[0], env = containers[c].env ?? []
        const entries = env.flatMap((item, i) => item.name === 'OK_CONSOLE_OIDC_CLIENT_ID' ? [i] : [])
        if (entries.length !== 1 || typeof env[entries[0]].value !== 'string' || !env[entries[0]].value || Object.hasOwn(env[entries[0]], 'valueFrom')) stop('deviation', 'literal client ID') // guard: deviation-literal-proof
        allowed.push({ path: [String(d), 'spec', 'template', 'spec', 'containers', String(c), 'env', String(entries[0]), 'value'], before: env[entries[0]].value, after: clientId })
      })
      if (!before.equals(after) && changes.length === 0) stop('deviation', 'changed file without client ID diff') // guard: deviation-format
      if (clientEntries(actual).some((item) => item.value !== clientId || Object.hasOwn(item, 'valueFrom'))) stop('deviation', 'original client ID remains') // guard: deviation-env
      const oldValues = new Set(allowed.map((item) => item.before))
      const countOld = (objects) => leafStrings(objects).filter((value) => oldValues.has(value)).length
      if (countOld(docs) - countOld(actual) !== allowed.length) stop('deviation', 'original client ID count') // guard: deviation-residual
      if (!isDeepStrictEqual(changes, allowed)) stop('deviation', 'unexpected or missing change') // guard: deviation-content
    } else if (!before.equals(after)) stop('deviation', 'non-document changed') // guard: deviation-bytes
    proof.push({ file: name, originalSha256: sha256(before), rehearsalSha256: sha256(after), byteIdentical: before.equals(after), changes })
  }
  return proof
}
export function writeSums(path) {
  const names = files(path).filter((name) => name !== 'SHA256SUMS')
  writeFileSync(join(path, 'SHA256SUMS'), names.map((name) => `${sha256(readFileSync(join(path, name)))}  ./${name}\n`).join(''), { mode: 0o600 })
}
export function rehearsalCopy(original, copy, clientId) {
  mkdirSync(copy, { mode: 0o700 })
  cpSync(original, copy, { recursive: true, errorOnExist: true, force: false })
  for (const name of files(original).filter((name) => name.endsWith('.json') || name.endsWith('.yaml'))) {
    const before = readFileSync(join(original, name))
    const docs = documents(name, before), patched = structuredClone(docs)
    patched.forEach((object) => patchDeployment(object, clientId))
    if (!isDeepStrictEqual(docs, patched)) writeFileSync(join(copy, name), name.endsWith('.yaml') ? patched.map(prettyJson).join('---\n') : prettyJson(patched[0]), { mode: 0o600 })
  }
  const proof = verifyDeviation(original, copy, clientId)
  cpSync(join(original, 'SHA256SUMS'), join(copy, 'original-SHA256SUMS'), { errorOnExist: true, force: false })
  writeFileSync(join(copy, 'original-manifest.sha256'), `${sha256(readFileSync(join(original, 'manifest.json')))}  ./manifest.json\n`, { mode: 0o600, flag: 'wx' })
  writeSums(copy)
  return proof
}
function renderOverlay(path, env) {
  return command('kubectl', ['kustomize', path], { env })
}

export function generateOverlay(config, path, env) {
  mkdirSync(path, { mode: 0o700 })
  const live = resolve(config.reviewedCheckout, 'deploy/kubernetes/overlays/ok-shared-live')
  const base = relative(path, live)
  const rendered = parse('yaml', renderOverlay(live, env), 'STOP deviation render')
  const deployments = rendered.filter((object) => object.kind === 'Deployment' && object.metadata?.name === 'ok-console')
  if (deployments.length !== 1) stop('deviation', 'render Deployment') // guard: deviation-render
  const deployment = deployments[0]
  patchDeployment(structuredClone(deployment), config.oidc.clientId)
  const containers = deployment.spec.template.spec.containers
  const c = containers.findIndex((item) => item.name === 'console')
  const e = containers[c].env.findIndex((item) => item.name === 'OK_CONSOLE_OIDC_CLIENT_ID')
  const patch = [{ op: 'replace', path: `/spec/template/spec/containers/${c}/env/${e}/value`, value: config.oidc.clientId }]
  writeFileSync(join(path, 'kustomization.yaml'), prettyJson({ apiVersion: 'kustomize.config.k8s.io/v1beta1', kind: 'Kustomization', resources: [base], patches: [{ target: { group: 'apps', version: 'v1', kind: 'Deployment', name: 'ok-console', namespace: 'openkubes-console' }, patch: JSON.stringify(patch) }] }), { mode: 0o600, flag: 'wx' })
}
function clientEntries(value) {
  if (!value || typeof value !== 'object') return []
  return Object.entries(value).flatMap(([key, child]) => ['containers', 'initContainers'].includes(key) && Array.isArray(child)
    ? child.flatMap((container) => (container.env ?? []).filter((item) => item.name === 'OK_CONSOLE_OIDC_CLIENT_ID'))
    : clientEntries(child))
}
function leafStrings(value) {
  return typeof value === 'string' ? [value] : value && typeof value === 'object' ? Object.values(value).flatMap(leafStrings) : []
}
function suppliedDocument(raw) {
  try { return [JSON.parse(raw)] } catch {
    // Opaque scalar files are already covered byte-for-byte. Only structured YAML
    // needs the shared YAML parser; JSON and ordinary secrets need no subprocess.
    return /(^|\n)\s*(?:-\s|[^\s:]+:\s)/.test(raw) ? parse('yaml', raw, 'STOP secret supplied YAML') : [raw]
  }
}
function secretNeedles(config) {
  const kube = suppliedDocument(readFileSync(config.kubeconfig, 'utf8'))
  const credentials = kube.flatMap((doc) => (doc.users ?? []).flatMap((entry) =>
    ['client-key-data', 'token', 'password', 'client-certificate-data'].flatMap((key) => {
      const value = entry.user?.[key]
      if (typeof value !== 'string') return []
      const decoded = key.endsWith('-data') ? Buffer.from(value, 'base64').toString('utf8') : value
      return [value, decoded, decoded.trim()]
    })))
  for (const value of credentials) if (!value.trim()) stop('secret', 'empty credential input') // guard: secret-kube-empty
  const addCredential = (value) => {
    if (typeof value !== 'string' || !value.trim()) stop('secret', 'empty credential input') // guard: secret-empty
    credentials.push(value, value.trim())
  }
  addCredential(readFileSync(config.oidc.clientSecretFile, 'utf8')) // guard: secret-client
  const identitiesRaw = readFileSync(config.oidc.testIdentitiesFile, 'utf8')
  addCredential(identitiesRaw) // guard: secret-identities-whole
  const [identities, ...extraIdentities] = suppliedDocument(identitiesRaw)
  if (!Array.isArray(identities) || extraIdentities.length) stop('secret', 'credential input shape') // guard: secret-identities-shape
  for (const entry of identities) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) stop('secret', 'credential input shape') // guard: secret-identity-shape
    addCredential(entry.password) // guard: secret-identities
    for (const [key, value] of Object.entries(entry)) {
      if (key !== 'username' && key !== 'password' && typeof value === 'string') addCredential(value) // guard: secret-identity-extra
    }
  }
  if (config.pullSecretFile) {
    const pullRaw = readFileSync(config.pullSecretFile, 'utf8')
    addCredential(pullRaw) // guard: secret-pull-whole
    let found = false
    for (const doc of suppliedDocument(pullRaw)) {
      if (typeof doc === 'string') continue
      if (!doc || typeof doc !== 'object' || Array.isArray(doc)) stop('secret', 'credential input shape') // guard: secret-pull-shape
      if (doc.auths === undefined) continue
      if (!doc.auths || typeof doc.auths !== 'object' || Array.isArray(doc.auths)) stop('secret', 'credential input shape') // guard: secret-auths-shape
      for (const auth of Object.values(doc.auths)) {
        if (!auth || typeof auth !== 'object' || Array.isArray(auth)) stop('secret', 'credential input shape') // guard: secret-auth-shape
        for (const key of ['password', 'auth', 'identitytoken', 'registrytoken']) {
          if (!Object.hasOwn(auth, key)) continue
          addCredential(auth[key]); found = true // guard: secret-pull
          if (key === 'auth') {
            const decoded = Buffer.from(auth.auth, 'base64').toString('utf8')
            const colon = decoded.indexOf(':')
            if (colon >= 0) addCredential(decoded.slice(colon + 1)) // guard: secret-auth-password
          }
        }
      }
    }
    if (!found) stop('secret', 'empty credential input') // guard: secret-pull-empty
  }
  return [...new Set(credentials.filter((value) => value.length >= 1).flatMap((value) => [value, JSON.stringify(value).slice(1, -1), Buffer.from(value).toString('base64')]))]
}
function scanText(raw, config, needles = secretNeedles(config)) {
  const representations = [raw, raw.replace(/\\u([0-9a-f]{4})/gi, (_match, code) => String.fromCharCode(parseInt(code, 16)))]
  try { representations.push(...leafStrings(JSON.parse(raw))) } catch { /* Non-JSON diagnostic or artifact. */ }
  if (needles.some((needle) => representations.some((value) => value.includes(needle))) || /-----BEGIN (?:[A-Z ]*PRIVATE KEY)-----|\beyJ[A-Za-z0-9_-]+\.eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+|\bBearer\s+\S+/i.test(raw)) stop('secret', 'output rejected') // guard: secret-output
}
const encodings = (value) => [value, JSON.stringify(value).slice(1, -1), Buffer.from(value).toString('base64')]
const secretKey = /(?:token|password|passwd|secret|(?:client|private|api)[-_]?key)(?:[-_]?data)?$/i

function providerSecrets(value) {
  if (Array.isArray(value)) return value.flatMap(providerSecrets)
  if (!value || typeof value !== 'object') return []
  return Object.entries(value).flatMap(([key, entry]) =>
    secretKey.test(key) && typeof entry !== 'object' ? [entry] : providerSecrets(entry))
}

const execSecretFlag = /^-+.*(?:secret|token|password|passwd|key)/i
const booleanExecOptions = new Set(['--use-token', '--print-token', '--skip-token-cache'])

function runNeedles(config) {
  const read = (path) => readFileSync(path, 'utf8').trim()
  const secretValues = []
  for (const doc of suppliedDocument(read(config.kubeconfig))) {
    for (const { user = {} } of doc.users ?? []) {
      secretValues.push(...['token', 'client-key-data', 'password'].filter((key) => Object.hasOwn(user, key)).map((key) => user[key]))
      if (typeof user['client-key-data'] === 'string') secretValues.push(Buffer.from(user['client-key-data'], 'base64').toString('utf8'))
      secretValues.push(...providerSecrets(user['auth-provider']), ...providerSecrets(user.exec))
      for (const env of user.exec?.env ?? []) if (secretKey.test(env.name)) secretValues.push(env.value)
      const args = user.exec?.args ?? []
      for (const [index, arg] of args.entries()) {
        const [flag] = arg.split('=', 1)
        if (arg.includes('=') && execSecretFlag.test(flag)) secretValues.push(arg.slice(flag.length + 1))
        else if (execSecretFlag.test(flag) && !booleanExecOptions.has(flag)) secretValues.push(args[index + 1]) // guard: run-exec-split-credential
      }
    }
  }
  secretValues.push(read(config.oidc.clientSecretFile))
  for (const identities of suppliedDocument(read(config.oidc.testIdentitiesFile))) {
    if (Array.isArray(identities)) secretValues.push(...identities.map((entry) => entry?.password))
  }
  for (const doc of suppliedDocument(read(config.oidc.subjectMappingsFile))) {
    if (Array.isArray(doc?.subjects)) {
      for (const entry of doc.subjects) secretValues.push(entry?.providerSubject, entry?.identityId)
    }
  }
  if (config.pullSecretFile) {
    for (const doc of suppliedDocument(read(config.pullSecretFile))) {
      for (const auth of Object.values(doc?.auths ?? {})) {
        for (const key of ['password', 'auth', 'identitytoken', 'registrytoken']) {
          if (Object.hasOwn(auth, key)) secretValues.push(auth[key])
        }
        if (typeof auth.auth === 'string') {
          const decoded = Buffer.from(auth.auth, 'base64').toString('utf8')
          if (decoded.includes(':')) secretValues.push(decoded.slice(decoded.indexOf(':') + 1))
        }
      }
    }
  }
  for (const file of [config.ingressCaFile, config.oidc.caFile]) {
    const raw = read(file)
    const blocks = [...raw.matchAll(/-----BEGIN CERTIFICATE-----([\s\S]*?)-----END CERTIFICATE-----/g)]
    secretValues.push(...(blocks.length ? blocks.map(([, body]) => body.replace(/\s/g, '')) : [raw]))
  }
  if (secretValues.some((value) => typeof value !== 'string' || value.trim().length < 12)) stop('config', 'secret input must be at least 12 characters') // guard: run-secret-length
  const values = [...new Set(secretValues.flatMap((value) => [...encodings(value), ...encodings(value.trim())]))]
  const publicFiles = new Set([config.releaseJson, config.identifiersJson])
  for (const file of suppliedFiles(config)) {
    if (publicFiles.has(file)) continue // guard: run-public-inputs
    const contents = read(file)
    if (contents.length >= 12) values.push(...encodings(contents))
  }
  return values
}

const credentialNames = (config) => new Set([config.kubeconfig, config.oidc.clientSecretFile].map((path) => basename(path)))
function pathSegments(name, raw, document) {
  const candidatePaths = raw.split(/[\s"'<>()[\]{},=]+/).filter((word) => word.includes('/'))
  return [name, ...candidatePaths, ...leafStrings(document), ...raw.split(/\r?\n/).map((line) => line.trim())]
    .flatMap((value) => value.split('/'))
}
function jsonEvidence(raw) {
  try { return JSON.parse(raw) } catch { return undefined }
}

// Include the rendered overlay in addition to the package tree. Finalization
// can reuse checked bytes only at the same artifact path.
export function reviewedRunArtifacts(packages) {
  const publicArtifacts = regularTree(packages, 'package')
  const overlay = renderOverlay(join(packages, 'overlay'), packageEnvironment())
  return new Map([...publicArtifacts, ['overlay/rendered.yaml', overlay]])
}

export function validateRunSecrets(config, artifacts) {
  if (artifacts === undefined) { runNeedles(config); return }
  const names = credentialNames(config)
  const reviewed = new Map()
  for (const [name, bytes] of artifacts) {
    const raw = bytes.toString()
    const segments = pathSegments(name, raw, jsonEvidence(raw))
    if (segments.some((part) => names.has(part))) stop('config', 'credential filename collides with rendered artifacts') // guard: run-credential-collision
    reviewed.set(name, { sha256: sha256(bytes), segmentCount: segments.length })
  }
  return reviewed
}

const rawObject = (obj) => obj && typeof obj === 'object'
  && ((typeof obj.kind === 'string' && (obj.metadata?.resourceVersion !== undefined || obj.metadata?.managedFields !== undefined))
    || (obj.kind === 'Secret' && (obj.data !== undefined || obj.stringData !== undefined))
    || Object.values(obj).some(rawObject))

export function scanSecrets(path, config, { sessionEvidence = false, liveIdentityEvidence = false, runEvidence = false, reviewed } = {}) {
  if (runEvidence) {
    const needles = runNeedles(config)
    const names = credentialNames(config)
    let skippedSegments = 0
    for (const [name, bytes] of regularTree(path, 'secret')) {
      const raw = bytes.toString('utf8')
      scanText(name, config, needles)
      scanText(raw, config, needles)
      if (!/^[A-Za-z0-9_.\/-]+$/.test(name)) stop('secret', 'output rejected') // guard: run-evidence-name
      if (/(?:^|[^\w])(?:set-cookie|cookies?|session_state)["']?\s*[:=]|(?:[?&]|%26|%3F)(?:code|state|session_state)(?:=|%3D)/i.test(raw)) stop('secret', 'output rejected') // guard: run-evidence-session
      const document = jsonEvidence(raw)
      const artifact = reviewed?.get(name)
      if (rawObject(document) || /^\s*(?:managedFields|resourceVersion)\s*:/m.test(raw)) stop('secret', 'output rejected') // guard: run-evidence-raw
      if (artifact?.sha256 === sha256(bytes)) { skippedSegments += artifact.segmentCount; continue } // guard: run-evidence-reviewed-segments
      if (pathSegments(name, raw, document).some((part) => names.has(part))) stop('secret', 'output rejected') // guard: run-evidence-filename
    }
    return skippedSegments
  }
  if (liveIdentityEvidence) {
    const identities = JSON.parse(readFileSync(config.oidc.testIdentitiesFile, 'utf8'))
    const needles = identities.flatMap(({ password }) => encodings(password))
    const raw = path.toString('utf8')
    scanText(raw, config, needles)
    if (rawObject(jsonEvidence(raw)) || /(?:^|[^\w])(?:set-cookie|cookies?|code|state|session_state|csrfToken)["']?\s*[:=]|__Host-ok_console_(?:session|oidc|csrf)=|[?&](?:code|state|session_state)=/i.test(raw)) stop('secret', 'output rejected')
    return
  }
  if (sessionEvidence) {
    // Check in memory for both credential values and supplied-file basenames.
    const raw = path.toString('utf8')
    const names = suppliedFiles(config).filter(Boolean).map((file) => basename(file))
    const needles = [...names]
    needles.push(...secretNeedles(config)) // guard: secret-session-needles
    scanText(raw, config, needles)
    if (/(?:^|[^\w])(?:set-cookie|cookies?|code|state|session_state)["']?\s*[:=]|__Host-ok_console_(?:session|oidc)=/i.test(raw)) stop('secret', 'output rejected') // guard: secret-session-output
    return
  }
  const needles = secretNeedles(config)
  for (const name of files(path)) scanText(readFileSync(join(path, name), 'utf8'), config, needles)
}
export function buildPackages(config, output, inputs, { inherited = process.env } = {}) {
  output = resolve(output)
  inputs = resolve(inputs)
  const env = packageEnvironment(inherited)
  if (lstatSync(output, { throwIfNoEntry: false })) stop('package', 'output exists') // guard: package-output
  const tools = toolBindings(config)
  const stage = mkdtempSync(join(dirname(output), '.ok170-stage-'))
  try {
    mkdirSync(join(stage, 'packages'), { mode: 0o700 })
    mkdirSync(join(stage, 'rehearsal-packages'), { mode: 0o700 })
    const records = {}, deviations = {}
    for (const [name, checkpoint, ownership, inputDirectory] of packagePlan) {
      const original = join(stage, 'packages', name)
      const inputDir = join(inputs, inputDirectory)
      const args = ['--release', config.releaseJson, '--identifiers', config.identifiersJson, '--out', original, '--overlay', 'ok-shared-live', '--checkpoint', checkpoint, '--ownership', ownership,
        ...inputNames.flatMap((flag) => ['--' + flag, join(inputDir, flag + '.json')])]
      command(process.execPath, [tools['build-ok170-g0-package.mjs'].path, ...args], { env, cwd: config.reviewedCheckout })
      records[name] = verifyPackage(original, config, checkpoint, ownership, tools)
      deviations[name] = rehearsalCopy(original, join(stage, 'rehearsal-packages', name), config.oidc.clientId)
    }
    generateOverlay(config, join(stage, 'overlay'), env)
    verifyToolBindings(config, tools)
    writeFileSync(join(stage, 'package-record.json'), prettyJson({ packages: records, tools }), { mode: 0o600, flag: 'wx' })
    writeFileSync(join(stage, 'deviation-proof.json'), prettyJson(deviations), { mode: 0o600, flag: 'wx' })
    writeSums(stage)
    scanSecrets(stage, config)
    // Relative overlay bases have the same depth after the staging directory is renamed.
    renameSync(stage, output)
    return { packages: records, tools, overlay: join(output, 'overlay'), verifier: tools['verify-ok-shared-readonly.sh'].path, gate: tools['ok170-gates.mjs'].path }
  } catch (error) {
    let diagnostic = error.diagnostic || ''
    try { scanText(diagnostic, config) } catch { diagnostic = '[diagnostic withheld: secret scan rejected]' }
    const refusal = new Error(error.message.startsWith('STOP ') ? error.message : 'STOP package operation failed')
    refusal.staging = stage // guard: package-retained
    refusal.diagnostic = diagnostic
    throw refusal
  }
}
