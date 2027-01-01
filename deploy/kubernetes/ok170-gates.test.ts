// @vitest-environment node
import { spawnSync } from 'node:child_process'
import { chmodSync, mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setImmediate } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'

// Each case launches several real CLI processes; allow for slow mounted filesystems.
vi.setConfig({ testTimeout: 20_000 })

const tool = process.env.OK170_GATE_TOOL ?? fileURLToPath(new URL('./ok170-gates.mjs', import.meta.url))
const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  // Let Vitest publish progress between synchronous CLI subprocess cases.
  return setImmediate()
})
const copy = <T,>(x: T): T => structuredClone(x)
const selector = ['f:spec', 'f:selector']
const ports = ['f:spec', 'f:ports']
function entry(manager: string, paths = [selector], operation = 'Apply') {
  const fieldsV1: Record<string, unknown> = {}
  for (const path of paths) {
    let node = fieldsV1
    for (const key of path) { node[key] ??= {}; node = node[key] as Record<string, unknown> }
  }
  return { manager, operation, apiVersion: 'v1', fieldsType: 'FieldsV1', fieldsV1 }
}
function baseline() {
  return { apiVersion: 'v1', kind: 'Service', metadata: {
    name: 'observed-state-producer', namespace: 'openkubes-console', uid: 'uid-1', resourceVersion: '7', generation: 1,
    labels: { app: 'producer' }, annotations: { retained: 'yes' }, managedFields: [entry('old', [selector, ports])],
  }, spec: { selector: { app: 'producer' }, ports: [{ port: 80 }], env: [{ name: 'A', value: 'a' }, { name: 'B', value: 'b' }] } }
}
type Reply = { stdout?: string; stderr?: string; status?: number; sleep?: boolean }
const reply = (x: unknown): Reply => ({ stdout: JSON.stringify(x) })
const discovery = { stdout: readFileSync(new URL('./fixtures/ok170-api-resources-wide.txt', import.meta.url), 'utf8') }
// Preserve the captured header offsets when constructing exceptional discovery rows.
function discoveryRow(cells: string[]) {
  const columns = [...discovery.stdout.split('\n')[0].matchAll(/\S+/g)]
  return cells.map((cell, i) => i + 1 < columns.length
    ? cell.padEnd(columns[i + 1].index! - columns[i].index!) : cell).join('') + '\n'
}

const version = reply({ clientVersion: { gitVersion: 'v1.34.1' } })
function harness() {
  const dir = mkdtempSync(join(tmpdir(), 'ok170-')); dirs.push(dir)
  const log = join(dir, 'calls.jsonl')
  writeFileSync(join(dir, 'kubectl'), `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
fs.appendFileSync(process.env.CALL_LOG, JSON.stringify({args, kuberc: process.env.KUBECTL_KUBERC, input: fs.readFileSync(0, 'utf8')})+'\\n');
if (JSON.stringify(args.slice(0,5)) !== JSON.stringify(['--context','kind-unit','--namespace','openkubes-console','--request-timeout=10s'])) { process.stderr.write('bad target'); process.exit(99); }
const q = JSON.parse(fs.readFileSync(process.env.REPLIES, 'utf8'));
const r = q.shift(); fs.writeFileSync(process.env.REPLIES, JSON.stringify(q));
if (!r) { process.stderr.write('unexpected call'); process.exit(98); }
if (r.sleep) setTimeout(() => {}, 30000);
else { process.stdout.write(r.stdout ?? ''); process.stderr.write(r.stderr ?? ''); process.exitCode = r.status ?? 0; }
`)
  chmodSync(join(dir, 'kubectl'), 0o755)
  let discoveryReply = discovery
  let n = 0
  function input(value: unknown) { const path = join(dir, `input-${n++}.json`); writeFileSync(path, JSON.stringify(value)); return path }
  function run(mode: string, flags: string[], replies: Reply[], kuberc: string | null = 'false', target = ['--context', 'kind-unit', '--namespace', 'openkubes-console']) {
    if (mode === 'permissions' && replies.length) replies = [replies[0], discoveryReply, ...replies.slice(1)]
    writeFileSync(join(dir, 'replies.json'), JSON.stringify(replies)); writeFileSync(log, '')
    const env = { ...process.env, PATH: `${dir}:${process.env.PATH}`, CALL_LOG: log, REPLIES: join(dir, 'replies.json') }
    if (kuberc === null) delete env.KUBECTL_KUBERC
    else env.KUBECTL_KUBERC = kuberc
    const r = spawnSync(process.execPath, [tool, mode, ...target, ...flags], { encoding: 'utf8', env, timeout: 18000 })
    return { ...r, calls: readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map((s) => JSON.parse(s) as { args: string[]; input: string; kuberc: string }) }
  }
  return { input, run, discover: (r: Reply) => { discoveryReply = r as typeof discovery } }
}
type Run = ReturnType<ReturnType<typeof harness>['run']>
function failed(r: Run, reason: string) {
  expect(r.status).not.toBe(0); expect(r.stdout).not.toContain('PASS ')
  expect(r.stderr.trim().split('\n')).toHaveLength(1)
  expect(r.stderr).toBe(`${reason}\n`)
}
function passed(r: Run, mode: string) {
  expect(r.stderr).toBe(''); expect(r.status).toBe(0)
  expect(r.stdout.trim().split('\n').at(-1)).toBe(`PASS ${mode}`)
  expect(r.stdout.match(/^PASS /gm)).toHaveLength(1)
  expect(() => JSON.parse(r.stdout.split('\n')[0])).not.toThrow()
  expect(r.calls[0].args.slice(5)).toEqual(['version', '--client', '-o', 'json'])
  for (const c of r.calls) {
    expect(c.args.slice(0, 5)).toEqual(['--context', 'kind-unit', '--namespace', 'openkubes-console', '--request-timeout=10s'])
    expect(c.kuberc).toBe('false')
    if (c.args[5] === 'get' && c.args[6] !== 'serviceaccount' && mode !== 'runtime-identity') expect(c.args).toContain('--show-managed-fields')
    if (c.args[5] === 'apply') {
      for (const flag of ['--server-side', '--force-conflicts=false', '--show-managed-fields']) expect(c.args).toContain(flag)
      expect(c.args.slice(-4)).toEqual(['-f', '-', '-o', 'json'])
      expect(c.args.some((a) => a.startsWith('--field-manager='))).toBe(true)
    }
  }
}
function inventory(h: ReturnType<typeof harness>) {
  return ['--allowlist', h.input({ 'Service/observed-state-producer': [{ manager: 'old', operation: 'Apply' }] })]
}
function ownership(h: ReturnType<typeof harness>, before = baseline(), mode = 'ownership-adopt') {
  return ['--snapshot', h.input(before), '--selected', h.input({ 'Service/observed-state-producer': { manager: 'new', paths: [selector] } }),
    '--artifact', h.input({ apiVersion: 'v1', kind: 'Service', metadata: { name: before.metadata.name }, spec: before.spec }),
    ...(mode === 'ownership-release' ? ['--manager', 'old'] : [])]
}
function adopted() { const x = baseline(); x.metadata.managedFields.push(entry('new')); return x }

describe('target and input guards through the real entrypoint', () => {
  it.each([null, 'true', 'False', ''])('refuses KUBECTL_KUBERC=%s before any call', (value) => {
    const h = harness(); const f = inventory(h)
    const bad = h.run('ownership-inventory', f, [], value); failed(bad, 'KUBECTL_KUBERC must be false'); expect(bad.calls).toEqual([])
    passed(h.run('ownership-inventory', f, [version, reply(baseline())]), 'ownership-inventory')
  })
  it.each([[], ['--context', 'kind-unit'], ['--namespace', 'openkubes-console'], ['--context', '', '--namespace', 'openkubes-console']].map((target) => ({ target })))('requires both nonempty target flags $target', ({ target }) => {
    const h = harness(); const f = inventory(h); const bad = h.run('ownership-inventory', f, [], 'false', target)
    failed(bad, target.includes('') ? 'missing flag value' : target.includes('--context') ? 'missing --namespace' : 'missing --context'); expect(bad.calls).toEqual([])
    passed(h.run('ownership-inventory', f, [version, reply(baseline())]), 'ownership-inventory')
  })
  it.each(['unknown', 'duplicate', 'null', 'empty', 'wrong-type', 'malformed', 'unknown-mode'])('rejects %s inputs before calls', (caseName) => {
    const h = harness(); let f = inventory(h); let mode = 'ownership-inventory'
    if (caseName === 'unknown') f.push('--extra', 'value')
    if (caseName === 'duplicate') f.push('--allowlist', f[1])
    if (caseName === 'null') f = ['--allowlist', h.input(null)]
    if (caseName === 'empty') f = ['--allowlist', h.input({})]
    if (caseName === 'wrong-type') f = ['--allowlist', h.input([])]
    if (caseName === 'malformed') { writeFileSync(f[1], '{'); }
    if (caseName === 'unknown-mode') mode = 'no-mode'
    const bad = h.run(mode, f, []); failed(bad, ({ unknown: 'unknown or duplicate flag', duplicate: 'unknown or duplicate flag', null: 'invalid allowlist', empty: 'invalid allowlist', 'wrong-type': 'invalid allowlist', malformed: 'missing or invalid JSON input', 'unknown-mode': 'unknown mode' })[caseName]!); expect(bad.calls).toEqual([])
    passed(h.run('ownership-inventory', inventory(h), [version, reply(baseline())]), 'ownership-inventory')
  })
  it.each(['version', 'stderr', 'empty', 'unparsable', 'missing', 'nonzero'])('fails closed on kubectl %s', (c) => {
    const h = harness(); const f = inventory(h)
    const replies = c === 'version' ? [reply({ clientVersion: { gitVersion: 'v1.35.0' } })]
      : [version, c === 'stderr' ? { ...reply(baseline()), stderr: 'warning secret-data' }
        : c === 'empty' ? {} : c === 'unparsable' ? { stdout: '{' }
          : c === 'missing' ? { stdout: 'null' } : { status: 1, stderr: 'not found private-content' }]
    const bad = h.run('ownership-inventory', f, replies); failed(bad, c === 'version' ? 'wrong kubectl client version' : c === 'unparsable' ? 'unparsable kubectl JSON' : c === 'missing' ? 'invalid kubectl object' : 'kubectl failed, stderr or empty stdout')
    if (c === 'version') expect(bad.calls).toHaveLength(1)
    expect(bad.stderr + bad.stdout).not.toMatch(/secret-data|private-content/)
    passed(h.run('ownership-inventory', f, [version, reply(baseline())]), 'ownership-inventory')
  })
  it('kills a stalled child using its own deadline', () => {
    const h = harness(); const f = inventory(h)
    failed(h.run('ownership-inventory', f, [{ sleep: true }]), 'kubectl timeout')
    passed(h.run('ownership-inventory', f, [version, reply(baseline())]), 'ownership-inventory')
  }, 20000)
})

describe('ownership inventory', () => {
  it.each(['foreign', 'forbidden', 'unknown-operation', 'wrong-operation', 'fieldsType', 'fieldsV1', 'duplicate-entry'])('rejects %s then accepts baseline', (c) => {
    const h = harness(); const x = baseline(); const f = inventory(h)
    if (c === 'foreign' || c === 'forbidden') x.metadata.managedFields.push(entry(c === 'foreign' ? 'intruder' : 'ok-170-acceptance'))
    if (c === 'forbidden') { f.push('--forbid-manager', 'ok-170-acceptance'); writeFileSync(f[1], JSON.stringify({ 'Service/observed-state-producer': [{ manager: 'old', operation: 'Apply' }, { manager: 'ok-170-acceptance', operation: 'Apply' }] })) }
    if (c === 'unknown-operation') x.metadata.managedFields[0].operation = 'Delete'
    if (c === 'wrong-operation') x.metadata.managedFields[0].operation = 'Update'
    if (c === 'fieldsType') x.metadata.managedFields[0].fieldsType = 'Other'
    if (c === 'fieldsV1') x.metadata.managedFields[0].fieldsV1 = null as unknown as Record<string, unknown>
    if (c === 'duplicate-entry') x.metadata.managedFields.push(copy(x.metadata.managedFields[0]))
    failed(h.run('ownership-inventory', f, [version, reply(x)]), c === 'foreign' || c === 'wrong-operation' ? 'foreign manager or operation' : c === 'forbidden' ? 'forbidden manager' : c === 'duplicate-entry' ? 'duplicate managedFields entry' : 'invalid managedFields operation or fieldsV1')
    passed(h.run('ownership-inventory', f, [version, reply(baseline())]), 'ownership-inventory')
  })
})

describe('retained snapshot adoption and release', () => {
  it.each(['extra-adoption', 'missing-adoption', 'other-owner', 'value', 'env-order', 'generation', 'label', 'annotation'])('rejects adoption %s before positive fixture', (c) => {
    const h = harness(); const f = ownership(h); const bad = adopted()
    if (c === 'extra-adoption') bad.metadata.managedFields[1] = entry('new', [selector, ports])
    if (c === 'missing-adoption') bad.metadata.managedFields.pop()
    if (c === 'other-owner') bad.metadata.managedFields[0] = entry('old', [ports])
    if (c === 'value') bad.spec.selector.app = 'changed'
    if (c === 'env-order') bad.spec.env.reverse()
    if (c === 'generation') bad.metadata.generation++
    if (c === 'label') bad.metadata.labels.app = 'changed'
    if (c === 'annotation') bad.metadata.annotations.retained = 'changed'
    failed(h.run('ownership-adopt', f, [version, reply(baseline()), reply(bad)]), c === 'extra-adoption' || c === 'missing-adoption' ? 'extra or missing adoption' : c === 'other-owner' ? 'other owner changed' : 'values, env order or generation changed')
    passed(h.run('ownership-adopt', f, [version, reply(baseline()), reply(adopted())]), 'ownership-adopt')
  })
  it.each(['uid', 'resourceVersion', 'missing-snapshot', 'missing-live', 'artifact-kind', 'artifact-namespace'])('rejects %s before dry-run', (c) => {
    const h = harness(); const f = ownership(h); const live = baseline()
    if (c === 'uid') live.metadata.uid = 'new'
    if (c === 'resourceVersion') live.metadata.resourceVersion = '8'
    if (c === 'missing-snapshot') rmSync(f[1])
    if (c === 'artifact-kind') { const a = baseline(); a.kind = 'ConfigMap'; writeFileSync(f[5], JSON.stringify(a)) }
    if (c === 'artifact-namespace') { const a = baseline(); a.metadata.namespace = 'default'; writeFileSync(f[5], JSON.stringify(a)) }
    const bad = h.run('ownership-adopt', f, [version, c === 'missing-live' ? { status: 1 } : reply(live)])
    failed(bad, ({ uid: 'stale snapshot', resourceVersion: 'stale snapshot', 'missing-snapshot': 'missing or invalid JSON input', 'missing-live': 'kubectl failed, stderr or empty stdout', 'artifact-kind': 'artifact identity mismatch', 'artifact-namespace': 'namespace mismatch' })[c]!); expect(bad.calls.length).toBeLessThanOrEqual(2)
    passed(h.run('ownership-adopt', ownership(h), [version, reply(baseline()), reply(adopted())]), 'ownership-adopt')
  })
  it.each(['before-adoption', 'over-release', 'under-release', 'new-path', 'other-owner'])('rejects release %s before positive fixture', (c) => {
    const h = harness(); const before = c === 'before-adoption' ? baseline() : adopted()
    const f = ownership(h, before, 'ownership-release'); const after = adopted()
    after.metadata.managedFields[0] = entry('old', [ports])
    if (c === 'over-release') after.metadata.managedFields.shift()
    if (c === 'under-release') after.metadata.managedFields[0] = entry('old', [selector, ports])
    if (c === 'new-path') after.metadata.managedFields[0] = entry('old', [ports, ['f:metadata', 'f:labels']])
    if (c === 'other-owner') after.metadata.managedFields[1] = entry('new', [ports])
    failed(h.run('ownership-release', f, [version, reply(before), reply(after)]), c === 'before-adoption' ? 'release before adoption' : c === 'other-owner' ? 'other owner changed' : 'over-release, under-release or newly owned path')
    const positive = adopted(); positive.metadata.managedFields[0] = entry('old', [ports])
    passed(h.run('ownership-release', ownership(h, adopted(), 'ownership-release'), [version, reply(adopted()), reply(positive)]), 'ownership-release')
  })
  it.each(['ownership-adopt', 'ownership-release'])('%s compares the apply re-read against the retained snapshot and pins resourceVersion', (mode) => {
    const h = harness(); const before = mode === 'ownership-adopt' ? baseline() : adopted()
    const after = adopted(); if (mode === 'ownership-release') after.metadata.managedFields[0] = entry('old', [ports])
    const f = [...ownership(h, before, mode), '--apply']; const changed = copy(after); changed.spec.selector.app = 'changed'
    failed(h.run(mode, f, [version, reply(before), reply(after), reply(after), reply(changed)]), 'values, env order or generation changed')
    const good = h.run(mode, f, [version, reply(before), reply(after), reply(after), reply(after)])
    passed(good, mode)
    const apply = good.calls.filter((c) => c.args.includes('apply'))
    expect(apply).toHaveLength(2)
    expect(JSON.parse(apply[1].input).metadata.resourceVersion).toBe('7')
    expect(apply[0].args).toContain('--force-conflicts=false')
  })
  it.each(['ownership-adopt', 'ownership-release'])('%s preserves distinct entries for the same manager', (mode) => {
    const h = harness(); const before = mode === 'ownership-adopt' ? baseline() : adopted()
    const target = mode === 'ownership-adopt' ? 'new' : 'old'
    const extraPath = mode === 'ownership-adopt' ? ports : ['f:metadata', 'f:labels', 'f:app']
    before.metadata.managedFields.push(entry(target, [extraPath], 'Update'))
    const good = copy(before)
    if (mode === 'ownership-adopt') good.metadata.managedFields.push(entry('new'))
    else good.metadata.managedFields[0] = entry('old', [ports])
    const bad = copy(good); bad.metadata.managedFields = bad.metadata.managedFields.filter((e) => e.operation !== 'Update')
    const applyEntry = bad.metadata.managedFields.findIndex((e) => e.manager === target)
    bad.metadata.managedFields[applyEntry] = entry(target, mode === 'ownership-adopt' ? [selector, extraPath] : [ports, extraPath])
    const f = ownership(h, before, mode)
    failed(h.run(mode, f, [version, reply(before), reply(bad)]), 'other owner changed')
    passed(h.run(mode, f, [version, reply(before), reply(good)]), mode)
  })
  it('preserves ConfigMap data and binaryData', () => {
    const h = harness(); const before = { ...baseline(), kind: 'ConfigMap', data: { safe: 'private' }, binaryData: { binary: 'c2VjcmV0' } }
    const f = ['--snapshot', h.input(before), '--artifact', h.input(before), '--selected', h.input({ 'ConfigMap/observed-state-producer': { manager: 'new', paths: [selector] } })]
    const good = copy(before); good.metadata.managedFields.push(entry('new'))
    for (const key of ['data', 'binaryData'] as const) {
      const bad = copy(good); bad[key] = { changed: 'private' } as typeof bad[typeof key]
      failed(h.run('ownership-adopt', f, [version, reply(before), reply(bad)]), 'values, env order or generation changed')
    }
    const r = h.run('ownership-adopt', f, [version, reply(before), reply(good)]); passed(r, 'ownership-adopt')
    expect(r.stdout).not.toMatch(/private|c2VjcmV0/)
  })
  it('canonicalises associative keys and records dot ownership', () => {
    const h = harness(); const before = baseline(); const good = adopted()
    const p = ['f:spec', 'f:ports', 'k:{"protocol":"TCP","port":80}']
    good.metadata.managedFields[1] = entry('new', [p])
    before.metadata.managedFields[0] = entry('old', [p])
    good.metadata.managedFields[0] = copy(before.metadata.managedFields[0])
    const f = ownership(h, before); writeFileSync(f[3], JSON.stringify({ 'Service/observed-state-producer': { manager: 'new', paths: [['f:spec', 'f:ports', 'k:{"port":80,"protocol":"TCP"}']] } }))
    good.metadata.managedFields[1].fieldsV1 = { 'f:spec': { 'f:ports': { 'k:{"protocol":"TCP","port":80}': { '.': {}, 'f:port': {} } } } }
    failed(h.run('ownership-adopt', f, [version, reply(before), reply(good)]), 'extra or missing adoption')
    good.metadata.managedFields[1] = entry('new', [p])
    passed(h.run('ownership-adopt', f, [version, reply(before), reply(good)]), 'ownership-adopt')
  })
})

function permissionFlags(h: ReturnType<typeof harness>) { return ['--matrix', h.input({ 'ok-console': { allow: [['get', 'configmaps']], deny: [['get', 'secrets'], ['get', 'pods']] } })] }
const sa = reply({ kind: 'ServiceAccount', metadata: { name: 'ok-console', namespace: 'openkubes-console' } })
const rules = reply({ status: { incomplete: false, resourceRules: [{ verbs: ['get'], resources: ['configmaps'], apiGroups: [''] }] } })
const yes = { stdout: 'yes\n' }; const no = { stdout: 'no\n', status: 1 }
describe('permission controls', () => {
  it.each(['denial-yes', 'positive-no', 'impersonation', 'stderr', 'empty', 'wrong-exit', 'missing-sa'])('rejects %s then passes explicit namespace checks', (c) => {
    const h = harness(); const f = permissionFlags(h)
    const replies = [version, sa, yes, rules, no, no].map(copy)
    if (c === 'denial-yes') replies[4] = yes
    if (c === 'positive-no') replies[2] = no
    if (c === 'impersonation') replies[4] = { status: 1, stderr: 'Error from server (Forbidden): cannot impersonate' }
    if (c === 'stderr') replies[4] = { ...no, stderr: 'warning' }
    if (c === 'empty') replies[4] = { status: 1 }
    if (c === 'wrong-exit') replies[4] = { stdout: 'no\n', status: 0 }
    if (c === 'missing-sa') replies[1] = { status: 1 }
    failed(h.run('permissions', f, replies), c === 'positive-no' ? 'positive permission control failed' : c === 'missing-sa' ? 'kubectl failed, stderr or empty stdout' : 'permission denial failed')
    const good = h.run('permissions', f, [version, sa, yes, rules, no, no]); passed(good, 'permissions')
    const checks = good.calls.filter((c) => c.args.includes('can-i'))
    expect(checks.map((c) => c.args.slice(7, 9))).toEqual([['get', 'configmaps'], ['get', 'secrets'], ['get', 'pods']])
    for (const call of checks) expect(call.args).toContain('--as=system:serviceaccount:openkubes-console:ok-console')
  })
})

describe('admission compares all changed leaves in both directions', () => {
  function flags(h: ReturnType<typeof harness>, delta: unknown = [{ path: '/spec/selector/app', value: 'new' }]) {
    return ['--snapshot', h.input(baseline()), '--artifact', h.input(baseline()), '--manager', 'old', '--delta', h.input(delta)]
  }
  it.each(['missing-field', 'extra-field', 'unexpected-default', 'undeclared-deletion', 'wrong-value', 'no-delta'])('rejects %s before exact delta passes', (c) => {
    const h = harness(); const f = flags(h); const bad = baseline(); bad.spec.selector.app = 'new'
    if (c === 'missing-field') delete (bad.spec.selector as { app?: string }).app
    if (c === 'extra-field') Object.assign(bad.spec, { extra: true })
    if (c === 'unexpected-default') Object.assign(bad.spec, { sessionAffinity: 'None' })
    if (c === 'undeclared-deletion') delete (bad.spec as { ports?: unknown }).ports
    if (c === 'wrong-value') bad.spec.selector.app = 'unexpected'
    if (c === 'no-delta') bad.spec.selector.app = 'producer'
    failed(h.run('admission', f, [version, reply(baseline()), reply(bad)]), c === 'no-delta' ? 'approved delta not realised' : ['missing-field', 'wrong-value'].includes(c) ? 'approved delta value mismatch' : 'unapproved admission delta')
    const good = baseline(); good.spec.selector.app = 'new'
    passed(h.run('admission', f, [version, reply(baseline()), reply(good)]), 'admission')
  })
  it('requires a declared deletion to remove an existing field', () => {
    const h = harness()
    const invalid = flags(h, [{ path: '/spec/alreadyAbsent', deleted: true }])
    failed(h.run('admission', invalid, [version, reply(baseline()), reply(baseline())]), 'approved delta not realised')
    passed(h.run('admission', flags(h, []), [version, reply(baseline()), reply(baseline())]), 'admission')
  })
  it('accepts declared deletion and distinguishes missing from null', () => {
    const h = harness(); const out = baseline(); delete (out.spec.selector as { app?: unknown }).app
    const f = flags(h, [{ path: '/spec/selector/app', deleted: true }])
    const bad = baseline(); (bad.spec.selector as { app: unknown }).app = null
    failed(h.run('admission', f, [version, reply(baseline()), reply(bad)]), 'approved delta value mismatch')
    passed(h.run('admission', f, [version, reply(baseline()), reply(out)]), 'admission')
  })
  it.each(['duplicate', 'overlap', 'bad-pointer', 'null', 'both'])('rejects malformed %s delta before any call', (c) => {
    const h = harness(); const d = { path: '/spec/selector/app', value: 'new' }
    const delta = c === 'duplicate' ? [d, d] : c === 'overlap' ? [d, { path: '/spec/selector', value: {} }]
      : c === 'bad-pointer' ? [{ path: '/spec/~2', value: 1 }] : c === 'null' ? null : [{ ...d, deleted: true }]
    const r = h.run('admission', flags(h, delta), []); failed(r, c === 'duplicate' || c === 'overlap' ? 'overlapping delta paths' : c === 'null' ? 'invalid delta' : 'invalid delta entry'); expect(r.calls).toEqual([])
    const good = baseline(); good.spec.selector.app = 'new'
    passed(h.run('admission', flags(h), [version, reply(baseline()), reply(good)]), 'admission')
  })
  it.each(['conflict', 'invalid'])('expected %s only inverts the classified rejection', (classification) => {
    const h = harness(); const f = flags(h); const stderr = classification === 'conflict'
      ? 'error: Apply failed with 1 conflict: conflict with "ok-172-live": .spec.template.spec.containers[name="console"].image\n'
      : 'The Service "observed-state-producer" is invalid: spec.ports: Required value\n'
    failed(h.run('admission', f, [version, reply(baseline()), { status: 1, stderr }]), `admission rejected: ${classification}`)
    const path = classification === 'conflict' ? '.spec.template.spec.containers[name="console"].image' : 'spec.ports'
    const expected = [...f.slice(0, -2), '--expect-rejection', classification, '--expect-paths', JSON.stringify([path]), ...(classification === 'conflict' ? ['--expect-conflict-manager', 'ok-172-live'] : [])]
    for (const wrong of ['Error from server (Forbidden): private', 'Error from server (Conflict): object has been modified', 'Error from server (NotFound): private']) {
      failed(h.run('admission', expected, [version, reply(baseline()), { status: 1, stderr: wrong }]), 'expected rejection absent or unclassified')
    }
    failed(h.run('admission', expected, [version, reply(baseline()), reply(baseline())]), 'expected rejection absent or unclassified')
    passed(h.run('admission', expected, [version, reply(baseline()), { status: 1, stderr }]), 'admission')
    if (classification === 'conflict') passed(h.run('admission', expected, [version, reply(baseline()), { status: 1, stderr: stderr.replace('error: ', 'Error from server (Conflict): ') }]), 'admission')
  })
})

describe('round 2 wrong-PASS regressions', () => {
  it.each(['absent', 'empty', 'required', 'required-subresource', 'required-operation', 'subresource'])('inventory rejects %s ownership', (c) => {
    const h = harness(); const x = baseline(); const f = inventory(h)
    if (c === 'absent') delete (x.metadata as { managedFields?: unknown }).managedFields
    if (c === 'empty') x.metadata.managedFields = []
    if (c === 'required') writeFileSync(f[1], JSON.stringify({ 'Service/observed-state-producer': [{ manager: 'old', operation: 'Apply' }, { manager: 'missing', operation: 'Apply', required: true }] }))
    if (c.startsWith('required-')) writeFileSync(f[1], JSON.stringify({ 'Service/observed-state-producer': [{ manager: 'old', operation: 'Apply' }, { manager: 'old', operation: c === 'required-operation' ? 'Update' : 'Apply', subresource: c === 'required-subresource' ? 'status' : '', required: true }] }))
    if (c === 'subresource') Object.assign(x.metadata.managedFields[0], { subresource: 'status' })
    failed(h.run('ownership-inventory', f, [version, reply(x)]), c.startsWith('required') ? 'required manager absent' : c === 'subresource' ? 'foreign manager or operation' : 'missing managedFields')
  })
  it.each(['immutable', 'finalizers', 'ownerReferences'])('compares root %s for admission, adoption, release, freshness and apply', (key) => {
    const h = harness(); const before = baseline(); const good = adopted()
    const changed = copy(good)
    Object.assign(key === 'immutable' ? changed : changed.metadata, { [key]: key === 'immutable' ? true : key === 'finalizers' ? ['example.com/hold'] : [{ uid: 'owner' }] })
    const f = ownership(h)
    failed(h.run('ownership-adopt', f, [version, reply(before), reply(changed)]), 'values, env order or generation changed')
    failed(h.run('ownership-adopt', [...f, '--apply'], [version, reply(before), reply(good), reply(good), reply(changed)]), 'values, env order or generation changed')
    failed(h.run('ownership-adopt', f, [version, reply(changed)]), 'stale snapshot')
    const release = copy(changed); release.metadata.managedFields[0] = entry('old', [ports])
    failed(h.run('ownership-release', ownership(h, good, 'ownership-release'), [version, reply(good), reply(release)]), 'values, env order or generation changed')
    const base = ['--snapshot', h.input(before), '--artifact', h.input(before), '--manager', 'old']
    failed(h.run('admission', [...base, '--delta', h.input([])], [version, reply(before), reply(changed)]), 'unapproved admission delta')
    const path = key === 'immutable' ? '/immutable' : `/metadata/${key}`
    const value = key === 'immutable' ? true : (changed.metadata as unknown as Record<string, unknown>)[key]
    passed(h.run('admission', [...base, '--delta', h.input([{ path, value }])], [version, reply(before), reply(changed)]), 'admission')
  })
  it('rejects unowned selected paths and sole adopter ownership', () => {
    const h = harness()
    for (const before of [baseline(), adopted()]) {
      before.metadata.managedFields[0] = entry('old', [ports])
      failed(h.run('ownership-adopt', ownership(h, before), [version, reply(before), reply(adopted())]), 'selected path not owned by another manager')
    }
  })
  it.each(['ownership', 'content', 'response-uid', 'lost-path'])('rejects %s regression', (c) => {
    const h = harness(); const before = baseline(); const live = copy(before); const after = adopted()
    if (c === 'ownership') live.metadata.managedFields[0] = entry('old', [selector])
    if (c === 'content') live.spec.selector.app = 'changed'
    if (c === 'response-uid') after.metadata.uid = 'foreign'
    if (c === 'lost-path') {
      before.metadata.managedFields.push(entry('new', [ports])); live.metadata.managedFields = copy(before.metadata.managedFields)
    }
    failed(h.run('ownership-adopt', ownership(h, before), [version, reply(live), reply(after)]), c === 'ownership' ? 'stale snapshot ownership' : c === 'content' ? 'stale snapshot' : c === 'response-uid' ? 'response identity mismatch' : 'extra or missing adoption')
  })
  it.each(['selected-dup', 'token-index', 'dot-nonempty', 'release-manager-neq', 'adopt-manager-flag'])('rejects %s precisely', (c) => {
    const h = harness(); const before = baseline(); let f = ownership(h, before)
    if (c === 'selected-dup') writeFileSync(f[3], JSON.stringify({ 'Service/observed-state-producer': { manager: 'new', paths: [selector, selector] } }))
    if (c === 'token-index') writeFileSync(f[3], JSON.stringify({ 'Service/observed-state-producer': { manager: 'new', paths: [['i:bad']] } }))
    if (c === 'dot-nonempty') before.metadata.managedFields[0].fieldsV1 = { 'f:spec': { '.': { 'f:bad': {} } } }
    if (c === 'dot-nonempty') f = ownership(h, before)
    if (c === 'release-manager-neq' || c === 'adopt-manager-flag') f.push('--manager', c === 'release-manager-neq' ? 'new' : 'wrong')
    const reason = { 'selected-dup': 'duplicate selected path', 'token-index': 'invalid fieldsV1 index', 'dot-nonempty': 'invalid fieldsV1 dot', 'release-manager-neq': 'releasing manager equals adopter', 'adopt-manager-flag': 'adopting manager mismatch' }[c]!
    failed(h.run(c === 'release-manager-neq' ? 'ownership-release' : 'ownership-adopt', f, [version, reply(before), reply(adopted())]), reason)
  })
  it.each(['allowlist', 'matrix', 'selected', 'delta'])('rejects unknown %s keys', (c) => {
    const h = harness(); let mode = 'ownership-inventory'; let f = inventory(h); let reason = 'invalid allowlist entry'
    if (c === 'allowlist') f = ['--allowlist', h.input({ 'Service/observed-state-producer': [{ manager: 'old', operation: 'Apply', typo: true }] })]
    if (c === 'matrix') { mode = 'permissions'; f = ['--matrix', h.input({ sa: { allow: [['get', 'configmaps']], deny: [['get', 'secrets']], typo: true } })]; reason = 'invalid service account' }
    if (c === 'selected') { mode = 'ownership-adopt'; f = ownership(h); writeFileSync(f[3], JSON.stringify({ 'Service/observed-state-producer': { manager: 'new', paths: [selector], typo: true } })); reason = 'invalid selected paths' }
    if (c === 'delta') { mode = 'admission'; f = ['--snapshot', h.input(baseline()), '--artifact', h.input(baseline()), '--manager', 'old', '--delta', h.input([{ path: '/spec', value: {}, typo: true }])]; reason = 'invalid delta entry' }
    const r = h.run(mode, f, []); failed(r, reason); expect(r.calls).toEqual([])
  })
  it.each(['namespace', 'kind'])('rejects service account %s mismatch', (c) => {
    const h = harness(); const account = { kind: 'ServiceAccount', metadata: { name: 'ok-console', namespace: 'openkubes-console' } }
    if (c === 'namespace') account.metadata.namespace = 'foreign'
    else account.kind = 'ConfigMap'
    failed(h.run('permissions', permissionFlags(h), [version, reply(account), yes, rules, no, no]), 'missing service account')
  })
  it.each(['named', 'verb-wildcard', 'resource-wildcard', 'group-wildcard', 'subresource', 'subresource-wildcard', 'incomplete', 'second-allow'])('rejects permission %s', (c) => {
    const h = harness(); const rule = { verbs: ['get'], resources: ['secrets'], apiGroups: [''], resourceNames: ['one'] }
    if (c === 'verb-wildcard') rule.verbs = ['*']
    if (c === 'resource-wildcard') rule.resources = ['*']
    if (c === 'group-wildcard') rule.apiGroups = ['*']
    if (c.startsWith('subresource')) { rule.resources = [c === 'subresource' ? 'pods/exec' : '*/exec']; rule.verbs = ['create'] }
    const matrix = { 'ok-console': { allow: [['get', 'configmaps']], deny: c.startsWith('subresource') ? [['create', 'pods/exec']] : [['get', 'secrets']] } }
    if (c === 'second-allow') matrix['ok-console'].allow.push(['list', 'configmaps'])
    const f = ['--matrix', h.input(matrix)]
    failed(h.run('permissions', f, [version, sa, yes, ...(c === 'second-allow' ? [no] : [reply({ status: { incomplete: c === 'incomplete', resourceRules: [rule] } }), no])]), c === 'second-allow' ? 'positive permission control failed' : c === 'incomplete' ? 'incomplete permission rules' : 'permission rules grant denied pair')
    const good = h.run('permissions', f, [version, sa, yes, ...(c === 'second-allow' ? [yes] : []), rules, no])
    passed(good, 'permissions')
    const review = good.calls.find((x) => x.args.includes('create'))!
    expect(JSON.parse(review.input)).toEqual({ apiVersion: 'authorization.k8s.io/v1', kind: 'SelfSubjectRulesReview', spec: { namespace: 'openkubes-console' } })
    expect(review.args).toContain('--as=system:serviceaccount:openkubes-console:ok-console')
    expect(review.args).toContain('--validate=false')
  })
  it.each(['paths', 'manager', 'class-cross', 'unparsable', 'missing-paths', 'missing-manager'])('rejects expected rejection %s', (c) => {
    const h = harness(); const f = ['--snapshot', h.input(baseline()), '--artifact', h.input(baseline()), '--manager', 'old', '--expect-rejection', 'conflict']
    if (c !== 'missing-paths') f.push('--expect-paths', JSON.stringify(['.spec.selector']))
    if (c !== 'missing-manager') f.push('--expect-conflict-manager', 'old')
    const stderr = c === 'class-cross' ? 'The Service "observed-state-producer" is invalid: spec.selector: Invalid value\n'
      : `error: Apply failed with 1 conflict: conflict with "${c === 'manager' ? 'foreign' : 'old'}": ${c === 'paths' ? '.spec.ports' : c === 'unparsable' ? '???' : '.spec.selector'}\n`
    failed(h.run('admission', f, [version, reply(baseline()), { status: 1, stderr }]), c === 'paths' ? 'expected rejection paths mismatch' : c === 'manager' ? 'expected conflict manager mismatch' : c === 'missing-paths' ? 'missing --expect-paths' : c === 'missing-manager' ? 'missing --expect-conflict-manager' : 'expected rejection absent or unclassified')
  })
})

describe('round 2 rejection parser and input boundaries', () => {
  function flags(h: ReturnType<typeof harness>, classification = 'conflict', paths = ['.spec.selector'], manager = 'old') {
    return ['--snapshot', h.input(baseline()), '--artifact', h.input(baseline()), '--manager', 'old',
      '--expect-rejection', classification, '--expect-paths', JSON.stringify(paths),
      ...(classification === 'conflict' ? ['--expect-conflict-manager', manager] : [])]
  }
  it.each(['bad-path', 'count', 'prefix', 'second-manager'])('rejects conflict parser %s', (c) => {
    const h = harness()
    let stderr = 'error: Apply failed with 1 conflict: conflict with "old": .spec.selector\n'
    if (c === 'bad-path') stderr = stderr.replace('.spec.selector', '.spec.???')
    if (c === 'count') stderr = stderr.replace('1 conflict', '2 conflicts')
    if (c === 'prefix') stderr = stderr.replace('error:', 'Error:')
    if (c === 'second-manager') stderr = 'Error from server (Conflict): Apply failed with 2 conflicts: conflicts with "old" using v1:\n- .spec.selector\nconflicts with "foreign" using v1:\n- .spec.ports\n'
    failed(h.run('admission', flags(h, 'conflict', c === 'second-manager' ? ['.spec.selector', '.spec.ports'] : ['.spec.selector']), [version, reply(baseline()), { status: 1, stderr }]), c === 'second-manager' ? 'expected conflict manager mismatch' : 'expected rejection absent or unclassified')
  })
  it.each(['invalid-list', 'invalid-server', 'conflict-list'])('accepts real kubectl forms %s and emits only paths', (c) => {
    const h = harness(); const conflict = c === 'conflict-list'
    const paths = conflict ? ['.spec.replicas', '.spec.template.spec.containers[name="console"].image'] : ['spec.ports[0].port', 'spec.selector']
    const stderr = conflict ? readFileSync(new URL('./fixtures/ok170-conflict-two.stderr', import.meta.url), 'utf8')
      : `${c === 'invalid-server' ? 'Error from server (Invalid): Service "observed-state-producer" is invalid:' : 'The Service "observed-state-producer" is invalid:'} spec.ports[0].port: Invalid value: 70000, spec.selector: Invalid value: private-value\n`
    const r = h.run('admission', flags(h, conflict ? 'conflict' : 'invalid', paths, conflict ? 'ok-172-live' : 'old'), [version, reply(baseline()), { status: 1, stderr }])
    passed(r, 'admission')
    expect(JSON.parse(r.stdout.split('\n')[0])[0]).toMatchObject({ verdict: 'rejected', rejection: conflict ? 'conflict' : 'invalid', paths: [...paths].sort() })
    expect(r.stdout).not.toMatch(/private-value|70000/)
  })
  it.each(['invalid-path', 'invalid-wrong-field', 'invalid-empty', 'invalid-no-reason', 'invalid-prefix', 'invalid-mixed-path'])('rejects %s', (c) => {
    const h = harness(); const stderr = c === 'invalid-prefix' ? 'spec.ports: Invalid value\n' : 'The Service "observed-state-producer" is invalid: ' + ({ 'invalid-path': '???: Invalid value', 'invalid-wrong-field': 'spec.selector: Invalid value', 'invalid-empty': ': Invalid value', 'invalid-no-reason': 'spec.ports:', 'invalid-mixed-path': 'spec.ports: Invalid value, ???: Invalid value' })[c] + '\n'
    failed(h.run('admission', flags(h, 'invalid', ['spec.ports']), [version, reply(baseline()), { status: 1, stderr }]), c === 'invalid-wrong-field' ? 'expected rejection paths mismatch' : 'expected rejection absent or unclassified')
  })
  it.each(['null', 'empty', 'duplicate', 'wrong-type', 'malformed', 'bad-path'])('rejects expected-path input %s', (c) => {
    const h = harness(); const f = flags(h); const index = f.indexOf('--expect-paths') + 1
    f[index] = ({ null: 'null', empty: '[]', duplicate: '[".spec", ".spec"]', 'wrong-type': '{}', malformed: '[', 'bad-path': '["???"]' })[c]!
    const r = h.run('admission', f, []); failed(r, 'invalid expected paths'); expect(r.calls).toEqual([])
  })
  it.each(['absent', 'null', 'wrong-type', 'bad-rule'])('rejects rules status %s', (c) => {
    const h = harness(); const status = c === 'absent' ? undefined : c === 'null' ? null : c === 'wrong-type' ? { incomplete: false, resourceRules: {} } : { incomplete: false, resourceRules: [{ verbs: 'get', resources: ['secrets'], apiGroups: [''] }] }
    failed(h.run('permissions', permissionFlags(h), [version, sa, yes, reply({ status }), no, no]), c === 'bad-rule' ? 'invalid permission rules' : 'incomplete permission rules')
  })
})

describe('kind proof control assertions', () => {
  const proof = process.env.OK170_KIND_SCRIPT ?? fileURLToPath(new URL('./verify-gates-kind.sh', import.meta.url))
  it.each(['present', 'absent', 'list-error', 'delete-error'])('cleanup verifies cluster %s', (c) => {
    const dir = mkdtempSync(join(tmpdir(), 'ok170-cleanup-')); dirs.push(dir)
    const script = readFileSync(proof, 'utf8')
    const cleanup = script.slice(script.indexOf('cleanup() {'), script.indexOf('trap cleanup EXIT'))
    expect(cleanup).toContain('cleanup() {')
    const r = spawnSync('bash', ['-c', `set -Eeuo pipefail
proof_dir="$1"
created=true
completed=true
server_version=v1.34.1
cluster_name=ok170-cx-unit
kind() {
  if [[ "$1" == delete ]]; then return "$DELETE_CODE"; fi
  if [[ "$LIST_CODE" != 0 ]]; then return "$LIST_CODE"; fi
  if [[ "$PRESENT" == true ]]; then printf '%s\\n' "$cluster_name"; fi
}
${cleanup}
cleanup`, 'proof', dir], { encoding: 'utf8', env: { ...process.env, PRESENT: String(c === 'present'), LIST_CODE: c === 'list-error' ? '1' : '0', DELETE_CODE: c === 'delete-error' ? '1' : '0' } })
    if (c === 'absent') { expect(r.status).toBe(0); expect(r.stdout).toContain('KIND-PROOF PASS v1.34.1') }
    else {
      expect(r.status).toBe(1); expect(r.stdout).not.toContain('KIND-PROOF PASS')
      const reason = c === 'present' ? 'kind cleanup left cluster present' : c === 'list-error' ? 'kind cleanup inventory failed' : 'kind cleanup failed'
      expect(r.stderr.split('\n')[0]).toBe(reason)
    }
  })
  it('refuses an empty positive call log', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ok170-call-log-')); dirs.push(dir)
    const script = readFileSync(proof, 'utf8')
    const line = script.split('\n').find((s) => s.includes("echo 'call log positive control empty'"))!
    expect(line).toBeTypeOf('string')
    const log = join(dir, 'calls'); writeFileSync(log, '')
    const run = () => spawnSync('bash', ['-c', `set -Eeuo pipefail\n${line}`], { encoding: 'utf8', env: { ...process.env, OK170_CALL_LOG: log } })
    const bad = run(); expect(bad.status).toBe(1); expect(bad.stderr).toBe('call log positive control empty\n')
    writeFileSync(log, 'call\n'); const good = run(); expect(good.status).toBe(0); expect(good.stderr).toBe('')
  })
})

describe('round 2 option validation', () => {
  it.each(['unexpected-manager', 'unexpected-paths', 'unexpected-rejection-manager'])('rejects %s', (c) => {
    const h = harness(); const base = ['--snapshot', h.input(baseline()), '--artifact', h.input(baseline()), '--manager', 'old']
    const f = c === 'unexpected-manager' ? [...base, '--expect-rejection', 'invalid', '--expect-paths', '["spec.ports"]', '--expect-conflict-manager', 'old']
      : [...base, '--delta', h.input([]), ...(c === 'unexpected-paths' ? ['--expect-paths', '["spec.ports"]'] : ['--expect-conflict-manager', 'old'])]
    const r = h.run('admission', f, []); failed(r, c === 'unexpected-manager' ? 'unexpected conflict manager' : 'unexpected rejection flags'); expect(r.calls).toEqual([])
  })
  it.each(['subresource-null', 'subresource-type', 'required-null', 'required-type'])('rejects allowlist %s', (c) => {
    const h = harness(); const e = { manager: 'old', operation: 'Apply', [c.startsWith('subresource') ? 'subresource' : 'required']: c.endsWith('null') ? null : 1 }
    const r = h.run('ownership-inventory', ['--allowlist', h.input({ 'Service/observed-state-producer': [e] })], [])
    failed(r, 'invalid allowlist entry'); expect(r.calls).toEqual([])
  })
})


describe('round 3 canonical permission resources', () => {
  it.each(['secret', 'sa', 'deployments', 'deployments.apps', 'Deployment.apps'])('rejects name-restricted grant for %s', (resource) => {
    const h = harness()
    const plural = resource === 'secret' ? 'secrets' : resource === 'sa' ? 'serviceaccounts' : 'deployments'
    const group = plural === 'deployments' ? 'apps' : ''
    const f = ['--matrix', h.input({ 'ok-console': { allow: [['get', 'configmaps']], deny: [['get', resource]] } })]
    const grant = (apiGroup: string) => reply({ status: { incomplete: false, resourceRules: [{ verbs: ['get'], apiGroups: [apiGroup], resources: [plural], resourceNames: ['one'] }] } })
    failed(h.run('permissions', f, [version, sa, yes, grant(group), no]), 'permission rules grant denied pair')
    const r = h.run('permissions', f, [version, sa, yes, grant(group === '' ? 'foreign' : ''), no])
    passed(r, 'permissions')
    expect(r.calls[1].args.slice(5)).toEqual(['api-resources', '-o', 'wide'])
    expect(r.calls.at(-1)!.args.slice(7, 9)).toEqual(['get', group ? `${plural}.v1.${group}` : plural])
  })
  it.each(['unknown', 'unknown-group', 'ambiguous', 'empty', 'malformed', 'header', 'stderr', 'status'])('fails discovery %s before permission checks', (c) => {
    const h = harness()
    if (c === 'ambiguous') h.discover({ stdout: discovery.stdout + discoveryRow(['deployments', 'deploy', 'other/v1', 'true', 'Deployment', 'get', '']) })
    if (c === 'header') h.discover({ stdout: discovery.stdout.replace('NAME', 'WRONG') })
    if (c === 'empty') h.discover({ stdout: '' })
    if (c === 'malformed') h.discover({ stdout: discovery.stdout + 'bad row\n' })
    if (c === 'stderr') h.discover({ ...discovery, stderr: 'warning' })
    if (c === 'status') h.discover({ ...discovery, status: 1 })
    const f = ['--matrix', h.input({ 'ok-console': { allow: [['get', 'configmaps']], deny: [['get', c === 'unknown' ? 'absent' : c === 'unknown-group' ? 'deployments.wrong' : 'deployments']] } })]
    const r = h.run('permissions', f, [version, sa, yes, rules, no])
    failed(r, c.startsWith('unknown') || c === 'ambiguous' ? 'unknown or ambiguous resource' : c === 'malformed' || c === 'header' ? 'invalid resource discovery' : 'kubectl failed, stderr or empty stdout')
    expect(r.calls).toHaveLength(2)
  })
  it.each(['allow', 'deny'])('uses explicit subresource for %s controls', (side) => {
    const h = harness()
    const f = ['--matrix', h.input({ 'ok-console': { allow: side === 'allow' ? [['create', 'pods/exec']] : [['get', 'configmaps']], deny: side === 'deny' ? [['create', 'pods/exec']] : [['get', 'secrets']] } })]
    const podRules = reply({ status: { incomplete: false, resourceRules: [{ verbs: ['create'], apiGroups: [''], resources: ['pods'] }] } })
    if (side === 'allow') failed(h.run('permissions', f, [version, sa, no]), 'positive permission control failed')
    else failed(h.run('permissions', f, [version, sa, yes, reply({ status: { incomplete: false, resourceRules: [{ verbs: ['create'], apiGroups: [''], resources: ['pods/exec'] }] } }), no]), 'permission rules grant denied pair')
    const r = h.run('permissions', f, [version, sa, yes, podRules, no]); passed(r, 'permissions')
    const call = r.calls.find((x) => x.args.includes('--subresource=exec'))!
    expect(call).toBeDefined()
    expect(call.args.slice(7, 10)).toEqual(['create', 'pods', '--subresource=exec'])
    expect(call.args).not.toContain('pods/exec')
  })
  it('rejects plural subresource wildcard grants', () => {
    const h = harness(); const f = ['--matrix', h.input({ 'ok-console': { allow: [['get', 'configmaps']], deny: [['create', 'pods/exec']] } })]
    failed(h.run('permissions', f, [version, sa, yes, reply({ status: { incomplete: false, resourceRules: [{ verbs: ['create'], apiGroups: [''], resources: ['pods/*'] }] } })]), 'permission rules grant denied pair')
  })
})

describe('round 3 rejection forms', () => {
  function run(stderr: string, classification = 'conflict') {
    const h = harness(); const f = ['--snapshot', h.input(baseline()), '--artifact', h.input(baseline()), '--manager', 'old', '--expect-rejection', classification, '--expect-paths', JSON.stringify([classification === 'conflict' ? '.spec.selector' : 'spec.selector']), ...(classification === 'conflict' ? ['--expect-conflict-manager', 'old'] : [])]
    return h.run('admission', f, [version, reply(baseline()), { status: 1, stderr }])
  }
  it.each(['conflict', 'invalid'])('ignores only leading Warning lines for %s', (c) => {
    const message = c === 'conflict' ? 'error: Apply failed with 1 conflict: conflict with "old": .spec.selector\n' : 'The Service "observed-state-producer" is invalid: spec.selector: Invalid value\n'
    failed(run(`other text\n${message}`, c), 'expected rejection absent or unclassified')
    failed(run(`Warning: allowed\nother text\n${message}`, c), 'expected rejection absent or unclassified')
    passed(run(`Warning: first\nWarning: second\n${message}`, c), 'admission')
  })
  it.each(['orphan', 'extra-text'])('rejects malformed conflict body %s', (c) => {
    const body = c === 'orphan' ? '- .spec.selector\n' : 'conflict with "old": .spec.selector\nunknown text\n'
    failed(run(`error: Apply failed with 1 conflict: ${body}`), 'expected rejection absent or unclassified')
  })
  it.each(['Warning: trailing', 'error: trailing', 'unknown text'])('rejects text after conflict help: %s', (tail) => {
    const h = harness(); const stderr = readFileSync(new URL('./fixtures/ok170-conflict-two.stderr', import.meta.url), 'utf8')
    const f = ['--snapshot', h.input(baseline()), '--artifact', h.input(baseline()), '--manager', 'old', '--expect-rejection', 'conflict', '--expect-paths', JSON.stringify(['.spec.replicas', '.spec.template.spec.containers[name="console"].image']), '--expect-conflict-manager', 'ok-172-live']
    failed(h.run('admission', f, [version, reply(baseline()), { status: 1, stderr: `${stderr}${tail}\n` }]), 'expected rejection absent or unclassified')
    passed(h.run('admission', f, [version, reply(baseline()), { status: 1, stderr }]), 'admission')
  })
  it.each([' with subresource "scale"', ' garbage', ' using v1 with subresource "scale"'])('rejects manager suffix %s', (suffix) => {
    failed(run(`error: Apply failed with 1 conflict: conflict with "old"${suffix}: .spec.selector\n`), 'expected rejection absent or unclassified')
    passed(run('error: Apply failed with 1 conflict: conflict with "old" using v1: .spec.selector\n'), 'admission')
  })
})


describe('round 4 discovery boundaries', () => {
  it.each(['true', 'false'])('resolves empty SHORTNAMES with KIND %s to its group', (kind) => {
    const h = harness()
    h.discover({ stdout: discovery.stdout.replace('\n', '\n' + discoveryRow(['foos', '', 'r4.example.com/v1', 'true', kind, 'get', ''])) })
    const f = ['--matrix', h.input({ 'ok-console': { allow: [['get', 'configmaps']], deny: [['get', 'foos']] } })]
    const grant = reply({ status: { incomplete: false, resourceRules: [{
      verbs: ['get'], apiGroups: ['r4.example.com'], resources: ['foos'], resourceNames: ['one'],
    }] } })
    failed(h.run('permissions', f, [version, sa, yes, grant, no]), 'permission rules grant denied pair')
    passed(h.run('permissions', f, [version, sa, yes, rules, no]), 'permissions')
  })
  it('fully qualifies a version-like group in can-i argv', () => {
    const h = harness()
    h.discover({ stdout: discovery.stdout + discoveryRow(['deployments', '', 'v1.apps/v1', 'true', 'OtherDeployment', 'get', '']) })
    const f = ['--matrix', h.input({ 'ok-console': { allow: [['get', 'deployments.v1.apps']], deny: [['get', 'secrets']] } })]
    const r = h.run('permissions', f, [version, sa, yes, rules, no])
    passed(r, 'permissions')
    expect(r.calls.find((c) => c.args.includes('can-i'))!.args.slice(5)).toEqual([
      'auth', 'can-i', 'get', 'deployments.v1.v1.apps', '--as=system:serviceaccount:openkubes-console:ok-console',
    ])
    failed(h.run('permissions', f, [version, sa, no]), 'positive permission control failed')
  })
  it.each(['extra-header', 'order', 'missing-header', 'bare-version', 'extra-slash', 'empty-group', 'empty-version', 'space-api-component', 'namespaced', 'missing-plural', 'missing-kind', 'missing-verbs'])('rejects discovery %s', (c) => {
    const h = harness()
    let stdout = discovery.stdout
    if (c === 'extra-header') stdout = stdout.replace('CATEGORIES', 'CATEGORIES EXTRA')
    else if (c === 'order') stdout = stdout.replace('SHORTNAMES', 'APIVERSION').replace(/APIVERSION(?=\s+NAMESPACED)/, 'SHORTNAMES')
    else if (c === 'missing-header') stdout = stdout.replace('SHORTNAMES', 'SHORTNAME')
    else {
      const apiVersion = c === 'bare-version' ? 'v2' : c === 'extra-slash' ? 'group/v1/extra'
        : c === 'empty-group' ? '/v1' : c === 'empty-version' ? 'group/' : c === 'space-api-component' ? 'group/ v1' : 'r4.example.com/v1'
      stdout += discoveryRow([c === 'missing-plural' ? '' : 'foos', '', apiVersion, c === 'namespaced' ? 'maybe' : 'true',
        c === 'missing-kind' ? '' : 'Foo', c === 'missing-verbs' ? '' : 'get', ''])
    }
    h.discover({ stdout })
    const r = h.run('permissions', permissionFlags(h), [version, sa, yes, rules, no, no])
    failed(r, 'invalid resource discovery')
    expect(r.calls).toHaveLength(2)
  })
  it('accepts discovery without the optional CATEGORIES column', () => {
    const h = harness()
    const offset = discovery.stdout.split('\n')[0].indexOf('CATEGORIES')
    h.discover({ stdout: discovery.stdout.trimEnd().split('\n').map((line) => line.slice(0, offset).trimEnd()).join('\n') + '\n' })
    passed(h.run('permissions', permissionFlags(h), [version, sa, yes, rules, no, no]), 'permissions')
  })
  it('compares real two-field conflict stderr byte-for-byte', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ok170-conflict-')); dirs.push(dir)
    const fixture = readFileSync(new URL('./fixtures/ok170-conflict-two.stderr', import.meta.url))
    const captured = join(dir, 'conflict-two-producer.stderr')
    const script = readFileSync(process.env.OK170_KIND_SCRIPT ?? new URL('./verify-gates-kind.sh', import.meta.url), 'utf8')
    const line = script.split('\n').find((s) => s.startsWith('cmp ') && s.includes('conflict-two-producer.stderr'))
    expect(line).toBeDefined()
    const run = () => spawnSync('bash', ['-c', 'set -Eeuo pipefail\n' + line], { encoding: 'utf8',
      env: { ...process.env, proof_dir: dir, script_dir: fileURLToPath(new URL('.', import.meta.url)) } })
    writeFileSync(captured, Buffer.concat([fixture, Buffer.from('\n')]))
    expect(run().status).not.toBe(0)
    writeFileSync(captured, fixture)
    expect(run().status).toBe(0)
  })
})

describe('runtime-identity: running Pods match the approved image through their owning revision', () => {
  const index = `sha256:${'a'.repeat(64)}`
  const child = `sha256:${'b'.repeat(64)}`
  const image = `ghcr.io/openkubes/ok-console@${index}`
  const expected = { 'Deployment/ok-console': { container: 'ok-console', image, imageIDs: [index, child] } }
  const labels = { 'app.kubernetes.io/name': 'ok-console' }
  const template = (img = image) => ({ spec: { containers: [{ name: 'ok-console', image: img }] } })
  function world() {
    const deployment = { kind: 'Deployment', metadata: { name: 'ok-console', namespace: 'openkubes-console', uid: 'd-1', generation: 4,
      annotations: { 'deployment.kubernetes.io/revision': '7' } },
    spec: { replicas: 2, selector: { matchLabels: labels }, template: template() },
    status: { observedGeneration: 4, replicas: 2, updatedReplicas: 2, readyReplicas: 2, availableReplicas: 2 } }
    const owner = (kind: string, uid: string) => [{ kind, uid, controller: true }]
    const current = { metadata: { name: 'ok-console-new', uid: 'rs-7', annotations: { 'deployment.kubernetes.io/revision': '7' }, ownerReferences: owner('Deployment', 'd-1') },
      spec: { replicas: 2, template: template() }, status: { replicas: 2 } }
    const old = { metadata: { name: 'ok-console-old', uid: 'rs-6', annotations: { 'deployment.kubernetes.io/revision': '6' }, ownerReferences: owner('Deployment', 'd-1') },
      spec: { replicas: 0, template: template(`ghcr.io/openkubes/ok-console@sha256:${'c'.repeat(64)}`) }, status: { replicas: 0 } }
    const pod = (n: number, id = `ghcr.io/openkubes/ok-console@${n ? child : index}`) => ({
      metadata: { name: `ok-console-${n}`, ownerReferences: owner('ReplicaSet', 'rs-7') },
      spec: template().spec,
      status: { phase: 'Running', conditions: [{ type: 'Ready', status: 'True' }], containerStatuses: [{ name: 'ok-console', ready: true, imageID: id }] } })
    return { deployment, sets: [current, old], pods: [pod(0), pod(1)] }
  }
  function replies(w: ReturnType<typeof world>, later = w.deployment) {
    return [version, reply(w.deployment), reply({ kind: 'List', items: w.sets }), reply({ kind: 'List', items: w.pods }), reply(later)]
  }
  function go(w = world(), exp: unknown = expected, later?: unknown) {
    const h = harness()
    return h.run('runtime-identity', ['--expected', h.input(exp)], replies(w, later as typeof w.deployment))
  }

  it('passes when every Pod runs an approved index or platform-child digest from the current revision', () => {
    const r = go()
    passed(r, 'runtime-identity')
    expect(JSON.parse(r.stdout.split('\n')[0])).toEqual([{ object: 'Deployment/ok-console', revision: '7', replicaSet: 'ok-console-new', imageIDs: [index, child], verdict: 'pass' }])
    expect(r.calls.map((c) => c.args.slice(5))).toEqual([
      ['version', '--client', '-o', 'json'], ['get', 'deployment', 'ok-console', '-o', 'json'],
      ['get', 'replicasets', '-l', 'app.kubernetes.io/name=ok-console', '-o', 'json'],
      ['get', 'pods', '-l', 'app.kubernetes.io/name=ok-console', '-o', 'json'], ['get', 'deployment', 'ok-console', '-o', 'json']])
    expect(r.calls.some((c) => c.args.includes('apply'))).toBe(false)
  })

  const cases: Array<[string, string, (w: ReturnType<typeof world>) => void]> = [
    ['an unapproved running digest', 'running imageID not approved', (w) => { w.pods[1].status.containerStatuses[0].imageID = `ghcr.io/openkubes/ok-console@sha256:${'c'.repeat(64)}` }],
    ['an approved digest from another repository', 'running imageID not approved', (w) => { w.pods[0].status.containerStatuses[0].imageID = `ghcr.io/other/ok-console@${index}` }],
    ['a tag-only imageID', 'running imageID not approved', (w) => { w.pods[0].status.containerStatuses[0].imageID = 'ghcr.io/openkubes/ok-console:latest' }],
    ['a Pod spec image different from the approved one', 'Pod image mismatch', (w) => { w.pods[0].spec = template(`ghcr.io/openkubes/ok-console@${child}`).spec }],
    ['a Deployment template on another image', 'deployment image mismatch', (w) => { w.deployment.spec.template = template(`ghcr.io/openkubes/ok-console@${child}`) }],
    ['a Pod from the previous ReplicaSet', 'Pod not owned by current ReplicaSet', (w) => { w.pods[1].metadata.ownerReferences[0].uid = 'rs-6' }],
    ['a terminating Pod', 'terminating Pod', (w) => { (w.pods[0].metadata as Record<string, unknown>).deletionTimestamp = '2026-11-20T00:00:00Z' }],
    ['an unready Pod', 'Pod not ready', (w) => { w.pods[0].status.conditions[0].status = 'False' }],
    ['an unready app container', 'app container not ready', (w) => { w.pods[0].status.containerStatuses[0].ready = false }],
    ['an extra Pod', 'unexpected Pod count', (w) => { w.pods.push(structuredClone(w.pods[0])) }],
    ['an old ReplicaSet still holding Pods', 'old ReplicaSet has Pods', (w) => { w.sets[1].status.replicas = 1 }],
    ['a ReplicaSet owned by another Deployment', 'foreign ReplicaSet', (w) => { w.sets[1].metadata.ownerReferences[0].uid = 'd-2' }],
    ['two ReplicaSets at the Deployment revision', 'current ReplicaSet mismatch', (w) => { const twin = structuredClone(w.sets[0]); twin.metadata.name = 'ok-console-twin'; twin.metadata.uid = 'rs-7b'; w.sets.push(twin) }],
    ['a current ReplicaSet template on another image', 'current ReplicaSet mismatch', (w) => { w.sets[0].spec.template = template(`ghcr.io/openkubes/ok-console@${child}`) }],
    ['no ReplicaSet at the Deployment revision', 'current ReplicaSet mismatch', (w) => { w.deployment.metadata.annotations['deployment.kubernetes.io/revision'] = '8' }],
    ['a rollout the controller has not observed', 'deployment rollout not observed', (w) => { w.deployment.status.observedGeneration = 3 }],
    ['an incomplete rollout', 'deployment rollout incomplete', (w) => { w.deployment.status.updatedReplicas = 1 }],
    ['a selector with expressions', 'unsupported deployment selector', (w) => { (w.deployment.spec.selector as Record<string, unknown>).matchExpressions = [] }],
  ]
  it.each(cases)('fails closed on %s', (_label, reason, mutate) => {
    const w = world(); mutate(w)
    failed(go(w), reason)
  })

  it('accepts a docker-pullable transport prefix on an approved imageID', () => {
    const w = world(); w.pods[0].status.containerStatuses[0].imageID = `docker-pullable://ghcr.io/openkubes/ok-console@${index}`
    passed(go(w), 'runtime-identity')
  })

  type Deployment = ReturnType<typeof world>['deployment']
  it.each<[string, (d: Deployment) => void]>([
    ['a new generation', (d) => { d.metadata.generation = 5 }],
    ['a new revision', (d) => { d.metadata.annotations['deployment.kubernetes.io/revision'] = '8' }],
    ['a new template image', (d) => { d.spec.template = template(`ghcr.io/openkubes/ok-console@${child}`) }],
    ['an unavailable replica', (d) => { (d.status as Record<string, number>).unavailableReplicas = 1 }],
    ['a recreated Deployment', (d) => { d.metadata.uid = 'd-2' }],
  ])('fails closed when a rollout starts during verification: %s', (_label, change) => {
    const w = world(); const later = structuredClone(w.deployment); change(later)
    failed(go(w, expected, later), 'deployment changed during verification')
  })

  it.each([
    ['absent', undefined], ['null', null], ['wrong type', []], ['empty', {}],
    ['foreign kind', { 'StatefulSet/ok-console': expected['Deployment/ok-console'] }],
    ['tag instead of digest', { 'Deployment/ok-console': { ...expected['Deployment/ok-console'], image: 'ghcr.io/openkubes/ok-console:rc.30' } }],
    ['truncated approved digest', { 'Deployment/ok-console': { ...expected['Deployment/ok-console'], imageIDs: ['sha256:abc'] } }],
    ['duplicate approved digest', { 'Deployment/ok-console': { ...expected['Deployment/ok-console'], imageIDs: [index, index] } }],
    ['extra key', { 'Deployment/ok-console': { ...expected['Deployment/ok-console'], platform: 'linux/amd64' } }],
  ])('rejects %s expected images before any cluster call', (_label, value) => {
    const h = harness()
    const flags = value === undefined ? [] : ['--expected', h.input(value)]
    const r = h.run('runtime-identity', flags, [])
    expect(r.status).not.toBe(0); expect(r.calls).toEqual([])
  })
})
