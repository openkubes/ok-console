// Shared helpers for the rehearsal modules.
import { createHash } from 'node:crypto'
import { readFileSync, readdirSync, lstatSync, writeFileSync, chmodSync } from 'node:fs'
import { join, dirname } from 'node:path'

/** Pre-change refusal: `STOP <scope> <reason>` (exit 2 at the CLI unless the error carries OK170_PHASE_STOP). */
export function stop(scope, reason) { throw new Error(`STOP ${scope} ${reason}`) }
export const sleepSync = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
export const isRecord = (x) => x !== null && typeof x === 'object' && !Array.isArray(x)
export const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex')
export const prettyJson = (value) => JSON.stringify(value, null, 2) + '\n'

/** Refuses when any existing ancestor of path (excluding path itself) is a symlink. */
export function refuseSymlinkAncestors(path, scope) {
  for (let p = dirname(path); ; p = dirname(p)) {
    if (lstatSync(p, { throwIfNoEntry: false })?.isSymbolicLink()) stop(scope, 'symlink output') // guard: common-symlink-ancestor
    if (p === dirname(p)) return
  }
}

/** Regular files under root, relative path -> bytes, sorted. Symlinks and special files refuse. */
export function regularTree(root, scope) {
  if (!lstatSync(root, { throwIfNoEntry: false })?.isDirectory()) stop(scope, 'tree absent') // guard: common-tree-root
  const out = new Map()
  const walk = (prefix) => {
    for (const name of readdirSync(join(root, prefix)).sort()) {
      const path = prefix ? `${prefix}/${name}` : name, stat = lstatSync(join(root, path))
      if (stat.isDirectory()) walk(path)
      else if (stat.isFile()) out.set(path, readFileSync(join(root, path)))
      else stop(scope, 'non-regular output') // guard: common-tree-regular
    }
  }
  walk('')
  return out
}

/** New private file only (`wx`, 0600). */
export function writePrivateJson(path, value) {
  writeFileSync(path, prettyJson(value), { flag: 'wx', mode: 0o600 })
  chmodSync(path, 0o600)
}

export class ProcedureStop extends Error {
  constructor(phase, reason) {
    super(`STOP ${phase} ${reason}`)
    this.code = 'OK170_PHASE_STOP'
  }
}

export class AbortRoutingStop extends ProcedureStop {}

export function phaseStop(phase, reason) { throw new ProcedureStop(phase, reason) }

export class ProcedureRefusal extends Error {}
export function refusal(phase, reason, changed = false) {
  if (changed) phaseStop(phase, reason)
  throw new ProcedureRefusal(`STOP ${phase} ${reason}`)
}
