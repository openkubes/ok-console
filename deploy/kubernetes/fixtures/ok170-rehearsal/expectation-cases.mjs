import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync, readFileSync, symlinkSync, readdirSync, statSync, existsSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { verifySums } from '../../rehearse-ok170/binding.mjs'
import { serverFixture, conflictStderr, multiConflictStderr, selectorConflictStderr } from './expectation-server-fixture.mjs'
import { timedIdentityRead } from './target-read-cases.mjs'
const reject = (fn, text) => assert.throws(fn, (e) => e.message.includes(`STOP expectations ${text}`))
export const expectationCases = []
const add = (id, fn) => expectationCases.push({ id, fn })
add('exp-recovery', (m) => reject(() => m.checkpointPlan('unknown'), 'recovery status'))
add('exp-writer-link', (m, f) => { const p = join(f.dir, 'link'); symlinkSync(join(f.dir, 'absent'), p); reject(() => m.writeExpectations(p, { inputs: {} }), 'symlink output') })
add('seed-gate-projection', (m) => {
  const projected = {
    spec: { replicas: 1 }, data: { value: 'text' }, binaryData: { value: 'dGV4dA==' }, immutable: false,
    metadata: { labels: { app: 'fixture' }, annotations: { reason: 'fixture' }, finalizers: ['fixture'], ownerReferences: [{ uid: 'fixture' }] },
  }
  const live = { ...projected, kind: 'Fixture', status: {}, metadata: { ...projected.metadata, uid: 'server' } }
  assert.deepEqual(m.seedProjection(live), projected)
})
add('exp-writer-exists', (m, f) => { const p = join(f.dir, 'exists'); mkdirSync(p); reject(() => m.writeExpectations(p, { inputs: {} }), 'output exists') })
add('exp-writer-roots', (m, f) => reject(() => m.writeExpectations(join(f.dir, 'out'), { foreign: {} }), 'output roots'))
add('exp-writer-tree', (m, f) => reject(() => m.writeExpectations(join(f.dir, 'out'), { inputs: [] }), 'output tree'))
add('exp-writer-name', (m, f) => reject(() => m.writeExpectations(join(f.dir, 'out'), { inputs: { '../escape.json': {} } }), 'output name'))
export function assertPrivateTree(root) {
  for (const name of readdirSync(root)) {
    const p = join(root, name), stat = statSync(p)
    assert.equal(stat.mode & 0o777, stat.isDirectory() ? 0o700 : 0o600)
    if (stat.isDirectory()) assertPrivateTree(p)
  }
}
export function treeBytes(root, prefix = '', out = {}) {
  for (const name of readdirSync(join(root, prefix))) {
    const p = join(prefix, name)
    if (statSync(join(root, p)).isDirectory()) treeBytes(root, p, out)
    else out[p] = readFileSync(join(root, p), 'utf8')
  }
  return out
}


const negative = (id, configure, message) => add(id, (m, f) => { const o = serverFixture(m, f.dir); configure(o); reject(o.run, message) })
negative('server-nonce', (o) => { o.options.nonce = '  ' }, 'nonce')
add('server-output', (m, f) => { const o = serverFixture(m, f.dir); mkdirSync(o.output); reject(o.run, 'output exists'); assert.equal(o.calls.length, 0) })
negative('server-success', (o) => { o.fault = 'success-warning' }, 'kubectl failed, stderr or empty stdout')
negative('server-inventory', (o) => { o.render.pop() }, 'render inventory')
negative('server-inventory-namespace', (o) => { o.render.shift() }, 'render inventory')
negative('server-inventory-duplicate', (o) => { o.render.push(o.render.at(-1)) }, 'render inventory')
negative('server-inventory-extra', (o) => { o.render.push({ kind: 'Service', metadata: { name: 'extra', namespace: 'openkubes-console' } }) }, 'render inventory')
negative('server-inventory-malformed', (o) => { delete o.render.at(-1).metadata }, 'render inventory')
negative('server-inventory-foreign', (o) => { o.render.at(-1).metadata.namespace = 'foreign' }, 'render inventory')
add('server-ingress-class', (m, f) => {
  const o = serverFixture(m, f.dir); o.fault = 'ingress-class-exists'
  reject(o.run, 'scratch IngressClass exists or unreadable')
  assert.equal(o.calls.filter((c) => c.args?.[1] === 'IngressClass/ok170-scratch-no-controller').length, 1)
  assert.ok(!o.calls.some((c) => c.args?.[0] === 'create'))
})
negative('server-ingress-class-unreadable', (o) => { o.fault = 'ingress-class-denied' }, 'scratch IngressClass exists or unreadable')
negative('server-uid', (o) => { o.fault = 'uid' }, 'namespace UID')
negative('server-quota', (o) => { o.fault = 'quota' }, 'quota not enforced')
const fidelityCase = (m, f) => { const o = serverFixture(m, f.dir); o.fault = 'fidelity'; assert.throws(o.run, /STOP seed fidelity/) }
negative('server-artifact', (o) => { o.packages.P1_MANIFEST.metadata.namespace = 'foreign' }, 'artifact target')
negative('server-artifact-unknown', (o) => { o.packages.P1_MANIFEST = { ...o.packages.P1_MANIFEST, metadata: { name: 'unknown', namespace: 'openkubes-console' } } }, 'artifact target')
negative('server-rejection', (o) => { o.fault = 'rejection' }, 'unclassified rejection')
negative('server-managers', (o) => { o.fault = 'managers' }, 'multiple conflict managers')
negative('server-verifier', (o) => { o.fault = 'verifier' }, 'verifier conflict')
negative('server-pre-service', (o) => { o.fault = 'pre-service' }, 'pre-h Service delta')
negative('server-scheduled', (o) => { o.fault = 'scheduled' }, 'scheduled conflict')

add('server-output-link', (m, f) => { const o = serverFixture(m, f.dir); const path = join(f.dir, 'link'); mkdirSync(join(f.dir, 'actual')); symlinkSync(join(f.dir, 'actual'), path); o.output = join(path, 'out'); reject(() => m.serverExpectations({}, f.dir, o.output, o.options), 'symlink output'); assert.equal(o.calls.length, 0) })

export const expectationMutations = []
const mutation = (id, file, from, to, fn, also = []) => {
  expectationMutations.push({ id, file, from, to, also })
  add(id, fn)
}
mutation('exp-writer-ancestor', 'expectations.mjs', "  refuseSymlinkAncestors(dir, 'expectations')", '', (m, f) => {
  const actual = join(f.dir, 'actual'), link = join(f.dir, 'link'), output = join(link, 'out')
  mkdirSync(actual)
  symlinkSync(actual, link)
  assert.throws(() => m.writeExpectations(output, { inputs: {} }), { message: 'STOP expectations symlink output' })
  assert.equal(existsSync(join(actual, 'out')), false)
  mkdirSync(join(actual, 'out'))
  assert.throws(() => m.writeExpectations(output, { inputs: {} }), { message: 'STOP expectations output exists' })
})
const happy = (m, f) => {
  const o = serverFixture(m, f.dir); let result; assert.doesNotThrow(() => { result = o.run() })
  for (const [i, call] of o.calls.entries()) if (call.args?.includes('--dry-run=server')) {
    assert.equal(o.calls[i - 1].args[0], 'get')
    assert.equal(o.calls[i - 1].args[1], `${call.object.kind}/${call.object.metadata.name}`)
  }
  for (const c of o.calls.filter((c) => c.args?.[0] === 'apply')) {
    for (const field of ['uid', 'resourceVersion', 'managedFields', 'generation']) assert.ok(!Object.hasOwn(c.object.metadata, field), field)
    assert.ok(!Object.hasOwn(c.object, 'status'))
  }
  assert.equal(o.calls.filter((c) => c.args?.[1] === 'ResourceQuota/no-pods').length, 2)
  assert.deepEqual(result.expectations.g2r['SAME_EPOCH_RESTORE.delta.json'], [{ path: '/spec/template/spec/containers/0/image', value: 'c1' }])
  assert.deepEqual(result.expectations.re['WITHDRAW_RESTORE.delta.json'], [{ path: '/spec/selector/app', value: 'producer' }, { path: '/spec/selector/fault', deleted: true }])
  assert.ok(o.calls.some((c) => c.args?.[0] === 'patch' && c.object.at(-1).op === 'add'))
  for (const checkpoint of Object.values(result.expectations)) for (const delta of Object.values(checkpoint)) if (Array.isArray(delta)) assert.ok(!JSON.stringify(delta).includes('unsettled-bump'))
  return { o, result }
}
mutation('server-overlay-render', 'expectations-server.mjs', 'sha256(overlayRender)', 'sha256(JSON.stringify(rendered))', (m, f) => {
  const o = serverFixture(m, f.dir)
  const run = o.options.run
  const renderBytes = Buffer.from(o.render.map((object) => JSON.stringify(object)).join('\n---\n') + '\n')
  o.options.run = (config, args, ...rest) => args[0] === 'kustomize' && args[1].endsWith('/overlay')
    ? { status: 0, stdout: renderBytes, stderr: Buffer.alloc(0) }
    : run(config, args, ...rest)
  o.run()
  const files = verifySums(join(o.output, 'expectations'))
  assert.deepEqual(JSON.parse(files.get('overlay-render.json')), { sha256: createHash('sha256').update(renderBytes).digest('hex') })
})
mutation('server-fresh-read', 'expectations-server.mjs', 'const fresh = get(artifact)', 'const fresh = bases.find((o) => id(o) === id(artifact))', happy)
mutation('server-real-apply', 'expectations-server.mjs', '          apply(rewrite(artifact))', '', happy)
mutation('server-quota-order', 'expectations-server.mjs', "quota = object(['get', 'ResourceQuota/no-pods', '-n', namespace, '-o', 'json'], undefined, quotaRetryBudget)", "quota = { status: { hard: { pods: '0' } } }", happy)
mutation('server-real-handover', 'expectations-server.mjs', "apply(bound('ph', 'HANDOVER_ARTIFACT'), bg)", '', happy)
mutation('server-shared-ownership', 'seed.mjs', '      ownershipRound(plans, { command,', '      void (plans, { command,', happy)
mutation('server-settle-call', 'expectations-server.mjs', '    settleDeployment(o)', '', happy)
mutation('server-rounds', 'seed.mjs', 'round < 3', 'round < 1', (m, f) => { const o = serverFixture(m, f.dir); o.fault = 'two-rounds'; assert.doesNotThrow(o.run) })
mutation('server-final-check', 'seed.mjs', 'for (const base of rendered) {', 'for (const base of []) {', (m, f) => { const o = serverFixture(m, f.dir); o.fault = 'final-values'; assert.throws(o.run, /STOP seed final values/) })
mutation('server-fidelity', 'seed.mjs', 'fidelity[key(base)] = fidelityDiff(fidelityEntries(ref.metadata.managedFields), fidelityEntries(get(base).metadata.managedFields))', 'fidelity[key(base)] = fidelityDiff([], [])', fidelityCase)
mutation('server-status-filter', 'expectations-server.mjs', 'fidelityEntries: nonStatus', 'fidelityEntries: (entries) => entries', (m, f) => {
  const o = serverFixture(m, f.dir)
  o.noStatus = true
  assert.doesNotThrow(o.run)
})
mutation('server-default-base', 'expectations-server.mjs', 'return inScratch(base)', 'return o', (m, f) => {
  const { o } = happy(m, f)
  const applies = o.calls.filter((c) => c.args?.[0] === 'apply' && !c.args.includes('--dry-run=server') &&
    c.object.kind === 'Deployment' && c.object.metadata.name === 'ok-console')
  assert.equal(applies[0].object.spec.revisionHistoryLimit, undefined)
  assert.equal(applies[1].object.spec.revisionHistoryLimit, 10)
})
mutation('server-default-metadata', 'expectations-server.mjs', 'const base = { apiVersion: o.apiVersion, ...finalProjection(get(o)) }', 'const base = get(o)', happy)
mutation('server-plain-apply-defaults', 'expectations-server.mjs', 'finalProjection(initialValues.get(o) ?? o)', 'finalProjection(o)', happy)
mutation('server-inventory-namespace-guard', 'expectations-server.mjs', "if (!ns || admitted.some", "if (admitted.some", (m, f) => {
  const o = serverFixture(m, f.dir); o.render.shift(); reject(o.run, 'render inventory')
})
mutation('server-inventory-foreign-guard', 'expectations-server.mjs', 'admitted.some((o) => (o.metadata?.namespace ?? liveNamespace) !== liveNamespace) || ', '', (m, f) => {
  const o = serverFixture(m, f.dir); o.render.at(-1).metadata.namespace = 'foreign'; reject(o.run, 'render inventory')
})
mutation('server-artifact-membership', 'expectations-server.mjs', '!targets.has(id(artifact)) || ', '', (m, f) => {
  expectationCases.find(({ id }) => id === 'server-artifact-unknown').fn(m, f)
})
mutation('server-artifact-namespace', 'expectations-server.mjs', ' || artifact.metadata.namespace !== liveNamespace', '', (m, f) => {
  expectationCases.find(({ id }) => id === 'server-artifact').fn(m, f)
})
mutation('server-ingress-class-read-failure', 'expectations-server.mjs', 'ingressClass.error || ingressClass.signal || ingressClass.status !== 0 || ingressClass.stderr || ', '', (m, f) => {
  expectationCases.find(({ id }) => id === 'server-ingress-class-unreadable').fn(m, f)
})
mutation('server-ingress-rewrite', 'expectations-server.mjs', "const rewrite = (o) => o.kind === 'Ingress'", "const rewrite = (o) => false", (m, f) => {
  const o = serverFixture(m, f.dir)
  const ingress = o.render.find((item) => item.kind === 'Ingress')
  const artifact = structuredClone(ingress)
  delete artifact.spec.ingressClassName
  o.packages.EMERGENCY_P_MANIFEST = artifact
  const result = o.run()
  const applies = o.calls.filter((c) => c.args?.[0] === 'apply' && c.object.kind === 'Ingress')
  assert.equal(applies.filter((c) => !c.args.includes('--dry-run=server')).length, 4)
  assert.equal(applies.filter((c) => c.args.includes('--dry-run=server')).length > 2, true)
  for (const c of applies) assert.deepEqual(c.object.spec, { ...ingress.spec, ingressClassName: 'ok170-scratch-no-controller' })
  assert.deepEqual(result.expectations.p0['EMERGENCY_P_MANIFEST.delta.json'], [])
})
export const sequenceOrderCase = (m, f) => {
  const o = serverFixture(m, f.dir)
  o.listOrder = true
  assert.doesNotThrow(o.run)
  const applies = o.calls.filter((c) => c.args?.[0] === 'apply' && c.object?.kind === 'Deployment' && c.object.metadata.name === 'ok-console')
  assert.deepEqual(applies[0].object.spec.template.spec.containers[0].env.map((e) => e.name), ['RENDERED'])
  assert.deepEqual(o.initialEnv, ['RENDERED'])
}
mutation('server-rendered-first', 'seed.mjs', "for (const o of rendered) apply(o, 'ok-172-live', true)", "for (const p of ownershipPlans(refs, rendered, breakglass)) apply(p.final)", sequenceOrderCase)
const sequenceFixture = (m, { bad = false, settledBad = false } = {}) => {
  const base = { apiVersion: 'v1', kind: 'ConfigMap', metadata: { name: 'sequence', namespace: 'scratch' }, data: { key: 'value' } }
  const entries = [{ manager: 'ok-172-live', operation: 'Apply', apiVersion: 'v1', fieldsType: 'FieldsV1', fieldsV1: { 'f:data': { 'f:key': {} } } }]
  const ref = { ...base, metadata: { ...base.metadata, managedFields: entries } }
  let clock = 0, after = 0
  const record = { temporary: [], ownershipRounds: 0 }, waits = []
  const run = () => m.seedObjectSequence([base], [ref], [], {
    command: () => {}, apply: () => {},
    get: () => ({ ...base, metadata: { ...base.metadata, managedFields: bad || settledBad && after ? [] : entries } }),
    now: () => clock, sleep: (ms) => { clock += ms }, record,
    timed: (name, budget, fn) => { waits.push([name, budget]); return fn() },
    afterOwnership: () => { after++ },
  })
  return { run, record, waits, elapsed: () => clock, after: () => after }
}
const boundedFailure = (m) => {
  const f = sequenceFixture(m, { bad: true })
  assert.throws(f.run, /STOP seed fidelity ConfigMap\/sequence/)
  assert.equal(f.record.ownershipRounds, 3)
  assert.equal(f.elapsed(), 180000)
  assert.deepEqual(f.waits, Array.from({ length: 3 }, () => ['ownership settle', 60]))
  assert.equal(f.after(), 0)
}
const immediateSuccess = (m) => {
  const f = sequenceFixture(m)
  assert.doesNotThrow(f.run)
  assert.equal(f.record.ownershipRounds, 1)
  assert.equal(f.elapsed(), 0)
  assert.equal(f.after(), 1)
}
mutation('sequence-round-cap', 'seed.mjs', 'round < 3', 'round < 4', boundedFailure)
mutation('sequence-deadline', 'seed.mjs', 'if (now() >= deadline) break', 'if (true) break', boundedFailure)
mutation('sequence-inner-ready', 'seed.mjs', '        if (Object.values(fidelity).every', '        if (false && Object.values(fidelity).every', immediateSuccess)
mutation('sequence-outer-ready', 'seed.mjs', '\n    if (Object.values(fidelity).every', '\n    if (false && Object.values(fidelity).every', immediateSuccess)
mutation('sequence-first-fidelity', 'seed.mjs', 'for (const [name, diff] of Object.entries(fidelity)) assertFidelity(name, diff)', 'void fidelity', boundedFailure)
mutation('sequence-settled-fidelity', 'seed.mjs', 'for (const [name, diff] of Object.entries(readFidelity())) assertFidelity(name, diff)', 'void readFidelity', (m) => {
  const f = sequenceFixture(m, { settledBad: true })
  assert.throws(f.run, /STOP seed fidelity ConfigMap\/sequence/)
})
const callSite = (fn) => {
  assert.ok(fn.toString().includes('seedObjectSequence'))
  assert.ok(!fn.toString().includes('ownershipPlans('))
  assert.ok(!fn.toString().includes('ownershipRound('))
}
mutation('sequence-seed-call', 'seed.mjs', 'seedObjectSequence(rendered.filter', 'ownershipPlans(rendered.filter', (m) => callSite(m.seed))
mutation('sequence-server-call', 'expectations-server.mjs', 'seedObjectSequence(bases.map', 'ownershipPlans(bases.map', (m) => callSite(m.serverExpectations))
// Same comparisons as ownership-inventory in ok170-gates.mjs, including subresource.
export function assertInventory(entries, allow) {
  for (const e of entries) assert.ok(allow.some((a) => a.manager === e.manager && a.operation === e.operation && (a.subresource ?? '') === (e.subresource ?? '')), 'foreign manager or operation')
  for (const a of allow) assert.ok(!a.required || entries.some((e) => e.manager === a.manager && e.operation === a.operation && (e.subresource ?? '') === (a.subresource ?? '')), 'required manager absent')
}
mutation('server-owner-status', 'expectations-server.mjs', 'const result = entries.map', "const result = nonStatus(entries).map", (m, f) => {
  const { o, result } = happy(m, f)
  for (const ref of o.refs) assertInventory(ref.metadata.managedFields, result.inputs['pre-h'].allowlist[`${ref.kind}/${ref.metadata.name}`])
})
mutation('server-p0-set', 'expectations.mjs', "[...paired, 'EMERGENCY_P_MANIFEST', 'EMERGENCY_C_MANIFEST', ...(recoveryStatus === 'rendered' ? recoveryArtifacts : [])]", 'paired', (m) => {
  for (const status of ['rendered', 'blocked']) {
    const step = m.checkpointPlan(status)[0]
    assert.deepEqual(step.admits, ['P1_MANIFEST', 'C1_UPGRADE', 'P0_MANIFEST', 'C0_ROLLBACK', 'EMERGENCY_P_MANIFEST', 'EMERGENCY_C_MANIFEST', ...(status === 'rendered' ? ['recovery/bootstrap-deployment', 'recovery/post-recovery-deployment'] : [])])
    assert.deepEqual(step.applies, [])
  }
})
mutation('server-scratch-separate', 'expectations-server.mjs', '`ok170-exp-${scratchLabel}`', '`ok170-exp-${nonce}`', (m, f) => {
  const a = join(f.dir, 'a'), b = join(f.dir, 'b'); mkdirSync(a); mkdirSync(b)
  const x = serverFixture(m, a), y = serverFixture(m, b); y.options.scratchLabel = 'two'
  x.run(); y.run()
  assert.deepEqual(treeBytes(x.output), treeBytes(y.output))
  assert.equal(x.calls.find((c) => c.object?.kind === 'Namespace').object.metadata.name, 'ok170-exp-one')
  assert.equal(y.calls.find((c) => c.object?.kind === 'Namespace').object.metadata.name, 'ok170-exp-two')
})
// Run the production wrapper at the calls under test. The fixture owns the rest of the API traffic.
function checkedServer(m, f, { checkRead, read, after = () => {} }) {
  const o = serverFixture(m, f.dir), run = o.options.run, sleeps = []
  let clock = 0
  const now = () => clock
  const advance = (ms) => { clock += ms }
  o.options.now = now
  o.options.sleep = (ms) => { sleeps.push(ms); advance(ms) }
  o.options.run = (config, args, input, inherited, options) => {
    // The initial check calls the runner directly with an identity read timeout.
    if (options.timeout !== undefined) return run(config, args, input, inherited)
    const dispatch = () => {
      const response = run(config, args, input, inherited)
      after(args, input, now)
      return response
    }
    if (!checkRead(args, advance)) return dispatch()
    return m.serverKubectl(config, args, input, inherited, {
      ...options, report: () => {},
      run(c, argv, body, env, limits) {
        return read(argv, limits, advance) ?? run(c, argv, body, env)
      },
    }, dispatch)
  }
  return { o, now, sleeps }
}

mutation('server-ownership-identity-budget', 'expectations-server.mjs',
  '  const loopRetryBudget =', '  let ownershipUntil = Infinity\n  const loopRetryBudget =',
  (m, f) => {
    const service = 'Service/observed-state-producer'
    let liveServiceApplies = 0, inRound = false, replayedBreakglass = false, patchCount = 0, roundStart
    const completed = []
    const { o, now } = checkedServer(m, f, {
      checkRead: () => inRound,
      read(argv, limits, advance) {
        return timedIdentityRead(argv, limits, argv[0] === 'config' ? 3400 : 0, advance)
      },
      after(args, input, now) {
        if (inRound) {
          completed.push(now() - roundStart)
          if (args[0] === 'patch') patchCount++
          if (args[0] === 'get' && args[1] === service && replayedBreakglass) inRound = false
        }
        if (args[0] !== 'apply' || args.includes('--dry-run=server')) return
        const object = JSON.parse(input)
        if (`${object.kind}/${object.metadata.name}` !== service) return
        if (inRound && args.includes('--field-manager=ok-173-breakglass')) replayedBreakglass = true
        if (args.includes('--field-manager=ok-172-live') && ++liveServiceApplies === 2) {
          inRound = true
          roundStart = now()
        }
      },
    })
    const deployment = o.refs.find((ref) => ref.kind === 'Deployment')
    const update = deployment.metadata.managedFields.find((entry) => entry.operation === 'Update')
    update.fieldsV1['f:spec'] = { 'f:replicas': {}, 'f:revisionHistoryLimit': {} }
    writeFileSync(join(f.dir, 'objects.json'), JSON.stringify(o.refs.slice(1)))
    assert.doesNotThrow(o.run)
    assert.equal(patchCount, 6)
    assert.ok(replayedBreakglass && !inRound && now() > roundStart)
    assert.ok(completed[17] > 60_000, 'call 18 completed past 60 s in the first round')
    assert.ok(completed[24] >= 85_000, 'call 25 completed in the first round')
    assert.equal(o.calls.filter(({ args }) => args?.[0] === 'patch').length, 6, 'only one round ran')
  }, [
    { from: '{ nonce, sleep, retryBudget }', to: '{ nonce, sleep, retryBudget, remainingMs: () => ownershipUntil - now() }' },
    { from: '      prepareBase: (o) => {', to: `      timed: (_name, budget, runRound) => {
        ownershipUntil = now() + budget * 1000
        try { return runRound() } finally { ownershipUntil = Infinity }
      },
      prepareBase: (o) => {` },
  ])

const hardLoopCases = [
  ['quota', 'quota not enforced', 60_000, 'quota',
    "undefined, quotaRetryBudget)", "undefined)", ([verb, id]) => verb === 'get' && id === 'ResourceQuota/no-pods'],
  ['settle', 'Deployment settle Deployment/ok-console', 60_000, 'deployment-settle',
    'get(o, retryBudget), revision', 'get(o), revision', ([verb, id]) => verb === 'get' && id === 'Deployment/ok-console'],
  ['cleanup', 'cleanup timeout namespace ok170-exp-one', 120_000, 'cleanup-timeout',
    'remaining = read(retryBudget)', 'remaining = read()', ([verb, id]) => verb === 'get' && id === 'Namespace/ok170-exp-one'],
]
function loopDeadlineCase(m, f, [loop, reason, duration, fault, _from, _to, selects]) {
  let seen = 0, hits = 0, expiredAt, injected = false, polled = false
  const initialBounds = [], state = checkedServer(m, f, {
    checkRead(args, advance) {
      if (!selects(args) || ++seen !== (loop === 'cleanup' ? 2 : 1)) return false
      injected = true
      expiredAt = state.now() + duration
      advance(duration - 6900)
      return true
    },
    read(argv, limits, advance) {
      initialBounds.push([limits.timeout, argv.at(-1)])
      const failure = timedIdentityRead(argv, limits, 100, advance)
      if (failure) return failure
      if (argv[1] === 'namespace' && ++hits === 1) return { status: 1, stderr: 'Unable to connect to the server: context deadline exceeded\n' }
    },
    after(args) { if (injected && selects(args)) polled = true },
  })
  state.o.fault = fault
  assert.throws(state.o.run, { message: 'STOP expectations ' + reason })
  assert.equal(hits, 1, 'the remaining time cannot admit a retry')
  assert.equal(polled, false, 'the failed identity read blocks the guarded command')
  assert.deepEqual(initialBounds, Array.from({ length: 2 }, () => [20_000, '--request-timeout=15s']))
  assert.equal(state.sleeps.filter((ms) => ms === 2000).length, 0)
  assert.ok(state.sleeps.includes(6700), 'the loop waits out its remaining time')
  assert.ok(state.now() >= expiredAt)
}
for (const row of hardLoopCases) {
  mutation(`server-${row[0]}-identity-budget`, 'expectations-server.mjs', row[4], row[5],
    (m, f) => loopDeadlineCase(m, f, row))
}
mutation('server-loop-identity-first-attempt', 'expectations-server.mjs',
  '{ nonce, sleep, retryBudget }', '{ nonce, sleep, retryBudget, remainingMs: retryBudget?.remainingMs }',
  (m, f) => loopDeadlineCase(m, f, hardLoopCases[0]))
mutation('server-loop-identity-expiry-wait', 'expectations-server.mjs',
  'if (remaining > 0) sleep(remaining)', 'void remaining',
  (m, f) => loopDeadlineCase(m, f, hardLoopCases[2]))
mutation('server-cleanup-wait', 'expectations-server.mjs', 'remaining = read(retryBudget)', 'remaining = null', (m, f) => { const { o } = happy(m, f); const index = o.calls.findIndex((c) => c.args?.[0] === 'delete'); assert.equal(o.calls.slice(index + 1).filter((c) => c.args?.[0] === 'get').length, 3) })
mutation('server-label-filter', 'expectations-server.mjs', ".filter(([name]) => name.startsWith('pod-security.kubernetes.io/'))", '', (m, f) => { const { o } = happy(m, f); assert.deepEqual(o.calls.find((c) => c.object?.kind === 'Namespace').object.metadata.labels, { 'pod-security.kubernetes.io/enforce': 'restricted' }) })
mutation('server-record-before-create', 'expectations-server.mjs', "    writeFileSync(output + '.scratch-namespace.json', JSON.stringify({ namespace }) + '\\n', { flag: 'wx', mode: 0o600 })", '', (m, f) => {
  const o = serverFixture(m, f.dir), run = o.options.run
  o.options.run = (c, args, input, ...rest) => { if (args[0] === 'create') assert.equal(JSON.parse(readFileSync(o.output + '.scratch-namespace.json')).namespace, 'ok170-exp-one'); return run(c, args, input, ...rest) }
  assert.doesNotThrow(o.run)
})
mutation('server-owner-order', 'expectations-server.mjs', 'return result.sort((a, b) => JSON.stringify(a) < JSON.stringify(b) ? -1 : JSON.stringify(a) > JSON.stringify(b) ? 1 : 0)', 'return result', (m, f) => {
  const a = join(f.dir, 'a'), b = join(f.dir, 'b'); mkdirSync(a); mkdirSync(b)
  const x = serverFixture(m, a), y = serverFixture(m, b), run = y.options.run
  y.options.run = (c, args, ...rest) => { const r = run(c, args, ...rest); if (args[0] === 'get' && args.includes('--show-managed-fields') && y.calls.at(-2)?.args?.includes('--dry-run=server')) { const o = JSON.parse(r.stdout); o.metadata.managedFields.reverse(); r.stdout = JSON.stringify(o) }; return r }
  x.run(); y.run(); assert.deepEqual(treeBytes(x.output), treeBytes(y.output))
})
mutation('server-revision-change', 'expectations-server.mjs', 'if (Object.hasOwn(a.metadata.annotations ?? {}, revision) && Object.hasOwn(b.metadata.annotations ?? {}, revision) && equal(a.metadata.annotations[revision], b.metadata.annotations[revision]))', 'if (true)', (m) => {
  const a = { metadata: { annotations: { 'deployment.kubernetes.io/revision': '1' } } }, b = structuredClone(a); b.metadata.annotations['deployment.kubernetes.io/revision'] = '2'
  assert.deepEqual(m.admissionDelta(a, b), [{ path: '/metadata/annotations/deployment.kubernetes.io~1revision', value: '2' }])
})
mutation('server-revision-presence', 'expectations-server.mjs', 'Object.hasOwn(a.metadata.annotations ?? {}, revision) && Object.hasOwn(b.metadata.annotations ?? {}, revision) && equal(a.metadata.annotations[revision], b.metadata.annotations[revision])', 'equal(a.metadata.annotations?.[revision], b.metadata.annotations?.[revision])', (m) => assert.deepEqual(m.admissionDelta({ metadata: {} }, { metadata: { annotations: {} } }), [{ path: '/metadata/annotations', value: {} }]))
mutation('server-conflict-help', 'expectations-server.mjs', 'if (body.slice(help + 1).trimEnd() !== conflictHelp) return null;', '', (m) => assert.equal(m.classifyRejection(conflictStderr.replace('Please review the fields above--', 'Please review the fields above--bad'), {}), null))
mutation('server-conflict-warning', 'expectations-server.mjs', "  stderr = stderr.replace(/^(?:Warning:[^\\r\\n]*\\r?\\n)+/, '');", '', (m) => { const artifact = { kind: 'Service', metadata: { name: 'observed-state-producer' } }; assert.deepEqual(m.classifyRejection('Warning: fixture\n' + conflictStderr, artifact), m.classifyRejection(conflictStderr, artifact)) })
negative('server-scratch-label', (o) => { o.options.scratchLabel = '../bad' }, 'scratch label')
negative('server-overlay-image', (o) => { const i = o.render.findIndex((x) => x.kind === 'Deployment' && x.metadata.name === 'ok-console'); const d = o.render[i] = structuredClone(o.render[i]); d.spec.template.spec.containers[0].image = 'ghcr.io/openkubes/ok-console@sha256:' + '9'.repeat(64) }, 'overlay image differs from package C0_ROLLBACK')
add('server-overlay-image-variants', (m, f) => {
  const variants = [
    (d) => { d.spec.template.spec.initContainers = [{ name: 'init-db', image: 'db:v2' }] },
    (d) => { d.spec.template.spec.containers.push({ name: 'metrics' }) },
    (d) => { d.spec.template.spec.containers.push({ name: 'metrics', image: 'm:1' }) },
    (d) => { d.spec.template.spec.containers[0].image = '' },
  ]
  // Both sides without an image (the fixture's render and C0_ROLLBACK share one object): equal, still refused.
  variants.push('shared')
  for (const variant of variants) {
    const o = serverFixture(m, f.dir), i = o.render.findIndex((x) => x.kind === 'Deployment' && x.metadata.name === 'ok-console')
    if (variant === 'shared') delete o.render[i].spec.template.spec.containers[0].image
    else variant(o.render[i] = structuredClone(o.render[i]))
    reject(o.run, 'overlay image differs from package C0_ROLLBACK')
    // The guard runs before any scratch write.
    assert.ok(!o.calls.some((c) => Array.isArray(c.args) && ['create', 'apply', 'delete', 'patch'].includes(c.args[0])), 'no write before the image guard')
  }
})
negative('server-security-labels', (o) => { o.render[0].metadata.labels = { unrelated: 'value' } }, 'pod security labels absent')
negative('server-namespace-absent', (o) => { o.fault = 'namespace-existing' }, 'scratch namespace exists or unreadable')
negative('server-deployment-settle', (o) => { o.fault = 'deployment-settle' }, 'Deployment settle')
negative('server-admission-uid', (o) => { o.fault = 'admission-uid' }, 'dry-run UID mismatch')
negative('server-breakglass-entry', (o) => { o.refs[0].metadata.managedFields = o.refs[0].metadata.managedFields.filter((e) => e.manager !== 'ok-173-breakglass') }, 'breakglass Apply entry absent')
negative('server-service-owners', (o) => { o.fault = 'pre-owners' }, 'pre-h Service owners')
negative('server-post-owners', (o) => { o.fault = 'post-owners' }, 'post-h Service owners')
negative('server-service-projection', (o) => { o.fault = 'post-projection' }, 'post-h Service projection')
negative('server-cleanup-read', (o) => { o.fault = 'cleanup-read' }, 'cleanup read ok170-exp-one')
negative('server-cleanup-timeout', (o) => { o.fault = 'cleanup-timeout' }, 'cleanup timeout namespace ok170-exp-one')
add('server-real-marker', (m, f) => { const o = serverFixture(m, f.dir); o.options.nonce = 'wrong'; assert.throws(o.run, /STOP target marker nonce/); assert.ok(!o.calls.some((c) => c.args[0] === 'create')) })
add('server-create-timeout', (m, f) => { const o = serverFixture(m, f.dir); o.fault = 'create-timeout'; reject(o.run, 'kubectl failed'); assert.equal(o.calls.find((c) => c.args?.[0] === 'delete').object.preconditions.uid, 'scratch-one'); assert.ok(o.calls.at(-1).log.endsWith('gone')) })
add('server-real-conflicts', (m) => {
  assert.deepEqual(m.classifyRejection(conflictStderr, {}), { classification: 'conflict', paths: ['.spec.template.metadata.annotations.kubectl.kubernetes.io/restartedAt'], managers: ['kubectl-rollout'] })
  assert.deepEqual(m.classifyRejection(multiConflictStderr, {}), { classification: 'conflict', paths: ['.spec.replicas', '.spec.revisionHistoryLimit'], managers: ['ok-170-preview', 'ok-170-preview', 'ok-172-live', 'ok-172-live', 'ok-173-breakglass', 'ok-173-breakglass'] })
})

mutation('server-cli-order', 'rehearse-ok170-disposable.sh', 'serverExpectations(config, output, inputs)', 'serverExpectations(config, inputs, output)', (m, f) => {
  const root = join(f.dir, 'cli'), modules = join(root, 'rehearse-ok170'); mkdirSync(modules, { recursive: true })
  const script = join(root, 'rehearse-ok170-disposable.sh'), capture = join(root, 'capture.json')
  writeFileSync(script, readFileSync(m.cli ?? new URL('../../rehearse-ok170-disposable.sh', import.meta.url)))
  writeFileSync(join(modules, 'config.mjs'), "export const loadConfig = (path) => ({ configPath: path })")
  writeFileSync(join(modules, 'expectations-server.mjs'), "import {writeFileSync} from 'node:fs'; export function serverExpectations(...args) { writeFileSync(process.env.CLI_CAPTURE, JSON.stringify(args)) }")
  const args = ['expectations', 'run-config', 'packages-dir', 'new-output-dir']
  const r = spawnSync('bash', [script, ...args], { encoding: 'utf8', env: { ...process.env, CLI_CAPTURE: capture } })
  assert.equal(r.status, 0, r.stderr); assert.equal(r.stdout.trim(), 'EXPECTATIONS OK')
  assert.deepEqual(JSON.parse(readFileSync(capture)), [{ configPath: 'run-config' }, 'packages-dir', 'new-output-dir'])
  for (const bad of [args.slice(0, -1), [...args, 'extra']]) { const r = spawnSync('bash', [script, ...bad], { encoding: 'utf8' }); assert.equal(r.status, 2); assert.match(r.stderr, /STOP usage expectations/) }
})

mutation('server-update-restore', 'seed.mjs', "patch(plan.base, entry.manager, [...tests.filter((t) => !t.path.startsWith(path)), { op: 'test', path: parentPath, value: remaining }, { op: remove ? 'add' : 'replace', path, value: finalValue }])", '', happy)
mutation('server-patch-file', 'seed.mjs', '`--patch-file=${file}`', "'--patch-file=/dev/stdin'", (m, f) => {
  const o = serverFixture(m, f.dir), run = o.options.run, files = []
  o.options.run = (config, args, input, ...rest) => {
    if (args[0] === 'patch') {
      const path = args.find((a) => a.startsWith('--patch-file=')).slice('--patch-file='.length)
      files.push(path)
      assert.doesNotThrow(() => {
        assert.equal(statSync(path).mode & 0o777, 0o600)
        assert.equal(statSync(dirname(path)).mode & 0o777, 0o700)
        const object = join(f.dir, 'local-object.json'), key = args[1].replace(/^Deployment\.[^/]+\//, 'Deployment/')
        writeFileSync(object, JSON.stringify(o.state.get(key)))
        const response = spawnSync('kubectl', ['patch', '--local', '-f', object, '--type=json', `--patch-file=${path}`, '-o', 'json', '--request-timeout=15s'], { input, encoding: 'utf8', env: { ...process.env, KUBECONFIG: '/dev/null', KUBECTL_KUBERC: 'false' } })
        assert.equal(response.status, 0, response.stderr)
        const patched = JSON.parse(response.stdout), ops = JSON.parse(readFileSync(path, 'utf8'))
        if (ops.at(-1).op === 'remove') assert.equal(patched.metadata.annotations, undefined)
        else assert.equal(patched.metadata.annotations['kubectl.kubernetes.io/restartedAt'], 'captured')
      })
    }
    return run(config, args, input, ...rest)
  }
  assert.doesNotThrow(o.run)
  assert.ok(files.length >= 2)
  for (const path of files) assert.equal(existsSync(path), false)
})

// Re-admission at each gate (A7 / procedure L223). The required rule below is the red-team coverage script's,
// written independently of expectations.mjs; post-apply/ files count as post state.
const redTeamPairs = { P1_MANIFEST: 'P0_MANIFEST', C1_UPGRADE: 'C0_ROLLBACK', C1_FORWARD: 'C0_ROLLBACK', P0_MANIFEST: 'P1_MANIFEST', C0_ROLLBACK: 'C1_FORWARD', SAME_EPOCH_CONTROL: 'SAME_EPOCH_RESTORE', WITHDRAW: 'WITHDRAW_RESTORE' }
export function missingReadmissions(plan, status) {
  const rows = []
  for (let i = 0; i < plan.length - 1; i++) {
    const here = plan[i], next = plan[i + 1]
    const post = new Set([...here.admits.filter((a) => !here.applies.includes(a)), ...(here.readmit ?? []).filter((a) => here.applies.includes(a))])
    if (next.applies[0]) post.add(next.applies[0])
    const required = new Set(['WITHDRAW', 'WITHDRAW_RESTORE', 'EMERGENCY_P_MANIFEST', 'EMERGENCY_C_MANIFEST', ...(status === 'rendered' ? ['recovery/bootstrap-deployment', 'recovery/post-recovery-deployment'] : []), ...next.applies, ...next.applies.map((a) => redTeamPairs[a]).filter(Boolean)])
    const missing = here.phase === 'p0' ? [] : [...required].filter((a) => !post.has(a)) // p0 -> p0b is not a gate (L179 pre-H exclusion)
    rows.push({ state: here.phase, next: next.phase, missing })
  }
  return rows
}
export const readmitSets = {
  blocked: { p0: [], p0b: [], g1: ['SAME_EPOCH_RESTORE'], g2r: [], 'g3-withdraw': ['WITHDRAW'], 'g3-rollback': ['P0_MANIFEST', 'C0_ROLLBACK'], 'g3-forward': [], 'g3-restore': ['WITHDRAW_RESTORE'], re: [] },
  rendered: { p0: [], p0b: [], g1: ['SAME_EPOCH_RESTORE'], g2r: [], 'g3-withdraw': ['WITHDRAW'], 'g3-rollback': ['P0_MANIFEST', 'C0_ROLLBACK'], 'g3-forward': [], 'g3-restore': ['WITHDRAW_RESTORE'], re: ['WITHDRAW_RESTORE', 'EMERGENCY_P_MANIFEST', 'EMERGENCY_C_MANIFEST'], rb: [] },
}
const coverageCase = (m) => {
  for (const status of ['blocked', 'rendered']) {
    let plan; assert.doesNotThrow(() => { plan = m.checkpointPlan(status) })
    for (const row of missingReadmissions(plan, status)) assert.deepEqual(row.missing, [], `${status} ${row.state}`)
    assert.deepEqual(Object.fromEntries(plan.map((s) => [s.phase, s.readmit])), readmitSets[status])
    assert.ok(!plan[0].admits.includes('WITHDRAW') && !plan[0].admits.includes('WITHDRAW_RESTORE'), 'L179 pre-H exclusion')
  }
  assert.deepEqual(m.readmissionRequired({ phase: 'rb', applies: ['WITHDRAW'] }, 'blocked'), [])
}
add('exp-readmission', (m) => {
  for (const status of ['blocked', 'rendered']) {
    const drop = (phase, field, artifact) => { const plan = m.checkpointPlan(status), step = plan.find((s) => s.phase === phase); step[field] = step[field].filter((a) => a !== artifact); return plan }
    reject(() => m.assertReadmission(drop('g1', 'admits', 'SAME_EPOCH_RESTORE'), status), 'readmission coverage g1 SAME_EPOCH_RESTORE')
    reject(() => m.assertReadmission(drop('g2r', 'admits', 'WITHDRAW_RESTORE'), status), 'readmission coverage g2r WITHDRAW_RESTORE')
    reject(() => m.assertReadmission(drop('g3-withdraw', 'readmit', 'WITHDRAW'), status), 'readmission coverage g3-withdraw WITHDRAW')
    reject(() => m.assertReadmission(drop('g3-rollback', 'readmit', 'C0_ROLLBACK'), status), 'readmission coverage g3-rollback C0_ROLLBACK')
    if (status === 'rendered') reject(() => m.assertReadmission(drop('re', 'admits', 'recovery/bootstrap-deployment'), status), 'readmission coverage re recovery/bootstrap-deployment')
  }
})
const puVariant = (m, dir, response) => {
  mkdirSync(dir)
  const o = serverFixture(m, dir), run = o.options.run
  o.options.run = (config, args, input, ...rest) => {
    const r = run(config, args, input, ...rest)
    return args.includes('--dry-run=server') && r.stderr === selectorConflictStderr ? response(o) : r
  }
  reject(o.run, 'pu WITHDRAW must conflict on .spec.selector')
  assert.equal(existsSync(o.output), false)
}
const conflict = (text) => ({ status: 1, stdout: '', stderr: text })
add('server-pu-withdraw', (m, f) => {
  const service = 'Service/observed-state-producer'
  puVariant(m, join(f.dir, 'delta'), (o) => ({ status: 0, stderr: '', stdout: JSON.stringify({ ...structuredClone(o.state.get(service)), spec: { ...o.state.get(service).spec, selector: { fault: 'unavailable' } } }) }))
  puVariant(m, join(f.dir, 'path'), () => conflict(selectorConflictStderr.replace(': .spec.selector', ': .spec.type')))
  puVariant(m, join(f.dir, 'manager'), () => conflict(selectorConflictStderr.replace('"ok-173-breakglass"', '"ok-172-live"')))
  puVariant(m, join(f.dir, 'extra'), () => conflict(selectorConflictStderr.replace('1 conflict: conflict with "ok-173-breakglass" using v1: .spec.selector', '2 conflicts: conflicts with "ok-173-breakglass" using v1:\n- .spec.selector\n- .spec.type')))
})
add('server-binding-stable', (m, f) => {
  // An artifact rewritten between the oracle's two reads of it (post-apply re-admission) must not be bound twice.
  const o = serverFixture(m, f.dir), run = o.options.run
  o.options.run = (config, args, input, ...rest) => {
    const r = run(config, args, input, ...rest)
    if (args[0] === 'apply' && !args.includes('--dry-run=server')) {
      for (const p of ['g0-pre-h', 'g0-post-h', 'post-upgrade', 'rollback', 'forward']) {
        const root = join(f.dir, 'rehearsal-packages', p)
        for (const name of readdirSync(root)) if (name.endsWith('.json') && name !== 'manifest.json') writeFileSync(join(root, name), readFileSync(join(root, name), 'utf8') + ' ')
      }
    }
    return r
  }
  assert.throws(o.run, (e) => /^STOP expectations binding changed \S+ \S+$/.test(e.message))
  assert.equal(existsSync(o.output), false)
})
// G0 undo dry-run (procedure L190): each invalid response is a STOP before H, and nothing is written.
const undoVariant = (m, dir, change) => {
  mkdirSync(dir)
  const o = serverFixture(m, dir), run = o.options.run
  o.options.run = (config, args, input, ...rest) => {
    const r = run(config, args, input, ...rest)
    if (!(args.includes('--dry-run=server') && args.includes('--field-manager=ok-173-breakglass'))) return r
    if (r.status !== 0) return r
    const changed = JSON.parse(r.stdout); change(changed)
    return { ...r, stdout: JSON.stringify(changed) }
  }
  return o
}
const undoStop = (o, reason) => { assert.throws(o.run, (e) => e.message === `STOP expectations ${reason}`); assert.equal(existsSync(o.output), false) }
const undoPair = () => {
  const fields = { 'f:spec': { 'f:selector': {} } }
  const o = { apiVersion: 'v1', kind: 'Service', metadata: { name: 'observed-state-producer', uid: 'u', resourceVersion: '7', managedFields: [{ manager: 'ok-173-breakglass', operation: 'Apply', apiVersion: 'v1', fieldsType: 'FieldsV1', fieldsV1: fields }] }, spec: { selector: { app: 'producer' } } }
  return [o, structuredClone(o)]
}
add('server-undo-identity', (m, f) => {
  // Absent on both sides is not "equal" (L190 requires the snapshot resourceVersion and UID).
  for (const key of ['resourceVersion', 'uid']) {
    const [a, b] = undoPair(); delete a.metadata[key]; delete b.metadata[key]
    assert.throws(() => m.assertUndoDryRun(a, b), (e) => e.message === 'STOP expectations undo dry-run identity')
  }
  assert.deepEqual(m.assertUndoDryRun(...undoPair()), [])
  undoStop(undoVariant(m, join(f.dir, 'rv'), (o) => { o.metadata.resourceVersion = 'moved' }), 'undo dry-run identity')
  undoStop(undoVariant(m, join(f.dir, 'uid'), (o) => { o.metadata.uid = 'other' }), 'undo dry-run identity')
})
add('server-undo-target', (m, f) => {
  // The undo artifact gets the same target check as every admission, before any dry-run.
  const o = serverFixture(m, f.dir)
  o.packages.HANDOVER_UNDO_ARTIFACT = { ...o.packages.HANDOVER_UNDO_ARTIFACT, metadata: { ...o.packages.HANDOVER_UNDO_ARTIFACT.metadata, namespace: 'foreign' } }
  assert.throws(o.run, (e) => e.message === 'STOP expectations artifact target')
  assert.equal(o.calls.some((c) => c.args?.includes('--field-manager=ok-173-breakglass') && c.args?.includes('--dry-run=server')), false)
})
add('server-undo-delta', (m, f) => undoStop(undoVariant(m, f.dir + '/delta', (o) => { o.metadata.labels = { ...(o.metadata.labels ?? {}), drift: 'yes' } }), 'undo dry-run value delta'))
add('server-undo-fields', (m, f) => {
  const [a, b] = undoPair(); delete a.metadata.managedFields[0].fieldsV1; delete b.metadata.managedFields[0].fieldsV1
  assert.throws(() => m.assertUndoDryRun(a, b), (e) => e.message === 'STOP expectations undo dry-run breakglass fields')
  undoStop(undoVariant(m, join(f.dir, 'missing'), (o) => { o.metadata.managedFields = o.metadata.managedFields.filter((e) => e.manager !== 'ok-173-breakglass') }), 'undo dry-run breakglass fields')
  undoStop(undoVariant(m, join(f.dir, 'changed'), (o) => { for (const e of o.metadata.managedFields) if (e.manager === 'ok-173-breakglass') e.fieldsV1 = { 'f:spec': { 'f:type': {} } } }), 'undo dry-run breakglass fields')
})
const readmitCase = (m, f) => {
  const o = serverFixture(m, f.dir); let result; assert.doesNotThrow(() => { result = o.run() })
  const post = Object.fromEntries(Object.entries(result.expectations).filter(([phase]) => !phase.endsWith('.json')).map(([phase, files]) => [phase, Object.keys(files).filter((k) => k.startsWith('post-apply/') && !k.startsWith('post-apply/deployment/')).sort()]))
  assert.deepEqual(post, { p0: [], pu: [], p0b: [], g1: [], g2r: [], 'g3-withdraw': ['post-apply/WITHDRAW.delta.json'], 'g3-rollback': ['post-apply/C0_ROLLBACK.delta.json', 'post-apply/P0_MANIFEST.delta.json'], 'g3-forward': [], 'g3-restore': ['post-apply/WITHDRAW_RESTORE.delta.json'], re: ['post-apply/EMERGENCY_C_MANIFEST.delta.json', 'post-apply/EMERGENCY_P_MANIFEST.delta.json', 'post-apply/WITHDRAW_RESTORE.delta.json'], rb: [] })
  for (const [phase, files] of Object.entries(post)) for (const name of files) {
    assert.deepEqual(result.expectations[phase][name], [], `${phase}/${name} post state`)
    assert.equal(readFileSync(join(o.output, 'expectations', phase, name), 'utf8'), JSON.stringify(result.expectations[phase][name], null, 2) + '\n')
  }
  assert.notDeepEqual(result.expectations['g3-withdraw']['WITHDRAW.delta.json'], [])
  assert.deepEqual(result.expectations.g1['SAME_EPOCH_RESTORE.delta.json'], [])
  assert.deepEqual(result.expectations.pu, { 'WITHDRAW.rejection.json': { paths: ['.spec.selector'], manager: 'ok-173-breakglass' } })
  assert.deepEqual(JSON.parse(readFileSync(join(o.output, 'expectations/pu/WITHDRAW.rejection.json'), 'utf8')), result.expectations.pu['WITHDRAW.rejection.json'])
  assert.equal(result.expectations.p0['WITHDRAW.rejection.json'], undefined)
}
const nestCase = (m, f) => {
  const out = join(f.dir, 'nest')
  assert.doesNotThrow(() => m.writeExpectations(out, { expectations: { re: { 'A.delta.json': [1], 'recovery/b.delta.json': [2], 'post-apply/A.delta.json': [3], 'post-apply/recovery/b.delta.json': [4] } } }))
  assert.deepEqual(treeBytes(join(out, 'expectations', 're')), { 'A.delta.json': '[\n  1\n]\n', 'recovery/b.delta.json': '[\n  2\n]\n', 'post-apply/A.delta.json': '[\n  3\n]\n', 'post-apply/recovery/b.delta.json': '[\n  4\n]\n' })
  reject(() => m.writeExpectations(join(f.dir, 'bad'), { expectations: { re: { 'post-apply/../x.json': [] } } }), 'output name')
  reject(() => m.writeExpectations(join(f.dir, 'empty'), { expectations: { re: { 'post-apply//x.json': [] } } }), 'output name')
}
mutation('server-deployment-post-apply', 'expectations-server.mjs',
  '            expectations[`post-apply/deployment/${name}.${post.suffix}.json`] = post.value', '', (m, f) => {
    const o = serverFixture(m, f.dir)
    const { expectations } = o.run()
    const states = {
      g1: ['P1_MANIFEST', 'C1_UPGRADE'], g2r: ['SAME_EPOCH_CONTROL', 'SAME_EPOCH_RESTORE'],
      'g3-rollback': ['P0_MANIFEST', 'C0_ROLLBACK'], 'g3-forward': ['P1_MANIFEST', 'C1_FORWARD'],
      re: ['EMERGENCY_P_MANIFEST', 'EMERGENCY_C_MANIFEST'],
      rb: ['recovery/bootstrap-deployment', 'recovery/post-recovery-deployment'],
    }
    for (const [phase, names] of Object.entries(states)) for (const name of names) {
      const key = `post-apply/deployment/${name}.delta.json`
      assert.deepEqual(expectations[phase][key], [], `${phase}/${name} must be admitted at its applied state`)
      assert.equal(readFileSync(join(o.output, 'expectations', phase, key), 'utf8'), '[]\n')
    }
    assert.notDeepEqual(expectations.g1['P1_MANIFEST.delta.json'], expectations.g1['post-apply/deployment/P1_MANIFEST.delta.json'])
  })
mutation('exp-readmit-applied', 'expectations-server.mjs', 'for (const name of step.readmit.filter((a) => step.applies.includes(a)))', 'for (const name of [])', readmitCase)
mutation('exp-readmit-post-dir', 'expectations-server.mjs', '`post-apply/${name}.${admission.suffix}.json`', '`${name}.${admission.suffix}.json`', readmitCase)
mutation('server-pu-file', 'expectations-server.mjs', "result.expectations.pu = { 'WITHDRAW.rejection.json': pu.value }", '', readmitCase)
mutation('server-pu-artifact', 'expectations-server.mjs', "admit(bound('pu', 'WITHDRAW'))", "admit(read('g0-pre-h', 'WITHDRAW_RESTORE'))", readmitCase)
mutation('exp-readmit-admits', 'expectations.mjs', ', ...here.readmit.filter((a) => !here.applies.includes(a))', '', coverageCase)
mutation('exp-readmit-next-first', 'expectations.mjs', ', ...next.applies.slice(0, 1)])', '])', coverageCase)
mutation('exp-readmit-pairs', 'expectations.mjs', "C1_FORWARD: ['C0_ROLLBACK'], ", '', coverageCase)
mutation('exp-readmit-gates', 'expectations.mjs', '!readmissionGates.includes(step.phase) || ', '', coverageCase)
mutation('exp-readmit-rb', 'expectations.mjs', " || (step.phase === 'rb' && recoveryStatus !== 'rendered')", '', coverageCase)
mutation('exp-readmit-self-check', 'expectations.mjs', 'return assertReadmission(plan, recoveryStatus)', 'return plan', (m) => {
  // checkpointPlan itself must STOP when its own table leaves a pair uncovered (assertReadmission is its last step).
  assert.match(m.checkpointPlan.toString(), /assertReadmission\(plan, recoveryStatus\)/)
})
mutation('exp-writer-nest', 'expectations.mjs', "nest(Object.entries(v))", "Object.entries(v).reduce((o, [n, x]) => { if (n.startsWith('recovery/')) (o.recovery ??= {})[n.slice(9)] = x; else o[n] = x; return o }, {})", nestCase)

if (process.argv[1] === fileURLToPath(import.meta.url) && process.argv[2] === '--mutations') {
  import('./mutate.mjs').then(async ({ runMutations }) => {
    process.exitCode = await runMutations(expectationMutations.map(({ id }) => id))
  })
}
