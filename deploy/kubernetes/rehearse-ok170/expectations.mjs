import { isDeepStrictEqual as equal } from 'node:util'
import { createHash } from 'node:crypto'
import { mkdirSync, chmodSync, lstatSync, writeFileSync, rmSync } from 'node:fs'
import { resolve, dirname, join } from 'node:path'

const live = 'ok-172-live', breakglass = 'ok-173-breakglass'
const service = 'Service/observed-state-producer'
const record = (x) => x !== null && typeof x === 'object' && !Array.isArray(x)
const stop = (reason) => { throw new Error(`STOP expectations ${reason}`) }
const stable = (x) => Array.isArray(x) ? x.map(stable) : record(x) ? Object.fromEntries(Object.keys(x).sort().map((k) => [k, stable(x[k])])) : x
export const expectationBytes = (x) => JSON.stringify(stable(x), null, 2) + '\n'
const key = (x) => JSON.stringify(x)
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
const mapLists = new Set(['containers', 'initContainers', 'env', 'ports', 'volumes', 'volumeMounts'])
function leaves(value, path = [], out = new Map(), where = '') {
  if (Array.isArray(value) && mapLists.has(path.at(-1))) {
    const names = value.map((v) => v?.name)
    if (names.some((n) => typeof n !== 'string' || !n) || new Set(names).size !== names.length) stop(`unsupported ${where}/${path.join('/')}`) // guard: exp-list-map
    for (const item of value) leaves(item, [...path, { name: item.name }], out, where)
  } else if (Array.isArray(value)) {
    out.set(key(path), { path, value })
  } else if (record(value) && Object.keys(value).length) {
    for (const [k, v] of Object.entries(value)) leaves(v, [...path, k], out, where)
  } else if (path.length && !(record(value) && path.length === 1 && path[0] === 'metadata')) out.set(key(path), { path, value })
  return out
}
function fields(tree, path = [], out = []) {
  if (!record(tree)) stop('invalid fieldsV1') // guard: exp-fields-shape
  for (const [token, child] of Object.entries(tree)) {
    if (token === '.') {
      if (!record(child) || Object.keys(child).length) stop('invalid fieldsV1 dot') // guard: exp-fields-dot
      continue
    }
    let part
    if (token.startsWith('f:') && token.length > 2) part = token.slice(2)
    else if (token.startsWith('k:')) {
      try { part = JSON.parse(token.slice(2)) } catch { stop('invalid fieldsV1 key') }
      if (!record(part) || Object.keys(part).length !== 1 || typeof part.name !== 'string') stop(`unsupported fieldsV1 ${token}`) // guard: exp-fields-key
    } else {
      stop(`unsupported fieldsV1 ${token}`) // guard: exp-fields-token
    }
    const next = [...path, part]
    if (record(child) && Object.keys(child).filter((k) => k !== '.').length === 0) out.push(next)
    else fields(child, next, out)
  }
  return out
}
const prefix = (a, b) => a.length <= b.length && a.every((p, i) => equal(p, b[i]))
function owners(object) {
  const entries = object.metadata.managedFields
  if (!Array.isArray(entries) || !entries.length) stop(`missing managedFields ${object.kind}/${object.metadata.name}`) // guard: exp-ownership
  const identities = entries.map((e) => key([e?.manager, e?.operation, e?.apiVersion, e?.subresource ?? '']))
  if (new Set(identities).size !== identities.length) stop('duplicate managedFields') // guard: exp-owner-duplicate
  return entries.flatMap((entry) => {
    if (!record(entry) || typeof entry.manager !== 'string' || !entry.manager.trim() || typeof entry.apiVersion !== 'string' || !entry.apiVersion || (entry.subresource !== undefined && typeof entry.subresource !== 'string') || !['Apply', 'Update'].includes(entry.operation) || entry.fieldsType !== 'FieldsV1' || !record(entry.fieldsV1)) stop('invalid managedFields') // guard: exp-owner-entry
    return fields(entry.fieldsV1).map((path) => ({ ...entry, path }))
  })
}
function fieldTree(paths) {
  const root = {}
  for (const path of paths) {
    let node = root
    for (const p of path) node = node[typeof p === 'string' ? `f:${p}` : `k:${key(p)}`] ??= {}
  }
  return root
}
function materialize(entries) {
  const root = {}
  for (const { path, value } of entries.values()) {
    let node = root
    path.forEach((p, i) => {
      if (record(p)) {
        let child = node.find((v) => v.name === p.name)
        if (!child) { child = { name: p.name }; node.push(child) }
        node = child
      } else if (i === path.length - 1) node[p] = structuredClone(value)
      else node = node[p] ??= record(path[i + 1]) ? [] : {}
    })
  }
  return root
}
function objectId(object) {
  if (!record(object) || !['Deployment', 'Service', 'ConfigMap', 'Ingress'].includes(object.kind) || typeof object.apiVersion !== 'string' || !/^[a-z0-9][a-z0-9.-]*$/.test(object.metadata?.name ?? '') || object.metadata?.namespace !== 'openkubes-console') stop('invalid object identity') // guard: exp-identity
  return `${object.kind}/${object.metadata.name}`
}
function inventory(objects) {
  if (!Array.isArray(objects) || !objects.length) stop('invalid objects') // guard: exp-objects
  const out = new Map()
  for (const object of objects) {
    const id = objectId(object)
    if (out.has(id)) stop(`duplicate object ${id}`) // guard: exp-duplicate
    owners(object)
    out.set(id, structuredClone(object))
  }
  return out
}
/** Narrow offline SSA, non-forced ok-172-live, matching gate :416. Never fills defaults. */
export function applyExpected(before, artifact, where = 'input') {
  if (objectId(before) !== objectId(artifact) || before.apiVersion !== artifact.apiVersion) stop(`artifact identity ${where}`) // guard: exp-artifact-identity
  const ownership = owners(before)
  const old = leaves(projection(before), [], new Map(), where), desired = leaves(projection(artifact), [], new Map(), where)
  const conflicts = []
  for (const entry of desired.values()) {
    if (!equal(old.get(key(entry.path))?.value, entry.value)) {
      const others = ownership.filter((o) => o.manager !== live && !o.subresource && (prefix(o.path, entry.path) || prefix(entry.path, o.path)))
      for (const o of others) conflicts.push({ path: entry.path, manager: o.manager })
    }
  }
  if (conflicts.length) return { rejection: 'conflict', conflicts: stable(conflicts) }
  for (const [k, entry] of old) {
    const owned = ownership.filter((o) => !o.subresource && prefix(o.path, entry.path))
    if (!desired.has(k) && owned.some((o) => o.manager === live && o.operation === 'Apply') && owned.every((o) => o.manager === live)) old.delete(k)
  }
  for (const [k, entry] of desired) old.set(k, entry)
  const projected = materialize(old)
  const after = { apiVersion: before.apiVersion, kind: before.kind, ...projected, metadata: { ...before.metadata, ...projected.metadata } }
  for (const k of ['labels', 'annotations', 'finalizers', 'ownerReferences']) if (!Object.hasOwn(projected.metadata ?? {}, k)) delete after.metadata[k]
  after.metadata.managedFields = [...before.metadata.managedFields.filter((e) => e.manager !== live || e.subresource), { manager: live, operation: 'Apply', apiVersion: before.apiVersion, fieldsType: 'FieldsV1', fieldsV1: fieldTree([...desired.values()].map((e) => e.path)) }]
  return { object: after, delta: gateDelta(before, after) }
}
function handover(objects) {
  const out = structuredClone([...objects.values()])
  const svc = out.find((o) => objectId(o) === service)
  const adopted = owners(svc).filter((e) => [live, breakglass].includes(e.manager) && e.operation === 'Apply' && !e.subresource).map((e) => e.path)
  svc.metadata.managedFields = [...svc.metadata.managedFields.filter((e) => !([live, breakglass].includes(e.manager) && e.operation === 'Apply' && !e.subresource)), { manager: live, apiVersion: svc.apiVersion, operation: 'Apply', fieldsType: 'FieldsV1', fieldsV1: fieldTree(adopted) }]
  return new Map(out.map((o) => [objectId(o), o]))
}
function selected(seed) {
  const svc = seed.get(service)
  const entries = svc?.metadata.managedFields.filter((e) => e.manager === breakglass && e.operation === 'Apply' && !e.subresource)
  if (entries?.length !== 1) stop('seed breakglass Apply required') // guard: exp-selected
  fields(entries[0].fieldsV1)
  const paths = []
  function walk(node, path) {
    if (!Object.keys(node).length || Object.hasOwn(node, '.')) paths.push(path)
    for (const [token, child] of Object.entries(node)) if (token !== '.') walk(child, [...path, token.startsWith('k:') ? `k:${key(stable(JSON.parse(token.slice(2))))}` : token])
  }
  walk(entries[0].fieldsV1, [])
  return paths.sort((a, b) => key(a).localeCompare(key(b), 'en'))
}
const requiredOwners = (post) => (post ? [live] : [live, breakglass]).map((manager) => ({ manager, operation: 'Apply', required: true }))
/** seed: recorded disposable objects; render: rehearsal overlay objects (no live reads).
 * Call once per ownership, then combine as {inputs: {'pre-h': pre, 'post-h': post}}.
 */
export function verifierInputs(seed, render, ownership) {
  if (!['pre-h', 'post-h'].includes(ownership)) stop('ownership') // guard: exp-input-phase
  const snapshots = inventory(seed), paths = selected(snapshots)
  const state = ownership === 'post-h' ? handover(snapshots) : snapshots
  if (!Array.isArray(render) || !render.length) stop('invalid render') // guard: exp-render
  const deltas = {}, allowlist = {}, seen = new Set()
  for (const artifact of render) {
    const id = objectId(artifact)
    if (seen.has(id) || !state.has(id)) stop(`render inventory ${id}`) // guard: exp-render-inventory
    seen.add(id)
    const result = applyExpected(state.get(id), artifact, `verifier/${id}`)
    if (result.rejection) stop(`verifier conflict ${id}`) // guard: exp-verifier-conflict
    deltas[id] = result.delta
    allowlist[id] = [...new Map(state.get(id).metadata.managedFields.map((e) => [key([e.manager, e.operation, e.subresource ?? '']), { manager: e.manager, operation: e.operation, ...(e.subresource ? { subresource: e.subresource } : {}), required: true }])).values()]
  }
  if (!seen.has(service) || (ownership === 'pre-h' && deltas[service].length)) stop('pre-h Service delta') // guard: exp-pre-service
  if (!equal(allowlist[service].map((e) => key(e)).sort(), requiredOwners(ownership === 'post-h').map((e) => key(e)).sort())) stop('Service ownership') // guard: exp-service-owners
  allowlist[service] = requiredOwners(ownership === 'post-h')
  return { deltas, allowlist, 'release-selected': { [service]: { manager: live, paths } }, 'undo-selected': { [service]: { manager: breakglass, paths } }, 'pre-h-allowlist': { [service]: requiredOwners(false) }, 'post-h-allowlist': { [service]: requiredOwners(true) } }
}
export const unscheduledArtifacts = ['HANDOVER_ARTIFACT', 'HANDOVER_UNDO_ARTIFACT', 'EMERGENCY_C_RETRY', 'C1_UPGRADE_CONFIGMAP']
const base = ['P1_MANIFEST', 'C1_UPGRADE', 'P0_MANIFEST', 'C0_ROLLBACK', 'C1_FORWARD', 'SAME_EPOCH_CONTROL', 'SAME_EPOCH_RESTORE', 'WITHDRAW', 'WITHDRAW_RESTORE', 'EMERGENCY_P_MANIFEST', 'EMERGENCY_C_MANIFEST']
const recovery = ['recovery/bootstrap-deployment', 'recovery/post-recovery-deployment']
/** render is the repo-rendered expected initial state WITH seed-derived managedFields.
 * packages is a map of artifact name (without .json) to parsed repository artifact.
 * Output contains offline snapshots for the independently executed SSA oracle.
 */
export function admissionExpectations(render, packages, recoveryStatus) {
  if (!['blocked', 'rendered'].includes(recoveryStatus)) stop('recovery status') // guard: exp-recovery
  if (!record(packages)) stop('invalid packages') // guard: exp-packages
  for (const name of Object.keys(packages)) if (![...base, ...unscheduledArtifacts, ...recovery].includes(name)) stop(`unknown artifact ${name}`) // guard: exp-unknown
  for (const name of [...base, ...unscheduledArtifacts, ...(recoveryStatus === 'rendered' ? recovery : [])]) if (!record(packages[name])) stop(`missing artifact ${name}`) // guard: exp-missing
  let state = inventory(render)
  selected(state)
  for (const [name, artifact] of Object.entries(packages)) {
    const id = objectId(artifact)
    if (!state.has(id)) stop(`unsupported artifact ${name}/${id}`) // guard: exp-artifact-target
  }
  const expectations = {}, checkpoints = {}
  const always = ['WITHDRAW', 'WITHDRAW_RESTORE', 'EMERGENCY_P_MANIFEST', 'EMERGENCY_C_MANIFEST', ...(recoveryStatus === 'rendered' ? recovery : [])]
  const plan = [
    ['p0', ['P0_MANIFEST', 'P1_MANIFEST', 'C1_UPGRADE'], []],
    ['p0b', ['P0_MANIFEST', 'P1_MANIFEST', 'C1_UPGRADE'], []],
    ['g1', ['P1_MANIFEST', 'C1_UPGRADE', 'P0_MANIFEST', 'C0_ROLLBACK'], ['P1_MANIFEST', 'C1_UPGRADE']],
    ['g2r', ['SAME_EPOCH_CONTROL', 'SAME_EPOCH_RESTORE'], ['SAME_EPOCH_CONTROL', 'SAME_EPOCH_RESTORE']],
    ['g3-withdraw', ['P0_MANIFEST', 'C0_ROLLBACK', 'P1_MANIFEST', 'C1_FORWARD'], ['WITHDRAW']],
    ['g3-rollback', ['P0_MANIFEST', 'C0_ROLLBACK', 'P1_MANIFEST', 'C1_FORWARD'], ['P0_MANIFEST', 'C0_ROLLBACK']],
    ['g3-forward', ['P1_MANIFEST', 'C1_FORWARD', 'P0_MANIFEST', 'C0_ROLLBACK'], ['P1_MANIFEST', 'C1_FORWARD']],
    ['g3-restore', [], ['WITHDRAW_RESTORE']],
    ['re', ['P0_MANIFEST', 'C0_ROLLBACK'], ['WITHDRAW', 'EMERGENCY_P_MANIFEST', 'EMERGENCY_C_MANIFEST', 'WITHDRAW_RESTORE']],
    ...(recoveryStatus === 'rendered' ? [['rb', [], ['WITHDRAW', ...recovery, 'WITHDRAW_RESTORE']]] : []),
  ]
  for (const [phase, next, applies] of plan) {
    // PH -> PU -> PH changes ownership only. Values are stable; final PH equals PH.
    if (phase === 'p0b') state = handover(state)
    checkpoints[phase] = [...state.values()]
    expectations[phase] = {}
    for (const name of [...new Set([...next, ...always])].sort()) {
      const result = applyExpected(state.get(objectId(packages[name])), packages[name], `${phase}/${name}`)
      expectations[phase][`${name}.${result.rejection ? 'rejection' : 'delta'}.json`] = result.rejection ? { rejection: result.rejection, conflicts: result.conflicts } : result.delta
    }
    for (const name of applies) {
      const id = objectId(packages[name]), result = applyExpected(state.get(id), packages[name], `${phase}/${name}`)
      if (result.rejection) stop(`scheduled conflict ${phase}/${name}`) // guard: exp-scheduled-conflict
      state.set(id, result.object)
    }
  }
  expectations['unscheduled.json'] = { artifacts: unscheduledArtifacts, notAdmitted: recoveryStatus === 'blocked' ? recovery : [] }
  return { expectations, checkpoints }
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
  if (!record(result) || !Object.keys(result).length || Object.keys(result).some((k) => !['inputs', 'expectations', 'checkpoints', 'oracle'].includes(k))) stop('output roots') // guard: exp-writer-roots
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
  // Checkpoints are oracle inputs, serialized as a single file per phase.
  const tree = { ...result }
  if (tree.checkpoints) tree.checkpoints = Object.fromEntries(Object.entries(tree.checkpoints).map(([p, v]) => [p + '.json', v]))
  // Recovery names introduce a directory under each checkpoint.
  for (const root of ['expectations', 'oracle']) if (tree[root]) tree[root] = Object.fromEntries(Object.entries(tree[root]).map(([p, v]) => [p, p.endsWith('.json') ? v : Object.entries(v).reduce((o, [n, x]) => { if (n.startsWith('recovery/')) (o.recovery ??= {})[n.slice(9)] = x; else o[n] = x; return o }, {})]))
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

/** Partial objects used only by the independent server oracle, grouped by seed manager. */
export function oraclePartials(object) {
  const ownership = owners(object), all = leaves(projection(object))
  return object.metadata.managedFields.filter((e) => !e.subresource).map((entry) => {
    if (entry.operation !== 'Apply') stop(`unsupported oracle Update ${entry.manager}`) // guard: exp-oracle-update
    const paths = ownership.filter((o) => o.manager === entry.manager).map((o) => o.path)
    const subset = new Map([...all].filter(([, leaf]) => paths.some((p) => prefix(p, leaf.path))))
    const projected = materialize(subset)
    return { manager: entry.manager, object: { apiVersion: object.apiVersion, kind: object.kind, ...projected, metadata: { ...projected.metadata, name: object.metadata.name, namespace: object.metadata.namespace } } }
  })
}
