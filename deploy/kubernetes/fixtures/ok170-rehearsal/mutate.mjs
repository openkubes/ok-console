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
  ['seed-ingress-exec', 'seed.mjs', "'-c', 'console', '--', '/nodejs/bin/node'", "'-c', 'console', '--', 'node'", 'seed-distroless'],
  ['seed-ingress-status', 'seed.mjs', 's.statusCode===204?0:2', 's.statusCode===200?0:2', 'Ingress probe requires HTTP 204 over verified TLS'],
  ['seed-patch-file-mode', 'seed.mjs', "mode: 0o600, flag: 'wx'", "mode: 0o644, flag: 'wx'", 'seed-patch-cleanup'],
  ['seed-patch-dir-mode', 'seed.mjs', 'chmodSync(dir, 0o700)', 'chmodSync(dir, 0o755)', 'seed-patch-cleanup'],
  ['seed-patch-cleanup', 'seed.mjs', 'rmSync(dir, { recursive: true, force: true })', 'void dir', 'seed-patch-cleanup'],
  ['seed-patch-failure-cleanup', 'seed.mjs', 'rmSync(dir, { recursive: true, force: true })', 'void dir', 'seed-failed-step'],
  ['seed-failed-step', 'seed.mjs', 'record.failedStep ??= step', "record.failedStep = 'unknown'", 'seed-failed-step'],
  ['seed-final-call', 'seed.mjs', "for (const base of rendered) {", "for (const base of []) {", 'seed-final-call'],

  ['seed-default-check', 'seed.mjs', 'checkTarget(config, { setup: true, run, inherited })', 'checkTarget(config, { setup: true, run: (...args) => run(...args), inherited })', 'r4-default-seed'],
  ['seed-default-absent', 'seed.mjs', 'assertSetupAbsent(config, rendered, run)', 'assertSetupAbsent(config, rendered, (...args) => run(...args))', 'r4-default-seed'],
  ['seed-default-marker', 'seed.mjs', 'createMarker(config, nonce, recordPath, run)', 'createMarker(config, nonce, recordPath, (...args) => run(...args))', 'r4-default-seed'],
  ['target-timeout-duplicate', 'target.mjs', "if (!bounded.slice(0, flagEnd).some((arg) => arg === '--request-timeout' || arg.startsWith('--request-timeout=')))", 'if (true)', 'target-request-timeout'],
  ['target-timeout-separator', 'target.mjs', 'const flagEnd = separator < 0 ? bounded.length : separator', 'const flagEnd = bounded.length', 'target-request-timeout'],
].map(([id, file, from, to, testId]) => ({ id, file, from, to, testId }))

export { uniqueMutationSite } from './guards.mjs'

const emptyReplacementRows = new Set(['ui-consumed', 'original-stop-recorded', 'verify-q3-ownership'])
export function requireNegativeCase(id, replacement) {
  if (!replacement && !emptyReplacementRows.has(id)) throw new Error(`missing negative case ${id}`) // guard: mutation-empty-replacement
}

async function runMutations() {
  const { runCallsites } = await import('./run-cases.mjs')
  const dir = mkdtempSync(join(tmpdir(), 'ok170-mutations-'))
  let failed = false
  const selected = process.argv.slice(2)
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
      return { ...row, index, replacement: code.split('\n')[index].replace(row.from, row.to) }
    })
    const mutations = [...guards, ...variantLines]
    for (const { id, replacement } of variantLines) requireNegativeCase(id, replacement)
    for (const { file, index, id, replacement, testId = id } of mutations.filter((g) => matches(g.id))) {
      const mutant = join(dir, id)
      mkdirSync(mutant)
      for (const name of sourceFiles) {
        let lines = readSource(name).split('\n')
        // A closing brace belongs to the preceding block, not the removed guard.
        if (name === file) lines[index] = replacement ?? (/^\s*} else if/.test(lines[index]) ? '    }' : '')
        // Preserve imports from the immutable shared parser in this disposable tree.
        lines = lines.map((line) => line.replace("'../recovery-image.mjs'", JSON.stringify(fileURLToPath(new URL('../recovery-image.mjs', 'file://' + source + '/')))))
        writeFileSync(join(mutant, name), lines.join('\n'))
      }
      if (id === 'seed-ingress-status') {
        const vitest = fileURLToPath(new URL('vitest.mjs', import.meta.resolve('vitest/package.json')))
        const args = [vitest, 'run', '--maxWorkers=1', '--testTimeout=15000', 'deploy/kubernetes/rehearse-ok170-seed.test.ts', '-t', testId]
        const baseline = spawnSync(process.execPath, args, { encoding: 'utf8', timeout: 20000 })
        const removed = spawnSync(process.execPath, args, { encoding: 'utf8', timeout: 20000, env: { ...process.env, OK170_SEED_PROBE_MUTANT: mutant } })
        const killed = baseline.status === 0 && removed.status === 1 && removed.stderr.includes('Ingress probe exit for HTTP 204 with trusted.pem: expected 2 to be +0')
        console.log(`${killed ? 'KILLED' : 'SURVIVED'} rehearse-ok170/${file}:${index + 1} test=${id} baseline_exit=${baseline.status} mutated_exit=${removed.status}`)
        if (!killed) { console.log(`BASELINE ${baseline.output.join('')}\nMUTATED ${removed.output.join('')}`); failed = true }
        continue
      }
      const runCase = guardCampaigns[id] === 'run-cases' || runCallsites.some((row) => row.id === id)
      const harness = fileURLToPath(new URL(runCase ? './run-cases.mjs' : './guards.mjs', import.meta.url))
      const baseline = spawnSync(process.execPath, [harness, testId], { encoding: 'utf8', timeout: 20000 })
      const removed = spawnSync(process.execPath, [harness, testId, mutant], { encoding: 'utf8', timeout: 20000 })
      const expected = ['run-service-shape', 'run-service-opening', 'run-service-fields'].includes(id)
        ? 'AssertionError [ERR_ASSERTION]: expected abort-state-uncertain classification' : 'AssertionError'
      const killed = baseline.status === 0 && removed.status === 1 && removed.stderr.includes(expected)
      console.log(`${killed ? 'KILLED' : 'SURVIVED'} rehearse-ok170/${file}:${index + 1} test=${id} baseline_exit=${baseline.status} guard_removed_exit=${removed.status}`)
      if (!killed) { console.log(`BASELINE ${baseline.stderr.trim()}\nREMOVED ${removed.stderr.trim()}`); failed = true }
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
        }
        code = code.replaceAll("'../recovery-image.mjs'", JSON.stringify(fileURLToPath(new URL('../recovery-image.mjs', 'file://' + source + '/'))))
        writeFileSync(join(mutant, name), code)
      }
      const harness = fileURLToPath(new URL('./guards.mjs', import.meta.url))
      const baseline = spawnSync(process.execPath, [harness, row.id], { encoding: 'utf8', timeout: 20000 })
      const removed = spawnSync(process.execPath, [harness, row.id, mutant], { encoding: 'utf8', timeout: 20000 })
      const killed = baseline.status === 0 && removed.status === 1 && removed.stderr.includes('AssertionError')
      console.log(`${killed ? 'KILLED' : 'SURVIVED'} rehearse-ok170/${site} test=${row.id} baseline_exit=${baseline.status} mutated_exit=${removed.status}`)
      if (!killed) { console.log(`BASELINE ${baseline.stderr.trim()}\nMUTATED ${removed.stderr.trim()}`); failed = true }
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
