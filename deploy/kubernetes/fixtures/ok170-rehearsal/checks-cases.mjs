import assert from 'node:assert/strict'
import { spawn, execFileSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { writeExpectations } from '../../rehearse-ok170/expectations.mjs'
import { sha256 } from '../../rehearse-ok170/common.mjs'
import * as checks from '../../rehearse-ok170/checks.mjs'
import * as session from '../../rehearse-ok170/session.mjs'

const source = fileURLToPath(new URL('../../rehearse-ok170/', import.meta.url))
const release = JSON.parse(readFileSync(new URL('./release.json', import.meta.url)))
const roles = ['C0', 'P1']
const consoleId = 'Deployment/ok-console', producerId = 'Deployment/observed-state-producer'
const expected = {
  [consoleId]: { container: 'console', image: release.C0.image, imageIDs: Object.values(release.C0.platforms) },
  [producerId]: { container: 'producer', image: release.P1.image, imageIDs: Object.values(release.P1.platforms) },
}
const q1Header = 'NAME GEN OBS DESIRED UPDATED READY AVAILABLE IMAGE'
const q1 = () => [q1Header, 'ok-console 2 2 2 2 2 2 ' + release.C0.image, 'observed-state-producer 7 7 1 1 1 1 ' + release.P1.image].join('\n')
const phase = 'g1'
const fixedStop = (reason) => ({ message: `STOP ${phase} ${reason}`, code: 'OK170_PHASE_STOP' })
const ok = (stdout = '') => ({ stdout, stderr: '' })
const mkdirFile = (path, bytes) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, bytes) }

function fixture(api, dir, { noPostApply = false, noAllowlist = false, foreignCheckpoint = false } = {}) {
  const reviewed = join(dir, 'deploy/kubernetes')
  const procedure = 'docs/evidence/ok-170/maintenance-procedure.md'
  const doc = join(dir, procedure)
  mkdirSync(dirname(doc), { recursive: true })
  copyFileSync(join(source, '../../..', procedure), doc)
  const tool = 'verify-ok-shared-readonly.sh', gate = 'ok170-gates.mjs'
  mkdirFile(join(reviewed, tool), 'fixture verifier')
  mkdirFile(join(reviewed, gate), 'fixture gate')
  const config = {
    reviewedCheckout: dir, kubeconfig: join(dir, 'private-kubeconfig.fixture'), ingressAddress: '192.0.2.17',
    ingressCaFile: join(dir, 'ingress-ca.fixture'), releaseJson: join(dir, 'release.fixture'),
    oidc: {
      caFile: join(dir, 'oidc-ca.fixture'), testIdentitiesFile: join(dir, 'private-identities.fixture'),
      clientSecretFile: join(dir, 'private-oidc-secret.fixture'), subjectMappingsFile: join(dir, 'subject-mappings.fixture'),
    },
  }
  const packages = join(dir, 'prepared')
  mkdirFile(join(packages, 'package-record.json'), JSON.stringify({ tools: {
    [tool]: { sha256: sha256('fixture verifier') },
  } }))
  const artifact = { kind: 'Deployment', metadata: { name: 'observed-state-producer' } }
  const artifactPath = join(packages, 'rehearsal-packages/g0-post-h/P1_MANIFEST.json')
  const bytes = JSON.stringify(artifact)
  mkdirFile(artifactPath, bytes)
  const sum = (name, content) => `${sha256(content)}  ./${name}\n`
  const manifest = JSON.stringify({ release, recovery: { status: 'rendered' }, GATE_SHA256: sha256('fixture gate') })
  mkdirFile(join(packages, 'packages/g0-post-h/manifest.json'), manifest)
  mkdirFile(join(packages, 'packages/g0-post-h/SHA256SUMS'), sum('manifest.json', manifest))

  const allowlist = { [producerId]: [{ manager: 'ok-172-live', operation: 'Apply', required: true }] }
  const expectations = join(dir, 'oracle')
  const bindings = { [phase]: { P1_MANIFEST: { package: 'g0-post-h', sha256: sha256(bytes) } } }
  writeExpectations(expectations, {
    expectations: { [phase]: { [noPostApply ? 'P1_MANIFEST.delta.json' : 'post-apply/deployment/P1_MANIFEST.delta.json']: [] }, 'package-bindings.json': bindings },
    inputs: { 'post-h': noAllowlist ? { deltas: {} } : { allowlist }, 'post-upgrade': { allowlist, deltas: { [producerId]: [] } } },
  })
  const pkg = {
    'allowlist.json': foreignCheckpoint ? '{}' : readFileSync(join(expectations, 'inputs/post-upgrade/allowlist.json')),
    // Equivalent to the oracle with intentionally different JSON formatting.
    'deltas.json': JSON.stringify({ [producerId]: [] }),
    'expected-images.json': JSON.stringify(expected),
  }
  for (const [file, content] of Object.entries(pkg)) mkdirFile(join(packages, 'packages/post-upgrade', file), content)
  mkdirFile(join(packages, 'packages/post-upgrade/SHA256SUMS'), Object.entries(pkg).map(([file, bytes]) => sum(file, bytes)).join(''))
  const calls = []
  const f = { config, dir, calls, artifact, artifactPath, bindings, allowlist, toolPath: join(reviewed, tool), code: '204', stderr: '', q1: q1() }
  f.checks = api.createChecks(config, { packages, expectations, bindings }, { run: async (executable, args, options) => {
    calls.push({ executable, args, options })
    if (executable === 'curl') {
      assert.equal(readFileSync(join(options.env.CURL_HOME, '.curlrc'), 'utf8'), '')
      return { stdout: f.code + '\n', stderr: f.stderr }
    }
    if (args[0] === f.toolPath) {
      assert.equal(options.env.OK170_OVERLAY, join(packages, 'overlay'))
      assert.deepEqual(JSON.parse(readFileSync(join(args[1], 'deltas.json'))), { [producerId]: [] })
      return ok()
    }
    if (args[3].endsWith('\n' + 'gate "$@"')) {
      const file = (flag) => JSON.parse(readFileSync(args[args.indexOf(flag) + 1]))
      if (args[5] === 'admission') {
        assert.deepEqual(file('--snapshot'), { uid: 'live' })
        assert.deepEqual(file('--artifact'), artifact)
        assert.deepEqual(file('--delta'), [])
      }
      if (args[5] === 'ownership-inventory') assert.deepEqual(file('--allowlist'), allowlist)
      if (args[5] === 'runtime-identity') {
        f.runtime = file('--expected')
        assert.equal(statSync(args.at(-1)).mode & 0o777, 0o600)
      }
      return ok()
    }
    if (args[5] === 'get') return ok('{"uid":"live"}')
    assert.match(args[3], /k get deployment ok-console observed-state-producer/)
    return ok(f.q1)
  } })
  return f
}

function replicasFixture() {
  const namespace = 'openkubes-console', revision = 'deployment.kubernetes.io/revision'
  const owner = (kind, uid) => [{ controller: true, kind, uid }]
  const pod = (name) => ({
    kind: 'Pod', metadata: { namespace, name, uid: name + '-uid', ownerReferences: owner('ReplicaSet', 'rs-uid') },
    status: { phase: 'Running', conditions: [{ type: 'Ready', status: 'True' }] },
  })
  const children = []
  const reads = []
  const f = {
    namespace, children, reads, pods: [pod('pod-b'), pod('pod-a')], pod,
    deployment: { kind: 'Deployment', metadata: { namespace, uid: 'deployment-uid', name: 'ok-console', annotations: { [revision]: '1' } }, spec: { selector: { matchLabels: { app: 'console' } } } },
    sets: [{ metadata: { uid: 'rs-uid', ownerReferences: owner('Deployment', 'deployment-uid'), annotations: { [revision]: '1' } } }],
    async k(_phase, args) {
      reads.push(args[1])
      if (f.invalid) return '{'
      return JSON.stringify(args[1] === 'deployment/ok-console' ? f.deployment : { items: args[1] === 'pods' ? f.pods : f.sets })
    },
    startPortForward(name) {
      const port = 11000 + (f.duplicatePorts ? 1 : children.length)
      const script = f.early ? 'process.exit(2)' : `console.log("Forwarding from 127.0.0.1:${port} -> 8787");setInterval(() => {}, 1000)`
      const child = spawn(process.execPath, ['-e', script], { stdio: ['ignore', 'pipe', 'ignore'] })
      children.push({ name, child, port })
      return child
    },
  }
  return f
}

async function startStub(api, dir, reply, signal) {
  const socket = join(dir, 'runner.sock')
  const script = `
    const net = require('node:net'), { createInterface } = require('node:readline')
    const server = net.createServer(client => createInterface({input:client}).on('line', line => {
      const {action, config} = JSON.parse(line)
      if ('clientSecretFile' in config.oidc) process.exit(5)
      if(action === 'close') {
        client.end(JSON.stringify({ok:true,outcome:'pass'})+'\\n')
        server.close()
      } else client.end(${JSON.stringify(reply)}+'\\n')
    }))
    server.listen(${JSON.stringify(socket)}, () => console.log(JSON.stringify({socket:${JSON.stringify(socket)}})))
  `
  let child, own
  try {
    own = await api.startSession(fixture(api, dir).config, phase, { signal, launch: (bin, args, opts) => {
      assert.equal(bin, process.execPath)
      assert.ok(args[0].endsWith('/session-runner/runner.mjs'))
      assert.deepEqual(args.slice(1), ['--socket'])
      child = spawn(bin, ['-e', script], opts)
      return child
    } })
    return own
  } finally {
    if (!own && child?.exitCode === null && child?.signalCode === null) child.kill('SIGTERM')
  }
}

export const cases = []
const add = (id, run, replacement) => cases.push({ id, run, replacement })
const regression = (id, run) => cases.push({ id, run, regression: true })
const q1Stop = (id, from, to, reason) => add(id, (api) => assert.throws(() => api.checkQ1(phase, q1().replace(from, to), expected), fixedStop(reason)))
q1Stop('checks-q1-columns', 'NAME GEN', 'THING GEN', 'Q1 invalid columns or rows')
q1Stop('checks-q1-pair', 'ok-console 2', 'other 2', 'Q1 expected Deployments')
q1Stop('checks-q1-generation', '2 2 2 2 2 2', '2 1 2 2 2 2', 'Q1 generation not observed')
q1Stop('checks-q1-replicas', '2 2 2 2 2 2', '2 2 2 2 1 2', 'Q1 replicas not converged')
q1Stop('checks-q1-image', release.C0.image, release.C1.image, 'Q1 image mismatch')
add('checks-release-role', (api) => assert.throws(() => api.expectedImages(release, ['P1', 'C0']), { message: 'STOP checks release role' }))
add('checks-runtime-pair', async (api, dir) => {
  const f = fixture(api, dir)
  for (const id of [consoleId, producerId]) {
    const images = structuredClone(expected)
    delete images[id]
    await assert.rejects(f.checks.runtimeIdentity(phase, roles, undefined, images), fixedStop('runtime-identity requires both Deployments'))
  }
  assert.equal(f.calls.length, 0)
})
add('checks-runtime-entry', (api) => {
  const images = { ...expected, [consoleId]: null }
  assert.throws(() => api.checkExpectedImages(phase, images, expected), fixedStop('invalid runtime-identity image'))
})
add('checks-runtime-image', async (api, dir) => {
  const f = fixture(api, dir)
  const images = structuredClone(expected)
  images[consoleId].image = release.C1.image
  await assert.rejects(f.checks.runtimeIdentity(phase, roles, undefined, images), fixedStop('runtime-identity release mismatch'))
})
add('checks-command-stderr', async (api, dir) => {
  const f = fixture(api, dir); f.stderr = 'an unexpected diagnostic'
  await assert.rejects(f.checks.health(phase), fixedStop('health live request failed'))
})
add('checks-health-address', async (api, dir) => {
  const f = fixture(api, dir); f.config.ingressAddress = 'invalid'
  await assert.rejects(f.checks.health(phase), fixedStop('health ingress address'))
  assert.equal(f.calls.length, 0)
})
add('checks-health-status', async (api, dir) => {
  const f = fixture(api, dir)
  for (const status of ['200', '503']) {
    f.code = status
    await assert.rejects(f.checks.health(phase), fixedStop('health live expected 204'))
  }
})
add('checks-artifact-binding', async (api, dir) => {
  const f = fixture(api, dir)
  f.bindings[phase].P1_MANIFEST.package = 'rollback'
  await assert.rejects(f.checks.intermediateQ3(phase, 'P1_MANIFEST'), fixedStop('unbound Q3 artifact'))
})
add('checks-artifact-read', async (api, dir) => {
  const f = fixture(api, dir)
  rmSync(f.artifactPath)
  symlinkSync(f.toolPath, f.artifactPath)
  await assert.rejects(f.checks.intermediateQ3(phase, 'P1_MANIFEST'), fixedStop('unreadable Q3 artifact'))
}, '    bytes = regularBytes(path)')
add('checks-regular-file', async (api, dir) => {
  const f = fixture(api, dir)
  rmSync(f.artifactPath)
  execFileSync('mkfifo', [f.artifactPath])
  await assert.rejects(f.checks.intermediateQ3(phase, 'P1_MANIFEST'), fixedStop('unreadable Q3 artifact'))
})
add('checks-artifact-hash', async (api, dir) => {
  const f = fixture(api, dir)
  writeFileSync(f.artifactPath, JSON.stringify(f.artifact) + ' ')
  await assert.rejects(f.checks.intermediateQ3(phase, 'P1_MANIFEST'), fixedStop('Q3 artifact hash mismatch'))
  assert.equal(f.calls.length, 0)
})
add('checks-q3-expectation', async (api, dir) => {
  const f = fixture(api, dir, { noPostApply: true })
  await assert.rejects(f.checks.intermediateQ3(phase, 'P1_MANIFEST'), fixedStop('missing post-apply Deployment delta'))
})
add('checks-q3-allowlist', async (api, dir) => {
  const f = fixture(api, dir, { noAllowlist: true })
  await assert.rejects(f.checks.intermediateQ3(phase, 'P1_MANIFEST'), fixedStop('missing checkpoint allowlist'))
})
add('checks-q3-checkpoint', async (api, dir) => {
  const f = fixture(api, dir)
  await assert.rejects(f.checks.checkpointQ3('re'), { message: 'STOP re Q3 verifier requires a checkpoint' })
})
add('checks-checkpoint-input', async (api, dir) => {
  const f = fixture(api, dir, { foreignCheckpoint: true })
  await assert.rejects(f.checks.checkpointQ3(phase), fixedStop('Q3 checkpoint input mismatch'))
})
add('checks-checkpoint-tool', async (api, dir) => {
  const f = fixture(api, dir)
  writeFileSync(f.toolPath, 'changed')
  await assert.rejects(f.checks.checkpointQ3(phase), fixedStop('Q3 verifier tool hash mismatch'))
})

add('session-inventory', (api) => {
  const f = replicasFixture(); f.invalid = true
  return assert.rejects(api.withReplicas(f, phase, () => {}), fixedStop('session-console-inventory'))
}, '    catch { return {} }')
add('session-deployment', (api) => {
  const f = replicasFixture(); f.deployment.spec.selector.matchLabels = null
  return assert.rejects(api.withReplicas(f, phase, () => {}), fixedStop('session-console-deployment'))
})
add('session-replicaset', (api) => {
  const f = replicasFixture(); f.sets = []
  return assert.rejects(api.withReplicas(f, phase, () => {}), fixedStop('session-console-replicaset'))
})
add('session-ready-pods', (api) => {
  const f = replicasFixture(); f.pods[0].status.conditions[0].status = 'False'
  return assert.rejects(api.withReplicas(f, phase, () => {}), fixedStop('session-console-ready-pods'))
})
add('session-duplicate-pod', (api) => {
  const f = replicasFixture(); f.pods[1] = f.pods[0]
  return assert.rejects(api.withReplicas(f, phase, () => {}), fixedStop('session-duplicate-pod'))
})
add('session-forward-ready', (api) => {
  const f = replicasFixture(); f.early = true
  return assert.rejects(api.withReplicas(f, phase, () => {}), fixedStop('session-port-forward-unavailable'))
})
add('session-duplicate-port', (api) => {
  const f = replicasFixture(); f.duplicatePorts = true
  return assert.rejects(api.withReplicas(f, phase, () => {}), fixedStop('session-duplicate-port'))
})
add('session-forward-exit', (api) => {
  const f = replicasFixture()
  return assert.rejects(api.withReplicas(f, phase, () => new Promise((resolve) => {
    const { child } = f.children[0]
    child.once('exit', resolve)
    child.kill('SIGTERM')
  })), fixedStop('session-port-forward-exited'))
})
add('session-not-ok', (api) => {
  for (const status of [503, 200]) {
    // M4 rejects a generic proxy error or a serving view during withdrawal.
    const result = { ok: false, outcome: 'fail', reason: 'RUNNER_INVALID', records: [{ status }] }
    assert.throws(() => api.checkSessionOutcome(phase, 'probe', result), fixedStop('session-RUNNER_INVALID'))
  }
  assert.throws(() => api.checkSessionOutcome(phase, 'probe', { ok: false, outcome: 'pass', reason: 'RUNNER_INVALID' }), fixedStop('session-RUNNER_INVALID'))
})
add('session-outcome', (api) => {
  for (const reason of ['IDLE_MARGIN', 'PARK_EXPIRED']) for (const ok of [false, true]) {
    assert.throws(() => api.checkSessionOutcome(phase, 'resume', { ok, outcome: 'inconclusive', reason }), fixedStop('session-' + reason))
  }
})
const negativeProof = { ok: true, outcome: 'pass', status: 401, protectedStatus: 403, newSession: false, transactionCookieSent: true }
add('session-negative-resume', (api) => {
  for (const changed of [{ status: 403 }, { protectedStatus: 200 }, { newSession: true }, { transactionCookieSent: false }]) {
    assert.throws(() => api.checkSessionOutcome(phase, 'resume', { ...negativeProof, ...changed }), fixedStop('session-negative-resume-proof'))
  }
})
add('session-evidence', async (api, dir) => {
  const evidenceFile = join(dir, 'evidence.json')
  for (const [index, leaked] of [
    { cookie: '__Host-ok_console_session=fixture' },
    { callback: 'https://console.ok-shared.internal/callback?code=fixture' },
    { diagnostic: 'private-identities.fixture' },
  ].entries()) {
    const home = join(dir, String(index))
    const client = await startStub(api, home, JSON.stringify({ ...negativeProof, ...leaked }))
    try { await assert.rejects(client.request(phase, { action: 'resume' }, { evidenceFile }), fixedStop('session-evidence-rejected')) }
    finally { await client.close(phase) }
    assert.equal(existsSync(evidenceFile), false)
  }
}, '  catch {}')
add('session-aborted', async (api, dir) => {
  const signal = AbortSignal.abort()
  const start = async () => { const client = await startStub(api, dir, '{}', signal); await client.close(phase) }
  await assert.rejects(start, fixedStop('session-runner-start'))
})
add('session-runner-start', async (api, dir) => {
  const f = fixture(api, dir)
  await assert.rejects(api.startSession(f.config, phase, { launch: (bin, _args, opts) => spawn(bin, ['-e', 'process.exit(2)'], opts) }), fixedStop('session-runner-start'))
}, '  if (false) {')
add('session-transport', async (api, dir) => {
  const client = await startStub(api, dir, '{')
  try { await assert.rejects(client.request(phase, { action: 'probe' }), fixedStop('session-transport')) }
  finally { await client.close(phase) }
}, '    } catch {}')

regression('checks pass the reviewed argv, check both health endpoints and isolate checkpoint verification', async (api, dir) => {
  const f = fixture(api, dir)
  await f.checks.q1(phase, roles)
  await f.checks.health(phase)
  assert.deepEqual(f.calls.filter((c) => c.executable === 'curl').map((c) => c.args), ['live', 'ready'].map((endpoint) => [
    '--silent', '--show-error', '--output', '/dev/null', '--write-out', '%{http_code}\\n',
    '--resolve', 'console.ok-shared.internal:443:192.0.2.17', '--cacert', f.config.ingressCaFile,
    'https://console.ok-shared.internal/health/' + endpoint,
  ]))
  await f.checks.runtimeIdentity(phase, roles)
  assert.deepEqual(f.runtime, expected)
  await f.checks.runtimeIdentity('rb', ['C1R', 'P1'])
  assert.deepEqual(f.runtime, { ...expected, [consoleId]: { container: 'console', image: release.C1R.image, imageIDs: Object.values(release.C1R.platforms) } })
  await f.checks.intermediateQ3(phase, 'P1_MANIFEST')
  assert.deepEqual(f.calls.slice(-3).map(({ args }) => args[5]), ['get', 'admission', 'ownership-inventory'])
  await f.checks.checkpointQ3(phase)
  assert.equal(f.calls.at(-1).args[0], f.toolPath)
})
regression('replicas are reread and retain slots across rollout, with only their children killed', async (api) => {
  const f = replicasFixture()
  let i = 0
  for (const names of [['pod-a', 'pod-b'], ['pod-c', 'pod-d']]) {
    f.pods = names.toReversed().map(f.pod)
    const replicas = await api.withReplicas(f, phase, (replicas) => replicas)
    assert.deepEqual(replicas, names.map((podName, slot) => ({ slot, podName, port: f.children[i + slot].port })))
    i += 2
  }
  assert.deepEqual(f.reads, ['deployment/ok-console', 'replicasets', 'pods', 'deployment/ok-console', 'replicasets', 'pods'])
  assert.ok(f.children.every(({ child }) => child.signalCode === 'SIGTERM'))
})
regression('socket negative resume passes with proof and writes only public fields', async (api, dir) => {
  const evidenceFile = join(dir, 'evidence.json')
  const client = await startStub(api, dir, JSON.stringify({ ...negativeProof, handle: 'memory-only' }))
  try { assert.equal((await client.request(phase, { action: 'resume' }, { evidenceFile })).handle, 'memory-only') }
  finally { await client.close(phase) }
  assert.deepEqual(JSON.parse(readFileSync(evidenceFile)), { outcome: 'pass', status: 401, protectedStatus: 403, newSession: false, transactionCookieSent: true, records: [] })
})

export const api = { ...checks, ...session }
export async function isolated(run) {
  // Keep the real Unix socket pathname short enough for sockaddr_un.
  const dir = mkdtempSync(join(tmpdir(), 'ok170-c-'))
  try { await run(dir) } finally { rmSync(dir, { recursive: true, force: true }) }
}

async function mutations() {
  const files = ['checks.mjs', 'session.mjs']
  const sites = new Map()
  for (const file of files) {
    const lines = readFileSync(join(source, file), 'utf8').split('\n')
    for (const [index, line] of lines.entries()) {
      const id = /\/\/ guard: ([\w-]+)$/.exec(line)?.[1]
      if (!id) continue
      assert.ok(!sites.has(id), 'duplicate site ' + id)
      sites.set(id, { file, lines, index })
    }
  }
  assert.deepEqual([...sites.keys()].sort(), cases.filter((c) => !c.regression).map((c) => c.id).sort())
  let failed = false
  for (const { id, run, replacement, regression } of cases) {
    if (regression) continue
    const { file, lines, index } = sites.get(id)
    let result
    await isolated(async (dir) => {
      await isolated((baseline) => run(api, baseline))
      const mutant = join(dir, file)
      // Dependencies retain byte identity and use their normal import paths.
      const removed = [...lines]
      removed[index] = replacement ?? ''
      const code = removed.join('\n').replace(/from '\.\/(.+?\.mjs)'/g, (_match, name) => 'from ' + JSON.stringify(pathToFileURL(join(source, name)).href))
      writeFileSync(mutant, code)
      const changed = await import(pathToFileURL(mutant))
      try { await isolated((caseDir) => run({ ...api, ...changed }, caseDir)) }
      catch (error) { result = error }
    })
    const killed = result?.code === 'ERR_ASSERTION'
    failed ||= !killed
    console.log(`${killed ? 'KILLED' : 'SURVIVED'} rehearse-ok170/${file}:${index + 1} test=${id}`)
    if (!killed && result) console.error(result)
  }
  if (failed) process.exitCode = 1
}

if (process.argv[1] === fileURLToPath(import.meta.url) && process.argv[2] === '--mutations') await mutations()
