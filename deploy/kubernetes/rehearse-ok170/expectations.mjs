import { isDeepStrictEqual as equal } from 'node:util'
import { createHash } from 'node:crypto'
import { mkdirSync, chmodSync, lstatSync, writeFileSync, rmSync } from 'node:fs'
import { resolve, dirname, join } from 'node:path'

const record = (x) => x !== null && typeof x === 'object' && !Array.isArray(x)
const stop = (reason) => { throw new Error(`STOP expectations ${reason}`) }
const stable = (x) => Array.isArray(x) ? x.map(stable) : record(x) ? Object.fromEntries(Object.keys(x).sort().map((k) => [k, stable(x[k])])) : x
export const expectationBytes = (x) => JSON.stringify(stable(x), null, 2) + '\n'
const esc = (x) => x.replaceAll('~', '~0').replaceAll('/', '~1')
const absent = Symbol('absent')
// Mirrors ok170-gates.mjs:77-104. Arrays use numeric JSON pointers in gate deltas.
export function projection(x) {
  const out = { metadata: {} }
  for (const k of ['spec', 'data', 'binaryData', 'immutable']) if (Object.hasOwn(x, k)) out[k] = x[k]
  for (const k of ['labels', 'annotations', 'finalizers', 'ownerReferences']) if (Object.hasOwn(x.metadata, k)) out.metadata[k] = x.metadata[k]
  return out
}
function differences(a, b, path = '') {
  if (equal(a, b)) return []
  const branch = (v) => record(v) || Array.isArray(v)
  if ((branch(a) || a === absent) && (branch(b) || b === absent) && (a === absent || b === absent || Array.isArray(a) === Array.isArray(b))) {
    const keys = [...new Set([...Object.keys(a === absent ? {} : a), ...Object.keys(b === absent ? {} : b)])]
    if (keys.length) return keys.flatMap((k) => differences(a !== absent && Object.hasOwn(a, k) ? a[k] : absent, b !== absent && Object.hasOwn(b, k) ? b[k] : absent, `${path}/${esc(k)}`))
  }
  return [path]
}
function at(x, path) {
  for (const k of path.slice(1).split('/').map((s) => s.replaceAll('~1', '/').replaceAll('~0', '~'))) {
    if ((!record(x) && !Array.isArray(x)) || !Object.hasOwn(x, k)) return absent
    x = x[k]
  }
  return x
}
export function gateDelta(before, after) {
  const a = projection(before), b = projection(after)
  // Bidirectional, exactly-one coverage rule: ok170-gates.mjs:433-440.
  return [...new Set([...differences(a, b), ...differences(b, a)])].sort().map((path) => at(b, path) === absent ? { path, deleted: true } : { path, value: at(b, path) })
}
export const unscheduledArtifacts = ['HANDOVER_ARTIFACT', 'HANDOVER_UNDO_ARTIFACT', 'EMERGENCY_C_RETRY', 'C1_UPGRADE_CONFIGMAP']
export const recoveryArtifacts = ['recovery/bootstrap-deployment', 'recovery/post-recovery-deployment']
const paired = ['P1_MANIFEST', 'C1_UPGRADE', 'P0_MANIFEST', 'C0_ROLLBACK']
/** Each scheduled artifact is admitted and applied before the next admission. */
export function checkpointPlan(recoveryStatus) {
  if (!['blocked', 'rendered'].includes(recoveryStatus)) stop('recovery status') // guard: exp-recovery
  const always = ['WITHDRAW', 'WITHDRAW_RESTORE', 'EMERGENCY_P_MANIFEST', 'EMERGENCY_C_MANIFEST', ...(recoveryStatus === 'rendered' ? recoveryArtifacts : [])]
  return [
    // L179: "Pass Q1-Q9 and every non-forced admission unaffected by H: P1_MANIFEST, C1_UPGRADE, their restorations, all Recovery E Deployment artifacts (including the two Console recovery renders), and the Ingress and ConfigMap checks. The pre-H package excludes WITHDRAW, WITHDRAW_RESTORE and the Recovery E admission sequence that depends on them."
    ['p0', [...paired, 'EMERGENCY_P_MANIFEST', 'EMERGENCY_C_MANIFEST', ...(recoveryStatus === 'rendered' ? recoveryArtifacts : [])], []],
    ['p0b', paired, []],
    ['g1', paired, ['P1_MANIFEST', 'C1_UPGRADE']],
    ['g2r', ['SAME_EPOCH_CONTROL', 'SAME_EPOCH_RESTORE'], ['SAME_EPOCH_CONTROL', 'SAME_EPOCH_RESTORE']],
    ['g3-withdraw', ['P0_MANIFEST', 'C0_ROLLBACK', 'P1_MANIFEST', 'C1_FORWARD'], ['WITHDRAW']],
    ['g3-rollback', ['P0_MANIFEST', 'C0_ROLLBACK', 'P1_MANIFEST', 'C1_FORWARD'], ['P0_MANIFEST', 'C0_ROLLBACK']],
    ['g3-forward', ['P1_MANIFEST', 'C1_FORWARD', 'P0_MANIFEST', 'C0_ROLLBACK'], ['P1_MANIFEST', 'C1_FORWARD']],
    ['g3-restore', [], ['WITHDRAW_RESTORE']],
    ['re', ['P0_MANIFEST', 'C0_ROLLBACK'], ['WITHDRAW', 'EMERGENCY_P_MANIFEST', 'EMERGENCY_C_MANIFEST', 'WITHDRAW_RESTORE']],
    ...(recoveryStatus === 'rendered' ? [['rb', [], ['WITHDRAW', ...recoveryArtifacts, 'WITHDRAW_RESTORE']]] : []),
  ].map(([phase, admits, applies]) => ({ phase, admits: [...new Set([...admits, ...(phase === 'p0' ? [] : always)])], applies }))
}
/** A new output directory only. All names originate from the result tree, never argv. */
export function writeExpectations(dir, result) {
  dir = resolve(dir)
  for (let p = dir; ; p = dirname(p)) {
    const stat = lstatSync(p, { throwIfNoEntry: false })
    if (stat?.isSymbolicLink()) stop('symlink output') // guard: exp-writer-link
    if (p === dir && stat) stop('output exists') // guard: exp-writer-exists
    if (p === dirname(p)) break
  }
  if (!record(result) || !Object.keys(result).length || Object.keys(result).some((k) => !['inputs', 'expectations'].includes(k))) stop('output roots') // guard: exp-writer-roots
  const files = new Map()
  function walk(value, prefix) {
    if (!record(value)) stop('output tree') // guard: exp-writer-tree
    for (const [name, child] of Object.entries(value)) {
      if (!/^[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*$/.test(name) || name === 'SHA256SUMS') stop('output name') // guard: exp-writer-name
      const path = prefix ? `${prefix}/${name}` : name
      if (name.endsWith('.json')) files.set(path, expectationBytes(child))
      else if (['deltas', 'allowlist', 'release-selected', 'undo-selected', 'pre-h-allowlist', 'post-h-allowlist'].includes(name)) files.set(path + '.json', expectationBytes(child))
      else walk(child, path)
    }
  }
  const tree = { ...result }
  if (tree.expectations) tree.expectations = Object.fromEntries(Object.entries(tree.expectations).map(([p, v]) => [p, p.endsWith('.json') ? v : Object.entries(v).reduce((o, [n, x]) => { if (n.startsWith('recovery/')) (o.recovery ??= {})[n.slice(9)] = x; else o[n] = x; return o }, {})]))
  walk(tree, '')
  let created = false
  try {
    mkdirSync(dir, { mode: 0o700 }); created = true; chmodSync(dir, 0o700)
    const dirs = new Set([dir])
    for (const [name, bytes] of [...files].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) {
      const target = join(dir, name)
      const parents = []; for (let p = dirname(target); !dirs.has(p); p = dirname(p)) parents.unshift(p)
      for (const p of parents) { mkdirSync(p, { mode: 0o700 }); chmodSync(p, 0o700); dirs.add(p) }
      writeFileSync(target, bytes, { flag: 'wx', mode: 0o600 }); chmodSync(target, 0o600)
    }
    for (const root of Object.keys(tree)) {
      const sums = [...files].filter(([p]) => p.startsWith(root + '/')).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([p, bytes]) => `${createHash('sha256').update(bytes).digest('hex')}  ./${p.slice(root.length + 1)}\n`).join('')
      const path = join(dir, root, 'SHA256SUMS'); writeFileSync(path, sums, { flag: 'wx', mode: 0o600 }); chmodSync(path, 0o600)
    }
  } catch { if (created) rmSync(dir, { recursive: true, force: true }); stop('write failed') }
}

