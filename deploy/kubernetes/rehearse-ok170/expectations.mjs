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
const alwaysAdmitted = (recoveryStatus) => ['WITHDRAW', 'WITHDRAW_RESTORE', 'EMERGENCY_P_MANIFEST', 'EMERGENCY_C_MANIFEST', ...(recoveryStatus === 'rendered' ? recoveryArtifacts : [])]
export const readmissionGates = ['g1', 'g2r', 'g3-withdraw', 'g3-rollback', 'g3-forward', 'g3-restore', 're', 'rb']
export const readmissionPairs = { P1_MANIFEST: ['P0_MANIFEST'], P0_MANIFEST: ['P1_MANIFEST'], C1_UPGRADE: ['C0_ROLLBACK'], C1_FORWARD: ['C0_ROLLBACK'], C0_ROLLBACK: ['C1_FORWARD'], SAME_EPOCH_CONTROL: ['SAME_EPOCH_RESTORE'], WITHDRAW: ['WITHDRAW_RESTORE'] }
/** A7 / L223: what is re-admitted at the start of gate `step`, i.e. against the state the previous step leaves. */
export function readmissionRequired(step, recoveryStatus) {
  if (!readmissionGates.includes(step.phase) || (step.phase === 'rb' && recoveryStatus !== 'rendered')) return []
  return [...new Set([...alwaysAdmitted(recoveryStatus), ...step.applies, ...step.applies.flatMap((a) => readmissionPairs[a] ?? [])])]
}
// Admissions evaluated at the state after `here`'s applies: its non-applied admits (top-level files), its applied
// re-admissions (post-apply/ files), and the next step's first scheduled artifact (admitted at that same state).
const postState = (here, next) => new Set([...here.admits.filter((a) => !here.applies.includes(a)), ...here.readmit.filter((a) => here.applies.includes(a)), ...next.applies.slice(0, 1)])
export function assertReadmission(plan, recoveryStatus) {
  for (const [i, here] of plan.slice(0, -1).entries()) {
    const covered = postState(here, plan[i + 1])
    for (const a of readmissionRequired(plan[i + 1], recoveryStatus)) if (!covered.has(a)) stop(`readmission coverage ${here.phase} ${a}`) // guard: exp-readmission
  }
  return plan
}
/** Each scheduled artifact is admitted and applied before the next admission. */
export function checkpointPlan(recoveryStatus) {
  if (!['blocked', 'rendered'].includes(recoveryStatus)) stop('recovery status') // guard: exp-recovery
  const always = alwaysAdmitted(recoveryStatus)
  const plan = [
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
  // readmit = required(next gate) minus what this step already admits at its post-apply state, minus next.applies[0].
  // Applied members are written as <phase>/post-apply/<A>; the others join this step's admits (top-level = post state).
  for (const [i, here] of plan.entries()) {
    const next = plan[i + 1], covered = next ? postState({ ...here, readmit: [] }, next) : new Set()
    here.readmit = next ? readmissionRequired(next, recoveryStatus).filter((a) => !covered.has(a)) : []
    here.admits = [...new Set([...here.admits, ...here.readmit.filter((a) => !here.applies.includes(a))])]
  }
  return assertReadmission(plan, recoveryStatus)
}
// Which rehearsal package each phase reads its artifacts from. One mapping for the oracle (expectations-server.mjs),
// the binding verifier (binding.mjs) and the phase runner.
export function phasePackage(phase) {
  return phase === 'p0' ? 'g0-pre-h' : ['g2r', 'g3-withdraw', 're', 'rb'].includes(phase) ? 'post-upgrade' : phase === 'g3-forward' ? 'rollback' : phase === 'g3-restore' ? 'forward' : 'g0-post-h'
}
/** b1: phase -> artifact -> package for every artifact a phase applies, admits or re-admits; plus G0's undo dry-run
 * (procedure L187, at P0), H (PH) and the PU undo check. */
export function bindingPlan(recoveryStatus) {
  const plan = {}
  for (const step of checkpointPlan(recoveryStatus)) {
    plan[step.phase] = Object.fromEntries([...new Set([...step.applies, ...step.admits, ...step.readmit])].sort().map((a) => [a, phasePackage(step.phase)]))
  }
  plan.p0.HANDOVER_UNDO_ARTIFACT = 'g0-pre-h'
  plan.ph = { HANDOVER_ARTIFACT: 'g0-post-h' }
  plan.pu = { HANDOVER_UNDO_ARTIFACT: 'g0-post-h', WITHDRAW: 'g0-pre-h' }
  return plan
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
  // Any '/'-separated key (recovery/..., post-apply/..., post-apply/recovery/...) nests; walk() checks every segment.
  const nest = (entries) => entries.reduce((o, [n, x]) => { const parts = n.split('/'); let t = o; for (const s of parts.slice(0, -1)) t = Object.hasOwn(t, s) ? t[s] : (t[s] = Object.create(null)); t[parts.at(-1)] = x; return o }, Object.create(null))
  if (tree.expectations) tree.expectations = Object.fromEntries(Object.entries(tree.expectations).map(([p, v]) => [p, p.endsWith('.json') ? v : nest(Object.entries(v))]))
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

