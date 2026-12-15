import assert from 'node:assert/strict'
import { EventEmitter, once } from 'node:events'
import { chmodSync, cpSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { spawn, spawnSync } from 'node:child_process'
import { dirname, join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { PassThrough } from 'node:stream'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { loadLiveConfig } from '../../rehearse-ok170/live-config.mjs'
import { roundTwoCases } from './live-round-two.mjs'
import { roundFiveCases } from './live-round-five.mjs'
import { roundFourCases } from './live-round-four.mjs'
import { roundThreeCases } from './live-round-three.mjs'
import { sha256 } from '../../rehearse-ok170/common.mjs'

const source = fileURLToPath(new URL('../../rehearse-ok170/', import.meta.url))
const live = new URL('live.mjs', pathToFileURL(source))
const example = JSON.parse(readFileSync(new URL('./live-config.json', import.meta.url)))
export const fixtureProfiles = new Map([
  ['ok-shared', example],
  ['ok170-rehearsal', { ...example, target: 'ok170-rehearsal', context: 'ok170-rehearsal-admin@ok170-rehearsal',
    expectedServer: 'https://192.0.2.12:6443', ingressAddress: '192.0.2.13', kubeSystemUid: 'fixture-rehearsal-system' }],
])
const pins = new Map([...fixtureProfiles].map(([name, config]) => [name, {
  context: config.context, origin: config.origin, uidSha256: sha256(config.kubeSystemUid),
}]))
export const loadFixtureConfig = (path) => loadLiveConfig(path, pins)
const names = ['ok-console', 'observed-state-producer']
const service = 'observed-state-producer-service'
const consoleStates = ['G0', 'C1_UPGRADE', 'SAME_EPOCH_CONTROL', 'SAME_EPOCH_RESTORE', 'C0_ROLLBACK', 'C1_FORWARD',
  'EMERGENCY_C_MANIFEST', 'EMERGENCY_C_RETRY', 'recovery/bootstrap-deployment', 'recovery/post-recovery-deployment']
const producerStates = ['G0', 'P1_MANIFEST', 'P0_MANIFEST', 'EMERGENCY_P_MANIFEST']
const selectors = { ORIGINAL: { app: 'producer' }, WITHDRAW: { fault: 'unavailable' } }
const fingerprintOf = (state) => sha256({
  P0_MANIFEST: 'G0', EMERGENCY_P_MANIFEST: 'P1_MANIFEST', SAME_EPOCH_RESTORE: 'C1_UPGRADE',
}[state] ?? state)
const uid = (name) => 'fixture-uid-' + name
const pods = ['ok-console-ready-a', 'ok-console-ready-b']

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'ok170-live-test-'))
  const pkg = join(root, 'package')
  const config = structuredClone(example)
  const files = new Map()
  const put = (name, data) => {
    const file = join(pkg, name)
    const bytes = JSON.stringify(data)
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, bytes)
    files.set(name, sha256(bytes))
  }
  const objects = {}
  for (const [index, object] of names.entries()) {
    const states = index === 0 ? consoleStates : producerStates
    objects['Deployment/' + object] = {
      g0: { uid: uid(object) },
      stateFingerprints: Object.fromEntries(states.map((state) => [state, fingerprintOf(state)])),
    }
    for (const a of states) for (const b of states) {
      put('admission-matrix/' + object + '/from-' + a.replaceAll('/', '_') + '/to-' + b.replaceAll('/', '_') + '.delta.json', [])
    }
  }
  put('admission-matrix/index.json', { objects })
  put('admission-matrix/' + service + '/states.json', selectors)
  for (const a of Object.keys(selectors)) for (const b of ['WITHDRAW', 'WITHDRAW_RESTORE']) {
    put('admission-matrix/' + service + '/from-' + a + '/to-' + b + '.delta.json', [])
  }
  for (const checkpoint of ['g0-post-h', 'post-upgrade', 'rollback', 'forward', 'final']) {
    for (const artifact of [...new Set([...consoleStates, ...producerStates, 'WITHDRAW', 'WITHDRAW_RESTORE'])]) {
      put('packages/' + checkpoint + '/' + artifact + '.json', {})
    }
  }
  const manifest = [...files].map(([name, sum]) => sum + '  ./' + name + '\n').join('')
  writeFileSync(join(pkg, 'MANIFEST.sha256'), manifest)
  config.packageDirectory = pkg
  config.packageManifestSha256 = sha256(manifest)
  config.evidenceDirectory = join(root, 'evidence')
  mkdirSync(config.evidenceDirectory, { mode: 0o700 })
  for (const key of ['applyCommand', 'verifyCommand']) {
    config[key] = join(root, key)
    const program = '#!/bin/sh\nexit 99\n'
    writeFileSync(config[key], program, { mode: 0o700 })
    config[key + 'Sha256'] = sha256(program)
  }
  config.ingressCaFile = config.oidc.caFile = join(root, 'ca.pem')
  writeFileSync(config.ingressCaFile, 'unused fixture CA')
  config.oidc.testIdentitiesFile = join(root, 'identities.json')
  writeFileSync(config.oidc.testIdentitiesFile, JSON.stringify([
    { kind: 'unmapped', username: 'fixture-unmapped', password: 'FIXTURE-SECRET-UNMAPPED' },
    { kind: 'mapped', username: 'fixture-mapped', password: 'FIXTURE-SECRET-MAPPED' },
  ]))
  const configFile = join(root, 'live.json')
  const writeConfig = (value = config) => writeFileSync(configFile, JSON.stringify(value))
  writeConfig()
  return { root, config, configFile, writeConfig, close: () => rmSync(root, { recursive: true, force: true }) }
}

const fixtureTime = 1800000000000
const iso = (time) => new Date(fixtureTime + time).toISOString()
const stopRecordId = '00000000-0000-4000-8000-000000000001'
export function journalFixture(config, {
  kind = 'gate', mode = 'apply', id = stopRecordId, gate = 'G1', outcome = kind === 'attempt' ? undefined : 'STOP', g1Started = true, extra = {},
} = {}) {
  const gateOrder = readdirSync(config.evidenceDirectory).filter((file) => file.startsWith('gate-')).length + 1
  const value = {
    version: 1, kind, mode, id, gate, ...(outcome !== undefined && { outcome }), g1Started, approval: 'GO ' + gate + ' fixture',
    targetUid: config.kubeSystemUid, windowId: config.windowId, windowEndsAt: config.windowEndsAt,
    packageManifestSha256: config.packageManifestSha256, applyCommandSha256: config.applyCommandSha256,
    verifyCommandSha256: config.verifyCommandSha256, startedAt: iso(0), checks: [], applies: [], appliedThrough: 99, executionStarted: true,
    ...(kind === 'gate' && { gateOrder }),
    ...(['attempt', 'result'].includes(kind) && { object: names[1], from: 'G0', to: 'P1_MANIFEST', artifact: 'P1_MANIFEST', order: 1 }),
    ...extra,
  }
  writeFileSync(join(config.evidenceDirectory, kind + '-' + mode + '-' + id + '.json'), JSON.stringify(value))
}

export async function fakeLive(run, subcommand = 'run', options = {}) {
  const f = fixture()
  const { configFile } = f
  const changed = { 'ok-console': 'G0', 'observed-state-producer': 'G0', [service]: 'ORIGINAL', ...options.states }
  const argv = [], timeline = [], activity = [], calls = [], notices = [], verifies = [], waits = []
  const replies = options.replies ?? {}
  let time = 0, number = 0, closed = false
  const approval = (gate) => 'GO ' + gate + ' OK-170#fixture-approval'
  try {
    if (options.configure) { options.configure(f.config); f.writeConfig() }
    const config = (options.loadConfig ?? loadLiveConfig)(configFile, pins)
    if (options.predecessor) journalFixture(config, { gate: options.predecessor, outcome: 'PASS' })
    if (options.recoveryAuthorized) {
      journalFixture(config)
      for (const [index, object] of names.entries()) {
        journalFixture(config, { kind: 'result', id: '00000000-0000-4000-8000-00000000000' + (index + 2),
          extra: { object, from: 'G0', to: changed[object] === 'foreign' ? 'G0' : changed[object], order: index + 1 } })
      }
    }
    if (options.prepare) options.prepare(config, f)
    options.beforeRun?.({ config, changed, f })
    const results = []
    for (const currentCommand of options.sequence ?? [subcommand]) {
      let result
      try {
        await run(currentCommand, config, {
          ask: options.noInput ? null : async (gate) => { timeline.push('GO ' + gate); activity.push('GO ' + gate); time += options.goElapsed ?? 0; await options.onGo?.(config, changed, gate); return options.approval ? options.approval(gate) : approval(gate) },
          announce: (line) => { notices.push(line); options.onNotice?.(line, () => time, (value) => { time = value }) },
          command: async (file, args) => {
            assert.equal(file, 'kubectl')
            argv.push(args)
            if (args[0] === 'config') return [(typeof options.context === 'function' ? options.context(currentCommand) : options.context) ?? config.context, options.server ?? config.expectedServer, options.insecure ?? '', options.proxy ?? '', options.sni ?? '', ''].join('\n')
            const verb = args[2] === '-n' ? 5 : 3
            const object = args[verb + 1]
            activity.push('get:' + object)
            options.onRead?.(object, activity, changed)
            const name = object.split('/')[1]
            if (object === 'namespace') return JSON.stringify({ kind: options.namespaceKind ?? 'Namespace', metadata: { name: options.namespaceName ?? 'kube-system', uid: options.uid ?? config.kubeSystemUid } })
            if (object === 'endpointslices') return JSON.stringify({ items: options.endpoints ?? [{ endpoints: null }, {}, { endpoints: [{ conditions: { ready: false } }] }] })
            if (object.startsWith('service/') && changed[service] === 'unknown') throw new Error('fixture unreadable Service')
            if (object.startsWith('service/')) return JSON.stringify({ kind: options.serviceKind ?? 'Service', metadata: { namespace: 'openkubes-console', name }, spec: { selector: selectors[changed[service]] } })
            if (object.startsWith('deployment/')) {
              const replicas = name === 'ok-console' ? 2 : 1
              return JSON.stringify({
                kind: options.deploymentKind ?? 'Deployment', metadata: { name, namespace: 'openkubes-console', uid: options.deploymentUid ?? uid(name), generation: 1, resourceVersion: '1', annotations: { 'deployment.kubernetes.io/revision': '1' } },
                spec: { replicas, selector: { matchLabels: { app: 'console' } }, fixtureState: changed[name] },
                status: { observedGeneration: options.generation ?? 1, replicas, updatedReplicas: replicas, availableReplicas: replicas, readyReplicas: (options.unready || (options.recoveryUnready && name === 'ok-console' && changed[name] === 'G0')) ? 0 : replicas },
              })
            }
            const owner = (kind, name) => [{ kind, controller: true, uid: uid(name), name }]
            if (object === 'replicasets') return JSON.stringify({ items: [{ metadata: { uid: uid('rs'), name: 'rs', ownerReferences: owner('Deployment', 'ok-console'), annotations: { 'deployment.kubernetes.io/revision': '1' } } }] })
            if (object === 'pods') return JSON.stringify({ items: pods.map((name) => ({ kind: 'Pod', metadata: { namespace: 'openkubes-console', name, uid: uid(name), ownerReferences: owner('ReplicaSet', 'rs') }, status: { phase: 'Running', conditions: [{ type: 'Ready', status: options.podUnready ? 'False' : 'True' }] } })) })
            assert.fail('unexpected kubectl object')
          },
          forward: (file, args) => {
            assert.equal(file, 'kubectl')
            argv.push(args)
            const pod = args.at(-2)
            assert.ok(pods.map((name) => 'pod/' + name).includes(pod))
            const child = new EventEmitter()
            Object.assign(child, { pid: 1, exitCode: null, signalCode: null, stdout: new PassThrough() })
            child.kill = () => { child.exitCode = 0; queueMicrotask(() => child.emit('exit', 0)); return true }
            child.stdout.write('Forwarding from 127.0.0.1:' + (pod.endsWith('a') ? 12341 : 12342) + ' -> 8787\n')
            return child
          },
          ...(options.badRead && { replicas: (checks) => checks.k('fixture', options.badRead) }),
          fingerprint: (object) => fingerprintOf(options.fingerprintAliases?.[object.metadata.name]?.[object.spec.fixtureState] ?? object.spec.fixtureState),
          operator: async (file, args, { env }) => {
            if (file === config.verifyCommand) {
              verifies.push(args)
              const [,,,, checkSet] = args
              activity.push('verify:' + checkSet)
              const status = options.verify?.(args) ?? 'pass'
              if (status !== 'missing') {
                const keys = ['Q1', 'Q2', 'Q3', ...(checkSet === 'pre-restore' ? ['Q4', 'Q5', 'Q6'] : [])]
                const checks = Object.fromEntries(keys.map((key) => [key, status === 'fail' && key === 'Q2' ? 'FAIL' : 'PASS']))
                writeFileSync(env.OK170_VERIFY_STATUS_FILE, JSON.stringify({ invocationId: status === 'foreign-id' ? 'foreign' : env.OK170_INVOCATION_ID, checkSet: status === 'wrong-set' ? 'foreign' : checkSet, outcome: 'PASS', checks }))
              }
              return status === 'exit' ? 9 : 0
            }
            assert.equal(file, config.applyCommand)
            calls.push(args)
            const [, object, , , next] = args
            timeline.push(next)
            activity.push('apply:' + next)
            options.onApply?.(config, next, changed, args)
            time += options.applyOverhead ?? 10
            const applyStartedAt = iso(time)
            time += typeof options.applyElapsed === 'function' ? options.applyElapsed(next) : options.applyElapsed ?? 20
            if (options.fail === next) return 7
            if (options.interrupt === next) return null
            if (args.includes('--apply')) changed[object] = (next === 'WITHDRAW_RESTORE' && options.restoreReadback) || (options.drift === next ? 'G0' : next === 'WITHDRAW_RESTORE' ? 'ORIGINAL' : next)
            if (!options.omitStatus && !options.skipStatus?.(next)) {
              const path = env.OK170_APPLY_STATUS_FILE
              const data = { invocationId: env.OK170_INVOCATION_ID, artifact: next, applyStartedAt, convergedAt: iso(time), outcome: 'PASS' }
              Object.assign(data, options.applyStatus?.(next, time, data))
              if (data.outcome === 'REFUSED') changed[object] = args[2]
              if (options.statusSymlink) {
                writeFileSync(join(f.root, 'status-target'), JSON.stringify(data))
                symlinkSync(join(f.root, 'status-target'), path)
              } else writeFileSync(path, options.malformedStatus === next ? '{' : JSON.stringify(data))
            }
            options.afterApply?.(next)
            return options.failAfterApply === next ? 7 : 0
          },
          sessionStart: async () => {
            changed.beforeBrowser?.()
            timeline.push('browser')
            return {
              request: async (_gate, message, { onReply }) => {
                const event = message.action === 'probe' ? 'probe:' + message.expectation : message.action
                timeline.push(event)
                activity.push(event)
                time += options.browserElapsed?.(message, activity, changed) ?? 0
                if (options.acceptedOldContext?.(message, _gate)) {
                  onReply?.({ ok: false, outcome: 'fail', records: [{ route: 'protected', status: 200, cookieSent: true }] })
                  throw new Error('fixture accepted old context')
                }
                if (options.browserFail === message.action || options.browserFailure?.(message, changed, _gate)) throw new Error('fixture browser refusal')
                const reply = { ok: true, outcome: 'pass', ...replies[message.action] }
                if (message.action === 'fresh-login') Object.assign(reply, { handle: String(++number), cookieSent: true, status: 200 })
                if (message.action === 'park') Object.assign(reply, { handle: String(++number), parked: true, codeIssued: options.codeIssued ?? false })
                if (message.action === 'resume-control') Object.assign(reply, { control: true, status: 303, transactionCookieSent: true, elapsedMs: 100 })
                if (message.action === 'resume') Object.assign(reply, { status: 401, protectedStatus: 403, newSession: false, transactionCookieSent: true, elapsedMs: options.parkElapsed ?? 100 })
                if (message.action === 'probe') reply.records = message.replicas.map(({ podName, slot }) => ({ podName, slot, cookieSent: true, status: message.expectation === 'valid' ? 200 : message.expectation === 'withdrawn' ? 503 : 403 }))
                Object.assign(reply, options.corruptReply?.[message.action])
                time += message.action === 'park' ? options.parkDuration ?? 10 : 10
                onReply?.(reply)
                return reply
              },
              close: async () => { closed = true },
            }
          },
          now: () => options.monotonic?.(time) ?? time, wallNow: () => fixtureTime + time,
          sleep: async (ms, _value, settings) => { waits.push(ms); time += options.sleep ? options.sleep(ms, settings?.signal) : ms },
          noApply: options.noApply,
          recovery: options.recovery, resumeForward: options.resumeForward, signal: options.signalFor?.(currentCommand) ?? options.signal,
          scan: options.scan,
        })
      } catch (error) { result = error }
      results.push(result)
    }
    options.afterRun?.(config)
    const result = results.at(-1)
    const journal = readdirSync(config.evidenceDirectory).filter((file) => file.endsWith('.json'))
      .map((file) => JSON.parse(readFileSync(join(config.evidenceDirectory, file), 'utf8')))
    const records = Object.fromEntries(journal.filter(({ kind }) => kind === 'gate').map((value) => [value.gate.toLowerCase() + '.json', value]))
    return { result, results, argv, activity, timeline, calls, notices, records, changed, closed, verifies, waits, journal }
  } finally { f.close() }
}

export { fixture, live, source }
export const roundTwo = roundTwoCases(fakeLive, journalFixture)
export const roundFive = roundFiveCases(fakeLive, journalFixture, fixture)
export const roundFour = roundFourCases(fakeLive, journalFixture)
export const roundThree = roundThreeCases(fakeLive, journalFixture)

export async function checkCloseCli(_api, entry = fileURLToPath(live)) {
  const f = fixture()
  const kubernetes = join(f.root, 'source/deploy/kubernetes')
  const copy = join(kubernetes, 'rehearse-ok170')
  cpSync(dirname(entry), copy, { recursive: true })
  symlinkSync(resolve(source, '../recovery-image.mjs'), join(kubernetes, 'recovery-image.mjs'))
  const configModule = join(copy, 'live-config.mjs')
  writeFileSync(configModule, readFileSync(configModule, 'utf8').replace('pins = profiles',
    'pins = new Map(' + JSON.stringify([...pins]) + ')'))
  // With no recorded request time the close command waits for the full TTL.
  journalFixture(f.config, { kind: 'oidc' })
  const child = spawn(process.execPath, [join(copy, 'live.mjs'), 'close', f.configFile], {
    stdio: ['ignore', 'pipe', 'pipe'], timeout: 5000, killSignal: 'SIGKILL',
  })
  const exited = once(child, 'close')
  let stdout = '', stderr = '', interrupted = false
  child.stdout.setEncoding('utf8').on('data', (chunk) => {
    stdout += chunk
    if (!interrupted && stdout.includes('4.4:')) {
      interrupted = true
      child.kill('SIGINT')
    }
  })
  child.stderr.setEncoding('utf8').on('data', (chunk) => { stderr += chunk })
  try {
    const [status, signal] = await exited
    assert.equal(signal, null, stderr)
    assert.equal(status, 2, stderr)
    assert.match(stderr, /STOP live 4.3 flow TTL wait interrupted/)
    const file = readdirSync(f.config.evidenceDirectory).find((name) => name.startsWith('close-apply-'))
    const record = JSON.parse(readFileSync(join(f.config.evidenceDirectory, file), 'utf8'))
    assert.equal(record.step, '4.3')
    assert.equal(record.outcome, 'PENDING')
    assert.ok(record.remainingMs > 0 && record.remainingMs <= 300000)
  } finally { f.close() }
}

const recoveryEntry = { recoveryAuthorized: true }
const bootstrapEntry = {
  recoveryAuthorized: true,
  states: { 'ok-console': 'recovery/bootstrap-deployment', 'observed-state-producer': 'EMERGENCY_P_MANIFEST', [service]: 'WITHDRAW' },
}
const g2Entry = { states: { 'ok-console': 'C1_UPGRADE', 'observed-state-producer': 'P1_MANIFEST' } }
const g3Entry = { states: { 'ok-console': 'SAME_EPOCH_RESTORE', 'observed-state-producer': 'P1_MANIFEST' }, predecessor: 'G2-control' }
const prepareGate = (extra) => (config) => journalFixture(config, { extra })
const editLive = (config, state, value) => { config.objects['Deployment/ok-console'].stateFingerprints[state] = value }
const verification = (status) => ({ verify: () => status })
const comparison = (message) => (proof) => message.test(proof.result?.message ?? '')

const checks = [
  ['subcommand', "['run', 'g1', 'g2', 'g3', 'recovery-e', 'close'].includes(subcommand)", 'true', 'foreign', {}, /unknown command/],
  ['verb', "verb === 'get' && ", 'Boolean(verb) && ', 'g1', { badRead: ['delete', 'pods', '-o', 'json'] }, /read-only resource refused/],
  ['resources', "(namespaced ? resources.includes(object) : object === 'namespace' && args[2] === 'kube-system')", 'true',
    'g1', { badRead: ['get', 'secrets', '-o', 'json'] }, /read-only resource refused/],
  ['selector-syntax', '&& /^[A-Za-z0-9._/=-]+(?:,[A-Za-z0-9._/=-]+)*$/.test(filters[1])', '',
    'g1', { badRead: ['get', 'pods', '-l', 'app in (foreign)', '-o', 'json'] }, /read-only arguments refused/],
  ['read-format', "args.at(-2) === '-o' && args.at(-1) === 'json'", 'true',
    'g1', { badRead: ['get', 'pods', '-o', 'yaml'] }, /read-only arguments refused/],
  ['read-arguments', "(namespaced ? filters.length === 0 || allowedSelector : filters.length === 1)", 'true',
    'g1', { badRead: ['get', 'pods', '-f', 'foreign-input', '-o', 'json'] }, /read-only arguments refused/],
  ['tls-verification', " && ['', 'false'].includes(insecure)", '', 'g1', { insecure: 'true' }, /context, server or TLS mismatch/],
  ['tls-proxy', "proxy === '' && ", '', 'g1', { proxy: 'https://foreign.invalid' }, /context, server or TLS mismatch/],
  ['tls-name', " && tlsServerName === ''", '', 'g1', { sni: 'foreign.invalid' }, /context, server or TLS mismatch/],
  ['namespace-kind', "ns.kind === 'Namespace' && ", '', 'g1', { namespaceKind: 'Other' }, /kube-system UID mismatch/],
  ['namespace-name', "ns.metadata?.name === 'kube-system' && ", '', 'g1', { namespaceName: 'foreign' }, /kube-system UID mismatch/],
  ['indexed-deployment', "isRecord(index?.stateFingerprints) && ", '',
    'g1', { prepare: (config) => { config.objects['Deployment/ok-console'].stateFingerprints = [] } }, /approved deployment index/],
  ['indexed-state', "[state, next].every((name) => typeof index.stateFingerprints[name] === 'string' && digest.test(index.stateFingerprints[name]))", 'true',
    'g1', { prepare: (config) => editLive(config, 'C1_UPGRADE', null) }, /approved fingerprints absent/],
  ['indexed-selector', " && !isDeepStrictEqual(config.selectors.ORIGINAL, config.selectors.WITHDRAW)", '',
    'g3', { ...g3Entry, prepare: (config) => { config.selectors.WITHDRAW = config.selectors.ORIGINAL } }, /approved selectors absent/],
  ['deployment-identity', "object.kind === 'Deployment' && ", '', 'g1', { deploymentKind: 'Other' }, /deployment identity mismatch/],
  ['deployment-uid', " && object.metadata.uid === index.g0.uid", '', 'g1', { deploymentUid: 'foreign' }, /deployment identity mismatch/],
  ['deployment-generation', " && object.status?.observedGeneration === object.metadata.generation", '', 'g1', { generation: 0 }, /deployment readiness mismatch/],
  ['service-kind', "object.kind === 'Service' && ", '', 'g1', { serviceKind: 'Other' }, /producer Service identity mismatch/],
  ['approval-input', "requireLive(subcommand === 'close' || typeof ask === 'function', 'approval input required')", '', 'g1', { noInput: true }, /approval input required/],
  ['login-proof', " && session.cookieSent === true", '', 'g1', { corruptReply: { 'fresh-login': { cookieSent: false } } }, /fresh login proof/],
  ['transaction-proof', "result.transactionCookieSent === true && ", '', 'run', { corruptReply: { resume: { transactionCookieSent: false } } }, /parked flow verdict/],
  ['resume-verdict', 'result.status === 401 && result.protectedStatus === 403 && result.newSession === false', 'true',
    'run', { corruptReply: { resume: { status: 303, protectedStatus: 200, newSession: true } } }, /parked flow verdict/],
  ['withdrawal-inventory', "requireLive(Array.isArray(slices.items) && slices.items.every((slice) => isRecord(slice)\n        && Array.isArray(slice.endpoints ?? []) && (slice.endpoints ?? []).every((endpoint) => isRecord(endpoint)\n          && typeof endpoint.conditions?.ready === 'boolean')), 'invalid producer backend inventory')",
    '', 'run', { endpoints: [{ endpoints: [{ conditions: { ready: 0 } }] }] }, /invalid producer backend inventory/],
  ['withdraw-convergence', "stopLive('withdrawal did not converge within 30 seconds')", '',
    'run', { endpoints: [{ endpoints: [{ conditions: { ready: true } }] }] }, /withdrawal did not converge/],
  ['restore-budget', "requireLive(now() - started <= restoreMs, 'restore exceeded 120 seconds')", '',
    'run', { sleep: (ms) => ms === 5000 ? 121000 : ms }, /restore exceeded 120 seconds/],
  ['record-exclusive', "requireLive(!journal(config, 'gate', mode).some((entry) => entry.gate === gate && ['PASS', 'DRY'].includes(entry.outcome)),\n          'gate evidence already exists')",
    '', 'g1', { predecessor: 'G1' }, /gate evidence already exists/],
  ['context', 'actualContext === config.context && ', '', 'g1', { context: 'foreign' }, /context, server or TLS mismatch/],
  ['server', 'server === config.expectedServer && ', '', 'g1', { server: 'https://foreign.invalid' }, /context, server or TLS mismatch/],
  ['uid', ' && ns.metadata.uid === config.kubeSystemUid', '', 'g1', { uid: 'foreign-uid' }, /kube-system UID mismatch/],
  ['artifact', "requireLive(config.files.has('packages/' + pkg + '/' + artifact + '.json'), 'checkpoint artifact absent')",
    'void pkg', 'g1', { prepare: (config) => config.files.delete('packages/g0-post-h/P1_MANIFEST.json') }, /checkpoint artifact absent/],
  ['admission', "requireLive(config.files.has('admission-matrix/' + object + '/from-' + normalized(state) + '/to-' + normalized(artifact) + '.delta.json'), 'approved transition absent')",
    'void normalized', 'g1', { prepare: (config) => config.files.delete('admission-matrix/observed-state-producer/from-G0/to-P1_MANIFEST.delta.json') }, /approved transition absent/],
  ['ready', "['replicas', 'updatedReplicas', 'readyReplicas', 'availableReplicas'].every((key) => object.status?.[key] === desired)",
    'true', 'g1', { unready: true }, /deployment readiness mismatch/],
  ['expected-fingerprint', "requireLive(typeof expected === 'string' && digest.test(expected), 'missing approved fingerprint')",
    '', 'g1', { onGo: (config) => editLive(config, 'G0', null) }, /missing approved fingerprint/],
  ['fingerprint', 'await readDeployment(reader, config, object, ready) === expected', 'Boolean(await readDeployment(reader, config, object, ready))',
    'g1', { states: { 'ok-console': 'C1_UPGRADE' } }, /deployment fingerprint mismatch/],
  ['service', 'isDeepStrictEqual(await readSelector(reader), config.selectors[state])', 'Boolean(await readSelector(reader))',
    'g1', { states: { [service]: 'WITHDRAW' } }, /producer Service selector mismatch/],
  ['recovery-authorized', '      recoveryAuthorized(records, history)', '', 'recovery-e', {}, /requires a recorded STOP/],
  ['recovery-stop', "apply.order <= entry.appliedThrough && deployBegan(apply)", 'true',
    'recovery-e', { prepare: (config) => {
      journalFixture(config, { extra: { appliedThrough: 0 } })
      journalFixture(config, { kind: 'result' })
    } }, /requires a recorded STOP/],
  ['recovery-stop-outcome', "entry.outcome === 'STOP' && validApproval(entry.gate, entry.approval)", "validApproval(entry.gate, entry.approval)",
    'recovery-e', { prepare: (config) => {
      journalFixture(config, { outcome: 'PASS' })
      journalFixture(config, { kind: 'result' })
    } }, /requires a recorded STOP/],
  ['recovery-attempt', "requireLive(history.some(({ kind }) => kind === 'attempt'),", 'requireLive(history.length > 0,', 'recovery-e',
    { prepare: (config) => { for (const kind of ['attempt', 'result']) journalFixture(config, { kind }) } }, /requires a recorded STOP/],
  ['recovery-state', "matches.length === 1", 'true',
    'recovery-e', { ...recoveryEntry, states: { 'ok-console': 'foreign' } }, /deployment provenance ambiguous or unrecognized/],
  ['recovery-selector', "requireLive(selector, 'Recovery E Service selector unrecognized')", '',
    'recovery-e', { ...recoveryEntry, states: { [service]: 'foreign' } }, /Service selector unrecognized/],
  ['recovery-bootstrap-mode', "mode === 'bootstrap' || ![bootstrapState, postRecoveryState].includes(c)", 'true',
    'recovery-e', bootstrapEntry, /bootstrap state requires/],
  ['recovery-retry-state', "mode !== 'retry' || c === 'EMERGENCY_C_MANIFEST'", 'true',
    'recovery-e', { ...recoveryEntry, recovery: 'retry' }, /retry requires/],
  ['recovery-bootstrap-entry', "!resumingBootstrap || (selector === 'WITHDRAW' && p === emergencyProducer)", 'true',
    'recovery-e', { ...bootstrapEntry, recovery: 'bootstrap', states: { ...bootstrapEntry.states, [service]: 'ORIGINAL' } }, /bootstrap re-entry requires/],
  ['approval', "requireLive(validApproval(gate, line), 'approval absent or invalid')",
    '', 'g1', { approval: () => 'GO foreign wrong' }, /approval absent or invalid/],
  ['scan-record', 'scan(Buffer.from(prettyJson(value)), config, { liveIdentityEvidence: true })', '',
    'g1', { scan: (bytes) => { if (JSON.parse(bytes).kind === 'gate') throw new Error('fixture evidence rejected') } }, /fixture evidence rejected/],
  ['scan-approval', "scan(Buffer.from(prettyJson({ approval: line })), config, { liveIdentityEvidence: true })",
    '', 'g1', { scan: (bytes) => { if (!JSON.parse(bytes).kind) throw new Error('fixture approval rejected') } }, /fixture approval rejected/],
  ['action-result', "reply?.ok === true && reply.outcome === 'pass'", 'Boolean(reply)',
    'g1', { replies: { 'live-tls': { ok: false, outcome: 'fail' } } }, /session action failed/],
  ['park-code', '&& result.codeIssued === false &&', '&&', 'run', { codeIssued: true }, /flow was not parked/],
  ['park-before', "requireLive(now() - parked.started < flowMs, 'parked flow expired before callback')",
    '', 'run', { parkDuration: 300000 }, /expired before callback/],
  ['park-after', ' && result.elapsedMs < flowMs', '', 'run', { parkElapsed: 300000 }, /expired before evidence/],
  ['park-finite', ' && Number.isFinite(result.elapsedMs)', '',
    'run', { corruptReply: { resume: { elapsedMs: '100' } } }, /expired before evidence/],
  ['operator-status', "requireLive(status === 0, 'operator command failed for ' + item.next)",
    '', 'g1', { fail: 'P1_MANIFEST' }, /operator command failed/],
  ['apply-budget', 'evidence.convergenceMs > item.ms', 'false', 'g1', { applyElapsed: 180001 }, /apply budget exceeded/],
  ['apply-status', "proof?.outcome === 'PASS' && identityValid", 'identityValid', 'g1',
    { applyStatus: () => ({ outcome: 'FAIL' }) }, /invalid apply status/],
  ['pre-apply', "if (!noApply) await state(item.object, item.state, gate !== 'RE')",
    '', 'g1', { beforeRun: ({ changed }) => {
      // State changes during the G1 browser work, after both entry checks.
      changed.beforeBrowser = () => { changed['observed-state-producer'] = 'P1_MANIFEST' }
    } }, undefined, (proof) => proof.calls.length === 0 && /fingerprint mismatch/.test(proof.result?.message)],
  ['post-apply', "await state(item.object, next, gate !== 'RE')",
    '', 'g1', { drift: 'P1_MANIFEST' }, undefined, (proof) => /deployment fingerprint mismatch/.test(proof.result?.message) && proof.calls.length === 1],
  ['dry-flag', "...(!noApply ? ['--apply'] : [])", "...['--apply']", 'g1', { noApply: true }, undefined,
    (proof) => proof.calls.every((args) => !args.includes('--apply'))],
  ['restore-spacing', "requireLive(now() - first >= restoreSpacingMs, 'restore probes less than 5 seconds apart')",
    '', 'run', { sleep: (ms) => ms === 5000 ? 0 : ms }, /less than 5 seconds/],
  ['close-ttl', "requireLive(wallNow() - last >= flowMs, 'final flow TTL wait incomplete')",
    '', 'run', { sleep: (ms) => ms <= 300000 && ms > 5000 ? 0 : ms }, /TTL wait incomplete/],
  ['idle-wait', "requireLive(now() - expiry.started > idleMs, 'isolated session idle wait incomplete')",
    '', 'g2', { ...g2Entry, predecessor: 'G1', sleep: () => 0 }, /idle wait incomplete/],
  ['predecessor', "records.some((entry) => entry.gate === prior && entry.outcome === 'PASS')",
    'true', 'g2', g2Entry, /requires the same-window apply PASS/],
  ['window-start', "if (subcommand !== 'recovery-e') startedInWindow() // guard: live-window-start",
    '', 'g1', { prepare: (config) => { config.windowEndsAt = iso(0) } }, undefined, (proof) => /window has ended/.test(proof.result?.message) && proof.timeline.length === 0],
  ['window-before-invocation', 'await applyWindow(gate, item, false) // guard: live-window-before-invocation', '',
    'g1', { prepare: (config) => { config.windowEndsAt = iso(5) } }, undefined, (proof) => /window has ended/.test(proof.result?.message)
      && !proof.journal.some(({ kind }) => kind === 'attempt')],
  ['preflight-refusal', "saveGate({\n        gate, outcome: 'STOP', startedAt: new Date(wallNow()).toISOString(),\n        g1Started: !journalKnown || (!noApply && g1Started),\n        ...(!journalKnown && { g1StartedBasis: 'unknown-treated-as-true' }),\n        appliedThrough: order, checks: plannedChecks(gate), applies: [],\n      })",
    '', 'g1', { context: 'foreign' }, undefined, (proof) => proof.records['g1.json']?.outcome === 'STOP' && proof.calls.length === 0],
  ['gate-persist', "saveGate(record) // guard: live-gate-persist",
    '', 'g1', {}, undefined, (proof) => proof.records['g1.json']?.outcome === 'PASS'],
  ['window-after-go', "if (gate !== 'RE') startedInWindow() // guard: live-window-after-go",
    '', 'g1', { goElapsed: 1, prepare: (config) => { config.windowEndsAt = iso(1) } }, undefined,
    (proof) => /window has ended/.test(proof.result?.message) && proof.timeline.length === 1],
  ['go-before-browser', "const line = await ask(gate)",
    "if (gate !== 'G1' && !noApply) await executeGate(gate)\n        const line = await ask(gate)", 'g2', { ...g2Entry, predecessor: 'G1' }, undefined,
    (proof) => proof.timeline[0] === 'GO G2-control' && !proof.result],
  ['entry-after-go', 'await verifyEntry(gate) // guard: live-entry-after-go',
    '', 'g1', { onGo: (_config, changed) => { changed[service] = 'WITHDRAW' } }, undefined, (proof) => proof.timeline.length === 1 && /selector mismatch/.test(proof.result?.message)],
  ['verify-entry', 'await verifyEntry(gate) // guard: live-verify-entry',
    '', 'g1', { states: { [service]: 'WITHDRAW' } }, undefined, (proof) => proof.timeline.length === 0 && /selector mismatch/.test(proof.result?.message)],
  ['print-plan', "for (const [index, item] of plans[gate].entries()) announce(JSON.stringify([config.applyCommand, ...argv(gate, item, index)]))",
    '', 'g1', {}, undefined, (proof) => proof.notices.some((line) => line.startsWith('[') && line.includes('P1_MANIFEST'))],
  ['tool-recheck', 'checkOperator(config, key) // guard: live-tool-recheck', '',
    'g1', { onGo: (config) => writeFileSync(config.applyCommand, 'changed') }, /operator executable hash mismatch/],
  ['verify-exit', 'status === 0 // guard: live-verify-exit', 'true', 'g1', verification('exit'), /verification failed/],
  ['verify-present', 'status === 0 // guard: live-verify-exit\n        && isRecord(proof) // guard: live-verify-present',
    'proof === undefined || status === 0 && isRecord(proof)', 'g1', verification('missing'), /verification failed/],
  ['verify-status', "&& proof.outcome === 'PASS' && proof.checkSet === checkSet", '', 'g1', verification('wrong-set'), /verification failed/],
  ['verify-checks', "&& keys.every((key) => proof.checks[key] === 'PASS')", '', 'g1', verification('fail'), /verification failed/],
  ['verify-route', "if (!passed && (gate !== 'RE' || checkSet === 'pre-restore'))", 'if (false)', 'g1', verification('fail'), /verification failed/],
  ['post-verify', "const passed = await verify(gate, item, index, 'post-apply')", 'const passed = true', 'g1', verification('fail'), /verification failed/],
  ['pre-restore-verify', "if (!verified) await verify(gate, plans[gate][index], index, 'pre-restore')",
    '', 'run', { verify: (args) => args[4] === 'pre-restore' ? 'fail' : 'pass' }, /verification failed for WITHDRAW_RESTORE/],
  ['recovery-restore', "requireLive(record.serviceRecovery === 'PASS' && record.epochRejectionEvidence === 'PASS',\n      'Recovery E remains withdrawn')",
    '', 'recovery-e', { ...recoveryEntry, recoveryUnready: true }, /remains withdrawn/],
  ['recovery-service-verdict', "record.serviceRecovery === 'PASS' && ", '',
    'recovery-e', { ...recoveryEntry, verify: (args) => args[1] === 'G0' ? 'fail' : 'pass' }, /remains withdrawn/],
  ['recovery-park-verdict', "parkedVerdict === 'FAIL' || oldVerdict === 'FAIL'",
    'false', 'recovery-e', { ...recoveryEntry, corruptReply: { resume: { status: 200 } } }, undefined,
    (proof) => proof.records['re.json'].epochRejectionEvidence === 'FAIL'],
  ['journal-regular', "requireLive(lstatSync(path).isFile(), 'journal record is not a regular file')",
    '', 'g2', { ...g2Entry, prepare: (config, f) => {
      journalFixture(config, { gate: 'G1', outcome: 'PASS' })
      const path = join(config.evidenceDirectory, 'gate-apply-' + stopRecordId + '.json')
      const other = join(f.root, 'outside-record.json')
      writeFileSync(other, readFileSync(path)); rmSync(path); symlinkSync(other, path)
    } }, /not a regular file/],
  ['journal-schema', "isRecord(value) && value.version === 1 && value.kind === kind && value.mode === mode",
    'true', 'g2', { ...g2Entry, prepare: prepareGate({ version: 0, outcome: 'PASS' }) }, /journal record schema/],
  ['journal-binding', "Object.entries(binding(config)).every(([key, pin]) => value[key] === pin)",
    'true', 'g2', { ...g2Entry, prepare: prepareGate({ windowId: 'foreign', outcome: 'PASS' }) }, /journal record window/],
  ['journal-mode', ' && value.mode === mode', '',
    'g2', { ...g2Entry, prepare: prepareGate({ mode: 'dry', outcome: 'PASS' }) }, /journal record schema/],
  ['journal-target', 'value[key] === pin', "key === 'targetUid' || value[key] === pin",
    'g2', { ...g2Entry, prepare: prepareGate({ targetUid: 'foreign', outcome: 'PASS' }) }, /journal record window/],
  ['journal-package', 'value[key] === pin', "key === 'packageManifestSha256' || value[key] === pin",
    'g2', { ...g2Entry, prepare: prepareGate({ packageManifestSha256: 'a'.repeat(64), outcome: 'PASS' }) }, /journal record window/],
  ['journal-window-end', 'value[key] === pin', "key === 'windowEndsAt' || value[key] === pin",
    'g2', { ...g2Entry, prepare: prepareGate({ windowEndsAt: '2098-01-01T00:00:00Z', outcome: 'PASS' }) }, /journal record window/],
  ['journal-gate', "&& Array.isArray(value.applies) && Array.isArray(value.checks)",
    '', 'g2', { ...g2Entry, prepare: prepareGate({ checks: null, outcome: 'PASS' }) }, /gate record schema/],
  ['oidc-future', "(!Number.isFinite(requested) || requested <= started) && (!Number.isFinite(returned) || returned <= started)", 'true',
    'close', { prepare: (config) => journalFixture(config, { kind: 'oidc', extra: { at: iso(1) } }) }, /in the future/],
  ['oidc-pending', "transaction ? save('oidc', { at: new Date(wallNow()).toISOString() }) : undefined",
    'undefined', 'run', { browserFail: 'live-tls' }, undefined,
    (proof) => proof.journal.some(({ kind }) => kind === 'oidc') && proof.waits.includes(420000)],
  ['interrupt-readback', 'if (status === null || signal?.aborted) await reportInterrupted()', '',
    'g1', { interrupt: 'P1_MANIFEST' }, undefined,
    (proof) => proof.notices.some((line) => line.startsWith('Operator outcome unknown.'))
      && proof.notices.some((line) => line === 'observed-state-producer ' + JSON.stringify(sha256('G0')))],
  ['durable-attempt', "attemptId = save('attempt', attempt)", 'attemptId = randomUUID()', 'g1', { interrupt: 'P1_MANIFEST' }, undefined,
    (proof) => proof.journal.some(({ kind, artifact }) => kind === 'attempt' && artifact === 'P1_MANIFEST')],
]

export const liveRows = checks.map(([name, from, to, subcommand, options, message, compare]) => ({
  id: 'live-' + name, file: 'live.mjs', from, to,
  check: async (api) => assert.ok((compare ?? comparison(message))(await fakeLive(api.runLive, subcommand, options)), name),
}))

const row = (id, file, from, to, check) => ({ id, file, from, to, check })
liveRows.push(
  row('live-capture-stderr', 'live.mjs', "requireLive(!result.stderr, 'read-only command returned a diagnostic')", '',
    async (api) => assert.rejects(api.capture(process.execPath, ['-e', 'console.error("fake diagnostic")']), /returned a diagnostic/)),
  row('live-public-proof', 'live.mjs', "return { ...record(reply), records: Array.isArray(reply.records) ? reply.records.map(record) : [] }",
    "return reply", (api) => assert.deepEqual(api.publicProof({ status: 200, password: 'fixture-only', records: [{ cookieSent: true, callback: 'fixture-only' }] }),
      { status: 200, records: [{ cookieSent: true }] })),
  row('live-cli-flags', 'live.mjs', 'configPath && flags.every((flag) => validFlag.includes(flag))', 'configPath',
    (_api, module) => assert.match(spawnSync(process.execPath, [module, 'recovery-e', '/absent', '--foreign'], { encoding: 'utf8' }).stderr, /usage: live.mjs/)),
)

function invalidConfig(edit, message) {
  return (api, module) => {
    const f = fixture()
    let cleanup
    try {
      cleanup = edit(f, module)
      f.writeConfig()
      assert.throws(() => api.loadLiveConfig(f.configFile, pins), message)
    } finally {
      cleanup?.()
      f.close()
    }
  }
}

const configRows = [
  ['exact', 'isRecord(value) && Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key))',
    'isRecord(value)', ({ config }) => { config.extra = true }, /live-config keys/],
  ['absolute', 'value === resolve(value) && ',
    '', ({ config }) => { config.ingressCaFile = dirname(config.ingressCaFile) + '/./ca.pem' }, /canonical path required/],
  ['symlink-ancestors', "refuseSymlinkAncestors(value, 'live-config')",
    '', ({ config, root }) => {
      const link = join(root, 'linked-directory')
      symlinkSync(root, link)
      config.ingressCaFile = join(link, 'ca.pem')
    }, /symlink output/],
  ['regular', "requireConfig(directory ? stat?.isDirectory() : stat?.isFile(), directory ? 'directory absent or symlink' : 'file absent or symlink')",
    '', ({ config, root }) => { config.ingressCaFile = join(root, 'absent') }, /file absent or symlink/],
  ['https', 'httpsServer(config.expectedServer) && isIP(config.ingressAddress) !== 0',
    'true', ({ config }) => { config.expectedServer = 'http://fixture.invalid' }, /HTTPS server/],
  ['ids', 'id(config.clusterId) && id(config.evidenceId)',
    'true', ({ config }) => { config.evidenceId = '../outside' }, /view IDs/],
  ['private', '(local(config.evidenceDirectory, true).mode & 0o077) === 0',
    'true', ({ config }) => { chmodSync(config.evidenceDirectory, 0o755) }, /directory must be private/],
  ['identity-count', 'Array.isArray(identities) && identities.length === 2',
    'true', ({ config }) => { writeFileSync(config.oidc.testIdentitiesFile, '[]') }, /exactly two identities/],
  ['identity-credentials', 'isText(identity.username) && isText(identity.password)',
    'true', ({ config }) => {
      const identities = JSON.parse(readFileSync(config.oidc.testIdentitiesFile))
      identities[0].password = null
      writeFileSync(config.oidc.testIdentitiesFile, JSON.stringify(identities))
    }, /identity credentials/],
  ['identity-kinds', "requireConfig(new Set(identities.map(({ kind }) => kind)).size === 2 && identities.every(({ kind }) => ['mapped', 'unmapped'].includes(kind))\n    && identities[0].username !== identities[1].username, 'one mapped and one unmapped identity')",
    '', ({ config }) => {
      const identities = JSON.parse(readFileSync(config.oidc.testIdentitiesFile))
      identities[0].kind = 'mapped'
      writeFileSync(config.oidc.testIdentitiesFile, JSON.stringify(identities))
    }, /one mapped and one unmapped/],
  ['manifest', 'digest.test(config.packageManifestSha256) && sha256(bytes) === config.packageManifestSha256',
    'true', ({ config }) => { config.packageManifestSha256 = 'b'.repeat(64) }, /package manifest pin/],
  ['manifest-entry', "entry && !entry[2].split('/').some((part) => part === '.' || part === '..') && !files.has(entry[2])",
    'entry', ({ config }) => {
      const path = join(config.packageDirectory, 'MANIFEST.sha256')
      const manifest = readFileSync(path, 'utf8')
      const updated = manifest + manifest.split('\n')[0] + '\n'
      writeFileSync(path, updated)
      config.packageManifestSha256 = sha256(updated)
    }, /manifest entry/],
  ['artifact-hash', 'sha256(readFileSync(file)) === entry[1]', 'true', ({ config }) => {
    writeFileSync(join(config.packageDirectory, 'packages/g0-post-h/P1_MANIFEST.json'), 'changed')
  }, /package file hash/],
  ['approved-input', 'files.has(name)', 'true', ({ config }) => {
    const path = join(config.packageDirectory, 'MANIFEST.sha256')
    const updated = readFileSync(path, 'utf8').split('\n').filter((line) => !line.endsWith('/admission-matrix/index.json')).join('\n')
    writeFileSync(path, updated)
    config.packageManifestSha256 = sha256(updated)
  }, /required approved input/],
  ['operator-owner', 'stat.uid === process.getuid()', 'true', () => {
    const original = process.getuid
    process.getuid = () => original() + 1
    return () => { process.getuid = original }
  }, /executable owner/],
  ['operator-mode', '(stat.mode & 0o022) === 0', 'true', ({ config }) => { chmodSync(config.verifyCommand, 0o722) }, /group\/world writable/],
  ['operator-worktree', "relative(worktree, file).startsWith('../')", 'true', ({ config }, module) => {
    const dir = mkdtempSync(join(dirname(module), '.operator-test-'))
    const file = join(dir, 'operator')
    writeFileSync(file, readFileSync(config.applyCommand), { mode: 0o700 })
    config.applyCommand = file
    return () => rmSync(dir, { recursive: true, force: true })
  }, /outside the worktree/],
  ['operator-execute', '(stat.mode & 0o100) !== 0', 'true', ({ config }) => { chmodSync(config.applyCommand, 0o610) }, /file is not executable/],
  ['operator-hash', 'sha256(readFileSync(file)) === expected', 'true', ({ config }) => { config.verifyCommandSha256 = '0'.repeat(64) }, /executable hash mismatch/],
  ['target', 'sha256(config.kubeSystemUid) === target.uidSha256', 'true',
    ({ config }) => { config.kubeSystemUid = fixtureProfiles.get('ok170-rehearsal').kubeSystemUid }, /target pins/],
  ['window', 'id(config.windowId) && Number.isFinite(timestamp(config.windowEndsAt))', 'true',
    ({ config }) => { config.windowEndsAt = 'tomorrow' }, /window ID and UTC end/],
]
for (const [id, from, to, edit, message] of configRows) {
  liveRows.push(row('live-config-' + id, 'live-config.mjs', from.replaceAll('\\n', '\n'), to, invalidConfig(edit, message)))
}

async function groupCase(api, stubborn, mode = 'abort') {
  const dir = mkdtempSync(join(tmpdir(), 'operator-group-'))
  const ready = join(dir, 'ready'), mark = join(dir, 'mark')
  const child = join(dir, 'child.mjs'), parent = join(dir, 'parent.mjs')
  writeFileSync(child, `import { writeFileSync } from 'node:fs'
const [ready, mark] = process.argv.slice(2)
process.on('SIGTERM', () => {
  if (!${stubborn}) { writeFileSync(mark, 'TERM'); process.exit(0) }
})
writeFileSync(ready, String(process.pid))
process.send?.('ready')
setTimeout(() => { writeFileSync(mark, 'late'); process.exit(0) }, 700)
`)
  writeFileSync(parent, `import { spawn } from 'node:child_process'
process.on('SIGTERM', () => {})
const child = spawn(process.execPath, process.argv.slice(2), { stdio: ${mode === 'leader' ? "['inherit', 'inherit', 'inherit', 'ipc']" : "'inherit'"} })
child.once('${mode === 'leader' ? 'message' : 'close'}', () => { process.exit(0) })
`)
  const controller = new AbortController()
  const running = api.runOperator(process.execPath, [parent, child, ready, mark], { signal: controller.signal, timeout: mode === 'watchdog' ? 250 : 3000, grace: 100 })
  try {
    let started = false
    for (let attempt = 0; attempt < 50 && !started; attempt++) {
      try { readFileSync(ready); started = true } catch { await delay(10) }
    }
    assert.ok(started, 'fake child started')
    if (mode === 'abort') controller.abort()
    assert.equal(await running, null)
    const marker = readdirSync(dir).includes('mark') ? readFileSync(mark, 'utf8') : undefined
    assert.equal(marker, stubborn ? undefined : 'TERM')
  } finally {
    controller.abort()
    await running
    if (readdirSync(dir).includes('ready')) {
      const pid = Number(readFileSync(ready, 'utf8'))
      if (Number.isSafeInteger(pid) && pid > 1) {
        try { process.kill(pid, 'SIGKILL') } catch (error) { if (error.code !== 'ESRCH') throw error }
      }
    }
    rmSync(dir, { recursive: true, force: true })
  }
}

liveRows.push(
  row('live-tool-group-term', 'live.mjs', "group('SIGTERM') // guard: live-tool-group-term", '', (api) => groupCase(api, false)),
  row('live-tool-watchdog', 'live.mjs', 'setTimeout(interrupt, timeout)', 'setTimeout(interrupt, timeout + 1000)',
    (api) => groupCase(api, false, 'watchdog')),
  row('live-tool-leader-exited', 'live.mjs', ' && !group(0)) return status', ') return status',
    (api) => groupCase(api, false, 'leader')),
  row('live-tool-group-kill', 'live.mjs', "if (group(0)) group('SIGKILL')", '', (api) => groupCase(api, true)),
)

const sessionPath = '/api/console/v0/auth/session'
const routePrefix = '/api/console/v0'
const testOrigin = 'https://console.ok-shared.internal'
const handle = '00000000-0000-4000-8000-000000000010'
const sessionCookie = '__Host-ok_console_session=fixture'
const response = (status, content = {}, headers = {}) => ({ status, body: Buffer.from(JSON.stringify(content)), headers })
const errorResponse = (status, code) => response(status, { error: { code } })
const demoAuth = { subject: { id: 'fixture', method: 'OIDC' }, scope: { tenantIds: ['fixture'] }, session: { issuedAt: iso(0) }, permissions: ['clusters.read'] }

function actionRunner(options = {}) {
  const state = {
    cookie: sessionCookie, csrf: 'fixture-csrf', lastUsed: 0, sessionCreatedAt: 0,
    revoked: options.revoked ?? false, browserRetained: options.browserRetained ?? true,
  }
  const views = {
    [routePrefix + '/overview']: ['PlatformOverview', { clusters: {}, workloadClaims: {} }],
    [routePrefix + '/clusters']: ['ClusterList', { items: [{ id: 'fixture' }] }],
    [routePrefix + '/clusters/fixture']: ['ClusterDetail', { id: 'fixture', lifecycle: [] }],
    [routePrefix + '/evidence/fixture']: ['EvidenceReference', { id: 'fixture', clusterId: 'fixture', redacted: true, observedAt: iso(0) }],
  }
  const transport = async (url, request = {}) => {
    if (options.transport) {
      const overridden = options.transport(url, request)
      if (overridden) return overridden
    }
    if (url.pathname === sessionPath) {
      if (request.method === 'DELETE') return response(204)
      if (state.revoked || options.expired) return errorResponse(401, 'UNAUTHENTICATED')
      const data = structuredClone(demoAuth)
      options.editSession?.(data)
      return response(200, { data })
    }
    if (url.pathname === '/health/live' || url.pathname === '/health/ready') return response(204)
    if (url.pathname === '/api/console/v0/auth/oidc/start') {
      return response(302, {}, { location: 'https://keycloak.ok-shared.internal/form?redirect_uri=' + encodeURIComponent(testOrigin + routePrefix + '/auth/oidc/callback') })
    }
    if (url.pathname === '/api/console/v0/auth/oidc/callback') return errorResponse(401, 'OIDC_TRANSACTION_INVALID')
    if ((state.revoked && !options.allowRevoked) || options.expired) return errorResponse(403, 'FORBIDDEN')
    if (views[url.pathname]) {
      const [kind, data] = views[url.pathname]
      const payload = { apiVersion: 'console.openkubes.io/v0alpha1', kind, data, meta: { observedAt: iso(0), sourceRevision: 'fixture' } }
      options.editView?.(payload)
      return response(200, payload)
    }
    return response(200)
  }
  let intercept
  const visit = (path, method = 'GET') => intercept({
    request: () => ({ url: () => testOrigin + path, method: () => method, allHeaders: async () => ({ cookie: state.cookie }) }),
    abort: async () => {}, fulfill: async () => {},
  })
  const load = async () => {
    for (const path of [sessionPath, routePrefix + '/overview', routePrefix + '/clusters']) await visit(path)
  }
  state.context = { unroute: async () => {}, route: async (_match, callback) => { intercept = callback }, close: async () => {} }
  state.page = { goto: load, reload: load, locator: () => ({
    waitFor: async () => {},
    click: async () => { if (options.afterNavigation) await visit(...options.afterNavigation) },
    getByRole: () => ({ waitFor: async () => {} }),
  }) }
  return {
    config: { live: options.live !== false }, handles: new Map([[handle, state]]), transport,
    identity: async (index) => ({ kind: options.duplicateIdentity || index === 0 ? 'mapped' : 'unmapped' }),
    flow: async () => ({ ok: true, outcome: 'pass' }), now: () => typeof options.now === 'function' ? options.now() : options.now ?? 900001,
  }
}

const liveActionRefused = (action, params, options, reason = /RUNNER_INVALID/) =>
  (api) => assert.rejects(api.executeLiveAction(actionRunner(options), { action, ...params }), reason)
const viewParams = { handle, clusterId: 'fixture', evidenceId: 'fixture' }
const actionRows = [
  ['config', 'runner.config.live === true && (message.config === undefined || isDeepStrictEqual(message.config, runner.config))',
    'true', liveActionRefused('live-health', { config: { live: true, origin: 'https://foreign.invalid' } })],
  ['fields', "Object.keys(message).every((key) => key === 'action' || key === 'config' || Object.hasOwn(schema, key))",
    'true', liveActionRefused('live-health', { unexpected: true })],
  ['types', 'for (const [key, type] of Object.entries(schema)) requireProof(validators[type](message[key]))',
    '', liveActionRefused('live-isolated', { scenario: null })],
  ['channel-503', "if (response.status === 503) throw new Error('LIVE_UNAVAILABLE')",
    '', liveActionRefused('live-health', {}, { transport: () => response(503) }, /LIVE_UNAVAILABLE/)],
  ['channel-status', 'response.status === status && (!error || json(response).error?.code === error)',
    'true', liveActionRefused('live-health', {}, { transport: () => response(200) })],
  ['logout-state', 'requireProof(state.cookie && state.csrf && !state.revoked)',
    '', liveActionRefused('live-logout', { handle, negatives: false }, { revoked: true })],
  ['logout-protected', "// guard: live-action-logout-protected\n  await request(OVERVIEW, 403, { error: 'FORBIDDEN' })",
    '', liveActionRefused('live-logout', { handle, negatives: false }, {
      transport: (url) => url.pathname === routePrefix + '/overview' ? response(200) : undefined,
    })],
  ['logout-session', "// guard: live-action-logout-session\n  await request(SESSION, 401, { error: 'UNAUTHENTICATED' })",
    '', liveActionRefused('live-logout', { handle, negatives: false }, {
      transport: (url, input) => url.pathname === sessionPath && input.method !== 'DELETE' ? response(200) : undefined,
    })],
  ['browser-retained', 'requireProof(state.browserRetained === true)',
    '', liveActionRefused('live-browser', { handle }, { browserRetained: false })],
  ['browser-method', "if (authStart || req.method() !== 'GET')",
    'if (authStart)', async (api) => {
      let forwarded = 0
      const nonGetPath = routePrefix + '/fixture-non-get'
      const runner = actionRunner({
        afterNavigation: [nonGetPath, 'POST'],
        transport: (url) => { if (url.pathname === nonGetPath) forwarded++ },
      })
      await api.executeLiveAction(runner, { action: 'live-browser', handle })
      assert.equal(forwarded, 0)
    }],
  ['browser-auth-start', '!authStart && !sessionCookieMissing',
    '!sessionCookieMissing', liveActionRefused('live-browser', { handle }, { afterNavigation: [routePrefix + '/auth/oidc/start'] })],
  ['browser-subject', "previous?.subject?.id && previous.scope && previous.subject.method === 'OIDC'",
    'previous?.subject?.id && previous.scope', liveActionRefused('live-browser', { handle }, { editSession: (data) => { data.subject.method = 'Bootstrap' } })],
  ['views-envelope', "response.kind === kind && response.apiVersion === 'console.openkubes.io/v0alpha1' && response.data",
    'response.data', liveActionRefused('live-views', viewParams, { editView: (data) => { data.kind = 'RawObject' } })],
  ['views-private', ' && !forbiddenProjection.test(JSON.stringify(response.data))',
    '', liveActionRefused('live-views', viewParams, { editView: (data) => { data.data.metadata = {} } })],
  ['views-observation', '&& Number.isFinite(Date.parse(response.meta?.observedAt))',
    '', liveActionRefused('live-views', viewParams, { editView: (data) => { data.meta.observedAt = null } })],
  ['views-source', "&& typeof response.meta?.sourceRevision === 'string' && response.meta.sourceRevision.length > 0",
    '', liveActionRefused('live-views', viewParams, { editView: (data) => { data.meta.sourceRevision = '' } })],
  ['views-permissions', 'Array.isArray(auth.data?.permissions) && auth.data.permissions.length > 0',
    'Array.isArray(auth.data?.permissions)', liveActionRefused('live-views', viewParams, { editSession: (data) => { data.permissions = [] } })],
  ['views-read-only', "&& auth.data.permissions.every((permission) => typeof permission === 'string' && permission.endsWith('.read'))",
    '', liveActionRefused('live-views', viewParams, { editSession: (data) => { data.permissions.push('clusters.write') } })],
  ['available-handle', 'if (handle !== undefined) requireProof(state?.cookie)',
    '', liveActionRefused('live-health', {}, { transport: () => response(204) })],
  ['tls-authority', "auth.origin === 'https://keycloak.ok-shared.internal' && !auth.username && !auth.password",
    'true', liveActionRefused('live-tls', {}, { transport: (url) => url.pathname.endsWith('/start') ? response(302, {}, {
      location: 'https://foreign.invalid/form?redirect_uri=' + encodeURIComponent(testOrigin + routePrefix + '/auth/oidc/callback'),
    }) : undefined })],
  ['tls-unavailable', "if (loginPage.status === 503) throw new Error('LIVE_UNAVAILABLE')",
    '', liveActionRefused('live-tls', {}, { transport: (url) => url.pathname === '/form' ? response(503) : undefined }, /LIVE_UNAVAILABLE/)],
  ['tls-page', 'requireProof(loginPage.status === 200)',
    '', liveActionRefused('live-tls', {}, { transport: (url) => url.pathname === '/form' ? response(401) : undefined })],
  ['expired', 'requireProof(!state.revoked && elapsedMs > IDLE_MS)',
    '', liveActionRefused('live-expired', { handle }, { expired: true, now: 900000 })],
  ['revoked', 'requireProof(!state.revoked)',
    '', async (api) => {
      const runner = actionRunner({ revoked: true })
      await assert.rejects(api.executeLiveAction(runner, { action: 'live-views', ...viewParams }), /RUNNER_INVALID/)
    }],
  ['identity-match', 'identities.filter((identity) => identity.kind === kind).length === 1',
    'true', liveActionRefused('live-isolated', { scenario: 'state-mismatch' }, { duplicateIdentity: true })],
]
// A syntactically valid handle with no retained cookie fails before the first read.
actionRows.find(([id]) => id === 'available-handle')[3] = async (api) => {
  const runner = actionRunner()
  runner.handles.get(handle).cookie = undefined
  await assert.rejects(api.executeLiveAction(runner, { action: 'live-views', ...viewParams }), /RUNNER_INVALID/)
}
actionRows.find(([id]) => id === 'revoked')[3] = liveActionRefused('live-views', viewParams, {
  revoked: true, allowRevoked: true,
  transport: (url) => url.pathname === sessionPath ? response(200, { data: demoAuth }) : undefined,
})
for (const [id, from, to, check] of actionRows) {
  liveRows.push(row('live-action-' + id, 'session-runner/live-actions.mjs', from, to, check))
}

function isolated(api, scenario, options) {
  const statuses = { unmapped: [403, 'OIDC_SUBJECT_UNMAPPED'], 'state-mismatch': [401, 'OIDC_CALLBACK_REJECTED'], 'transaction-replay': [401, 'OIDC_TRANSACTION_INVALID'] }
  const [status, code] = statuses[scenario]
  let replay = false, logout = false
  const denial = {
    ...errorResponse(options.status ?? status, code),
    code: true, stateMatches: scenario !== 'state-mismatch', transactionValue: 'transaction', ...options.denial,
  }
  const positive = {
    ...response(303, {}, { location: '/', 'set-cookie': [sessionCookie] }), code: true, stateMatches: true, transactionValue: 'transaction',
    ...options.positive,
  }
  const state = {
    started: 0, transactionValue: 'transaction', callbackRequests: 0, callbackUrl: testOrigin + '/callback',
    page: { locator: () => ({ fill: async () => {}, click: async () => {
      state.callback = scenario === 'transaction-replay' ? positive : denial
      state.callbackRequests = 1
    } }), waitForURL: async () => {} },
    context: {
      cookies: async () => {
        if (options.browserCookie) return [{ name: '__Host-ok_console_session', value: 'fixture' }]
        return !replay && !options.noCsrf ? [{ name: '__Host-ok_console_csrf', value: 'fixture-csrf' }] : []
      },
      clearCookies: async () => {},
      newPage: async () => ({ goto: async () => { replay = true; state.callback = denial; state.callbackRequests = options.replayCount ?? 2 } }),
      close: async () => {},
    },
  }
  const runner = Object.create(api.SessionRunner.prototype)
  runner.identity = async () => ({ username: 'fixture', password: 'fixture-only' })
  runner.now = () => 1
  runner.transport = async (_url, req = {}) => {
    if (req.method === 'DELETE') { logout = true; return response(options.logoutStatus ?? 204) }
    if (logout && req.headers?.cookie) return errorResponse(options.revocationStatus ?? 401, 'UNAUTHENTICATED')
    return errorResponse(options.sessionStatus ?? 401, 'UNAUTHENTICATED')
  }
  return runner.isolatedFlow(state, 0, scenario)
}

const rejectedFlow = (scenario, options, reason = /RUNNER_INVALID/) => (api) => assert.rejects(isolated(api, scenario, options), reason)
const isolatedRows = [
  ['callback-unavailable', "if (callback.status === 503) throw new Error('LIVE_UNAVAILABLE')\n      // guard: live-isolated-callback-proof",
    '// guard: live-isolated-callback-proof', rejectedFlow('transaction-replay', { positive: { status: 503 } }, /LIVE_UNAVAILABLE/)],
  ['callback-proof', 'state.callbackRequests === 1 && callback.code && !callback.error && callback.transactionValue === state.transactionValue',
    'true', rejectedFlow('unmapped', { denial: { transactionValue: 'foreign' } })],
  ['callback-state', "requireValue(callback.stateMatches === (scenario !== 'state-mismatch'))",
    '', rejectedFlow('state-mismatch', { denial: { stateMatches: true } })],
  ['positive-status', "// guard: live-isolated-positive-status\n        requireValue(callback.status === 303 && callback.headers.location === '/')",
    '', rejectedFlow('transaction-replay', { positive: { status: 401 } })],
  ['positive-cookie', '// guard: live-isolated-positive-cookie\n        requireValue(minted)',
    '', rejectedFlow('transaction-replay', { positive: { headers: { location: '/' } } })],
  ['positive-csrf', 'requireValue(csrf)\n        await state.context.clearCookies',
    'await state.context.clearCookies', rejectedFlow('transaction-replay', { noCsrf: true })],
  ['replay-proof', 'state.callbackRequests === 2 && callback.code && callback.stateMatches',
    'callback.code && callback.stateMatches', rejectedFlow('transaction-replay', { replayCount: 1 })],
  ['logout-status', 'requireValue(closed.status === 204)', '', rejectedFlow('transaction-replay', { logoutStatus: 500 })],
  ['logout-unavailable', "if (revoked.status === 503) throw new Error('LIVE_UNAVAILABLE')",
    '', rejectedFlow('transaction-replay', { revocationStatus: 503 }, /LIVE_UNAVAILABLE/)],
  ['revocation', "requireValue(revoked.status === 401 && errorCode(revoked.body) === 'UNAUTHENTICATED')",
    '', rejectedFlow('transaction-replay', { revocationStatus: 200 })],
  ['replay-unavailable', "if (callback.status === 503) throw new Error('LIVE_UNAVAILABLE')\n      const [status, code]",
    'const [status, code]', rejectedFlow('transaction-replay', { status: 503 }, /LIVE_UNAVAILABLE/)],
  ['denial-status', 'callback.status === status && errorCode(callback.body) === code && !mintedSession(callback)',
    '!mintedSession(callback)', rejectedFlow('transaction-replay', { status: 303 })],
  ['no-minted-cookie', ' && !mintedSession(callback))', ')',
    rejectedFlow('unmapped', { denial: { headers: { 'set-cookie': [sessionCookie] } } })],
  ['no-browser-cookie', "requireValue(!(await state.context.cookies(ORIGIN)).some((cookie) => cookie.name === SESSION && cookie.value))\n      const denial = await this.transport(new URL(SESSION_PATH, ORIGIN))",
    'const denial = await this.transport(new URL(SESSION_PATH, ORIGIN))', rejectedFlow('unmapped', { browserCookie: true })],
  ['session-unavailable', "if (denial.status === 503) throw new Error('LIVE_UNAVAILABLE')",
    '', rejectedFlow('unmapped', { sessionStatus: 503 }, /LIVE_UNAVAILABLE/)],
  ['session-denied', "requireValue(denial.status === 401 && errorCode(denial.body) === 'UNAUTHENTICATED')",
    '', rejectedFlow('unmapped', { sessionStatus: 200 })],
]
for (const [id, from, to, check] of isolatedRows) {
  liveRows.push(row('live-isolated-' + id, 'session-runner/runner.mjs', from.replaceAll('\\n', '\n'), to, check))
}

async function routedFlow(api, negative) {
  let intercept
  const requests = []
  const callback = testOrigin + routePrefix + '/auth/oidc/callback?code=fixture&state=fixture-state'
  const visit = async (url) => {
    await intercept({
      request: () => ({
        url: () => url, method: () => 'GET', allHeaders: async () => ({}), postDataBuffer: () => undefined,
      }),
      abort: async () => {},
      fulfill: async () => {},
    })
  }
  const page = {
    goto: visit, locator: () => ({ waitFor: async () => {} }),
    url: () => 'https://keycloak.ok-shared.internal/form',
  }
  const context = { route: async (_pattern, handler) => { intercept = handler }, newPage: async () => page }
  const state = await api.openFlow({ newContext: async () => context }, async (url, request) => {
    requests.push([url.href, request.headers.cookie])
    return url.pathname.endsWith('/start')
      ? response(302, {}, { location: 'https://keycloak.ok-shared.internal/form?state=fixture-state' })
      : response(401)
  }, testOrigin, negative)
  state.transactionValue = 'fixture-transaction'
  return { state, requests, visit, callback }
}
const flowRows = [
  ['after-callback', "if (state.callback && !state.replaying) { await route.abort('blockedbyclient'); return }",
    '', async (api) => {
      const flow = await routedFlow(api)
      await flow.visit(flow.callback)
      await flow.visit(testOrigin + '/')
      assert.equal(flow.requests.length, 2)
    }],
  ['replay-destination', 'if (state.replaying && (!isCallback || url.href !== state.callbackUrl))',
    'if (false)', async (api) => {
      const flow = await routedFlow(api, 'transaction-replay')
      await flow.visit(flow.callback)
      flow.state.replaying = true
      await flow.visit(flow.callback + 'x')
      assert.equal(flow.requests.length, 2)
    }],
  ['mismatch', "if (isCallback && negative === 'state-mismatch') url.searchParams.set('state', 'ok170-intentionally-wrong')",
    '', async (api) => {
      const flow = await routedFlow(api, 'state-mismatch')
      await flow.visit(flow.callback)
      assert.equal(flow.state.callback.stateMatches, false)
    }],
  ['replay-capture', 'state.callbackUrl = url.href', '', async (api) => {
    const flow = await routedFlow(api, 'transaction-replay')
    await flow.visit(flow.callback)
    assert.equal(flow.state.callbackUrl, flow.callback)
  }],
  ['replay-cookie', 'if (state.replaying) headers.cookie = `${TRANSACTION}=${state.transactionValue}`', '', async (api) => {
    const flow = await routedFlow(api, 'transaction-replay')
    await flow.visit(flow.callback)
    flow.state.replaying = true
    await flow.visit(flow.callback)
    assert.equal(flow.requests.at(-1)[1], '__Host-ok_console_oidc=fixture-transaction')
  }],
]
for (const [id, from, to, check] of flowRows) {
  liveRows.push(row('live-flow-' + id, 'session-runner/flows.mjs', from, to, check))
}


function fakeProcess(api, options) {
  return api.runOperator(process.execPath, ['-e', ''], {
    timeout: 500, grace: 0, drain: 5,
    signalGroup: () => {},
    listProcesses: () => ['42'],
    readProcess: () => '42 (fixture) Z 1 42',
    ...options,
  })
}
function stuckProcesses() {
  let pgid, reads = 0
  return {
    signalGroup: (group) => { pgid = -group },
    readProcess: () => '42 (fixture) ' + (++reads < 4 ? 'D' : 'Z') + ' 1 ' + pgid,
  }
}
liveRows.push(
  liveRow('tool-signal-error', "if (error.code === 'ESRCH') return false; throw error", 'return false',
    (api) => assert.rejects(fakeProcess(api, { signalGroup: () => { throw new Error('fixture signal error') } }), /fixture signal error/)),
  liveRow('tool-proc-error', "if (error.code === 'ENOENT' || error.code === 'ESRCH') return false; throw error", 'return false',
    (api) => assert.rejects(fakeProcess(api, { readProcess: () => { throw new Error('fixture proc error') } }), /fixture proc error/)),
  liveRow('tool-drain', 'stuck.length && performance.now() < drainEnd', 'stuck.length',
    (api) => assert.rejects(fakeProcess(api, stuckProcesses()), /stuck PIDs: 42/)),
  liveRow('tool-stuck', "requireLive(!stuck.length, 'operator process group did not exit; stuck PIDs: ' + stuck.join(', '))", '',
    (api) => assert.rejects(fakeProcess(api, stuckProcesses()), /stuck PIDs: 42/)),
)

async function assertMarkedChecks(originals) {
  const ts = (await import('typescript')).default
  const marker = /\/\/ guard: [\w-]+/
  for (const [name, code] of originals) {
    const file = ts.createSourceFile(name, code, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS)
    const scoped = (line) => name.endsWith('/runner.mjs') ? line >= code.indexOf('  async isolatedFlow(') && line < code.indexOf('  async probe(')
      : name.endsWith('/flows.mjs') ? line >= code.indexOf('      // guard: live-flow-after-callback')
        && line < code.indexOf('      const result = await transport', code.indexOf('      // guard: live-flow-replay-cookie'))
      : true
    const walk = (node) => {
      const pos = node.getStart(file)
      const call = ts.isCallExpression(node) ? node.expression.getText(file) : undefined
      const guardedCall = /^(?:requireLive|stopLive|requireConfig|requireProof)$/.test(call ?? '')
      const awaitedCheck = node.parent && ts.isAwaitExpression(node.parent)
        && (/^(?:state|pair|verify|health|login|noReadyBackends)$/.test(call ?? '')
          || (call === 'probe' && ["'rejected'", "'withdrawn'"].includes(node.arguments[2]?.getText(file))))
      const isThrow = ts.isThrowStatement(node)
      const guardHelper = node.getText(file) === 'stopLive(reason)' || node.getText(file) === "throw new Error('RUNNER_INVALID')"
      if (scoped(pos) && (guardedCall || awaitedCheck || isThrow) && !guardHelper) {
        const { line } = file.getLineAndCharacterOfPosition(pos)
        let start = code.lastIndexOf('\n', pos) + 1
        const end = code.indexOf('\n', node.getEnd())
        while (start > 0) {
          const previous = code.lastIndexOf('\n', start - 2) + 1
          if (!/^\s*\/\//.test(code.slice(previous, start))) break
          start = previous
        }
        assert.match(code.slice(start, end === -1 ? undefined : end), marker, name + ':' + (line + 1) + ' unmarked check')
      }
      ts.forEachChild(node, walk)
    }
    walk(file)
  }
}


function liveRow(id, from, to, check) { return row('live-' + id, 'live.mjs', from, to, check) }
const fakeCheck = (command, options, matcher) => async (api) => {
  const proof = await fakeLive(api.runLive, command, options)
  if (matcher instanceof RegExp) assert.match(proof.result?.message ?? '', matcher)
  else matcher(proof)
}
const invalidApply = (data, options = {}) => fakeCheck('g1', {
  applyStatus: (_artifact, time, status) => data(time, status), ...options,
}, /invalid apply status/)
const invalidGate = (extra) => fakeCheck('g2', { ...g2Entry, prepare: prepareGate(extra) }, /gate record schema/)
const readyBackends = [{ endpoints: [{ conditions: { ready: true } }] }]
const backendTimeout = /withdrawal did not converge/
const hasTransition = (first, expected, last) => (proof) => {
  assert.equal(proof.result, undefined)
  const start = first ? proof.activity.indexOf(first) + 1 : 0
  const end = proof.activity.indexOf(last, start)
  assert.ok(end >= start)
  assert.ok(proof.activity.slice(start, end).includes(expected), expected)
}
const assertWithdrawalState = (proof) => assert.match(proof.result?.message ?? '', /producer Service selector mismatch/)
const hasProbe = (first, expected, last) => hasTransition(first, 'probe:' + expected, last)

liveRows.push(
  liveRow('journal-gate-outcome', "&& ['STOP', mode === 'apply' ? 'PASS' : 'DRY'].includes(value.outcome)", '',
    invalidGate({ outcome: 'foreign' })),
  liveRow('journal-gate-start', '&& Number.isFinite(timestamp(value.startedAt))', '',
    invalidGate({ outcome: 'PASS', startedAt: 'foreign' })),
  liveRow('journal-gate-approval', "&& (value.approval === undefined ? value.outcome === 'STOP' : validApproval(value.gate, value.approval))",
    '', invalidGate({ outcome: 'PASS', approval: undefined })),
  liveRow('recovery-stop-approval', '&& validApproval(entry.gate, entry.approval)\n    && entry.executionStarted === true)', '\n    && entry.executionStarted === true)', fakeCheck('recovery-e', {
      prepare: (config) => {
        journalFixture(config, { extra: { approval: undefined, executionStarted: true } })
        journalFixture(config, { kind: 'result' })
      },
    }, /requires a recorded STOP/)),
  liveRow('recovery-execution', '&& entry.executionStarted === true) // guard: live-recovery-execution', ')',
    fakeCheck('recovery-e', { prepare: (config) => {
      journalFixture(config, { extra: { executionStarted: false } })
      journalFixture(config, { kind: 'result' })
    } }, /requires a recorded STOP/)),
  liveRow('recovery-skip-console', "if (c !== 'EMERGENCY_C_MANIFEST' && c !== 'EMERGENCY_C_RETRY') consoleStep('EMERGENCY_C_MANIFEST')",
    "consoleStep('EMERGENCY_C_MANIFEST')", roundTwo['interrupted-console-reentry']),
  liveRow('subcommand-recovery', "['emergency', 'retry', 'bootstrap'].includes(recovery)", 'true',
    fakeCheck('g1', { recovery: 'foreign' }, /unknown command/)),
  liveRow('login-handle', "typeof session.handle === 'string' // guard: live-login-handle", 'true',
    fakeCheck('g1', { corruptReply: { 'fresh-login': { handle: null } } }, /fresh login proof/)),
  liveRow('login-status', '&& session.status === 200, // guard: live-login-status', ',',
    fakeCheck('g1', { corruptReply: { 'fresh-login': { status: 401 } } }, /fresh login proof/)),
  liveRow('park-parked', 'result.parked === true // guard: live-park-parked', 'true',
    fakeCheck('run', { corruptReply: { park: { parked: false } } }, /flow was not parked/)),
  liveRow('park-handle', " && typeof result.handle === 'string', // guard: live-park-handle", ',',
    fakeCheck('run', { corruptReply: { park: { handle: null } } }, /flow was not parked/)),
  liveRow('verify-invocation', '&& proof.invocationId === invocationId // guard: live-verify-invocation', '',
    fakeCheck('g1', verification('foreign-id'), /verification failed/)),
  liveRow('apply-invocation', 'proof?.invocationId === invocationId // guard: live-apply-invocation', 'proof !== undefined',
    invalidApply(() => ({ invocationId: 'foreign' }))),
  liveRow('apply-artifact', '&& proof.artifact === item.next // guard: live-apply-artifact', '',
    invalidApply(() => ({ artifact: 'SAME_EPOCH_RESTORE' }))),
  liveRow('apply-milliseconds', '&& /\\.\\d{3}Z$/.test(proof.applyStartedAt) && /\\.\\d{3}Z$/.test(proof.convergedAt)', '',
    invalidApply((_time, status) => ({ applyStartedAt: status.applyStartedAt.replace(/\.000Z$/, 'Z') }),
      { applyOverhead: 0, onNotice: (line, _time, set) => { if (line.startsWith('attempt-')) set(1000) } })),
  liveRow('apply-start', '&& startedAt <= applied', '',
    invalidApply((time) => ({ applyStartedAt: iso(time - 31), convergedAt: iso(time - 1) }))),
  liveRow('apply-positive', '&& applied < converged', '',
    invalidApply((_time, status) => ({ convergedAt: status.applyStartedAt }))),
  liveRow('apply-future', '&& converged <= wallNow()', '',
    invalidApply((time) => ({ applyStartedAt: iso(time + 1), convergedAt: iso(time + 2) }))),
  liveRow('apply-elapsed', '&& converged - applied <= elapsedMs', '',
    invalidApply(() => ({}), { monotonic: (time) => time / 2 })),
  liveRow('apply-status-route', "if (!recoveryRepair) stopLive(problem + item.next)",
    '', invalidApply(() => ({ outcome: 'FAIL' }))),
  liveRow('refusal-identity', "requireLive(identityValid, 'invalid apply status for ' + item.next)", '',
    invalidApply(() => ({ outcome: 'REFUSED', invocationId: 'foreign' }))),
  liveRow('admission-refused', "stopLive('operator admission refused for ' + item.next)", '', roundTwo['admission-refused']),
  liveRow('recovery-unknown', ' && !isDeepStrictEqual(states[item.state], states[next])', '', roundTwo['unknown-collision']),
  liveRow('window-at-launch', 'await applyWindow(gate, item, { attempt, id: attemptId })', '',
    fakeCheck('g1', {
      prepare: (config) => { config.windowEndsAt = iso(3000) },
      onNotice: (line, _get, set) => { if (line.startsWith('attempt-')) set(3000) },
    }, (proof) => {
      assert.match(proof.result?.message ?? '', /approved window has ended/)
      assert.deepEqual(proof.calls, [])
      assert.ok(proof.journal.some(({ outcome }) => outcome === 'NOT_INVOKED'))
    })),
  liveRow('window-deadline', "requireLive(withinWindow(), 'approved window has ended')", '',
    fakeCheck('g1', { configure: (config) => { config.windowEndsAt = iso(0) } },
      (proof) => assert.deepEqual(proof.timeline, []))),
  liveRow('withdraw-after-window', " || (gate === 'RE' && item.next === 'WITHDRAW')", '', roundTwo['withdraw-after-expiry']),
  liveRow('recovery-extension', "if (gate === 'RE' && config.recoveryApprovalRef && wallNow() < timestamp(config.recoveryWindowEndsAt)) return",
    '', roundTwo['expiry-with-extension']),
  liveRow('window-stop', "stopLive('approved window has ended')", '', roundTwo['expiry-without-extension']),
  liveRow('recovery-park-required', "recovery === 'bootstrap' || parkedVerdict === 'PASS'", 'true',
    roundTwo['park-unavailable']),
  liveRow('recovery-old-context', "await probe(gate, before, 'rejected') // guard: live-recovery-old-context",
    '', roundTwo['park-unavailable-old-accepted']),
  liveRow('recovery-withdraw-check', "await probe(gate, before, 'withdrawn') // guard: live-recovery-withdraw-check", '',
    fakeCheck('recovery-e', recoveryEntry, hasProbe('apply:EMERGENCY_P_MANIFEST', 'withdrawn', 'apply:EMERGENCY_C_MANIFEST'))),
  liveRow('g3-withdraw-backends', 'await noReadyBackends() // guard: live-g3-withdraw-backends', '',
    fakeCheck('run', { endpoints: readyBackends }, backendTimeout)),
  liveRow('recovery-withdraw-backends', 'await noReadyBackends() // guard: live-recovery-withdraw-backends', '',
    fakeCheck('recovery-e', { ...recoveryEntry, endpoints: readyBackends }, backendTimeout)),
  liveRow('recovery-entry-backends', 'else await noReadyBackends() // guard: live-recovery-entry-backends', '',
    fakeCheck('recovery-e', { ...recoveryEntry, states: { [service]: 'WITHDRAW' }, endpoints: readyBackends }, backendTimeout)),
  liveRow('recovery-entry-service', 'await state(service, expectedState[2])', '',
    fakeCheck('recovery-e', { ...recoveryEntry, states: { [service]: 'WITHDRAW' },
      onGo: (_config, changed) => { changed[service] = 'ORIGINAL' },
    },
      (proof) => {
        assertWithdrawalState(proof)
        assert.deepEqual(proof.calls, [])
        assert.deepEqual(proof.timeline, ['GO RE'])
      })),
  liveRow('recovery-capture-ready', 'try { await state(consoleName, item.state) }', 'try {}',
    fakeCheck('recovery-e', { ...recoveryEntry, recoveryUnready: true },
      (proof) => assert.ok(proof.timeline.indexOf('browser') > proof.timeline.indexOf('EMERGENCY_C_MANIFEST')))),
  liveRow('recovery-plan-refusal', 'if (repairRefusal) throw repairRefusal', '', roundTwo['ambiguous-attempt']),
  liveRow('recovery-already-withdrawn', "if (repairRefusal && selector === 'WITHDRAW') throw repairRefusal", '',
    fakeCheck('recovery-e', { ...recoveryEntry, states: { [service]: 'WITHDRAW', 'ok-console': 'foreign' } },
      (proof) => { assert.match(proof.result?.message ?? '', /provenance ambiguous/); assert.deepEqual(proof.timeline, []) })),
  liveRow('forward-stop', '!noApply && rollback, resumeRoute', 'rollback, resumeRoute',
    roundThree['dry-resume']),
  liveRow('forward-withdrawn', 'isDeepStrictEqual(await readSelector(reader), config.selectors.WITHDRAW)',
    'true', roundTwo['forward-routed']),
  liveRow('forward-verify', "await verify(gate, plans[gate][0] ?? { ...approved[gate][1], pkg: consolePackages[forwardEntry[0]] }, 0, 'post-apply')",
    '', roundTwo['forward-unhealthy']),
  liveRow('logout-old-context', "await probe(gate, current, 'rejected')", '',
    fakeCheck('g2', { ...g2Entry, predecessor: 'G1', browserFailure: (message) => message.expectation === 'rejected' }, /STOP G2-control check failed/)),
  liveRow('transition-old-context', "await probe(gate, before, 'rejected') // guard: live-transition-old-context", '',
    fakeCheck('run', { browserFailure: (message, _changed, gate) => gate === 'G3-rollback' && message.expectation === 'rejected' },
      /STOP G3-rollback check failed/)),
  liveRow('withdraw-session', "await probe(gate, active, 'withdrawn', true)", '',
    fakeCheck('run', { browserFailure: (message, _changed, gate) => gate === 'G3-withdraw' && message.expectation === 'withdrawn' },
      /STOP G3-withdraw check failed/)),
  liveRow('transition-withdrawn-before', "await probe(gate, before, 'withdrawn') // guard: live-transition-withdrawn-before", '',
    fakeCheck('run', {}, hasProbe('GO G3-rollback', 'withdrawn', 'apply:P0_MANIFEST'))),
  liveRow('transition-withdrawn-after', "await probe(gate, active, 'withdrawn', rollback)", '',
    fakeCheck('run', {}, hasProbe('apply:C0_ROLLBACK', 'withdrawn', 'GO G3-forward'))),
  ...[
    ['pair-console', 'await state(consoleName, c)', 'get:deployment/ok-console'],
    ['pair-producer', 'await state(producer, p)', 'get:deployment/observed-state-producer'],
    ['pair-service', 'await state(service, selector)', 'get:service/observed-state-producer'],
  ].map(([id, from, event]) => liveRow(id, from + ' // guard: live-' + id, '',
    fakeCheck('g1', {}, (proof) => {
      const reads = proof.activity.slice(0, proof.activity.indexOf('live-tls')).filter((entry) => entry === event)
      assert.equal(reads.length, 2)
    }))),
  liveRow('restore-withdrawn-state', "await pair(c, p, 'WITHDRAW')", '',
    fakeCheck('run', {}, (proof) => {
      const activity = proof.activity.filter((entry) => !entry.startsWith('verify:'))
      const end = activity.indexOf('apply:WITHDRAW_RESTORE')
      assert.deepEqual(activity.slice(end - 4, end), [
        'get:deployment/ok-console', 'get:deployment/observed-state-producer',
        'get:service/observed-state-producer', 'get:service/observed-state-producer',
      ])
    })),
  liveRow('restore-original-state', "await pair(c, p, 'ORIGINAL')", '',
    fakeCheck('run', {}, hasTransition('apply:WITHDRAW_RESTORE', 'get:deployment/observed-state-producer', 'live-logout'))),
  liveRow('g1-complete-pair', "await pair('C1_UPGRADE', 'P1_MANIFEST', 'ORIGINAL')", '',
    fakeCheck('g1', {}, hasTransition('apply:C1_UPGRADE', 'get:deployment/observed-state-producer', 'live-unauthenticated'))),
  liveRow('withdraw-producer-state', "await state(producer, 'P1_MANIFEST')", '',
    fakeCheck('run', {}, hasTransition('apply:WITHDRAW', 'get:deployment/observed-state-producer', 'get:endpointslices'))),
  liveRow('transition-pair', "await pair(consoleState, rollback ? 'P0_MANIFEST' : 'P1_MANIFEST', 'WITHDRAW')", '',
    fakeCheck('run', {}, hasTransition('apply:C0_ROLLBACK', 'get:deployment/observed-state-producer', 'probe:rejected'))),
  liveRow('status-file', 'if (!lstatSync(path).isFile()) return undefined', '',
    fakeCheck('g1', { statusSymlink: true }, /invalid apply status/)),
  liveRow('close-error', 'if (!signal?.aborted) throw error // guard: live-close-error', '',
    fakeCheck('close', {
      prepare: (config) => journalFixture(config, { kind: 'oidc' }),
      sleep: () => { throw new Error('fixture close wait failed') },
    }, /fixture close wait failed/)),
  liveRow('request-error', 'throw error // guard: live-request-error', '',
    fakeCheck('g1', { browserFail: 'live-tls' }, /fixture browser refusal/)),
  liveRow('verify-abort', 'if (signal?.aborted) throw error // guard: live-verify-abort', '', async (api) => {
    const controller = new AbortController()
    await fakeCheck('g1', {
      signal: controller.signal,
      verify: () => { const error = new Error('fixture verify abort'); controller.abort(); throw error },
    }, /fixture verify abort/)(api)
  }),
  liveRow('restore-error', 'throw error // guard: live-restore-error', '',
    roundThree['restore-exit-original']),
  liveRow('gate-error', 'throw error // guard: live-gate-error', '',
    fakeCheck('g1', { fail: 'P1_MANIFEST' }, /operator command failed/)),
  liveRow('cleanup-error', 'if (originalError) throw originalError', '',
    fakeCheck('g1', { fail: 'P1_MANIFEST' }, /operator command failed/)),
  row('live-config-recovery-window', 'live-config.mjs', 'recoveryEnd > end && recoveryEnd <= end + 7200000', 'true',
    invalidConfig(({ config }) => { config.recoveryWindowEndsAt = config.windowEndsAt; config.recoveryApprovalRef = 'fixture' }, /invalid recovery window extension/)),
  row('live-config-recovery-approval', 'live-config.mjs', 'isText(config.recoveryApprovalRef)',
    'true', invalidConfig(({ config }) => {
      config.windowEndsAt = iso(0); config.recoveryWindowEndsAt = iso(1); config.recoveryApprovalRef = ''
    }, /invalid recovery approval reference/)),
)

const badApplyJournal = (extra, message) => fakeCheck('recovery-e', {
  prepare: (config) => journalFixture(config, { kind: 'attempt', ...(extra.gate && { gate: extra.gate }), extra }),
}, message)
for (const [id, from, to, field, value] of [
  ['apply-gate', "[...Object.keys(approved), 'RE'].includes(value.gate) // guard: live-journal-apply-gate", 'true', 'gate', 'foreign'],
  ['apply-artifact', "&& typeof value.artifact === 'string' // guard: live-journal-apply-artifact", '', 'artifact', null],
  ['apply-started', '&& value.g1Started === true // guard: live-journal-apply-started', '', 'g1Started', false],
  ['apply', "&& validApproval(value.gate, value.approval), 'apply journal schema'", ", 'apply journal schema'", 'approval', undefined],
  ['provenance-object', '[consoleName, producer, service].includes(value.object) // guard: live-journal-provenance-object', 'true', 'object', 'foreign'],
  ['provenance-from', "&& typeof value.from === 'string' // guard: live-journal-provenance-from", '', 'from', null],
  ['provenance-to', "&& typeof value.to === 'string' // guard: live-journal-provenance-to", '', 'to', null],
  ['provenance-integer', '&& Number.isSafeInteger(value.order) // guard: live-journal-provenance-integer', '', 'order', 1.5],
  ['provenance', "&& value.order > 0, 'apply provenance schema'", ", 'apply provenance schema'", 'order', 0],
]) liveRows.push(liveRow('journal-' + id, from, to, async (api) => {
  const variants = id === 'provenance-integer' ? [value, '1', Number.MAX_SAFE_INTEGER + 1]
    : id === 'provenance' ? [value, -1] : [value]
  for (const invalid of variants) await badApplyJournal({ [field]: invalid },
    id.startsWith('apply') ? /apply journal schema/ : /apply provenance schema/)(api)
}))

liveRows.push(
  liveRow('deploy-refused', "outcome !== 'REFUSED' // guard: live-deploy-refused", 'true', roundThree['refused-first']),
  liveRow('deploy-not-invoked', "&& outcome !== 'NOT_INVOKED' // guard: live-deploy-not-invoked", '', roundThree['not-invoked-restart']),
  liveRow('refusal-persist', 'if (refused && identityValid) {', 'if (refused) {', roundThree['foreign-refusal-id-restart']),
  liveRow('recovery-repair-only', " && item.next !== 'WITHDRAW_RESTORE' // guard: live-recovery-repair-only", '', roundThree['restore-exit-original']),
  liveRow('recovery-unknown-readback', 'isDeepStrictEqual(evidence.observed, states[next]) // guard: live-recovery-unknown-readback',
    'true', fakeCheck('recovery-e', { ...recoveryEntry, fail: 'EMERGENCY_P_MANIFEST' }, /operator outcome unresolved/)),
  liveRow('resolve-valid-status', "if (valid) save('result', { ...attempt, order: ++order }, attemptId)",
    "save('result', { ...attempt, order: ++order }, attemptId)", fakeCheck('recovery-e', {
      ...recoveryEntry, skipStatus: (name) => name === 'EMERGENCY_P_MANIFEST',
    }, (proof) => {
      assert.equal(proof.records['re.json'].serviceRecovery, 'FAIL')
      const attempt = proof.journal.find(({ kind, artifact }) => kind === 'attempt' && artifact === 'EMERGENCY_P_MANIFEST')
      assert.ok(attempt)
      assert.ok(!proof.journal.some(({ kind, id }) => kind === 'result' && id === attempt.id))
    })),
  liveRow('report-withdraw-kept', 'isDeepStrictEqual(selector, config.selectors.WITHDRAW) // guard: live-report-withdraw-kept', 'true',
    roundThree['restore-exit-original']),
  liveRow('recovery-restore-readback', "record.observed = await reportInterrupted('Read-only state after Recovery E restore stopped:') // guard: live-recovery-restore-readback",
    'record.observed = {}', roundThree['restore-exit-original']),
  liveRow('recovery-old-withdrawn', "if (beforeWithdrawn) oldVerdict = 'PASS'", "oldVerdict = 'PASS'",
    roundThree['old-context-withdrawn-check-failed']),
  liveRow('recovery-old-required', "parkAccepted && oldVerdict === 'PASS'", 'parkAccepted', roundThree['missing-old-context']),
  liveRow('forward-gate-order', 'gateOrders.every(validGateOrder)', 'true',
    roundThree['legacy-gate-record']),
  liveRow('forward-gate-tie', 'new Set(gateOrders).size === gateOrders.length', 'true', roundThree['gate-order-tie']),
  liveRow('forward-latest', 'rollback.gateOrder === gateOrder', 'true',
    roundThree['later-forward-stop']),
  liveRow('forward-applied-through', 'Number.isSafeInteger(rollback.appliedThrough) && rollback.appliedThrough >= 0', 'true',
    async (api) => {
      for (const name of ['missing', 'negative', 'fractional', 'wrong-type', 'unsafe']) await roundThree['applied-through-' + name](api)
    }),
  liveRow('forward-apply-order', 'order <= rollback.appliedThrough', 'true', roundThree['newer-attempt-only']),
  liveRow('gate-order-exhausted', 'Number.isSafeInteger(gateOrder + selected.length)', 'true',
    fakeCheck('g1', { prepare: prepareGate({ gateOrder: Number.MAX_SAFE_INTEGER }) }, /gate journal order exhausted/)),
  liveRow('close-pending', "if (subcommand === 'close') stopLive('4.3 flow TTL wait interrupted')", '', checkCloseCli),
)

for (const [action, id, from] of [
  ['pair-withdrawn', 'pair', "await pair(c, emergencyProducer, 'WITHDRAW')"],
  ['health', 'health', 'await health(gate)'],
  ['fresh-login', 'login', 'active = await login(gate)'],
  ['verify', 'verify', "await verify(gate, plans.RE[end], end, 'pre-restore')"],
]) liveRows.push(liveRow('recovery-pre-restore-' + id,
  '{ ' + from + ' }], // guard: live-recovery-pre-restore-' + id, '{}],', roundThree['pre-restore-' + action]))

for (const [id, from, to, gate, action, count] of [
  ['post-apply-health', "if (gate !== 'RE') await health(gate)", '', 'G2-control', 'live-health', 2],
  ['finish-health', 'await health(gate)', '', 'G3-restore', 'live-health', 1],
  ['g1-health', 'await health(gate)', '', 'G1', 'live-health', 3],
  ['expiry-login', '({ handle: await login(gate), started: now() })', "({ handle: 'fixture-missing', started: now() })", 'G1', 'fresh-login', 2],
  ['g1-login', 'active = await login(gate)', "active = 'fixture-missing'", 'G1', 'fresh-login', 2],
  ['g2-current-login', 'const current = await login(gate, true)', "const current = 'fixture-missing'", 'G2-control', 'fresh-login', 3],
  ['g2-replacement-login', 'const replacement = await login(gate)', "const replacement = 'fixture-missing'", 'G2-control', 'fresh-login', 3],
  ['g2-views-login', 'active = await login(gate)', "active = 'fixture-missing'", 'G2-control', 'fresh-login', 3],
  ['g3-withdraw-login', 'active = await login(gate)', "active = 'fixture-missing'", 'G3-withdraw', 'fresh-login', 1],
  ['transition-before-login', 'const before = await login(gate)', "const before = 'fixture-missing'", 'G3-rollback', 'fresh-login', 2],
  ['transition-fresh-login', 'active = await login(gate)', "active = 'fixture-missing'", 'G3-rollback', 'fresh-login', 2],
  ['g3-restore-login', 'active = await login(gate)', "active = 'fixture-missing'", 'G3-restore', 'fresh-login', 1],
]) liveRows.push(liveRow(id, from + ' // guard: live-' + id, to,
  fakeCheck('run', {}, (proof) => {
    assert.equal(proof.result, undefined)
    assert.equal(proof.records[gate.toLowerCase() + '.json'].checks.filter((check) => check.action === action).length, count)
  })))

liveRows.push(liveRow('recovery-capture-login', 'before = await login(gate) // guard: live-recovery-capture-login', '',
  roundThree['recovery-verify-before-restore']))

for (const [id, from, now] of [
  ['absolute', 'observedAt - state.sessionCreatedAt >= ABSOLUTE_MS', () => 3600000],
  ['finished', 'runner.now() - state.sessionCreatedAt >= ABSOLUTE_MS', (() => {
    let first = true
    return () => { const time = first ? 3599999 : 3600000; first = !first; return time }
  })()],
]) liveRows.push(row('live-action-expired-' + id, 'session-runner/live-actions.mjs', from, 'false', async (api) => {
  const requests = []
  const runner = actionRunner({ expired: true, now, transport: (url) => { requests.push(url.pathname) } })
  const proof = await api.executeLiveAction(runner, { action: 'live-expired', handle })
  assert.equal(proof.outcome, 'inconclusive')
  assert.deepEqual(requests, id === 'absolute' ? [] : [routePrefix + '/overview', sessionPath])
}))

liveRows.push(
  liveRow('approved-forward-plan', '// guard: live-approved-forward-plan',
    "if (resumeForward && gate === 'G3-forward') await validateResume(fresh.records, fresh.windowGates, fresh.history)", roundFive['approved-plan-during-go']),
  liveRow('preflight-gate-order', "    gateOrder = windowGates.reduce((highest, entry) => validGateOrder(entry.gateOrder) ? Math.max(highest, entry.gateOrder) : highest, 0) // guard: live-preflight-gate-order\n    const applies = applyJournal(config)",
    "    const applies = applyJournal(config)\n    gateOrder = windowGates.reduce((highest, entry) => validGateOrder(entry.gateOrder) ? Math.max(highest, entry.gateOrder) : highest, 0)", roundFive['malformed-attempt-gate-order']),
  liveRow('journal-unknown', 'g1Started = true // guard: live-journal-unknown', 'g1Started = false', roundFive['unknown-journal-route']),
  liveRow('journal-lock-code', "if (error.code !== 'EEXIST') stopLive('cannot acquire journal lock: ' + error.code)", '', roundFive['lock-acquire-code']),
  liveRow('journal-lock-owner', 'ours.dev === current.dev && ours.ino === current.ino', 'true', roundFive['lock-replaced-owner']),
  liveRow('journal-release-error', 'catch (error) { warn(error) } // guard: live-journal-release-error', 'catch (error) { throw error }', roundFive['lock-release-warning']),
  liveRow('journal-close-error', 'catch (error) { warn(error) } // guard: live-journal-close-error', 'catch (error) { throw error }', roundFive['lock-close-warning']),
  liveRow('journal-lock', "openSync(lockPath, 'wx', 0o600)", "openSync(lockPath, 'w', 0o600)", roundFour['concurrent-run']),
  liveRow('journal-lock-error', "stopLive('cannot acquire journal lock ' + lockPath + '; operator must check it and remove it by hand')", 'return', roundFour['concurrent-run']),
  liveRow('journal-unlock', 'rmSync(lockPath) // guard: live-journal-unlock', '// omitted', roundFour['lock-cleanup']),
  liveRow('journal-after-go', 'fresh.digest === beforeApproval', 'true', async (api) => {
    const failures = []
    for (const name of ['during-go-gate', 'during-go-attempt', 'during-go-result', 'during-go-changed']) {
      try { await roundFour[name](api) }
      catch (error) { failures.push(error); console.log('GUARD REMOVAL FAILED CASE ' + name) }
    }
    if (failures.length === 4) throw failures[0]

  }),
  liveRow('window-dry-gates', "...journal(config, 'gate', 'dry')", '', roundFour['later-dry-stop']),
  liveRow('attempt-no-outcome', "!Object.hasOwn(value, 'outcome')", 'true', roundFour['attempt-extra-refused']),
  liveRow('deploy-attempt', "kind === 'attempt' // guard: live-deploy-attempt", 'false', roundFour['unresolved-classification']),
)

const producerName = 'observed-state-producer'
const equalProducerStates = Object.fromEntries(['P1_MANIFEST', 'P0_MANIFEST', 'EMERGENCY_P_MANIFEST'].map((state) => [state, 'G0']))
const unresolvedId = '30000000-0000-4000-8000-000000000001'
function equalAttempt(config, from, to, object = producerName) {
  const index = config.objects['Deployment/' + object].stateFingerprints
  if (object === producerName) for (const state of Object.keys(equalProducerStates)) index[state] = index.G0
  else index[to] = index[from]
  journalFixture(config, { kind: 'attempt', id: unresolvedId, extra: { from, to, artifact: to, object } })
}
const interruptedProducer = (from, to, options = {}) => ({
  states: { [producerName]: from, [service]: 'WITHDRAW' },
  fingerprintAliases: { [producerName]: equalProducerStates },
  prepare: (config) => equalAttempt(config, from, to),
  ...options,
})
const recoveryAttempts = async ({ runLive }) => {
  for (const [from, to] of [['G0', 'P1_MANIFEST'], ['P1_MANIFEST', 'P0_MANIFEST'], ['P1_MANIFEST', 'EMERGENCY_P_MANIFEST']]) {
    const proof = await fakeLive(runLive, 'recovery-e', interruptedProducer(from, to))
    assert.equal(proof.result, undefined)
    assert.deepEqual(proof.calls[0].slice(1, 5), [producerName, from, from === 'G0' ? '-' : from, 'EMERGENCY_P_MANIFEST'])
    assert.deepEqual(proof.records['re.json'].checks[0], {
      action: 'resolve-producer-attempt', artifact: to, attemptId: unresolvedId, from, outcome: 'UNDETERMINED',
    })
    assert(!proof.journal.some(({ kind, id }) => kind === 'result' && id === unresolvedId))
    assert(proof.journal.some(({ kind, id, to }) => kind === 'result' && id !== unresolvedId && to === 'EMERGENCY_P_MANIFEST'))
  }
}
const consoleAmbiguous = async ({ runLive }) => {
  const proof = await fakeLive(runLive, 'recovery-e', {
    states: { [service]: 'WITHDRAW' },
    prepare: (config) => equalAttempt(config, 'G0', 'C1_UPGRADE', 'ok-console'),
  })
  assert.match(proof.result?.message ?? '', /provenance ambiguous or unrecognized for ok-console/)
  assert.deepEqual(proof.calls, [])
}
const recoveryConsoleRefusal = async ({ runLive }) => {
  const proof = await fakeLive(runLive, 'recovery-e', interruptedProducer('P1_MANIFEST', 'P0_MANIFEST', {
    states: { [producerName]: 'P1_MANIFEST', 'ok-console': 'foreign', [service]: 'WITHDRAW' },
  }))
  assert.match(proof.result?.message ?? '', /provenance ambiguous or unrecognized for ok-console/)
  assert.deepEqual(proof.calls, [])
  assert.equal(proof.records['re.json'].outcome, 'STOP')
  assert.deepEqual(proof.records['re.json'].checks, [{
    action: 'resolve-producer-attempt', artifact: 'P0_MANIFEST', attemptId: unresolvedId,
    from: 'P1_MANIFEST', outcome: 'UNDETERMINED',
  }])
}
const unresolvedGateRefuses = async ({ runLive }) => {
  for (const [command, predecessor, noApply] of [
    ['g1'], ['g2', 'G1'], ['g3', 'G2-control'], ['run'], ['g1', undefined, true],
  ]) {
    const proof = await fakeLive(runLive, command, {
      predecessor, noApply,
      prepare: (config) => journalFixture(config, { kind: 'attempt' }),
    })
    assert.match(proof.result?.message ?? '', /^STOP live an unresolved apply attempt exists, use Recovery E$/)
    assert.deepEqual(proof.timeline, [])
    assert.deepEqual(proof.calls, [])
    assert.equal(proof.journal.filter(({ kind }) => kind === 'attempt').length, 1)
  }
}
const interruptedForwardRefuses = async ({ runLive }) => {
  let resumeForward = false
  const proof = await fakeLive((command, config, dependencies) => {
    const resume = resumeForward
    resumeForward = true
    return runLive(command, config, { ...dependencies, resumeForward: resume })
  }, 'g3', {
    sequence: ['g3', 'g3'], predecessor: 'G2-control', interrupt: 'P0_MANIFEST',
    states: { 'ok-console': 'SAME_EPOCH_RESTORE', [producerName]: 'P1_MANIFEST' },
    fingerprintAliases: { [producerName]: equalProducerStates },
    prepare: (config) => {
      const fingerprints = config.objects['Deployment/' + producerName].stateFingerprints
      for (const state of Object.keys(equalProducerStates)) fingerprints[state] = fingerprints.G0
    },
  })
  assert.match(proof.results[0]?.message ?? '', /operator command failed for P0_MANIFEST/)
  assert.match(proof.results[1]?.message ?? '', /resume has an unresolved apply attempt\. Use Recovery E/)
  assert.deepEqual(proof.calls.map((args) => args[4]), ['WITHDRAW', 'P0_MANIFEST'])
  assert.ok(!proof.timeline.includes('GO G3-forward'))
  assert.equal(proof.changed['ok-console'], 'SAME_EPOCH_RESTORE')
  assert.ok(proof.journal.some(({ kind, gate, from, to, id }) => kind === 'attempt'
    && gate === 'G3-rollback' && from === 'P1_MANIFEST' && to === 'P0_MANIFEST'
    && !proof.journal.some((row) => row.kind === 'result' && row.id === id)))
}
export const equalProducerCases = {
  'non-recovery gates refuse unresolved apply attempts before GO': unresolvedGateRefuses,
  'interrupted producer attempts stay undetermined and require a new emergency result': recoveryAttempts,
  'an ambiguous Console attempt refuses': consoleAmbiguous,
  'an unmatched producer attempt refuses': async ({ runLive }) => {
    const proof = await fakeLive(runLive, 'recovery-e', interruptedProducer('G0', 'P1_MANIFEST', {
      states: { [producerName]: 'foreign', [service]: 'WITHDRAW' },
    }))
    assert.match(proof.result?.message ?? '', /provenance ambiguous or unrecognized for observed-state-producer/)
    assert.deepEqual(proof.calls, [])
  },
  'a failed equal-state emergency producer apply remains unresolved': async ({ runLive }) => {
    const proof = await fakeLive(runLive, 'recovery-e', interruptedProducer('P1_MANIFEST', 'EMERGENCY_P_MANIFEST', {
      fail: 'EMERGENCY_P_MANIFEST',
    }))
    assert.match(proof.result?.message ?? '', /operator outcome unresolved for EMERGENCY_P_MANIFEST/)
    assert.deepEqual(proof.calls.map((args) => args[4]), ['EMERGENCY_P_MANIFEST'])
    assert(!proof.journal.some(({ kind }) => kind === 'result'))
  },
  'bootstrap re-entry requires established emergency producer provenance': async ({ runLive }) => {
    const bootstrap = 'recovery/bootstrap-deployment'
    const proof = await fakeLive(runLive, 'recovery-e', interruptedProducer('P1_MANIFEST', 'EMERGENCY_P_MANIFEST', {
      recovery: 'bootstrap',
      states: { [producerName]: 'P1_MANIFEST', [service]: 'WITHDRAW', 'ok-console': bootstrap },
      prepare: (config) => {
        equalAttempt(config, 'P1_MANIFEST', 'EMERGENCY_P_MANIFEST')
        journalFixture(config, { kind: 'result', id: '30000000-0000-4000-8000-000000000004',
          extra: { object: 'ok-console', from: 'EMERGENCY_C_MANIFEST', to: bootstrap, order: 2 } })
      },
    }))
    assert.match(proof.result?.message ?? '', /bootstrap re-entry requires withdrawal and emergency producer/)
    assert.deepEqual(proof.calls, [])
  },
  'forward resume refuses an interrupted producer rollback': interruptedForwardRefuses,
  'Recovery E STOP preserves producer provenance when Console resolution refuses': recoveryConsoleRefusal,
}
liveRows.push(
  liveRow('gate-unresolved', "subcommand === 'recovery-e' || resumeForward || !history.some((entry) => entry.kind === 'attempt')",
    'true', unresolvedGateRefuses),
  liveRow('equal-producer-attempt', 'name === producer && matches.length === 2', 'name !== producer && matches.length === 2', async (api) => {
    await consoleAmbiguous(api)
    await recoveryAttempts(api)
  }),
  liveRow('forward-unresolved', "requireLive(!history.some(({ kind }) => kind === 'attempt'),", 'requireLive(true,', interruptedForwardRefuses),
  liveRow('recovery-undetermined',
    "  if (undetermined) checks.push(undetermined) // guard: live-recovery-undetermined\n  const { state: c } = await resolveDeployment(reader, config, history, consoleName)",
    "  const { state: c } = await resolveDeployment(reader, config, history, consoleName)\n  if (undetermined) checks.push(undetermined)",
    recoveryConsoleRefusal),
)

async function mutations(selected) {
  const files = ['live.mjs', 'live-config.mjs', 'session-runner/live-actions.mjs', 'session-runner/flows.mjs', 'session-runner/runner.mjs']
  const originals = new Map(files.map((name) => [name, readFileSync(join(source, name), 'utf8')]))
  let markedChecksError
  try { await assertMarkedChecks(originals) }
  catch (error) { markedChecksError = error; console.error(error.message) }
  const sites = [...originals].flatMap(([name, code]) => [...code.matchAll(/\/\/ guard: ([\w-]+)/g)]
    .filter(([, id]) => !(name === 'session-runner/runner.mjs' && id === 'run-withdrawn-ui'))
    .map((match) => ({ id: match[1], name, line: code.slice(0, match.index).split('\n').length })))
  assert.deepEqual(sites.map(({ id }) => id).sort(), liveRows.map(({ id }) => id).sort(), 'live guard/case inventory')
  const rows = selected.length ? liveRows.filter(({ id }) => selected.includes(id)) : liveRows
  if (selected.length) assert.equal(rows.length, selected.length, 'selected live mutation inventory')
  const api = async (directory) => {
    const imported = await Promise.all(files.map((name) => import(pathToFileURL(join(directory, name)))))
    return Object.assign({}, ...imported)
  }
  const baseline = await api(source)
  const scratch = mkdtempSync(join(resolve(source, '../../..'), '.live-mutations-'))
  let run = 0, killed = 0
  try {
    for (const entry of rows) {
      const { id, file, from, to, check } = entry
      const original = originals.get(file)
      try { await check(baseline, join(source, 'live.mjs')) }
      catch (error) {
        console.error('BASELINE FAILED ' + id + '\n' + error.stack)
        continue
      }
      let mutant
      try {
        assert.equal(original.split(from).length, 2, id + ' mutation site')
        const kubernetes = join(scratch, id, 'deploy/kubernetes')
        const copy = join(kubernetes, 'rehearse-ok170')
        cpSync(source, copy, { recursive: true, filter: (path) => !path.includes('/.guard-') })
        symlinkSync(resolve(source, '../recovery-image.mjs'), join(kubernetes, 'recovery-image.mjs'))
        writeFileSync(join(copy, file), original.replace(from, to))
        mutant = await api(copy)
      } catch (error) {
        console.error('MUTANT SETUP FAILED ' + id + '\n' + error.stack)
        continue
      }
      const mutantFile = join(scratch, id, 'deploy/kubernetes/rehearse-ok170/live.mjs')
      let verdict = 'SURVIVED'
      run++
      try { await check(mutant, mutantFile) }
      catch (error) {
        const actual = error.actual
        const unexpectedError = actual instanceof Error && !/^(?:STOP |RUNNER_INVALID$|FLOW_INVALID$|LIVE_UNAVAILABLE$)/.test(actual.message)
        if (error.code !== 'ERR_ASSERTION' || unexpectedError) {
          verdict = 'UNRELATED ' + error.message.split('\n')[0]
        } else {
          verdict = 'KILLED'
          killed++
        }
      }
      const { line } = sites.find((site) => site.id === id && site.name === file)
      console.log(verdict + ' ' + file + ':' + line + ' ' + id)
      rmSync(join(scratch, id), { recursive: true, force: true })
    }
  } finally { rmSync(scratch, { recursive: true, force: true }) }
  console.log(`LIVE_MUTATIONS: table=${liveRows.length} total=${rows.length} run=${run} killed=${killed} not-run=${rows.length - run}`)
  if (markedChecksError) throw markedChecksError
  assert.equal(killed, rows.length)
}

const mutationFlag = process.argv.indexOf('--mutations')
if (mutationFlag >= 0) await mutations(process.argv.slice(mutationFlag + 1))
