// Run in the same gates container as the deployment suite. No cluster calls.
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { cases, guardCampaigns, source, uniqueMutationSite } from './guards.mjs'
import { pinMutations } from './pin-cases.mjs'
import { expectationMutations } from './expectation-cases.mjs'
const sourceFiles = ['config.mjs', 'target.mjs', 'packages.mjs', 'seed.mjs', 'expectations.mjs', 'expectations-server.mjs', 'common.mjs', 'q9.mjs', 'binding.mjs', 'procedure.mjs', 'checks.mjs', 'session.mjs', 'phases.mjs', 'run.mjs', 'rehearse-ok170-disposable.sh']
export const readSource = (name) => readFileSync(join(source, name.endsWith('.sh') ? '../' + name : name), 'utf8')

// Regressions that change a call argument or insertion position rather than remove a guard.
export const variants = [
  ['seed-live-index', 'seed.mjs', "form === 'index' ? liveImageRole(role) : match[2] === approved", "form === 'index' ? false : match[2] === approved", 'seed-live-index-form'],
  ['seed-candidate-index', 'seed.mjs', "form === 'index' ? liveImageRole(role) : match[2] === approved", "form === 'index' ? true : match[2] === approved", 'seed-live-index-form'],
  ['seed-wrong-platform-child', 'seed.mjs', 'match[2] === approved', 'Object.values(release.platforms).includes(match[2])', 'seed-wrong-platform-child'],
  ['seed-foreign-child', 'seed.mjs', 'match[2] === approved', 'true', 'seed-foreign-child'],
  ['seed-projection-roots', 'seed.mjs', "['spec', 'data', 'binaryData', 'immutable']", '[]', 'seed-gate-projection'],
  ['seed-projection-metadata', 'seed.mjs', "['labels', 'annotations', 'finalizers', 'ownerReferences']) if (Object.hasOwn(object.metadata, name))", "[]) if (Object.hasOwn(object.metadata, name))", 'seed-gate-projection'],
  ['seed-live-key-shapes', 'seed.mjs', "matches.length !== 1", 'false', 'seed-live-key-shapes'],
  ['seed-restore-test', 'seed.mjs', "{ op: 'test', path: parentPath, value: remaining }, ", '', 'seed-restore-test'],
  ['seed-final-failed-step', 'seed.mjs', '    record.failedStep ??= step', '    void step', 'seed-final-call'],
  ['seed-managed-fields', 'seed.mjs', "...scope(o), '--show-managed-fields', '-o'", "...scope(o), '-o'", 'seed-managed-fields'],
  ['seed-fresh-index', 'seed.mjs', 'const live = get(plan.base)', 'const live = plan.final', 'seed-fresh-index'],
  ['seed-patch-test', 'seed.mjs', '[...tests, { op: remove', '[{ op: remove', 'seed-patch-test'],
  ['seed-probe-command', 'seed.mjs', "command: ['/nodejs/bin/node'", "command: ['node'", 'seed-distroless'],
  ['seed-probe-exec', 'seed.mjs', "probe.metadata.name, '--', '/nodejs/bin/node'", "probe.metadata.name, '--', 'node'", 'seed-distroless'],
  ['seed-ingress-capath', 'seed.mjs', "'--capath', caPath, ", '', 'seed-ingress-capath'],
  ['seed-ingress-status', 'seed.mjs', "=== '204\\n'", "=== '200\\n'", 'seed-ingress-204'],
  ['seed-ingress-accept-200', 'seed.mjs', "output === '204\\n'", 'true', 'seed-ingress-200'],
  ['seed-ingress-accept-503', 'seed.mjs', "output === '204\\n'", 'true', 'seed-ingress-503'],
  ['seed-ingress-curl-exit', 'seed.mjs', 'result.status === 0 && ', '', 'seed-ingress-aborted-204'],
  ['seed-ingress-private-home', 'seed.mjs', '{ PATH: inherited.PATH, CURL_HOME: curlHome, XDG_CONFIG_HOME: curlHome, HOME: curlHome }', 'inherited', 'seed-ingress-curl-argv'],
  ['seed-ingress-resolve', 'seed.mjs', "'--resolve', host + ':' + port + ':' + config.ingressAddress,", '', 'seed-ingress-204'],
  ['seed-ingress-noproxy', 'seed.mjs', "'--noproxy', '*', ", '', 'seed-ingress-curl-argv'],
  ['seed-ingress-minimal-env', 'seed.mjs', 'PATH: inherited.PATH, CURL_HOME: curlHome', '...inherited, CURL_HOME: curlHome', 'seed-ingress-curl-argv'],
  ['seed-ingress-proxy', 'seed.mjs',
    `'--noproxy', '*', '--resolve', host + ':' + port + ':' + config.ingressAddress,
      '--cacert', config.ingressCaFile, '--capath', caPath, 'https://' + authority + '/health/live',
    ], { PATH: inherited.PATH,`,
    `'--resolve', host + ':' + port + ':' + config.ingressAddress,
      '--cacert', config.ingressCaFile, '--capath', caPath, 'https://' + authority + '/health/live',
    ], { ...inherited,`, 'seed-ingress-proxy'],
  ['seed-ingress-curl-no-config', 'seed.mjs', "'-q', '--silent'", "'--silent'", 'seed-ingress-curl-argv'],
  ['seed-ingress-curlrc', 'seed.mjs', "writeFileSync(join(curlHome, '.curlrc'), '', { flag: 'wx', mode: 0o600 })", 'void curlHome', 'seed-ingress-curl-argv'],
  ['seed-ingress-curlrc-mode', 'seed.mjs', "join(curlHome, '.curlrc'), '', { flag: 'wx', mode: 0o600 }", "join(curlHome, '.curlrc'), '', { flag: 'wx', mode: 0o644 }", 'seed-ingress-curl-argv'],
  ['seed-ingress-port-443', 'seed.mjs', "port === 443 ? host : host + ':' + port", "host + ':' + port", 'seed-ingress-curl-argv'],
  ['seed-ingress-curl-enoent', 'seed.mjs', 'if (result.error) stop(', 'if (false) stop(', 'seed-ingress-curl-enoent'],
  ['seed-ingress-curl-77', 'seed.mjs', 'if (result.status === 77) stop(', 'if (false) stop(', 'seed-ingress-curl-77'],
  ['seed-ingress-wait-record', 'seed.mjs', '...details })', '})', 'seed-retry-record'],
  ['seed-ingress-record-exit', 'seed.mjs', 'observation.curlExitCode = result.status', 'void result.status', 'seed-ingress-proxy'],
  ['seed-ingress-record-http', 'seed.mjs', 'observation.http_code = ', 'void ', 'seed-ingress-proxy'],
  ['seed-ingress-ca', 'seed.mjs', "'--cacert', config.ingressCaFile", "'--insecure'", 'seed-ingress-wrong-ca'],
  ['seed-ingress-hostname', 'seed.mjs', "'--cacert', config.ingressCaFile", "'--insecure'", 'seed-ingress-san-mismatch'],
  ['seed-ingress-max-time', 'seed.mjs', "'--max-time', '10', ", '', 'seed-ingress-stall'],
  ['seed-keycloak-valid-status', 'seed.mjs', 'response.statusCode === 200', 'response.statusCode === 204', 'seed-keycloak-valid'],
  ['seed-keycloak-status', 'seed.mjs', 'response.statusCode === 200 && ', '', 'seed-keycloak-503'],
  ['seed-keycloak-issuer', 'seed.mjs', "JSON.parse(body).issuer === 'https://keycloak.ok-shared.internal/realms/openkubes'", 'true', 'seed-keycloak-wrong-issuer'],
  ['seed-keycloak-json', 'seed.mjs', '/* Keep the failure exit code for malformed discovery documents. */', 'process.exit(0)', 'seed-keycloak-malformed-json'],
  ['seed-keycloak-failure-default', 'seed.mjs', 'process.exitCode = 2', 'void 0', 'seed-keycloak-truncated'],
  ['seed-keycloak-stall-deadline', 'seed.mjs', 'setTimeout(() => process.exit(2), 10000)', 'undefined', 'seed-keycloak-stall'],
  ['seed-keycloak-deadline', 'seed.mjs', 'setTimeout(() => process.exit(2), 10000)', 'undefined', 'seed-keycloak-drip'],
  ['seed-keycloak-stdin-deadline', 'seed.mjs',
    `return \`const deadline = setTimeout(() => process.exit(2), 10000)
const https = require('node:https')
let ca = ''
process.stdin.on('data', (chunk) => { ca += chunk })
process.stdin.on('end', () => {`,
    `return \`const https = require('node:https')
let ca = ''
process.stdin.on('data', (chunk) => { ca += chunk })
process.stdin.on('end', () => {
  const deadline = setTimeout(() => process.exit(2), 10000)`, 'seed-keycloak-stdin-deadline'],
  // Node derives SNI from Host when servername is omitted. An empty value disables it.
  ['seed-keycloak-servername', 'seed.mjs', "servername: 'keycloak.ok-shared.internal', ", "servername: '', ", 'seed-keycloak-valid'],
  ['seed-keycloak-host-header', 'seed.mjs', "headers: { Host: 'keycloak.ok-shared.internal' },", '', 'seed-keycloak-valid'],
  ['seed-keycloak-ca', 'seed.mjs', 'rejectUnauthorized: true', 'rejectUnauthorized: false', 'seed-keycloak-wrong-ca'],
  ['seed-keycloak-hostname', 'seed.mjs', 'rejectUnauthorized: true', 'rejectUnauthorized: false', 'seed-keycloak-san-mismatch'],
  ['seed-patch-file-mode', 'seed.mjs', "mode: 0o600, flag: 'wx'", "mode: 0o644, flag: 'wx'", 'seed-patch-cleanup'],
  ['seed-patch-dir-mode', 'seed.mjs', 'chmodSync(dir, 0o700)', 'chmodSync(dir, 0o755)', 'seed-patch-cleanup'],
  ['seed-patch-cleanup', 'seed.mjs', 'rmSync(dir, { recursive: true, force: true })', 'void dir', 'seed-patch-cleanup'],
  ['seed-patch-failure-cleanup', 'seed.mjs', 'rmSync(dir, { recursive: true, force: true })', 'void dir', 'seed-failed-step'],
  ['seed-failed-step', 'seed.mjs', 'record.failedStep ??= step', "record.failedStep = 'unknown'", 'seed-failed-step'],
  ['seed-final-call', 'seed.mjs', "for (const base of rendered) {", "for (const base of []) {", 'seed-final-call'],

  ['seed-identity-budget', 'seed.mjs',
    `  const command = (args, input) => run(config, args, input, inherited, options())
  const timed = (name, budget, fn, details) => {
    const start = now()
    observation.start(name)
    try { return fn() } finally {`,
    `  let targetUntil = Infinity
  const command = (args, input) => run(config, args, input, inherited, { ...options(), remainingMs: () => targetUntil - now() })
  const timed = (name, budget, fn, details) => {
    const start = now(), previous = targetUntil
    if (previous === Infinity) targetUntil = Math.min(previous, start + budget * 1000)
    observation.start(name)
    try { return fn() } finally {
      targetUntil = previous`, 'seed-identity-budget'],
  ['seed-default-check', 'seed.mjs', 'checkTarget(config, { setup: true, run, inherited, sleep })', 'checkTarget(config, { setup: true, run: (...args) => run(...args), inherited, sleep })', 'r4-default-seed'],
  ['seed-default-absent', 'seed.mjs', 'assertSetupAbsent(config, rendered, run, { inherited, sleep })', 'assertSetupAbsent(config, rendered, (...args) => run(...args), { inherited, sleep })', 'r4-default-seed'],
  ['seed-default-marker', 'seed.mjs', 'createMarker(config, nonce, recordPath, run, { inherited, sleep })', 'createMarker(config, nonce, recordPath, (...args) => run(...args), { inherited, sleep })', 'r4-default-seed'],
  ['target-retry-disabled', 'target.mjs', 'if (attempts >= 3) break', 'if (attempts >= 1) break', 'target-retry-read'],
  ['target-retry-unbounded', 'target.mjs', 'if (attempts >= 3) break', 'if (attempts >= 4) break', 'target-retry-exhausted'],
  ['target-retry-on-mismatch', 'target.mjs',
    "  if (uid !== config.expectedKubeSystemUid) stop('target', 'kube-system UID')",
    "  if (uid !== config.expectedKubeSystemUid) { call(['get', 'namespace', 'kube-system', '-o', 'jsonpath={.metadata.uid}']); stop('target', 'kube-system UID') }",
    'target-no-retry-mismatch'],
  ['target-retry-unrecognised', 'target.mjs', '!retryableRead(result, config.expectedServer, addresses)', 'false', 'target-no-retry-unrecognised'],
  ['target-retry-mixed', 'target.mjs', "const line = result.stderr.replace(/\\r?\\n$/, '')",
    "const line = result.stderr.trim().split('\\n').at(-1)", 'target-no-retry-mixed'],
  ['target-retry-gap-admission', 'target.mjs', '(attempts < 3 && retryRemaining < retryDelayMs + minRetryAttemptMs)', 'false', 'target-retry-gap-admission'],
  ['target-retry-gap-overrun', 'target.mjs', 'if (attempts && remaining < minRetryAttemptMs)', 'if (false)', 'target-retry-gap-overrun'],
  ['target-budget-spawn-cap', 'target.mjs', 'Math.min(20_000, remaining)', '20_000', 'target-retry-deadline'],
  ['target-budget-request-cap', 'target.mjs',
    "remaining >= 15_000 ? '--request-timeout=15s' : `--request-timeout=${remaining}ms`", "'--request-timeout=15s'", 'target-retry-deadline'],
  ['target-retry-aborted', 'target.mjs', 'while (!signal?.aborted)', 'while (true)', 'target-retry-signal'],
  ['target-read-accept-late', 'target.mjs', 'if (signal?.aborted || remainingMs() <= 0) break', 'void signal', 'target-read-past-deadline'],
  ['target-detail-kubeconfig', 'target.mjs', 'kubeconfig: basename(config.kubeconfig)', 'kubeconfig: config.kubeconfig', 'target-retry-exhausted'],
  ['target-detail-spawn-code', 'target.mjs',
    'spawnErrorCode: /^(?:E[A-Z0-9]+|ERR_[A-Z0-9_]+)$/.test(result.error?.code) ? result.error.code : null',
    'spawnErrorCode: null', 'target-retry-exhausted'],
  ['target-detail-secret-scan', 'target.mjs', 'scanSecrets(bytes, config, { sessionEvidence: true })', 'void config', 'target-stderr-omitted'],
  ['target-detail-scan-before-limit', 'target.mjs', 'scanSecrets(bytes, config, { sessionEvidence: true })',
    'scanSecrets(bytes.subarray(0, 2048), config, { sessionEvidence: true })', 'target-stderr-omitted'],
  ['target-detail-byte-limit', 'target.mjs', 'bytes.subarray(0, 2048), { stream: true }', 'bytes, { stream: true }', 'target-stderr-capped'],
  ['server-identity-bypass', 'expectations-server.mjs', "checkTarget(config, { ...options, inherited, scope: 'expectations' })", 'void options', 'server-identity-retry'],
  ['server-replay-guarded-command', 'expectations-server.mjs', "  return dispatch('kubectl', ['--context', context, ...args],",
    "  dispatch('kubectl', ['--context', context, ...args], { input, env: targetEnvironment(config, inherited) }); return dispatch('kubectl', ['--context', context, ...args],", 'server-guarded-command-once'],
  ['target-timeout-duplicate', 'target.mjs', "if (!bounded.slice(0, flagEnd).some((arg) => arg === '--request-timeout' || arg.startsWith('--request-timeout=')))", 'if (true)', 'target-request-timeout'],
  ['target-timeout-separator', 'target.mjs', 'const flagEnd = separator < 0 ? bounded.length : separator', 'const flagEnd = bounded.length', 'target-request-timeout'],
].map(([id, file, from, to, testId]) => ({ id, file, from, to, testId }))

export { uniqueMutationSite } from './guards.mjs'

const emptyReplacementRows = new Set([
  'ui-consumed', 'original-stop-recorded', 'verify-q3-ownership',
  'withdraw-diagnostic', 'withdraw-timing', 'endpoints-warning-record',
])
export function requireNegativeCase(id, replacement) {
  if (!replacement && !emptyReplacementRows.has(id)) throw new Error(`missing negative case ${id}`) // guard: mutation-empty-replacement
}

export async function runMutations(selected = process.argv.slice(2)) {
  const { runCallsites } = await import('./run-cases.mjs')
  const dir = mkdtempSync(join(tmpdir(), 'ok170-mutations-'))
  let failed = false
  const env = { ...process.env }
  delete env.OK170_SEED_PROBE_MUTANT
  const matches = (id) => !selected.length || selected.includes(id)
  try {
    const guards = []
    for (const file of ['config.mjs', 'target.mjs', 'packages.mjs', 'seed.mjs', 'expectations.mjs', 'expectations-server.mjs', 'run.mjs', 'procedure.mjs', 'rehearse-ok170-disposable.sh']) {
      const lines = readSource(file).split('\n')
      lines.forEach((line, index) => {
        const match = /\/\/ guard: ([\w-]+)/.exec(line)
        if (match && (!['procedure.mjs', 'rehearse-ok170-disposable.sh'].includes(file) || guardCampaigns[match[1]] === 'run-cases')) guards.push({ file, index, id: match[1] })
      })
    }
    const variantLines = [...variants, ...runCallsites].map((row) => {
      const code = readSource(row.file)
      const offset = uniqueMutationSite(code, row)
      const index = code.slice(0, offset).split('\n').length - 1
      const lineCount = row.from.split('\n').length
      const original = code.split('\n').slice(index, index + lineCount).join('\n')
      return { ...row, index, lineCount, replacement: original.replace(row.from, row.to) }
    })
    const mutations = [...guards, ...variantLines]
    for (const { id, replacement } of variantLines) requireNegativeCase(id, replacement)
    for (const { file, index, id, replacement, lineCount = 1, testId = id } of mutations.filter((g) => matches(g.id))) {
      const mutant = join(dir, id)
      mkdirSync(mutant)
      for (const name of sourceFiles) {
        let lines = readSource(name).split('\n')
        // A closing brace belongs to the preceding block, not the removed guard.
        if (name === file) lines.splice(index, lineCount, replacement ?? (/^\s*} else if/.test(lines[index]) ? '    }' : ''))
        // Preserve imports from the immutable shared parser in this disposable tree.
        lines = lines.map((line) => line.replace("'../recovery-image.mjs'", JSON.stringify(fileURLToPath(new URL('../recovery-image.mjs', 'file://' + source + '/')))))
        writeFileSync(join(mutant, name), lines.join('\n'))
      }
      const runCase = guardCampaigns[id] === 'run-cases' || runCallsites.some((row) => row.id === id)
      const harness = fileURLToPath(new URL(runCase ? './run-cases.mjs' : './guards.mjs', import.meta.url))
      const baseline = spawnSync(process.execPath, [harness, testId], { env, encoding: 'utf8', timeout: 20000 })
      const removed = spawnSync(process.execPath, [harness, testId, mutant], { env, encoding: 'utf8', timeout: 20000 })
      const expected = ['run-service-shape', 'run-service-opening', 'run-service-fields'].includes(id)
        ? 'AssertionError [ERR_ASSERTION]: expected abort-state-uncertain classification' : 'AssertionError'
      const killed = baseline.status === 0 && removed.status === 1 && removed.stderr.includes(expected)
      console.log(`${killed ? 'KILLED' : 'SURVIVED'} rehearse-ok170/${file}:${index + 1} test=${id} baseline_exit=${baseline.status} guard_removed_exit=${removed.status}`)
      if (!killed) { console.log(`BASELINE ${baseline.stderr.trim()}\nREMOVED ${removed.stderr.trim()}`); failed = true }
      else if (/^(?:seed-(?:ingress-|keycloak-|identity-budget)|target-(?:retry-gap-|budget-)|pre-apply-)/.test(id)) console.log(removed.stderr.trim())
    }
    for (const row of expectationMutations.filter((r) => matches(r.id))) {
      const mutant = join(dir, row.id); mkdirSync(mutant)
      let site
      for (const name of sourceFiles) {
        let code = readSource(name)
        if (name === row.file) {
          const offset = uniqueMutationSite(code, row)
          site = `${name}:${code.slice(0, offset).split('\n').length}`
          code = code.replace(row.from, row.to)
          for (const change of row.also) {
            uniqueMutationSite(code, { ...row, ...change })
            code = code.replace(change.from, change.to)
          }
        }
        code = code.replaceAll("'../recovery-image.mjs'", JSON.stringify(fileURLToPath(new URL('../recovery-image.mjs', 'file://' + source + '/'))))
        writeFileSync(join(mutant, name), code)
      }
      const harness = fileURLToPath(new URL('./guards.mjs', import.meta.url))
      const baseline = spawnSync(process.execPath, [harness, row.id], { env, encoding: 'utf8', timeout: 20000 })
      const removed = spawnSync(process.execPath, [harness, row.id, mutant], { env, encoding: 'utf8', timeout: 20000 })
      const killed = baseline.status === 0 && removed.status === 1 && removed.stderr.includes('AssertionError')
      console.log(`${killed ? 'KILLED' : 'SURVIVED'} rehearse-ok170/${site} test=${row.id} baseline_exit=${baseline.status} mutated_exit=${removed.status}`)
      if (!killed) { console.log(`BASELINE ${baseline.stderr.trim()}\nMUTATED ${removed.stderr.trim()}`); failed = true }
      else if (/^server-(?:.*-identity-|ownership-identity-budget)/.test(row.id)) console.log(removed.stderr.trim())
    }
    const partials = [
      ...['clusters', 'users', 'contexts'].map((key) => ['target-counts', `document?.${key}?.length !== 1`]),
      ...["url.protocol !== 'https:'", 'url.username', 'url.password', 'url.search', 'url.hash'].map((condition) => ['target-url', condition]),
      ...['!addresses.length', '!forbidden.length', 'addresses.some((address) => forbidden.includes(address))'].map((condition) => ['target-address', condition]),
      ...["typeof nonce !== 'string'", '!nonce'].map((condition) => ['target-required-nonce', condition]),
      ...['!isDeepStrictEqual(resolved.clusters[0].cluster, document.clusters[0].cluster)', '!isDeepStrictEqual(resolved.users[0].user, document.users[0].user)'].map((condition) => ['target-differential', condition]),
      ...["!isAbsolute(value)", "value.includes(':')"].map((condition) => ['target-path', condition]),
    ]
    for (const [id, condition] of partials.filter(([id]) => matches(id))) {
      const mutant = join(dir, 'partial-' + partials.findIndex((item) => item[0] === id && item[1] === condition)); mkdirSync(mutant)
      let site
      for (const name of sourceFiles) {
        let code = readSource(name)
        const lines = code.split('\n')
        const index = lines.findIndex((line) => line.includes(`// guard: ${id}`))
        if (index >= 0) { site = `${name}:${index + 1}`; lines[index] = lines[index].replace(condition, 'false'); code = lines.join('\n') }
        code = code.replaceAll("'../recovery-image.mjs'", JSON.stringify(fileURLToPath(new URL('../recovery-image.mjs', 'file://' + source + '/'))))
        writeFileSync(join(mutant, name), code)
      }
      const result = spawnSync(process.execPath, [fileURLToPath(new URL('./guards.mjs', import.meta.url)), id, mutant], { encoding: 'utf8' })
      const killed = result.status === 1 && result.stderr.includes('AssertionError')
      console.log(`${killed ? 'KILLED' : 'SURVIVED'} ${site} partial-condition=${condition} test=${id} exit=${result.status}`)
      if (!killed) { console.log(result.stderr); failed = true }
    }
    // Detect orphaned test names as well as guards without tests.
    for (const row of [...guards, ...expectationMutations]) if (!cases.some((item) => item.id === row.id) && guardCampaigns[row.id] !== 'run-cases') throw new Error(`guard/case inventory mismatch ${row.id}`)
    failed = await pinMutations(matches, uniqueMutationSite) || failed
    console.log(`GUARD_REMOVAL ${mutations.filter((g) => matches(g.id)).length + expectationMutations.filter((g) => matches(g.id)).length} sites ${failed ? 'FAIL' : 'PASS'}`)
  } finally { rmSync(dir, { recursive: true, force: true }) }
  return failed ? 1 : 0
}

if (process.argv[1] === fileURLToPath(import.meta.url)) process.exitCode = await runMutations()
