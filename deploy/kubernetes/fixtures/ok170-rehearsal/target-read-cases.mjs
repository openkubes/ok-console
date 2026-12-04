import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

export const targetReadCases = []
const add = (id, fn) => targetReadCases.push({ id, fn })
const spawnTimeout = { status: null, signal: 'SIGKILL', error: { code: 'ETIMEDOUT' }, stderr: '' }
const transport = (stderr) => ({ status: 1, signal: null, stderr: stderr + '\n' })
const contextDeadline = 'Unable to connect to the server: context deadline exceeded'
const captured = JSON.parse(readFileSync(new URL('./transport-stderr-1.34.1.json', import.meta.url), 'utf8'))
const atFixtureTarget = (stderr) => stderr.replaceAll(/127\.0\.0\.1:\d+/g, '192.0.2.1:6443')
const uidArgs = ['get', 'namespace', 'kube-system', '-o', 'jsonpath={.metadata.uid}']

export function timedIdentityRead(args, { timeout }, duration, advance) {
  const flag = args.find((arg) => arg.startsWith('--request-timeout='))
  const request = /^(\d+)(ms|s)$/.exec(flag?.split('=')[1])
  assert.ok(request, 'identity request carries a timeout')
  const budget = Math.min(timeout, Number(request[1]) * (request[2] === 's' ? 1000 : 1))
  advance(Math.min(duration, budget))
  return duration >= budget ? spawnTimeout : undefined
}

function readFixture(m, f, result, extra = {}) {
  const reads = [], sleeps = [], details = []
  const check = (overrides) => m.checkTarget(f.config, {
    inherited: {}, nonce: 'nonce',
    sleep: (ms) => sleeps.push(ms),
    report(line) { details.push(JSON.parse(line.slice('target identity read '.length))) },
    run(c, args, input, env, options) {
      reads.push({ args, timeout: options.timeout })
      return result(args, options) ?? f.run(c, args, input, env)
    },
    ...extra, ...overrides,
  })
  return { check, reads, sleeps, details }
}

add('target-retry-read', (m, f) => {
  const { expectedServer } = f.config
  const hang = spawnSync(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { timeout: 100, killSignal: 'SIGKILL', encoding: 'utf8' })
  assert.equal(hang.error?.code, 'ETIMEDOUT')
  assert.equal(hang.signal, 'SIGKILL')
  // The loopback captures preserve kubectl's full stderr. Only the address
  // is changed so the refusal refers to this test's configured server.
  for (const failure of [
    hang,
    ...[captured.refused, captured.clientTimeout, captured.tlsHandshake].map((stderr) => ({
      status: 1, signal: null, stderr: atFixtureTarget(stderr),
    })),
    transport(contextDeadline),
    transport('Unable to connect to the server: context deadline exceeded (Client.Timeout exceeded while awaiting headers)'),
    transport('Unable to connect to the server: net/http: request canceled (Client.Timeout exceeded while awaiting headers)'),
    transport(`error: Get "${expectedServer}/api?timeout=15s": dial tcp 192.0.2.1:6443: i/o timeout`),
  ]) {
    let hits = 0
    const o = readFixture(m, f, (args) => args[1] === 'namespace' && ++hits === 1 ? failure : undefined)
    assert.doesNotThrow(o.check)
    assert.deepEqual(o.reads.map(({ args }) => args[1]), ['view', 'namespace', 'namespace', 'nodes', 'configmap'])
    assert.deepEqual(o.reads[1], o.reads[2])
    assert.deepEqual(o.sleeps, [2000])
    assert.equal(o.details.length, 1)
    assert.equal(o.details[0].attempts, 2)
    assert.equal(o.details[0].status, 0)
  }
})

add('target-retry-exhausted', (m, f) => {
  const o = readFixture(m, f, (args) => args[1] === 'namespace' ? spawnTimeout : undefined)
  assert.throws(o.check, { message: 'STOP target target command' })
  assert.deepEqual(o.reads.map(({ args }) => args[1]), ['view', 'namespace', 'namespace', 'namespace'])
  assert.deepEqual(o.sleeps, [2000, 2000])
  assert.deepEqual(o.details, [{
    argv: ['kubectl', '--context', m.context, ...uidArgs, '--request-timeout=15s'],
    kubeconfig: 'kube.json', attempts: 3, status: null, signal: 'SIGKILL', spawnErrorCode: 'ETIMEDOUT',
  }])
})

add('target-no-retry-unrecognised', (m, f) => {
  for (const stderr of [
    'Error from server (Forbidden): context deadline exceeded',
    'The connection to the server 192.0.2.2:6443 was refused - did you specify the right host or port?',
    'error: Get "https://192.0.2.2:6443/api": context deadline exceeded',
    'Unable to connect to the server: dial tcp 192.0.2.2:6443: connect: connection refused',
    contextDeadline + ' with extra words',
  ]) {
    const o = readFixture(m, f, () => transport(stderr))
    assert.throws(o.check, { message: 'STOP target target command' })
    assert.equal(o.reads.length, 1)
    assert.deepEqual(o.sleeps, [])
    assert.equal(o.details[0].stderr, stderr + '\n')
    assert.equal(o.details[0].status, 1)
  }
  const o = readFixture(m, f, () => ({ status: null, signal: null, error: { code: 'ENOENT' } }))
  assert.throws(o.check, { message: 'STOP target target command' })
  assert.equal(o.reads.length, 1)
  assert.equal(o.details[0].spawnErrorCode, 'ENOENT')
})

add('target-no-retry-mixed', (m, f) => {
  for (const stderr of [
    'Warning: unexpected warning\n' + contextDeadline,
    contextDeadline + '\n' + contextDeadline,
    contextDeadline + '\n\n',
    atFixtureTarget(captured.mixedRefused).trimEnd(),
    atFixtureTarget(captured.mixedTimeout).trimEnd(),
  ]) {
    const o = readFixture(m, f, () => transport(stderr))
    assert.throws(o.check, { message: 'STOP target target command' })
    assert.equal(o.reads.length, 1)
    assert.deepEqual(o.sleeps, [])
  }
})

add('target-no-retry-mismatch', (m, f) => {
  const original = JSON.stringify(f.kube)
  const different = structuredClone(f.kube)
  different.users[0].user.token = 'foreign'
  for (const [read, value, message, expectedReads] of [
    ['view', JSON.stringify(different), 'kubectl config differential', ['view']],
    ['namespace', 'foreign', 'kube-system UID', ['view', 'namespace']],
    ['nodes', '{"items":[{"metadata":{"name":"foreign"}}]}', 'node prefix', ['view', 'namespace', 'nodes']],
    ['configmap', '{"data":{"runNonce":"foreign"}}', 'marker nonce', ['view', 'namespace', 'nodes', 'configmap']],
    ['configmap', () => {
      f.put('kube.json', original + '\n')
      return JSON.stringify(f.marker)
    }, 'kubeconfig changed during check', ['view', 'namespace', 'nodes', 'configmap']],
  ]) {
    const o = readFixture(m, f, (args) => args[1] === read ? (typeof value === 'function' ? value() : value) : undefined)
    assert.throws(o.check, { message: 'STOP target ' + message })
    assert.deepEqual(o.reads.map(({ args }) => args[1]), expectedReads)
    assert.deepEqual(o.sleeps, [])
  }
})

add('target-stderr-omitted', (m, f) => {
  const read = (stderr) => {
    const o = readFixture(m, f, () => transport(stderr))
    assert.throws(o.check, { message: 'STOP target target command' })
    assert.equal('stderr' in o.details[0], false)
  }
  // Split a needle across the 2 KiB boundary to detect truncation before scanning.
  read('z'.repeat(2044) + 'planted-client-secret-170')
  rmSync(f.config.oidc.clientSecretFile)
  read('plain kubectl diagnostic')
})

add('target-stderr-capped', (m, f) => {
  const o = readFixture(m, f, () => transport('z' + 'é'.repeat(1200)))
  assert.throws(o.check, { message: 'STOP target target command' })
  assert.equal(o.details[0].stderr, 'z' + 'é'.repeat(1023))
})

for (const [id, budget, oversleep, expectedSleeps, expectedTimeouts] of [
  ['target-retry-gap-admission', 6900, 0, [], [6900]],
  ['target-retry-deadline', 7100, 0, [2000], [7100, 5100]],
  ['target-retry-gap-overrun', 7100, 200, [2000], [7100]],
]) add(id, (m, f) => {
  let remaining = budget, hits = 0
  const sleeps = [], advance = (ms) => { remaining -= ms }
  const o = readFixture(m, f, (args, options) => {
    if (args[1] !== 'namespace') return
    // The first transport timeout is reported while the budget is still live.
    if (++hits === 1) return transport(contextDeadline)
    return timedIdentityRead(args, options, 15_001, advance)
  }, {
    remainingMs: () => remaining,
    sleep: (ms) => { sleeps.push(ms); advance(ms + oversleep) },
  })
  assert.throws(o.check, { message: 'STOP target target command' })
  assert.deepEqual(sleeps, expectedSleeps)
  assert.deepEqual(o.reads.filter(({ args }) => args[1] === 'namespace'),
    expectedTimeouts.map((timeout) => ({ args: [...uidArgs, `--request-timeout=${timeout}ms`], timeout })))
  assert.equal(o.details[0].attempts, expectedTimeouts.length)
})

add('target-retry-signal', (m, f) => {
  const abort = new AbortController()
  const o = readFixture(m, f, () => spawnTimeout, { signal: abort.signal, sleep: () => abort.abort() })
  assert.throws(o.check, { message: 'STOP target target command' })
  assert.equal(o.reads.length, 1)
  assert.equal(o.details[0].attempts, 1)
})

add('target-read-past-deadline', (m, f) => {
  let remaining = 800
  const o = readFixture(m, f, (args) => { if (args[1] === 'configmap') remaining = 0 }, { remainingMs: () => remaining })
  assert.throws(o.check, { message: 'STOP target target command' })
  assert.equal(o.reads.length, 4)
  assert.equal(o.details[0].attempts, 1)
})

function serverReadCase(m, f, identity) {
  const bin = join(f.dir, 'kubectl-bin')
  const trace = join(f.dir, 'kubectl-trace')
  const firstFailure = join(f.dir, 'transient-identity-failure')
  mkdirSync(bin)
  writeFileSync(join(bin, 'kubectl'), `#!${process.execPath}
const { appendFileSync, existsSync, writeFileSync } = require('node:fs')
const subcommand = process.argv[5] || process.argv[4]
appendFileSync(${JSON.stringify(trace)}, subcommand + '\\n')
const command = process.argv[4]
if (command === 'config') console.log(${JSON.stringify(JSON.stringify(f.kube))})
else if (subcommand === 'namespace') console.log('expected-uid')
else if (subcommand === 'nodes' && (${identity === 'exhausted'} || ${identity === 'recover'} && !existsSync(${JSON.stringify(firstFailure)}))) {
  writeFileSync(${JSON.stringify(firstFailure)}, '')
  console.error(${JSON.stringify(contextDeadline)})
  process.exitCode = 1
} else if (subcommand === 'nodes') console.log(${JSON.stringify(JSON.stringify(f.nodes))})
else if (subcommand === 'configmap') console.log(${JSON.stringify(JSON.stringify(f.marker))})
else if (subcommand === ${JSON.stringify(join(f.dir, 'overlay'))}) console.log('kind: Namespace')
else {
  console.error(${JSON.stringify(contextDeadline)})
  process.exitCode = 1
}
`, { mode: 0o700 })
  const sleeps = []
  // Use the production server adapter from the first guarded command.
  assert.throws(() => m.serverExpectations(f.config, f.dir, join(f.dir, 'expectations'), {
    inherited: { PATH: bin }, nonce: 'nonce', check: () => {}, sleep: (ms) => sleeps.push(ms),
  }), { message: identity === 'exhausted'
    ? 'STOP expectations target command' : 'STOP expectations kubectl failed, stderr or empty stdout' })
  const calls = readFileSync(trace, 'utf8').trim().split('\n')
  if (identity === 'exhausted') {
    assert.deepEqual(sleeps, [2000, 2000])
    assert.deepEqual(calls, ['view', 'namespace', 'nodes', 'nodes', 'nodes'])
  } else {
    assert.deepEqual(sleeps, identity === 'recover' ? [2000] : [])
    assert.deepEqual(calls, [
      'view', 'namespace', 'nodes', ...(identity === 'recover' ? ['nodes'] : []), 'configmap', join(f.dir, 'overlay'),
      'view', 'namespace', 'nodes', 'configmap', join(f.config.reviewedCheckout, 'deploy/kubernetes/overlays/ok-shared-breakglass'),
    ])
  }
}
add('server-identity-retry', (m, f) => {
  serverReadCase(m, f, 'recover')
  // Use the same inputs but an independent process journal and output.
  rmSync(join(f.dir, 'kubectl-bin'), { recursive: true })
  rmSync(join(f.dir, 'kubectl-trace'))
  serverReadCase(m, f, 'exhausted')
})
add('server-guarded-command-once', (m, f) => serverReadCase(m, f))

if (process.argv[1] === fileURLToPath(import.meta.url) && process.argv[2] === '--mutations') {
  import('./mutate.mjs').then(async ({ runMutations, variants }) => {
    const cases = new Set(targetReadCases.map(({ id }) => id))
    process.exitCode = await runMutations(variants.filter(({ testId }) => cases.has(testId)).map(({ id }) => id))
  })
}
