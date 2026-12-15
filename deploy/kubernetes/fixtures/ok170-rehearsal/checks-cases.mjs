import assert from 'node:assert/strict'
import { spawn, execFileSync } from 'node:child_process'
import { once } from 'node:events'
import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { setTimeout as delay } from 'node:timers/promises'
import { tmpdir } from 'node:os'
import { dirname, join, relative } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { writeExpectations } from '../../rehearse-ok170/expectations.mjs'
import { writeSums } from '../../rehearse-ok170/packages.mjs'
import { sha256 } from '../../rehearse-ok170/common.mjs'
import * as checks from '../../rehearse-ok170/checks.mjs'
import * as procedure from '../../rehearse-ok170/procedure.mjs'
import { assertCurlCaPath, curlRecorder } from './seed-cases.mjs'
import { procedureFixture } from './procedure-cases.mjs'
import * as session from '../../rehearse-ok170/session.mjs'

const source = fileURLToPath(new URL('../../rehearse-ok170/', import.meta.url))
const release = JSON.parse(readFileSync(new URL('./release.json', import.meta.url)))
const child = (role) => release[role].image.split('@')[0] + '@' + release[role].platforms['linux/amd64']
const deployImage = child
const runtimeIDs = (role) => Object.values(release[role].platforms)
const roles = ['C0', 'P1']
const consoleId = 'Deployment/ok-console', producerId = 'Deployment/observed-state-producer'
const expected = {
  [consoleId]: { container: 'console', image: child('C0'), imageIDs: runtimeIDs('C0') },
  [producerId]: { container: 'producer', image: child('P1'), imageIDs: Object.values(release.P1.platforms) },
}
const checkpointImages = {
  ...expected, [consoleId]: { container: 'console', image: child('C1'), imageIDs: Object.values(release.C1.platforms) },
}
const password = 'planted-ok170-session-password'
const q1Header = 'NAME GEN OBS DESIRED UPDATED READY AVAILABLE IMAGE'
const q1 = () => [q1Header, 'ok-console 2 2 2 2 2 2 ' + child('C0'), 'observed-state-producer 7 7 1 1 1 1 ' + child('P1')].join('\n')
const phase = 'g1'
const fixedStop = (reason) => ({ message: `STOP ${phase} ${reason}`, code: 'OK170_PHASE_STOP' })
const refusal = (message) => (error) => {
  assert.equal(error.message, message)
  assert.equal(error.code, undefined)
  return true
}
const keepStop = (error) => error
const ok = (stdout = '') => ({ stdout, stderr: '' })
const mkdirFile = (path, bytes) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, bytes) }

function fixture(api, dir, {
  noPostApply = false, noAllowlist = false, foreignCheckpoint = false, staleImages = false,
  badStage = false, badOverlay = false, rewriteStage, badRecordManifest = false, badRecoveryRole = false, ...options
} = {}) {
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
  Object.assign(config, options.config)
  mkdirFile(config.kubeconfig, '{}')
  mkdirFile(config.oidc.testIdentitiesFile, JSON.stringify([{ username: 'test', password }]))
  mkdirFile(config.oidc.clientSecretFile, 'planted-client-secret-fixture')
  const packages = join(dir, 'prepared')
  const artifact = { kind: 'Deployment', metadata: { name: 'observed-state-producer' } }
  const artifactPath = join(packages, 'rehearsal-packages/g0-post-h/P1_MANIFEST.json')
  const bytes = JSON.stringify(artifact)
  mkdirFile(artifactPath, bytes)
  const deployment = (name, container, role) => ({
    kind: 'Deployment', metadata: { name },
    spec: { template: { spec: { containers: [{ name: container, image: deployImage(role) }] } } },
  })
  const recovery = {
    EMERGENCY_P_MANIFEST: deployment('observed-state-producer', 'producer', 'P1'),
    EMERGENCY_C_MANIFEST: deployment('ok-console', 'console', 'C1'),
    'recovery/bootstrap-deployment': deployment('ok-console', 'console', 'C1R'),
    'recovery/post-recovery-deployment': deployment('ok-console', 'console', 'C1'),
  }
  if (badRecoveryRole) recovery['recovery/bootstrap-deployment'].spec.template.spec.containers[0].image = 'foreign'
  const recoveryBindings = Object.fromEntries(Object.entries(recovery).map(([name, deployment]) => {
    const bytes = JSON.stringify(deployment)
    mkdirFile(join(packages, 'rehearsal-packages/post-upgrade', name + '.json'), bytes)
    return [name, { package: 'post-upgrade', sha256: sha256(bytes) }]
  }))
  const manifest = JSON.stringify({ release: options.releaseEntries ?? release, recovery: { status: 'rendered' }, GATE_SHA256: sha256('fixture gate') })
  mkdirFile(join(packages, 'packages/g0-post-h/manifest.json'), manifest)

  const allowlist = { [producerId]: [{ manager: 'ok-172-live', operation: 'Apply', required: true }] }
  const expectations = join(dir, 'oracle')
  const bindings = {
    [phase]: { P1_MANIFEST: { package: 'g0-post-h', sha256: sha256(bytes) } },
    re: recoveryBindings, rb: recoveryBindings,
  }
  const overlayDir = join(packages, 'overlay')
  const overlayFile = join(overlayDir, 'kustomization.yaml')
  const base = join(reviewed, 'overlays/ok-shared-live')
  const baseFile = join(base, 'deployment.yaml')
  const baseYaml = 'apiVersion: apps/v1\nkind: Deployment\nmetadata:\n  name: ok-console\nspec:\n  replicas: 2\n'
  mkdirFile(baseFile, baseYaml)
  mkdirFile(join(base, 'kustomization.yaml'), 'resources: [deployment.yaml]\n')
  mkdirFile(overlayFile, JSON.stringify({ resources: [relative(overlayDir, base)] }))
  const overlayRenderSha256 = sha256(baseYaml)
  if (badOverlay) mkdirFile(overlayFile, 'resources: [missing.yaml]\n')
  writeExpectations(expectations, {
    expectations: { [phase]: { [noPostApply ? 'P1_MANIFEST.delta.json' : 'post-apply/deployment/P1_MANIFEST.delta.json']: [] }, 'package-bindings.json': bindings, 'overlay-render.json': { sha256: overlayRenderSha256 } },
    inputs: { 'post-h': noAllowlist ? { deltas: {} } : { allowlist }, 'post-upgrade': { allowlist, deltas: { [producerId]: [] } } },
  })
  const pkg = {
    'manifest.json': manifest,
    'allowlist.json': foreignCheckpoint ? '{}' : readFileSync(join(expectations, 'inputs/post-upgrade/allowlist.json')),
    // Equivalent to the oracle with intentionally different JSON formatting.
    'deltas.json': JSON.stringify({ [producerId]: [] }),
    'expected-images.json': JSON.stringify(staleImages ? expected : checkpointImages),
  }
  const checkpoint = join(packages, 'packages/post-upgrade')
  for (const [file, content] of Object.entries(pkg)) mkdirFile(join(checkpoint, file), content)
  const records = Object.fromEntries(['g0-post-h', 'post-upgrade'].map((name) => {
    const path = join(packages, 'packages', name)
    writeSums(path)
    return [name, {
      sha256sums: sha256(readFileSync(join(path, 'SHA256SUMS'))),
      manifestSha256: badRecordManifest && name === 'post-upgrade' ? sha256('wrong') : sha256(manifest),
    }]
  }))
  const recordPath = join(packages, 'package-record.json')
  mkdirFile(recordPath, JSON.stringify({ packages: records, tools: { [tool]: { sha256: sha256('fixture verifier') } } }))
  writeSums(packages)
  const prepared = {
    packages, expectations, bindings, overlayRenderSha256,
    packageRecordSha256: sha256(readFileSync(recordPath)),
    packageStageSha256: sha256(readFileSync(join(packages, 'SHA256SUMS'))),
  }
  if (badStage) writeFileSync(recordPath, readFileSync(recordPath, 'utf8') + ' ')
  rewriteStage?.({ prepared, recordPath, packages, baseFile })
  const calls = []
  const f = { config, dir, calls, artifact, artifactPath, bindings, allowlist, toolPath: join(reviewed, tool), code: '204', stderr: '', checkpoint, overlayFile, baseFile, verifier: 'VERIFY_READONLY=PASS manager=ok-172-live' }
  f.checks = api.createChecks(config, prepared, { latchStop: Object.hasOwn(options, 'latchStop') ? options.latchStop : keepStop, run: async (executable, args, options) => {
    calls.push({ executable, args, options })
    if (executable === 'curl') {
      assert.equal(readFileSync(join(options.env.CURL_HOME, '.curlrc'), 'utf8'), '')
      if (f.runCurl) return f.runCurl(args, options)
      return { stdout: f.code + '\n', stderr: f.stderr }
    }
    if (args[0] === f.toolPath) {
      f.beforeVerifier?.()
      f.verifierOverlay = options.env.OK170_OVERLAY
      f.overlayRender = execFileSync('kubectl', ['kustomize', f.verifierOverlay], { encoding: 'utf8' })
      f.overlayMode = statSync(f.verifierOverlay).mode & 0o777
      f.overlayResources = JSON.parse(readFileSync(join(f.verifierOverlay, 'kustomization.yaml'))).resources
      assert.deepEqual(JSON.parse(readFileSync(join(args[1], 'deltas.json'))), { [producerId]: [] })
      return ok(f.verifier)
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
    assert.fail('unexpected command')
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
    namespace, latchStop: keepStop, children, reads, pods: [pod('pod-b'), pod('pod-a')], pod,
    deployment: { kind: 'Deployment', metadata: { namespace, uid: 'deployment-uid', resourceVersion: '100', name: 'ok-console', annotations: { [revision]: '1' } }, spec: { selector: { matchLabels: { app: 'console' } } } },
    sets: [{ metadata: { uid: 'rs-uid', ownerReferences: owner('Deployment', 'deployment-uid'), annotations: { [revision]: '1' } } }],
    async k(_phase, args) {
      reads.push(args[1])
      if (f.invalid) return '{'
      return JSON.stringify(args[1] === 'deployment/ok-console' ? f.deployment : { items: args[1] === 'pods' ? f.pods : f.sets })
    },
    startPortForward(name) {
      if (f.killFirst && children.length === 1) children[0].child.kill('SIGTERM')
      const port = 11000 + (f.duplicatePorts ? 1 : children.length)
      const script = f.early || f.failSlot === children.length ? 'process.exit(2)' : `console.log("Forwarding from 127.0.0.1:${port} -> 8787");setInterval(() => {}, 1000)`
      const child = spawn(process.execPath, ['-e', script], { stdio: ['ignore', 'pipe', 'ignore'] })
      children.push({ name, child, port })
      return child
    },
  }
  return f
}

async function startStub(api, dir, reply, signal, options = {}) {
  const socket = join(dir, 'runner.sock')
  const script = `
    const net = require('node:net'), { createInterface } = require('node:readline')
    const stuck = ${JSON.stringify(options.stuck ?? false)}
    const orphan = ${JSON.stringify(options.orphan ?? false)}
    if (stuck || orphan) {
      const { mkdirSync, writeFileSync } = require('node:fs')
      const { join } = require('node:path')
      if (stuck) {
        mkdirSync(join(process.env.TMPDIR, 'ok170-browser-test'))
        mkdirSync(join(process.env.TMPDIR, 'ok170-session-test'))
      }
      const leftover = require('node:child_process').spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { detached: orphan, stdio: 'ignore' })
      leftover.unref()
      writeFileSync(join(orphan ? ${JSON.stringify(dir)} : process.env.TMPDIR, 'leftover.pid'), String(leftover.pid))
    }
    const ignoreTerm = stuck || ${JSON.stringify(options.ignoreTerm ?? false)}
    if (ignoreTerm) process.on('SIGTERM', () => {})
    if (orphan) {
      // Keep the runner alive after server.close() until terminate() signals it.
      setInterval(() => {}, 1000)
      process.on('SIGTERM', () => process.exit(0))
    }
    const server = net.createServer(client => createInterface({input:client}).on('line', line => {
      const {action, config, reportProbeTiming} = JSON.parse(line)
      if ('clientSecretFile' in config.oidc) process.exit(5)
      if(action === 'close') {
        client.end(JSON.stringify({ok:true,outcome:'pass'})+'\\n')
        if (!ignoreTerm) server.close()
      } else if (reportProbeTiming && ${Boolean(options.progress)}) {
        client.write(JSON.stringify({probeTiming:{milestone:'firstRecordMs',elapsedMs:15}})+'\\n')
      } else client.end(${JSON.stringify(reply)}+'\\n')
    }))
    server.listen(${JSON.stringify(socket)}, () => console.log(JSON.stringify({socket:${JSON.stringify(socket)}})))
  `
  let child, own
  try {
    own = await api.startSession(fixture(api, dir).config, phase, { signal, latchStop: keepStop, ...options, launch: (bin, args, opts) => {
      assert.equal(bin, process.execPath)
      assert.ok(args[0].endsWith('/session-runner/runner.mjs'))
      assert.deepEqual(args.slice(1), ['--socket'])
      options.onLaunch?.(opts.env.TMPDIR)
      child = spawn(bin, ['-e', script], opts)
      options.onChild?.(child)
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
const q1Stop = (id, from, to, reason) => add(id, (api) => assert.throws(() => api.validateQ1(phase, q1().replace(from, to), expected), fixedStop(reason)))
q1Stop('checks-q1-columns', 'NAME GEN', 'THING GEN', 'Q1 invalid columns or rows')
q1Stop('checks-q1-pair', 'ok-console 2', 'other 2', 'Q1 expected Deployments')
q1Stop('checks-q1-generation', '2 2 2 2 2 2', '2 1 2 2 2 2', 'Q1 generation not observed')
q1Stop('checks-q1-replicas', '2 2 2 2 2 2', '2 2 2 2 1 2', 'Q1 replicas not converged')
q1Stop('checks-q1-image', child('C0'), child('C1'), 'Q1 image mismatch')
add('checks-release-role', (api) => assert.throws(() => api.expectedImages(release, ['P1', 'C0']), { message: 'STOP checks release role' }))
add('checks-release-entry', (api) => {
  const incomplete = { ...release }; delete incomplete.C0
  assert.throws(() => api.expectedImages(incomplete, ['C0', 'P0']), { message: 'STOP checks missing release role C0' })
})
add('checks-runtime-pair', async (api, dir) => {
  const f = fixture(api, dir)
  for (const id of [consoleId, producerId]) {
    const images = structuredClone(expected)
    delete images[id]
    await assert.rejects(f.checks.runtimeIdentity(phase, roles, undefined, images, 'P1_MANIFEST'), fixedStop('runtime-identity requires both Deployments'))
  }
  assert.equal(f.calls.length, 0)
})
add('checks-runtime-entry', (api) => {
  const images = { ...expected, [consoleId]: null }
  assert.throws(() => api.checkExpectedImages(phase, images, expected), fixedStop('invalid runtime-identity image'))
})
add('checks-runtime-image', async (api, dir) => {
  const f = fixture(api, dir)
  for (const [phase, applied, wrong] of [
    ['g1', 'P1_MANIFEST', ['C1R', 'P0']],
    ['g1', 'C1_UPGRADE', ['C0', 'P1']],
    ['g3-rollback', 'P0_MANIFEST', ['C0', 'P1']],
    ['g3-rollback', 'C0_ROLLBACK', ['C1', 'P0']],
    ['g3-forward', 'P1_MANIFEST', ['C1', 'P0']],
    ['g3-forward', 'C1_FORWARD', ['C0', 'P1']],
    ['re', 'EMERGENCY_C_MANIFEST', ['C0', 'P1']],
    ['rb', 'recovery/bootstrap-deployment', ['C1', 'P1']],
    ['rb', 'recovery/post-recovery-deployment', ['C1R', 'P1']],
  ]) await assert.rejects(f.checks.runtimeIdentity(phase, wrong, undefined, undefined, applied), {
    message: 'STOP ' + phase + ' runtime-identity release mismatch', code: 'OK170_PHASE_STOP',
  })
  assert.equal(f.calls.length, 0)
})
add('checks-runtime-applied', async (api, dir) => {
  const f = fixture(api, dir)
  for (const phase of ['g1', 'g3-rollback', 'g3-forward']) {
    await assert.rejects(f.checks.runtimeIdentity(phase), {
      message: 'STOP ' + phase + ' runtime-identity applied step required', code: 'OK170_PHASE_STOP',
    })
  }
  assert.equal(f.calls.length, 0)
})

for (const [id, tableKey, phase, applied, consoleRole, producerRole] of [
  ['p0', 'g0-pre-h', 'p0', undefined, 'C0', 'P0'],
  ['p0b', 'g0-post-h', 'p0b', undefined, 'C0', 'P0'],
  ['g1-producer', 'g1', 'g1', 'P1_MANIFEST', 'C0', 'P1'],
  ['g1-console', 'post-upgrade', 'g1', 'C1_UPGRADE', 'C1', 'P1'],
  ['g3-rollback-producer', 'g3-rollback', 'g3-rollback', 'P0_MANIFEST', 'C1', 'P0'],
  ['g3-rollback-console', 'rollback', 'g3-rollback', 'C0_ROLLBACK', 'C0', 'P0'],
  ['g3-forward-producer', 'g3-forward', 'g3-forward', 'P1_MANIFEST', 'C0', 'P1'],
  ['g3-forward-console', 'forward', 'g3-forward', 'C1_FORWARD', 'C1', 'P1'],
  ['ph', 'ph', 'ph', undefined, 'C0', 'P0'],
  ['pu', 'pu', 'pu', undefined, 'C0', 'P0'],
  ['g2r', 'g2r', 'g2r', 'SAME_EPOCH_CONTROL', 'C1', 'P1'],
  ['g3-withdraw', 'g3-withdraw', 'g3-withdraw', undefined, 'C1', 'P1'],
  ['g3-restore', 'g3-restore', 'g3-restore', undefined, 'C1', 'P1'],
]) {
  const wrongConsole = consoleRole === 'C0' ? 'C1' : 'C0'
  add('checks-roles-' + id, async (api, dir) => {
    const f = fixture(api, dir)
    await f.checks.runtimeIdentity(phase, undefined, undefined, undefined, applied)
    assert.deepEqual(f.runtime, {
      [consoleId]: { container: 'console', image: deployImage(consoleRole), imageIDs: runtimeIDs(consoleRole) },
      [producerId]: { container: 'producer', image: deployImage(producerRole), imageIDs: runtimeIDs(producerRole) },
    })
  }, `  ['${tableKey}', ['${wrongConsole}', '${producerRole}']],`)
}
add('checks-latch-required', (api, dir) => {
  for (const [index, latchStop] of [undefined, true].entries()) {
    assert.throws(() => fixture(api, join(dir, String(index)), { latchStop }), refusal('STOP checks procedure latch required'))
  }
})

add('checks-command-stderr', async (api, dir) => {
  const f = fixture(api, dir); f.stderr = 'an unexpected diagnostic'
  await assert.rejects(f.checks.health(phase), fixedStop('health live request failed'))
})
add('checks-health-address', (api, dir) => {
  assert.throws(() => fixture(api, dir, { config: { ingressAddress: 'invalid' } }), (error) => {
    assert.equal(error.message, 'STOP checks health ingress address')
    assert.equal(error.code, undefined)
    return true
  })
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
add('checks-runtime-state', async (api, dir) => {
  const f = fixture(api, dir)
  await assert.rejects(f.checks.runtimeIdentity('re', ['C0', 'P1'], undefined, undefined, 'EMERGENCY_P_MANIFEST'), {
    message: 'STOP re ambiguous runtime-identity state', code: 'OK170_PHASE_STOP',
  })
})
add('checks-recovery-role', async (api, dir) => {
  const f = fixture(api, dir, { badRecoveryRole: true })
  await assert.rejects(f.checks.runtimeIdentity('rb', ['C1R', 'P1'], undefined, undefined, 'recovery/bootstrap-deployment'), {
    message: 'STOP rb ambiguous runtime-identity artifact image', code: 'OK170_PHASE_STOP',
  })
})
const equalRoleEntries = async (api, dir) => {
  const same = { ...release, P0: structuredClone(release.P1) }
  const f = fixture(api, join(dir, 'equal'), { releaseEntries: same })
  await f.checks.runtimeIdentity('re', undefined, undefined, undefined, 'EMERGENCY_P_MANIFEST', 'C0')
  assert.deepEqual(f.runtime, expected)
  const different = { ...same, P0: { ...same.P0, provenance: { ...same.P0.provenance, revision: release.P0.provenance.revision } } }
  const other = fixture(api, join(dir, 'different'), { releaseEntries: different })
  await assert.rejects(other.checks.runtimeIdentity('re', undefined, undefined, undefined, 'EMERGENCY_P_MANIFEST', 'C0'), {
    message: 'STOP re ambiguous runtime-identity artifact image', code: 'OK170_PHASE_STOP',
  })
  assert.equal(other.calls.length, 0)
}
regression('checks matching producer roles require identical release entries', equalRoleEntries)
add('checks-stage-sums', (api, dir) => {
  assert.throws(() => fixture(api, dir, { badStage: true }), { message: 'STOP checks package stage checksum mismatch' })
})
add('checks-stage-record-pin', (api, dir) => {
  assert.throws(() => fixture(api, dir, { rewriteStage: ({ packages, recordPath }) => {
    const record = JSON.parse(readFileSync(recordPath))
    record.tools['verify-ok-shared-readonly.sh'].sha256 = sha256('rewritten verifier')
    writeFileSync(recordPath, JSON.stringify(record))
    writeSums(packages)
  } }), refusal('STOP checks package record pin mismatch'))
})
add('checks-stage-sum-pin', (api, dir) => {
  assert.throws(() => fixture(api, dir, { rewriteStage: ({ packages }) => {
    writeFileSync(join(packages, 'new-file'), 'drift')
    writeSums(packages)
  } }), refusal('STOP checks package stage pin mismatch'))
})
regression('both prepareRun digests are required', (api, dir) => {
  for (const [key, subject] of [['packageRecordSha256', 'record'], ['packageStageSha256', 'stage']]) {
    assert.throws(() => fixture(api, join(dir, key), { rewriteStage: ({ prepared }) => { delete prepared[key] } }), refusal('STOP checks package ' + subject + ' pin mismatch'))
  }
})
add('checks-package-sums', async (api, dir) => {
  const f = fixture(api, dir)
  writeFileSync(join(f.checkpoint, 'deltas.json'), readFileSync(join(f.checkpoint, 'deltas.json'), 'utf8') + ' ')
  await assert.rejects(f.checks.checkpointQ3(phase), fixedStop('Q3 package checksum drift'))
})
add('checks-package-sum-pin', async (api, dir) => {
  const f = fixture(api, dir)
  writeFileSync(join(f.checkpoint, 'deltas.json'), readFileSync(join(f.checkpoint, 'deltas.json'), 'utf8') + ' ')
  writeSums(f.checkpoint)
  await assert.rejects(f.checks.checkpointQ3(phase), fixedStop('Q3 package checksum drift'))
})
add('checks-package-manifest-pin', async (api, dir) => {
  const f = fixture(api, dir, { badRecordManifest: true })
  await assert.rejects(f.checks.checkpointQ3(phase), fixedStop('Q3 package manifest drift'))
})
add('checks-overlay-render', (api, dir) => {
  assert.throws(() => fixture(api, dir, { badOverlay: true }), refusal('STOP checks Q3 overlay render failed'))
})
add('checks-overlay-env', (api, dir) => {
  for (const name of ['KUBECTL_KUBERC', 'KUBECTL_EXTERNAL_DIFF']) {
    const previous = process.env[name]
    process.env[name] = 'true'
    try { assert.throws(() => fixture(api, join(dir, name)), refusal('STOP target KUBECTL environment')) }
    finally {
      if (previous === undefined) delete process.env[name]
      else process.env[name] = previous
    }
  }
}, "  const rendered = spawnSync('kubectl', ['kustomize', overlay], { timeout: 180000, maxBuffer: 32 * 1024 * 1024 })")
add('checks-overlay-render-drift', (api, dir) => {
  assert.throws(() => fixture(api, dir, { rewriteStage: ({ baseFile }) => {
    writeFileSync(baseFile, readFileSync(baseFile, 'utf8').replace('replicas: 2', 'replicas: 7'))
  } }), refusal('STOP checks overlay render drift'))
})
add('checks-overlay-snapshot', async (api, dir) => {
  const f = fixture(api, dir)
  writeFileSync(f.baseFile, readFileSync(f.baseFile, 'utf8').replace('replicas: 2', 'replicas: 7'))
  await f.checks.checkpointQ3(phase)
  assert.match(f.overlayRender, /replicas: 2/)
  assert.doesNotMatch(f.overlayRender, /replicas: 7/)
}, "        writeFileSync(join(privateOverlay, 'rendered.yaml'), spawnSync('kubectl', ['kustomize', overlay]).stdout, { flag: 'wx', mode: 0o600 })")
add('checks-overlay-private', async (api, dir) => {
  const f = fixture(api, dir)
  const rewrite = join(dirname(f.overlayFile), 'swapped.yaml')
  mkdirFile(rewrite, readFileSync(f.baseFile, 'utf8').replace('replicas: 2', 'replicas: 7'))
  f.beforeVerifier = () => writeFileSync(f.overlayFile, JSON.stringify({ resources: ['swapped.yaml'] }))
  await f.checks.checkpointQ3(phase)
  assert.notEqual(f.verifierOverlay, dirname(f.overlayFile))
  assert.deepEqual(f.overlayResources, ['rendered.yaml'])
  assert.equal(f.overlayMode, 0o700)
  assert.match(f.overlayRender, /replicas: 2/)
  assert.equal(existsSync(f.verifierOverlay), false)
}, '          OK170_OVERLAY: overlay,')
add('checks-checkpoint-images', async (api, dir) => {
  const f = fixture(api, dir, { staleImages: true })
  await assert.rejects(f.checks.checkpointQ3(phase), fixedStop('Q3 checkpoint expected images mismatch'))
})
add('checks-verifier-pass', async (api, dir) => {
  const f = fixture(api, dir); f.verifier = 'VERIFY_READONLY=PASSED'
  await assert.rejects(f.checks.checkpointQ3(phase), fixedStop('Q3 verifier missing PASS'))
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
add('session-forward-before-use', async (api) => {
  const f = replicasFixture(); f.killFirst = true
  let used = false
  await assert.rejects(api.withReplicas(f, phase, () => { used = true }), fixedStop('session-port-forward-exited'))
  assert.equal(used, false)
})
add('session-forward-drain', async (api) => {
  const f = replicasFixture()
  const drained = await api.withReplicas(f, phase, () => f.children.every(({ child }) => child.stdout.readableFlowing))
  assert.equal(drained, true)
})
add('session-forward-exit', (api) => {
  const f = replicasFixture()
  return assert.rejects(api.withReplicas(f, phase, () => new Promise((resolve) => {
    const { child } = f.children[0]
    child.once('exit', resolve)
    child.kill('SIGTERM')
  })), fixedStop('session-port-forward-exited'))
})
add('session-withdraw-replica-drift', async (api) => {
  const f = replicasFixture()
  const forwards = await api.openReplicaForwards(f, phase)
  try {
    f.deployment.metadata.resourceVersion = '101'
    await assert.rejects(forwards.reverify(), fixedStop('session-withdraw-replica-drift'))
  } finally { await forwards.close() }
})
add('session-probe-progress', async (api, dir) => {
  const client = await startStub(api, dir, '{}', undefined, { progress: true })
  const controller = new AbortController()
  const progress = []
  let returned = false
  try {
    await assert.rejects(client.request(phase, { action: 'probe' }, {
      signal: AbortSignal.any([controller.signal, AbortSignal.timeout(500)]),
      onProgress(name, ms) { progress.push([name, ms]); controller.abort() },
      onReturn() { returned = true },
    }), fixedStop('session-transport'))
    assert.deepEqual(progress, [['firstRecordMs', 15]])
    assert.equal(returned, false)
  } finally { await client.close(phase) }
})
add('session-forward-cleanup', async (api) => {
  const f = replicasFixture()
  const forwards = await api.openReplicaForwards(f, phase)
  const { child } = f.children[0]
  const kill = child.kill.bind(child)
  child.kill = () => { queueMicrotask(() => child.emit('exit')); return true }
  try { await assert.rejects(forwards.close(), /cleanup incomplete \(slots=0\)/) }
  finally { child.kill = kill; await forwards.close() }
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
  for (const changed of [{ status: 403 }, { protectedStatus: 200 }, { newSession: true }, { transactionCookieSent: false }, { control: true }]) {
    assert.throws(() => api.checkSessionOutcome(phase, 'resume', { ...negativeProof, ...changed }), fixedStop('session-negative-resume-proof'))
  }
})
add('session-evidence', async (api, dir) => {
  const evidenceFile = join(dir, 'evidence.json')
  for (const [index, leaked] of [
    { cookie: '__Host-ok_console_session=fixture' },
    { callback: 'https://console.ok-shared.internal/callback?code=fixture' },
    { diagnostic: 'private-identities.fixture' },
    { diagnostic: password },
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
add('session-runner-drain', async (api, dir) => {
  let child
  const client = await startStub(api, dir, '{}', undefined, { onChild: (launched) => { child = launched } })
  try { assert.equal(child.stdout.readableFlowing, true) } finally { await client.close(phase) }
})
add('session-runner-cleanup', async (api, dir) => {
  let root
  const client = await startStub(api, dir, '{}', undefined, {
    stuck: true, runnerGraceMs: 50, onLaunch: (path) => { root = path },
  })
  const pid = Number(readFileSync(join(root, 'leftover.pid'), 'utf8'))
  try {
    await assert.rejects(client.close(phase), fixedStop('session-runner cleanup incomplete (browser dirs=1, socket dirs=1, processes=' + pid + ')'))
  } finally {
    process.kill(pid, 'SIGTERM')
    rmSync(root, { recursive: true, force: true })
  }
})
add('session-cleanup-owned', async (api, dir) => {
  let root, runner
  const latched = []
  const client = await startStub(api, dir, '{}', undefined, {
    orphan: true, onLaunch: (path) => { root = path }, onChild: (child) => { runner = child },
    latchStop: (error) => { latched.push(error.message); return error },
  })
  const pid = Number(readFileSync(join(dir, 'leftover.pid'), 'utf8'))
  const reason = 'session-runner cleanup incomplete (browser dirs=0, socket dirs=0, processes=' + pid + ')'
  try {
    await assert.rejects(client.close(phase), fixedStop(reason))
    assert.deepEqual(latched, [fixedStop(reason).message])
    if (runner.exitCode === null && runner.signalCode === null) await once(runner, 'exit', { signal: AbortSignal.timeout(4000) })
    assert.equal(runner.exitCode, 0)
  } finally {
    process.kill(pid, 'SIGTERM')
    rmSync(root, { recursive: true, force: true })
  }
}, '  if (!killed && entries.length === 0) {')

add('session-termination-deadline', async (api, dir) => {
  let root, runner
  const client = await startStub(api, dir, '{}', undefined, {
    ignoreTerm: true, runnerGraceMs: 20, onLaunch: (path) => { root = path }, onChild: (child) => { runner = child },
  })
  const kill = runner.kill.bind(runner)
  runner.kill = () => true
  const timeout = new AbortController()
  const close = client.close(phase)
  const reason = 'session-runner cleanup incomplete (browser dirs=0, socket dirs=0, processes=' + runner.pid + ')'
  try {
    await assert.rejects(Promise.race([close, delay(4000, undefined, { signal: timeout.signal })]), fixedStop(reason))
  } finally {
    timeout.abort()
    kill('SIGKILL')
    await close.catch(() => {})
    rmSync(root, { recursive: true, force: true })
  }
}, '    await exited')

add('session-latch-required', async (api, dir) => {
  const f = fixture(api, dir)
  for (const latchStop of [undefined, true]) {
    let started = false
    await assert.rejects(async () => api.startSession(f.config, phase, { latchStop, launch: () => { started = true; throw new Error() } }), refusal('STOP session procedure latch required'))
    assert.equal(started, false)
  }
})

add('session-process-scan', async (api, dir) => {
  let root
  const latched = []
  const client = await startStub(api, dir, '{}', undefined, {
    onLaunch: (path) => { root = path }, latchStop: (error) => { latched.push(error.message); return error },
  })
  const read = fs.readFileSync
  // Simulate an unexpected scan I/O error on an existing /proc entry.
  const missing = join(dir, 'loop')
  symlinkSync(missing, missing)
  fs.readFileSync = function (path, ...args) {
    return read(path === `/proc/${process.pid}/environ` ? missing : path, ...args)
  }
  syncBuiltinESMExports()
  try {
    await assert.rejects(client.close(phase), fixedStop('check failed'))
    assert.deepEqual(latched, ['STOP g1 check failed'])
  } finally {
    fs.readFileSync = read
    syncBuiltinESMExports()
    rmSync(root, { recursive: true, force: true })
  }
})

regression('session close latches a failing directory read', async (api, dir) => {
  let root
  const latched = []
  const client = await startStub(api, dir, '{}', undefined, {
    onLaunch: (path) => { root = path }, latchStop: (error) => { latched.push(error.message); return error },
  })
  rmSync(root, { recursive: true })
  await assert.rejects(client.close(phase), fixedStop('check failed'))
  assert.deepEqual(latched, ['STOP g1 check failed'])
})

add('session-runner-start', async (api, dir) => {
  const f = fixture(api, dir)
  await assert.rejects(api.startSession(f.config, phase, { latchStop: keepStop, launch: (bin, _args, opts) => spawn(bin, ['-e', 'process.exit(2)'], opts) }), fixedStop('session-runner-start'))
}, '  if (false) {')
add('session-transport', async (api, dir) => {
  const client = await startStub(api, dir, '{')
  try { await assert.rejects(client.request(phase, { action: 'probe' }), fixedStop('session-transport')) }
  finally { await client.close(phase) }
}, '    } catch {}')

add('checks-health-capath', async (api, dir) => {
  const f = fixture(api, dir)
  const recorder = curlRecorder(dir, { reject: true })
  f.runCurl = recorder.exec
  await assert.rejects(f.checks.health(phase), fixedStop('health live request failed'))
  const [rejected] = recorder.calls()
  assertCurlCaPath(rejected, f.config.ingressCaFile)
})

regression('checks pass the reviewed argv, check both health endpoints and isolate checkpoint verification', async (api, dir) => {
  const f = fixture(api, dir)
  await f.checks.checkQ1(phase, q1(), 'P1_MANIFEST')
  assert.equal(f.calls.length, 0)
  await assert.rejects(f.checks.checkQ1(phase, q1().replace(child('C0'), child('C1')), 'P1_MANIFEST'), fixedStop('Q1 image mismatch'))
  assert.equal(f.calls.length, 0)
  const recorder = curlRecorder(dir)
  f.runCurl = recorder.exec
  await f.checks.health(phase)
  const healthCalls = recorder.calls()
  assert.equal(healthCalls.length, 2)
  for (const call of healthCalls) assertCurlCaPath(call, f.config.ingressCaFile)
  assert.deepEqual(healthCalls.map((call) => call.argv), ['live', 'ready'].map((endpoint) => [
    '--silent', '--show-error', '--output', '/dev/null', '--write-out', '%{http_code}\\n',
    '--resolve', 'console.ok-shared.internal:443:192.0.2.17', '--cacert', f.config.ingressCaFile,
    '--capath', join(healthCalls[0].env.CURL_HOME, 'ca'),
    'https://console.ok-shared.internal/health/' + endpoint,
  ]))
  await f.checks.runtimeIdentity(phase, roles, undefined, undefined, 'P1_MANIFEST')
  assert.deepEqual(f.runtime, expected)
  await f.checks.checkQ1('re', q1(), 'EMERGENCY_P_MANIFEST', 'C0')
  await f.checks.runtimeIdentity('re', undefined, undefined, undefined, 'EMERGENCY_P_MANIFEST', 'C0')
  assert.deepEqual(f.runtime, expected)
  await f.checks.runtimeIdentity('rb', ['C1R', 'P1'], undefined, undefined, 'recovery/bootstrap-deployment')
  assert.deepEqual(f.runtime, { ...expected, [consoleId]: { container: 'console', image: child('C1R'), imageIDs: Object.values(release.C1R.platforms) } })
  for (const [name, applied] of [['g1', 'checkpoint'], ['re', 'EMERGENCY_C_MANIFEST'], ['rb', 'recovery/post-recovery-deployment']]) {
    await f.checks.runtimeIdentity(name, ['C1', 'P1'], undefined, undefined, applied)
    assert.deepEqual(f.runtime, checkpointImages)
  }
  await f.checks.intermediateQ3(phase, 'P1_MANIFEST')
  assert.deepEqual(f.calls.slice(-3).map(({ args }) => args[5]), ['get', 'admission', 'ownership-inventory'])
  await f.checks.checkpointQ3(phase)
  assert.equal(f.calls.at(-1).args[0], f.toolPath)
})
regression('Q1 judges the stdout of the command recorded by runPhase', async (api, dir) => {
  const phaseDir = join(dir, 'phase')
  mkdirSync(phaseDir)
  const f = procedureFixture(procedure, phaseDir)
  const { checks } = fixture(api, join(dir, 'checks'), { latchStop: f.runner.latchStop })
  f.update((state) => { state.q1 = q1().replace(child('C0'), child('C1')) })
  await assert.rejects(f.runner(phase, [{ command: 'q1', check: (stdout) => checks.checkQ1(phase, stdout, 'P1_MANIFEST') }]), refusal('STOP g1 Q1 image mismatch'))
  const reads = f.calls().filter(({ op, flags }) => op === 'get' && flags[0] === 'deployment')
  assert.equal(reads.length, 1)
  assert.deepEqual(JSON.parse(readFileSync(f.phase(phase, 'exit-codes.json'))), [{ command: 'q1', status: 0, stderrNonEmpty: false }])
})
regression('partial forward setup before any apply retains the procedure refusal class', async (api, dir) => {
  const f = replicasFixture()
  f.failSlot = 1
  const { runner, calls } = procedureFixture(procedure, dir)
  await assert.rejects(runner(phase, [{ command: 'inspect', check: (_, signal) => api.openReplicaForwards(f, phase, signal) }]),
    refusal('STOP g1 session-port-forward-unavailable'))
  assert.ok(calls().every(({ op }) => op !== 'apply'))
  assert.equal(f.children.length, 2)
  assert.equal(f.children[0].child.signalCode, 'SIGTERM')
  assert.equal(f.children[1].child.exitCode, 2)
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
export async function provePreviousReadyReplicas(api) {
  const f = replicasFixture()
  f.sets.push({ metadata: { uid: 'replacement-rs', ownerReferences: f.sets[0].metadata.ownerReferences,
    annotations: { 'deployment.kubernetes.io/revision': '2' } } })
  f.deployment.metadata.annotations['deployment.kubernetes.io/revision'] = '2'
  const pending = f.pod('pod-pending')
  pending.metadata.ownerReferences[0].uid = 'replacement-rs'
  pending.status.phase = 'Pending'
  f.pods.push(pending)
  await assert.rejects(api.withReplicas(f, phase, () => {}), fixedStop('session-console-ready-pods'))
  let replicas, failure
  try { replicas = await api.withReplicas(f, phase, (replicas) => replicas, undefined, true) }
  catch (error) { if (error instanceof TypeError) throw error; failure = error }
  assert.equal(failure?.message, undefined, 'abort withdrawal must retain previous Ready replicas')
  assert.deepEqual(replicas.map(({ podName }) => podName), ['pod-a', 'pod-b'])
}
regression('abort withdrawal probes previous Ready replicas during a stuck rollout', provePreviousReadyReplicas)
regression('socket negative resume passes with proof and writes only public fields', async (api, dir) => {
  const evidenceFile = join(dir, 'evidence.json')
  const client = await startStub(api, dir, JSON.stringify({ ...negativeProof, handle: 'memory-only' }))
  try { assert.equal((await client.request(phase, { action: 'resume' }, { evidenceFile })).handle, 'memory-only') }
  finally { await client.close(phase) }
  assert.deepEqual(JSON.parse(readFileSync(evidenceFile)), { outcome: 'pass', action: 'resume', status: 401, protectedStatus: 403, newSession: false, transactionCookieSent: true, records: [] })
})

regression('session evidence distinguishes control and parked flows', async (api, dir) => {
  for (const [action, result] of [
    ['resume-control', { control: true, records: [{ action: 'resume-control', status: 303 }] }],
    ['park', { parked: true, codeIssued: false, handle: 'memory-only', records: [{ action: 'park', codeIssued: false }] }],
  ]) {
    const home = join(dir, action)
    const evidenceFile = join(home, 'evidence.json')
    const client = await startStub(api, home, JSON.stringify({ ok: true, outcome: 'pass', ...result }))
    try { await client.request(phase, { action }, { evidenceFile }) }
    finally { await client.close(phase) }
    const evidence = { ...result }
    delete evidence.handle
    assert.deepEqual(JSON.parse(readFileSync(evidenceFile)), { outcome: 'pass', action, ...evidence })
  }
})
regression('external check and session STOPs notify the procedure hook', async (api, dir) => {
  const messages = []
  const latchStop = (error) => { messages.push(error.message); return error }
  const f = fixture(api, join(dir, 'checks'), { latchStop })
  f.code = '503'
  await assert.rejects(f.checks.health(phase), fixedStop('health live expected 204'))
  const client = await startStub(api, join(dir, 'session'), '{}', undefined, { latchStop })
  try { await assert.rejects(client.request(phase, { action: 'probe' }), fixedStop('session-RUNNER_INVALID')) }
  finally { await client.close(phase) }
  assert.deepEqual(messages, ['STOP g1 health live expected 204', 'STOP g1 session-RUNNER_INVALID'])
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
      const code = removed.join('\n').replace(/from '(\.\.?\/.+?\.mjs)'/g, (_match, name) => 'from ' + JSON.stringify(pathToFileURL(join(source, name)).href))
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
  const checks = readFileSync(join(source, 'checks.mjs'), 'utf8')
  const anchor = 'matching.every((role) => isDeepStrictEqual(release[role], release[matching[0]]))'
  const line = checks.slice(0, checks.indexOf(anchor)).split('\n').length
  assert.equal(checks.split(anchor).length, 2)
  await isolated(async (dir) => {
    const mutant = join(dir, 'checks.mjs')
    const changed = checks.replace(anchor, 'true').replace(/from '(\.\.?\/.+?\.mjs)'/g,
      (_match, name) => 'from ' + JSON.stringify(pathToFileURL(join(source, name)).href))
    writeFileSync(mutant, changed)
    const apiMutant = { ...api, ...await import(pathToFileURL(mutant)) }
    await isolated((caseDir) => assert.rejects(equalRoleEntries(apiMutant, caseDir), assert.AssertionError))
  })
  console.log(`KILLED rehearse-ok170/checks.mjs:${line} test=equal-release-provenance`)
  if (failed) process.exitCode = 1
}

if (process.argv[1] === fileURLToPath(import.meta.url) && process.argv[2] === '--mutations') await mutations()
