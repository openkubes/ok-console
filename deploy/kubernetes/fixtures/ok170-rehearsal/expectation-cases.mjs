import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync, readFileSync, symlinkSync, readdirSync, statSync, existsSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { spawnSync } from 'node:child_process'
import { serverFixture } from './expectation-server-fixture.mjs'
const reject = (fn, text) => assert.throws(fn, (e) => e.message.includes(`STOP expectations ${text}`))
export const expectationCases = []
const add = (id, fn) => expectationCases.push({ id, fn })
add('exp-recovery', (m) => reject(() => m.checkpointPlan('unknown'), 'recovery status'))
add('exp-writer-link', (m, f) => { const p = join(f.dir, 'link'); symlinkSync(join(f.dir, 'absent'), p); reject(() => m.writeExpectations(p, { inputs: {} }), 'symlink output') })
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
negative('server-nonce', (o) => { o.options.nonce = '../bad' }, 'nonce')
add('server-output', (m, f) => { const o = serverFixture(m, f.dir); mkdirSync(o.output); reject(o.run, 'output exists'); assert.equal(o.calls.length, 0) })
negative('server-success', (o) => { o.fault = 'success-warning' }, 'kubectl failed, stderr or empty stdout')
negative('server-inventory', (o) => { o.render.splice(0, 1) }, 'render inventory')
negative('server-uid', (o) => { o.fault = 'uid' }, 'namespace UID')
negative('server-quota', (o) => { o.fault = 'quota' }, 'quota not enforced')
negative('server-fidelity', (o) => { o.fault = 'fidelity' }, 'scratch fidelity')
negative('server-artifact', (o) => { o.packages.P1_MANIFEST.metadata.namespace = 'foreign' }, 'artifact target')
negative('server-rejection', (o) => { o.fault = 'rejection' }, 'unclassified rejection')
negative('server-managers', (o) => { o.fault = 'managers' }, 'multiple conflict managers')
negative('server-verifier', (o) => { o.fault = 'verifier' }, 'verifier conflict')
negative('server-pre-service', (o) => { o.fault = 'pre-service' }, 'pre-h Service delta')
negative('server-scheduled', (o) => { o.fault = 'scheduled' }, 'scheduled conflict')

add('server-output-link', (m, f) => { const o = serverFixture(m, f.dir); const path = join(f.dir, 'link'); mkdirSync(join(f.dir, 'actual')); symlinkSync(join(f.dir, 'actual'), path); o.output = join(path, 'out'); reject(() => m.serverExpectations({}, f.dir, o.output, o.options), 'symlink output'); assert.equal(o.calls.length, 0) })

export const expectationMutations = [
  { id: 'server-fresh-read', file: 'expectations-server.mjs', from: 'const fresh = get(artifact)', to: 'const fresh = bases.find((o) => id(o) === id(artifact))' },
  { id: 'server-real-apply', file: 'expectations-server.mjs', from: '          apply(artifact)', to: '' },
  { id: 'server-quota-order', file: 'expectations-server.mjs', from: "while (object(['get', 'ResourceQuota/no-pods', '-n', namespace, '-o', 'json']).status?.hard?.pods !== '0')", to: 'while (false)' },
  { id: 'server-real-handover', file: 'expectations-server.mjs', from: 'apply(restore, live); apply(release, bg)', to: '' },
  { id: 'server-update-restore', file: 'expectations-server.mjs', from: "patch([{ op: remove ? 'add' : 'replace', path, value: finalValue }])", to: '' },
  { id: 'server-revision-change', file: 'expectations-server.mjs', from: 'if (Object.hasOwn(a.metadata.annotations ?? {}, revision) && Object.hasOwn(b.metadata.annotations ?? {}, revision) && equal(a.metadata.annotations[revision], b.metadata.annotations[revision]))', to: 'if (true)' },
  { id: 'server-conflict-help', file: 'expectations-server.mjs', from: 'if (body.slice(help + 1).trimEnd() !== conflictHelp) return null;', to: '' },
  { id: 'server-conflict-warning', file: 'expectations-server.mjs', from: "  stderr = stderr.replace(/^(?:Warning:[^\\r\\n]*\\r?\\n)+/, '');", to: '' },
]
for (const mutation of expectationMutations.slice(0, 5)) add(mutation.id, (m, f) => {
  const o = serverFixture(m, f.dir)
  assert.doesNotThrow(() => {
    const result = o.run()
    for (const [i, call] of o.calls.entries()) if (call.args?.includes('--dry-run=server')) assert.equal(o.calls[i - 1].args[0], 'get')
    const quota = o.calls.filter((c) => c.args?.[1] === 'ResourceQuota/no-pods')
    assert.equal(quota.length, 2)
    assert.deepEqual(result.expectations.g2r['SAME_EPOCH_RESTORE.delta.json'], [{ path: '/spec/template/spec/containers/0/image', value: 'c1' }])
    assert.deepEqual(result.expectations.re['WITHDRAW_RESTORE.delta.json'], [{ path: '/spec/selector/app', value: 'producer' }, { path: '/spec/selector/fault', deleted: true }])
    assert.ok(o.calls.some((c) => c.args?.[0] === 'patch' && c.object[0].op === 'add'))
    assert.deepEqual(result.inputs['pre-h'].deltas['Service/observed-state-producer'], [])
  })
})
add('server-revision-change', (m) => {
  const a = { metadata: { annotations: { 'deployment.kubernetes.io/revision': '1' } } }, b = structuredClone(a)
  b.metadata.annotations['deployment.kubernetes.io/revision'] = '2'
  assert.deepEqual(m.admissionDelta(a, b), [{ path: '/metadata/annotations/deployment.kubernetes.io~1revision', value: '2' }])
})
add('server-conflict-help', (m) => assert.equal(m.classifyRejection('error: Apply failed with 1 conflict: conflict with "owner": .spec.selector\nPlease review the fields above--bad help\n', {}), null))
add('server-conflict-warning', (m) => assert.doesNotThrow(() => assert.deepEqual(m.classifyRejection('Warning: default\nerror: Apply failed with 1 conflict: conflict with "owner": .spec.selector\n', {}), { classification: 'conflict', paths: ['.spec.selector'], managers: ['owner'] })))

expectationMutations.push({ id: 'server-patch-file', file: 'expectations-server.mjs', from: '`--patch-file=${file}`', to: "'--patch-file=/dev/stdin'" })
add('server-patch-file', (m, f) => {
  const o = serverFixture(m, f.dir), run = o.options.run, files = []
  o.options.run = (config, args, input, ...rest) => {
    if (args[0] === 'patch') {
      const path = args.find((a) => a.startsWith('--patch-file=')).slice('--patch-file='.length)
      files.push(path)
      assert.doesNotThrow(() => {
        assert.equal(statSync(path).mode & 0o777, 0o600)
        assert.equal(statSync(dirname(path)).mode & 0o777, 0o700)
        const object = join(f.dir, 'local-object.json')
        writeFileSync(object, JSON.stringify(o.state.get(args[1])))
        const response = spawnSync('kubectl', ['patch', '--local', '-f', object, '--type=json', `--patch-file=${path}`, '-o', 'json', '--request-timeout=15s'], { input, encoding: 'utf8', env: { ...process.env, KUBECONFIG: '/dev/null', KUBECTL_KUBERC: 'false' } })
        assert.equal(response.status, 0, response.stderr)
        const patched = JSON.parse(response.stdout), ops = JSON.parse(readFileSync(path, 'utf8'))
        if (ops[0].op === 'remove') assert.equal(patched.metadata.annotations, undefined)
        else assert.equal(patched.metadata.annotations['kubectl.kubernetes.io/restartedAt'], 'captured')
      })
    }
    return run(config, args, input, ...rest)
  }
  o.run()
  assert.ok(files.length >= 2)
  for (const path of files) assert.equal(existsSync(path), false)
})

expectationMutations.push({ id: 'server-owner-order', file: 'expectations-server.mjs', from: 'return result.sort((a, b) => JSON.stringify(a) < JSON.stringify(b) ? -1 : JSON.stringify(a) > JSON.stringify(b) ? 1 : 0)', to: 'return result' })
add('server-owner-order', (m, f) => {
  const aDir = join(f.dir, 'ordered'), bDir = join(f.dir, 'reversed'); mkdirSync(aDir); mkdirSync(bDir)
  const a = serverFixture(m, aDir), b = serverFixture(m, bDir), run = b.options.run
  b.options.nonce = 'two'
  b.options.run = (c, args, ...rest) => {
    const response = run(c, args, ...rest)
    if (args[0] === 'get' && args.includes('--show-managed-fields')) {
      const value = JSON.parse(response.stdout); value.metadata.managedFields.reverse(); response.stdout = JSON.stringify(value)
    }
    return response
  }
  a.run(); b.run()
  assert.deepEqual(treeBytes(a.output), treeBytes(b.output))
})

expectationMutations.push({ id: 'server-revision-presence', file: 'expectations-server.mjs', from: 'Object.hasOwn(a.metadata.annotations ?? {}, revision) && Object.hasOwn(b.metadata.annotations ?? {}, revision) && equal(a.metadata.annotations[revision], b.metadata.annotations[revision])', to: 'equal(a.metadata.annotations?.[revision], b.metadata.annotations?.[revision])' })
add('server-revision-presence', (m) => {
  assert.deepEqual(m.admissionDelta({ metadata: {} }, { metadata: { annotations: {} } }), [{ path: '/metadata/annotations', value: {} }])
})
