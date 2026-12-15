import { accessSync, constants, lstatSync, readFileSync } from 'node:fs'
import { isAbsolute, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isIP } from 'node:net'
import { isRecord, refuseSymlinkAncestors, sha256, stop } from './common.mjs'

export const context = 'ok-shared-admin@ok-shared'
export const origin = 'https://console.ok-shared.internal'
const profiles = new Map([
  ['ok-shared', { context, origin,
    uidSha256: 'f276b4affd9a03dd1ae3d86d57ae7bf877e9fffc4fcdd09ee76c5a7f00f43c15' }],
  ['ok170-rehearsal', { context: 'ok170-rehearsal-admin@ok170-rehearsal', origin,
    uidSha256: 'ba54c6c1b3215d088b470c3018282c6b77473344a3c46754b03ab0f8eaf88808' }],
])
const worktree = fileURLToPath(new URL('../../../', import.meta.url))
export const namespace = 'openkubes-console'
export const digest = /^[a-f0-9]{64}$/
const isText = (value) => typeof value === 'string' && value.trim().length > 0
const id = (value) => typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value)

const requireConfig = (condition, reason) => { if (!condition) stop('live-config', reason) }
function exact(value, keys, reason) {
  // guard: live-config-exact
  requireConfig(isRecord(value) && Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key)), reason)
}
function local(value, directory = false) {
  // guard: live-config-absolute
  requireConfig(isText(value) && isAbsolute(value) && value === resolve(value) && !/[\u0000-\u001f\u007f]/.test(value), 'absolute canonical path required')
  // guard: live-config-symlink-ancestors
  refuseSymlinkAncestors(value, 'live-config')
  const stat = lstatSync(value, { throwIfNoEntry: false })
  // guard: live-config-regular
  requireConfig(directory ? stat?.isDirectory() : stat?.isFile(), directory ? 'directory absent or symlink' : 'file absent or symlink')
  return stat
}

function httpsServer(value) {
  if (typeof value !== 'string') return false
  try {
    const url = new URL(value)
    return url.protocol === 'https:' && !url.username && !url.password && url.origin === value
  } catch { return false }
}

export function checkOperator(config, key) {
  const file = config[key]
  const stat = local(file)
  requireConfig(stat.uid === process.getuid(), 'operator executable owner') // guard: live-config-operator-owner
  requireConfig((stat.mode & 0o022) === 0, 'operator executable group/world writable') // guard: live-config-operator-mode
  requireConfig(relative(worktree, file).startsWith('../'), 'operator executable must be outside the worktree') // guard: live-config-operator-worktree
  requireConfig((stat.mode & 0o100) !== 0, 'operator file is not executable') // guard: live-config-operator-execute
  accessSync(file, constants.X_OK)
  const expected = config[key + 'Sha256']
  requireConfig(typeof expected === 'string' && digest.test(expected) && sha256(readFileSync(file)) === expected,
    'operator executable hash mismatch') // guard: live-config-operator-hash
}

export function timestamp(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z$/.test(value)) return NaN
  const ms = Date.parse(value)
  return Number.isFinite(ms) && new Date(ms).toISOString() === value.replace(/Z$/, value.includes('.') ? 'Z' : '.000Z') ? ms : NaN
}

export function loadLiveConfig(path, pins = profiles) {
  const absolute = resolve(path)
  local(absolute)
  const config = JSON.parse(readFileSync(absolute, 'utf8'))
  const extension = isRecord(config) && (Object.hasOwn(config, 'recoveryWindowEndsAt') || Object.hasOwn(config, 'recoveryApprovalRef'))
  exact(config, [
    'target', 'windowId', 'windowEndsAt', 'context', 'expectedServer', 'kubeSystemUid', 'origin', 'ingressAddress', 'ingressCaFile',
    'oidc', 'packageDirectory', 'packageManifestSha256', 'applyCommand', 'applyCommandSha256', 'verifyCommand', 'verifyCommandSha256', 'evidenceDirectory', 'clusterId', 'evidenceId',
    ...(extension ? ['recoveryWindowEndsAt', 'recoveryApprovalRef'] : []),
  ], 'keys')
  // guard: live-config-https
  requireConfig(httpsServer(config.expectedServer) && isIP(config.ingressAddress) !== 0, 'HTTPS server and ingress address')
  const target = pins.get(config.target)
  requireConfig(target && config.context === target.context && config.origin === target.origin
    && typeof config.kubeSystemUid === 'string'
    && sha256(config.kubeSystemUid) === target.uidSha256, 'target pins') // guard: live-config-target
  requireConfig(id(config.windowId) && Number.isFinite(timestamp(config.windowEndsAt)), 'window ID and UTC end required') // guard: live-config-window
  if (extension) {
    const end = timestamp(config.windowEndsAt), recoveryEnd = timestamp(config.recoveryWindowEndsAt)
    requireConfig(recoveryEnd > end && recoveryEnd <= end + 7200000, 'invalid recovery window extension') // guard: live-config-recovery-window
    requireConfig(isText(config.recoveryApprovalRef), 'invalid recovery approval reference') // guard: live-config-recovery-approval
  }
  // guard: live-config-ids
  requireConfig(id(config.clusterId) && id(config.evidenceId), 'view IDs')
  exact(config.oidc, ['caFile', 'testIdentitiesFile'], 'OIDC keys')
  for (const file of [config.ingressCaFile, config.oidc.caFile, config.oidc.testIdentitiesFile]) local(file)
  checkOperator(config, 'applyCommand')
  checkOperator(config, 'verifyCommand')
  local(config.packageDirectory, true)
  // guard: live-config-private
  requireConfig((local(config.evidenceDirectory, true).mode & 0o077) === 0, 'evidence directory must be private')
  const identities = JSON.parse(readFileSync(config.oidc.testIdentitiesFile, 'utf8'))
  // guard: live-config-identity-count
  requireConfig(Array.isArray(identities) && identities.length === 2, 'exactly two identities')
  for (const identity of identities) {
    exact(identity, ['kind', 'username', 'password'], 'identity keys')
    // guard: live-config-identity-credentials
    requireConfig(isText(identity.username) && isText(identity.password), 'identity credentials')
  }
  // guard: live-config-identity-kinds
  requireConfig(new Set(identities.map(({ kind }) => kind)).size === 2 && identities.every(({ kind }) => ['mapped', 'unmapped'].includes(kind))
    && identities[0].username !== identities[1].username, 'one mapped and one unmapped identity')

  const manifest = join(config.packageDirectory, 'MANIFEST.sha256')
  local(manifest)
  const bytes = readFileSync(manifest)
  // guard: live-config-manifest
  requireConfig(digest.test(config.packageManifestSha256) && sha256(bytes) === config.packageManifestSha256, 'package manifest pin')
  const files = new Set()
  for (const line of bytes.toString('utf8').trimEnd().split('\n')) {
    const entry = /^([a-f0-9]{64})  (?:\.\/)?([\w.-]+(?:\/[\w.-]+)*)$/.exec(line)
    // guard: live-config-manifest-entry
    requireConfig(entry && !entry[2].split('/').some((part) => part === '.' || part === '..') && !files.has(entry[2]), 'manifest entry')
    const file = join(config.packageDirectory, entry[2])
    local(file)
    // guard: live-config-artifact-hash
    requireConfig(sha256(readFileSync(file)) === entry[1], 'package file hash')
    files.add(entry[2])
  }
  function approvedJson(name) {
    // guard: live-config-approved-input
    requireConfig(files.has(name), 'required approved input')
    return JSON.parse(readFileSync(join(config.packageDirectory, name), 'utf8'))
  }
  return {
    ...config, live: true, mapped: identities.findIndex(({ kind }) => kind === 'mapped'), files,
    objects: approvedJson('admission-matrix/index.json').objects,
    selectors: approvedJson('admission-matrix/observed-state-producer-service/states.json'),
  }
}
