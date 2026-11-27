// Run in the same gates container as the deployment suite. No cluster calls.
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { cases, source } from './guards.mjs'
const dir = mkdtempSync(join(tmpdir(), 'ok170-mutations-'))
let failed = false
const selected = process.argv.slice(2)
const matches = (id) => !selected.length || selected.includes(id)
try {
  const guards = []
  for (const file of ['config.mjs', 'target.mjs', 'packages.mjs', 'seed.mjs']) {
    const lines = readFileSync(join(source, file), 'utf8').split('\n')
    lines.forEach((line, index) => {
      const match = /\/\/ guard: ([\w-]+)/.exec(line)
      if (match) guards.push({ file, index, id: match[1] })
    })
  }
  // Regressions that change a call argument or insertion position rather than remove a guard.
  const variants = [
    ['seed-default-check', 'seed.mjs', 'checkTarget(config, { setup: true, run, inherited })', 'checkTarget(config, { setup: true, run: (...args) => run(...args), inherited })', 'r4-default-seed'],
    ['seed-default-absent', 'seed.mjs', 'assertSetupAbsent(config, rendered, run)', 'assertSetupAbsent(config, rendered, (...args) => run(...args))', 'r4-default-seed'],
    ['seed-default-marker', 'seed.mjs', 'createMarker(config, nonce, recordPath, run)', 'createMarker(config, nonce, recordPath, (...args) => run(...args))', 'r4-default-seed'],
    ['target-timeout-duplicate', 'target.mjs', "if (!bounded.slice(0, flagEnd).some((arg) => arg === '--request-timeout' || arg.startsWith('--request-timeout=')))", 'if (true)', 'target-request-timeout'],
    ['target-timeout-separator', 'target.mjs', 'const flagEnd = separator < 0 ? bounded.length : separator', 'const flagEnd = bounded.length', 'target-request-timeout'],
  ].map(([id, file, before, replacement, testId]) => {
    const lines = readFileSync(join(source, file), 'utf8').split('\n')
    const index = lines.findIndex((line) => line.includes(before))
    if (index < 0) throw new Error(`missing mutation site ${id}`)
    return { id, file, index, replacement: lines[index].replace(before, replacement), testId }
  })
  const mutations = [...guards, ...variants]
  for (const { file, index, id, replacement, testId = id } of mutations.filter((g) => matches(g.id))) {
    if (!replacement && !cases.some((item) => item.id === id)) throw new Error(`missing negative case ${id}`)
    const mutant = join(dir, id)
    mkdirSync(mutant)
    for (const name of ['config.mjs', 'target.mjs', 'packages.mjs', 'seed.mjs']) {
      let lines = readFileSync(join(source, name), 'utf8').split('\n')
      // A closing brace belongs to the preceding block, not the removed guard.
      if (name === file) lines[index] = replacement ?? (/^\s*} else if/.test(lines[index]) ? '    }' : '')
      // Preserve imports from the immutable shared parser in this disposable tree.
      lines = lines.map((line) => line.replace("'../recovery-image.mjs'", JSON.stringify(fileURLToPath(new URL('../recovery-image.mjs', 'file://' + source + '/')))))
      writeFileSync(join(mutant, name), lines.join('\n'))
    }
    const harness = fileURLToPath(new URL('./guards.mjs', import.meta.url))
    const baseline = spawnSync(process.execPath, [harness, testId], { encoding: 'utf8' })
    const removed = spawnSync(process.execPath, [harness, testId, mutant], { encoding: 'utf8' })
    const killed = baseline.status === 0 && removed.status === 1 && removed.stderr.includes('AssertionError')
    console.log(`${killed ? 'KILLED' : 'FAIL'} rehearse-ok170/${file}:${index + 1} test=${id} baseline_exit=${baseline.status} guard_removed_exit=${removed.status}`)
    if (!killed) { console.log(`BASELINE ${baseline.stderr.trim()}\nREMOVED ${removed.stderr.trim()}`); failed = true }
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
    for (const name of ['config.mjs', 'target.mjs', 'packages.mjs', 'seed.mjs']) {
      let code = readFileSync(join(source, name), 'utf8')
      const lines = code.split('\n')
      const index = lines.findIndex((line) => line.includes(`// guard: ${id}`))
      if (index >= 0) { site = `${name}:${index + 1}`; lines[index] = lines[index].replace(condition, 'false'); code = lines.join('\n') }
      code = code.replaceAll("'../recovery-image.mjs'", JSON.stringify(fileURLToPath(new URL('../recovery-image.mjs', 'file://' + source + '/'))))
      writeFileSync(join(mutant, name), code)
    }
    const result = spawnSync(process.execPath, [fileURLToPath(new URL('./guards.mjs', import.meta.url)), id, mutant], { encoding: 'utf8' })
    const killed = result.status === 1 && result.stderr.includes('AssertionError')
    console.log(`${killed ? 'KILLED' : 'FAIL'} ${site} partial-condition=${condition} test=${id} exit=${result.status}`)
    if (!killed) { console.log(result.stderr); failed = true }
  }
  // Detect orphaned test names as well as guards without tests.
  if (guards.length !== cases.length) throw new Error('guard/case inventory mismatch')
  console.log(`GUARD_REMOVAL ${mutations.filter((g) => matches(g.id)).length} sites ${failed ? 'FAIL' : 'PASS'}`)
} finally { rmSync(dir, { recursive: true, force: true }) }
process.exitCode = failed ? 1 : 0
