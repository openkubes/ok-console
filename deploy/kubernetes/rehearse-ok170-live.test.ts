// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, readFileSync, renameSync, symlinkSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { checkCloseCli, equalProducerCases, fakeLive, fixture, journalFixture, live, roundFive, roundFour, roundThree, roundTwo, loadFixtureConfig as loadLiveConfig } from './fixtures/ok170-rehearsal/live-cases.mjs'
import { sha256 } from './rehearse-ok170/common.mjs'
import { runLive, runOperator } from './rehearse-ok170/live.mjs'

// The operator fixture publishes its child's PID marker atomically: it writes a temporary file in the same directory,
// then renames it into place. A reader therefore sees no marker or a complete one, never a freshly created empty file.
const markerWrite = `printf '%s\\n' "$!" > "$1.tmp"`
const markerPublish = `mv -f "$1.tmp" "$1"`
// A marker is valid only when complete: one integer PID above 1 and a trailing newline. Anything else is not yet a PID.
const readPid = (path: string) => {
  let text: string
  try { text = readFileSync(path, 'utf8') }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw error }
  const pid = Number(/^([1-9]\d{0,9})\n$/.exec(text)?.[1])
  return Number.isSafeInteger(pid) && pid > 1 ? pid : undefined
}

function assertReadOnly(args: string[]) {
  if (args[0] === 'config') {
    expect(args.slice(0, 4)).toEqual(['config', 'view', '--minify', '-o'])
    expect(args).toHaveLength(5)
    expect(args[4]).toMatch(/^jsonpath=\{\.current-context\}/)
    expect(args[4]).not.toMatch(/users|token|client-key/)
    return
  }
  expect(args.slice(0, 2)).toEqual(['--context', 'ok-shared-admin@ok-shared'])
  const namespaced = args[2] === '-n'
  if (namespaced) expect(args.slice(2, 4)).toEqual(['-n', 'openkubes-console'])
  const start = namespaced ? 4 : 2
  if (args[start] === 'port-forward') {
    expect(namespaced).toBe(true)
    expect(args.slice(start)).toEqual(['port-forward', '--address', '127.0.0.1', expect.stringMatching(/^pod\/ok-console-ready-[ab]$/), ':8787'])
    return
  }
  expect(args.slice(start, start + 2)).toEqual(['--request-timeout=15s', 'get'])
  const rest = args.slice(start + 2)
  if (!namespaced) {
    expect(rest).toEqual(['namespace', 'kube-system', '-o', 'json'])
    return
  }
  const objects: Record<string, string[]> = {
    'deployment/ok-console': ['-o', 'json'],
    'deployment/observed-state-producer': ['-o', 'json'],
    'service/observed-state-producer': ['-o', 'json'],
    endpointslices: ['-l', 'kubernetes.io/service-name=observed-state-producer', '-o', 'json'],
    replicasets: ['-l', 'app=console', '-o', 'json'],
    pods: ['-l', 'app=console', '-o', 'json'],
  }
  expect(rest.slice(1)).toEqual(objects[rest[0]])
}

function printArgv(label: string, argv: string[][]) {
  for (const args of argv) assertReadOnly(args)
  console.log(label + ' BEGIN\n' + argv.map((args) => JSON.stringify(args)).join('\n') + '\n' + label + ' END')
}

describe('OK-170 live', () => {
  for (const [name, check] of Object.entries(equalProducerCases)) {
    it(name, async () => { await check({ runLive }) })
  }

  for (const [name, check] of Object.entries(roundFive)) {
    it(name, async () => { await check({ runLive }) })
  }

  for (const [name, check] of Object.entries(roundFour)) {
    it(name, async () => { await check({ runLive }) })
  }

  for (const [name, check] of Object.entries(roundTwo)) {
    it(name, async () => {
      const proof = await check({ runLive })
      if (!proof || !['refused-twice', 'colliding-reentry', 'expiry-without-extension', 'expiry-with-extension', 'forward-resume'].includes(name)) return
      printArgv('FAKE KUBECTL ' + name, proof.argv)
      console.log('FAKE APPLY ' + name + ' ' + JSON.stringify(proof.calls))
    })
  }

  for (const [name, check] of Object.entries(roundThree)) {
    it(name, async () => {
      const proof = await check({ runLive })
      if (!proof || !['refused-first', 'refused-after-producer', 'later-forward-stop', 'later-recovery-stop', 'restore-exit-original'].includes(name)) return
      printArgv('FAKE KUBECTL ' + name, proof.argv)
      console.log('FAKE APPLY ' + name + ' ' + JSON.stringify(proof.calls))
    })
  }

  it('persists 4.3 PENDING and exits 2 when standalone close is interrupted', async () => {
    await checkCloseCli(undefined)
  })

  it('runs the complete live sequence with a read-only kubectl executor', async () => {
    const proof = await fakeLive(runLive)
    expect(proof.result).toBeUndefined()
    expect(proof.closed).toBe(true)
    expect(proof.calls.map((call: string[]) => call[4])).toEqual([
      'P1_MANIFEST', 'C1_UPGRADE', 'SAME_EPOCH_CONTROL', 'SAME_EPOCH_RESTORE', 'WITHDRAW',
      'P0_MANIFEST', 'C0_ROLLBACK', 'P1_MANIFEST', 'C1_FORWARD', 'WITHDRAW_RESTORE',
    ])
    for (const call of proof.calls) expect(call.at(-1)).toBe('--apply')
    for (const args of proof.argv as string[][]) assertReadOnly(args)
    expect(proof.argv.filter((args: string[]) => args.includes('port-forward')).length).toBeGreaterThan(0)
    expect(proof.timeline.slice(0, 2)).toEqual(['GO G1', 'browser'])
    const rollback = proof.timeline.indexOf('C0_ROLLBACK')
    expect(proof.timeline.indexOf('P0_MANIFEST')).toBeLessThan(rollback - 1)
    expect(proof.timeline.slice(rollback - 1, rollback + 2)).toEqual(['park', 'C0_ROLLBACK', 'resume'])
    expect(Object.keys(proof.records)).toHaveLength(6)
    for (const gate of Object.values(proof.records)) {
      expect(gate.outcome).toBe('PASS')
      expect(gate.approval).toBe('GO ' + gate.gate + ' OK-170#fixture-approval')
      expect(JSON.stringify(gate)).not.toMatch(/FIXTURE-SECRET|"(?:handle|cookie|state|code|password|csrfToken)"\s*:/)
    }
    printArgv('FAKE KUBECTL ARGV', proof.argv)
    console.log('FAKE APPLY FULL ' + JSON.stringify(proof.calls))
  })

  it('has no transitive imports of the rehearsal write path', () => {
    const seen = new Set<string>()
    function visit(file: string) {
      expect(file).not.toMatch(/\/(?:seed|target|procedure|run|checks|cleanup)\.mjs$/)
      if (seen.has(file)) return
      seen.add(file)
      const source = readFileSync(file, 'utf8')
      for (const match of source.matchAll(/(?:\bfrom\s+|\bimport\s*(?:\(\s*)?|\bnew URL\(\s*)['"](\.{1,2}\/[^'"]+\.mjs)['"]/g)) {
        visit(resolve(dirname(file), match[1]))
      }
    }
    visit(fileURLToPath(live))
    expect([...seen].some((file) => file.endsWith('/session.mjs'))).toBe(true)
    expect([...seen].some((file) => file.endsWith('/session-runner/runner.mjs'))).toBe(true)
  })

  it.each([
    ['absent', (config: Record<string, unknown>) => { delete config.origin }],
    ['null', (config: Record<string, unknown>) => { config.oidc = null }],
    ['wrong type', (config: Record<string, unknown>) => { config.expectedServer = 443 }],
    ['extra field', (config: Record<string, unknown>) => { config.marker = 'excluded' }],
    ['foreign host', (config: Record<string, unknown>) => { config.origin = 'https://foreign.invalid' }],
    ['UID', (config: Record<string, unknown>) => { config.kubeSystemUid = 'foreign' }],
    ['context', (config: Record<string, unknown>) => { config.context = 'foreign' }],
    ['missing file', (config: Record<string, unknown>) => { config.ingressCaFile = '/missing-fixture-ca' }],
    ['manifest', (config: Record<string, unknown>) => { config.packageManifestSha256 = '0'.repeat(64) }],
  ])('refuses live config with %s', (_name, mutate) => {
    const f = fixture()
    try {
      mutate(f.config)
      f.writeConfig()
      expect(() => loadLiveConfig(f.configFile)).toThrow(/^STOP live-config /)
    } finally { f.close() }
  })

  it('refuses symlink files and duplicate roles', () => {
    const f = fixture()
    try {
      const link = join(f.root, 'link')
      symlinkSync(f.config.ingressCaFile, link)
      f.writeConfig({ ...f.config, ingressCaFile: link })
      expect(() => loadLiveConfig(f.configFile)).toThrow(/symlink/)
      f.writeConfig()
      const identity = { kind: 'unmapped', username: 'fixture-user', password: 'fixture-password' }
      writeFileSync(f.config.oidc.testIdentitiesFile, JSON.stringify([identity, { ...identity, username: 'second' }]))
      expect(() => loadLiveConfig(f.configFile)).toThrow(/one mapped/)
    } finally { f.close() }
  })

  it.each([
    { context: 'other-context' }, { server: 'https://other.invalid' }, { uid: 'foreign' },
    { states: { 'ok-console': 'C1_UPGRADE' } }, { states: { 'observed-state-producer-service': 'WITHDRAW' } },
    { unready: true }, { approval: () => 'GO another-GATE approval' }, { approval: () => undefined },
  ])('refuses before browser or operator for %j', async (options) => {
    const proof = await fakeLive(runLive, 'g1', options)
    expect(proof.result).toBeInstanceOf(Error)
    expect(proof.timeline).not.toContain('browser')
    expect(proof.calls).toEqual([])
  })

  it('reports operator failure and skips subsequent applies', async () => {
    const proof = await fakeLive(runLive, 'run', { fail: 'P1_MANIFEST' })
    expect(proof.result?.message).toMatch(/operator command failed/)
    expect(proof.calls).toHaveLength(1)
    expect(proof.records['g1.json'].outcome).toBe('STOP')
    expect(proof.records['g1.json'].applies[0].status).toBe(7)
    expect(proof.notices.some((line: string) => line.includes('Recovery E'))).toBe(true)
  })

  it('omits --apply and browser actions in dry mode', async () => {
    const proof = await fakeLive(runLive, 'g1', { noApply: true })
    expect(proof.result).toBeUndefined()
    expect(proof.calls).toHaveLength(2)
    expect(proof.calls.every((call: string[]) => call.length === 6)).toBe(true)
    expect(proof.timeline).not.toContain('browser')
    expect(proof.records['g1.json'].outcome).toBe('DRY')
  })

  it('uses only Ready Console Pods', async () => {
    const proof = await fakeLive(runLive, 'run', { podUnready: true })
    expect(proof.result?.message).toMatch(/session-console-ready-pods/)
    expect(proof.argv.some((arg: string[]) => arg.includes('port-forward'))).toBe(false)
    expect(proof.calls).toEqual([])
  })

  it('requires prior STOP for Recovery E and withdraws first', async () => {
    const denied = await fakeLive(runLive, 'recovery-e')
    expect(denied.result?.message).toMatch(/requires a recorded STOP.*H undo/)
    expect(denied.timeline).toEqual([])
    const ok = await fakeLive(runLive, 'recovery-e', { recoveryAuthorized: true })
    expect(ok.result).toBeUndefined()
    expect(ok.timeline.slice(0, 4)).toEqual(['GO RE', 'WITHDRAW', 'EMERGENCY_P_MANIFEST', 'browser'])
    expect(ok.calls.map((call: string[]) => call[4])).toEqual(['WITHDRAW', 'EMERGENCY_P_MANIFEST', 'EMERGENCY_C_MANIFEST', 'WITHDRAW_RESTORE'])
  })

  it('repairs an unready Console and stays withdrawn without old-context evidence', async () => {
    const proof = await fakeLive(runLive, 'recovery-e', { recoveryAuthorized: true, recoveryUnready: true })
    expect(proof.timeline.slice(0, 5)).toEqual(['GO RE', 'WITHDRAW', 'EMERGENCY_P_MANIFEST', 'EMERGENCY_C_MANIFEST', 'browser'])
    expect(proof.calls.map((call: string[]) => call[4])).toEqual(['WITHDRAW', 'EMERGENCY_P_MANIFEST', 'EMERGENCY_C_MANIFEST'])
    expect(proof.result?.message).toMatch(/remains withdrawn/)
    expect(proof.records['re.json']).toMatchObject({ applyOutcome: 'PASS', serviceRecovery: 'PASS', epochRejectionEvidence: 'INCONCLUSIVE' })
    printArgv('RECOVERY E CONSOLE UNREADY FAKE KUBECTL ARGV', proof.argv)
    console.log('FAKE APPLY CONSOLE UNREADY ' + JSON.stringify(proof.calls))
  })

  it.each(['fail', 'missing', 'exit'])('stops with a verifier status of %s', async (status) => {
    const proof = await fakeLive(runLive, 'g1', { verify: () => status })
    expect(proof.result?.message).toMatch(/verification failed/)
    expect(proof.calls.map((call: string[]) => call[4])).toEqual(['P1_MANIFEST'])
  })

  it('repairs the Console after a producer verification failure and keeps withdrawal', async () => {
    const proof = await fakeLive(runLive, 'recovery-e', { recoveryAuthorized: true, verify: (args: string[]) => args[1] === 'G0' ? 'fail' : 'pass' })
    expect(proof.calls.map((call: string[]) => call[4])).toEqual(['WITHDRAW', 'EMERGENCY_P_MANIFEST', 'EMERGENCY_C_MANIFEST'])
    expect(proof.records['re.json']).toMatchObject({ serviceRecovery: 'FAIL', epochRejectionEvidence: 'PASS' })
    expect(proof.notices).toContainEqual(expect.stringMatching(/Recovery E failed.*recovery owner/))
  })

  it('does not restore after an old context is accepted', async () => {
    const proof = await fakeLive(runLive, 'recovery-e', {
      recoveryAuthorized: true, browserFailure: (message: { expectation?: string }) => message.expectation === 'rejected',
    })
    expect(proof.calls.map((call: string[]) => call[4])).toEqual(['WITHDRAW', 'EMERGENCY_P_MANIFEST', 'EMERGENCY_C_MANIFEST'])
    expect(proof.records['re.json']).toMatchObject({ serviceRecovery: 'PASS', epochRejectionEvidence: 'FAIL' })
  })

  it('requires the matching retry state', async () => {
    const denied = await fakeLive(runLive, 'recovery-e', { recoveryAuthorized: true, recovery: 'retry' })
    expect(denied.result?.message).toMatch(/retry requires/)
    const proof = await fakeLive(runLive, 'recovery-e', {
      recoveryAuthorized: true, recovery: 'retry', states: { 'ok-console': 'EMERGENCY_C_MANIFEST', 'observed-state-producer-service': 'WITHDRAW' },
    })
    expect(proof.result).toBeUndefined()
    expect(proof.calls.map((call: string[]) => call[4])).toEqual(['EMERGENCY_P_MANIFEST', 'EMERGENCY_C_RETRY', 'WITHDRAW_RESTORE'])
  })

  it('runs bootstrap without parking, and re-enters at the next approved artifact', async () => {
    const proof = await fakeLive(runLive, 'recovery-e', { recoveryAuthorized: true, recovery: 'bootstrap' })
    expect(proof.calls.map((call: string[]) => call[4])).toEqual([
      'WITHDRAW', 'EMERGENCY_P_MANIFEST', 'EMERGENCY_C_MANIFEST', 'recovery/bootstrap-deployment', 'recovery/post-recovery-deployment', 'WITHDRAW_RESTORE',
    ])
    expect(proof.timeline).not.toContain('park')
    const states = {
      'ok-console': 'recovery/bootstrap-deployment',
      'observed-state-producer': 'EMERGENCY_P_MANIFEST',
      'observed-state-producer-service': 'WITHDRAW',
    }
    const resumed = await fakeLive(runLive, 'recovery-e', { recoveryAuthorized: true, recovery: 'bootstrap', states })
    expect(resumed.calls.map((call: string[]) => call[4])).toEqual(['recovery/post-recovery-deployment'])
    expect(resumed.records['re.json']).toMatchObject({ serviceRecovery: 'PASS', epochRejectionEvidence: 'INCONCLUSIVE' })
    const denied = await fakeLive(runLive, 'recovery-e', { recoveryAuthorized: true, recovery: 'bootstrap', states: { ...states, 'observed-state-producer-service': 'ORIGINAL' } })
    expect(denied.result?.message).toMatch(/bootstrap re-entry requires/)
    expect(denied.calls.map((call: string[]) => call[4])).toEqual(['WITHDRAW'])
  })

  it('binds verification to each exact intermediate pair and checks before restore', async () => {
    const proof = await fakeLive(runLive)
    expect(proof.result).toBeUndefined()
    expect(proof.verifies.map((call: string[]) => call.slice(1, 5))).toEqual([
      ['G0', 'P1_MANIFEST', 'ORIGINAL', 'post-apply'],
      ['C1_UPGRADE', 'P1_MANIFEST', 'ORIGINAL', 'post-apply'],
      ['SAME_EPOCH_CONTROL', 'P1_MANIFEST', 'ORIGINAL', 'post-apply'],
      ['SAME_EPOCH_RESTORE', 'P1_MANIFEST', 'ORIGINAL', 'post-apply'],
      ['SAME_EPOCH_RESTORE', 'P0_MANIFEST', 'WITHDRAW', 'post-apply'],
      ['C0_ROLLBACK', 'P0_MANIFEST', 'WITHDRAW', 'post-apply'],
      ['C0_ROLLBACK', 'P1_MANIFEST', 'WITHDRAW', 'post-apply'],
      ['C1_FORWARD', 'P1_MANIFEST', 'WITHDRAW', 'post-apply'],
      ['C1_FORWARD', 'P1_MANIFEST', 'WITHDRAW', 'pre-restore'],
    ])
  })

  it.each([
    ['ok-shared', 'ok-shared-admin@ok-shared', 'https://192.0.2.12:6443', 'fixture-rehearsal-system'],
    ['ok170-rehearsal', 'ok170-rehearsal-admin@ok170-rehearsal', 'https://api.example.invalid:6443', 'fixture-shared-system'],
  ])('rejects mixed profile pins for %s', (target, context, expectedServer, kubeSystemUid) => {
    const f = fixture()
    try {
      f.writeConfig({ ...f.config, target, context, expectedServer, kubeSystemUid })
      expect(() => loadLiveConfig(f.configFile)).toThrow(/target pins/)
    } finally { f.close() }
  })

  it('checks the private API server against the active kubeconfig', async () => {
    const proof = await fakeLive(runLive, 'g1', { server: 'https://198.51.100.12:6443' })
    expect(proof.result?.message).toMatch(/context, server or TLS mismatch/)
    expect(proof.calls).toEqual([])
  })

  it('admits a pinned rehearsal profile into the same orchestrator', async () => {
    const proof = await fakeLive(runLive, 'g1', {
      configure: (config: ReturnType<typeof fixture>['config']) => Object.assign(config, {
        target: 'ok170-rehearsal', context: 'ok170-rehearsal-admin@ok170-rehearsal',
        expectedServer: 'https://192.0.2.12:6443', ingressAddress: '192.0.2.13', kubeSystemUid: 'fixture-rehearsal-system',
      }),
    })
    expect(proof.result).toBeUndefined()
    expect(proof.calls).toHaveLength(2)
  })

  it('records newly reviewed tool digests across a same-window restart', async () => {
    const replacement = '#!/bin/sh\nexit 98\n'
    const sum = sha256(replacement)
    const proof = await fakeLive(runLive, 'g2', {
      predecessor: 'G1',
      states: { 'ok-console': 'C1_UPGRADE', 'observed-state-producer': 'P1_MANIFEST' },
      prepare: (config: Parameters<typeof journalFixture>[0]) => {
        for (const key of ['applyCommand', 'verifyCommand']) {
          writeFileSync(config[key], replacement)
          config[key + 'Sha256'] = sum
        }
      },
    })
    expect(proof.result).toBeUndefined()
    expect(proof.records['g1.json'].applyCommandSha256).not.toBe(sum)
    expect(proof.records['g2-control.json']).toMatchObject({ applyCommandSha256: sum, verifyCommandSha256: sum })
    expect(proof.notices[0]).toBe('applyCommand sha256=' + sum + ' verifyCommand sha256=' + sum)
  })

  it('keeps dry and refusal evidence from blocking a later apply attempt', async () => {
    const proof = await fakeLive(runLive, 'g1', {
      prepare: (config: Parameters<typeof journalFixture>[0]) => {
        journalFixture(config, { mode: 'dry', outcome: 'DRY' })
        journalFixture(config, { g1Started: false, extra: { approval: undefined } })
      },
    })
    expect(proof.result).toBeUndefined()
    expect(proof.journal.filter(({ kind }: { kind: string }) => kind === 'gate')).toHaveLength(3)
  })

  it('accepts an unresolved deploy attempt as a recovery trigger', async () => {
    const proof = await fakeLive(runLive, 'recovery-e', {
      prepare: (config: Parameters<typeof journalFixture>[0]) => journalFixture(config, { kind: 'attempt', extra: { artifact: 'P1_MANIFEST' } }),
    })
    expect(proof.result).toBeUndefined()
    expect(proof.calls[0][4]).toBe('WITHDRAW')
  })

  it('checks convergence separately from tool startup overhead and requires status', async () => {
    const proof = await fakeLive(runLive, 'g1', { applyOverhead: 25000, applyElapsed: (artifact: string) => artifact === 'C1_UPGRADE' ? 280000 : 20000 })
    expect(proof.result).toBeUndefined()
    const missing = await fakeLive(runLive, 'g1', { omitStatus: true })
    expect(missing.result?.message).toMatch(/invalid apply status/)
  })

  it('requires a standalone predecessor and keeps the full post-GO idle wait', async () => {
    const states = { 'ok-console': 'C1_UPGRADE', 'observed-state-producer': 'P1_MANIFEST' }
    const refused = await fakeLive(runLive, 'g2', { states })
    expect(refused.result?.message).toMatch(/same-window apply PASS/)
    const proof = await fakeLive(runLive, 'g2', { states, predecessor: 'G1', goElapsed: 3600000 })
    expect(proof.result).toBeUndefined()
    expect(proof.timeline.slice(0, 3)).toEqual(['GO G2-control', 'browser', 'fresh-login'])
    expect(proof.waits).toEqual([expect.any(Number)])
    expect(proof.waits[0]).toBeGreaterThan(899000)
  })

  it('waits the full closing TTL when a durable pending OIDC record has no start timestamp', async () => {
    const proof = await fakeLive(runLive, 'close', { prepare: (config: Parameters<typeof journalFixture>[0]) => journalFixture(config, { kind: 'oidc' }) })
    expect(proof.result).toBeUndefined()
    expect(proof.waits).toEqual([300000])
    expect(proof.argv).toEqual([])
  })

  it('kills an interrupted operator process group before returning', async () => {
    const f = fixture()
    const mark = join(f.root, 'child.pid')
    const script = join(f.root, 'process-group')
    writeFileSync(script, `#!/bin/sh
trap 'wait; exit 8' TERM
sleep 120 &
${markerWrite}
${markerPublish}
wait
`, { mode: 0o700 })
    const controller = new AbortController()
    const running = runOperator(script, [mark], { signal: controller.signal, grace: 500, timeout: 2000 })
    // Process group, start time and command line: a reused PID never matches, so the fallback below cannot reach an
    // unrelated process.
    const identity = (pid: number) => {
      const ps = spawnSync('ps', ['-o', 'pgid=,lstart=,args=', '-p', String(pid)], { encoding: 'utf8', timeout: 5000 })
      return ps.status === 0 && !ps.error ? ps.stdout.trim() || undefined : undefined
    }
    let published: { pid: number, identity: string } | undefined
    try {
      // Wait, within the existing bound, for a valid PID rather than for the file to exist.
      await expect.poll(() => readPid(mark) ?? 0, { timeout: 1000 }).toBeGreaterThan(1)
      const pid = readPid(mark)!
      expect(pid).toBeGreaterThan(1)
      const owned = identity(pid)
      expect(owned).toMatch(/sleep 120$/)
      published = { pid, identity: owned! }
      controller.abort()
      expect(await running).toBeNull()
      const hasExited = (pid: number) => {
        try { process.kill(pid, 0) }
        catch (error) { if ((error as NodeJS.ErrnoException).code === 'ESRCH') return true; throw error }
        // Without procfs (macOS), ask ps. Fail closed: only a zombie state or a confirmed ESRCH counts as exited, and a
        // ps execution failure is surfaced rather than accepted as cleanup.
        if (!existsSync('/proc')) {
          const ps = spawnSync('ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf8', timeout: 5000 })
          if (ps.error) throw ps.error
          const state = ps.stdout.trim()
          if (ps.status === 0 && state) return state.startsWith('Z')
          if (ps.status !== 1 || state) throw new Error('ps failed with status ' + ps.status)
          try { process.kill(pid, 0) }
          catch (error) { if ((error as NodeJS.ErrnoException).code === 'ESRCH') return true; throw error }
          return false
        }
        let stat: string
        try { stat = readFileSync('/proc/' + pid + '/stat', 'utf8') }
        catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return true; throw error }
        const [state] = stat.slice(stat.lastIndexOf(') ') + 2).split(' ')
        return state === 'Z' || state === 'X'
      }
      expect(hasExited(pid)).toBe(true)
    } finally {
      controller.abort()
      try { await running } finally {
        try {
          // After the assertions, and only if the identified test-owned child is still alive (a failing or mutated run).
          if (published && identity(published.pid) === published.identity) process.kill(published.pid, 'SIGKILL')
        } finally { f.close() }
      }
    }
  })

  it('never reads a PID marker before it is complete (publication race)', async () => {
    const f = fixture()
    const mark = join(f.root, 'race.pid')
    try {
      // The observed failure: the shell had created the marker but not yet written it. Number('') was 0.
      writeFileSync(mark, '')
      expect(readPid(mark)).toBeUndefined()
      for (const text of ['4242', '0\n', '1\n', '-5\n', 'x\n', '42\n43\n', ' 42\n']) {
        writeFileSync(mark, text)
        expect(readPid(mark)).toBeUndefined()
      }
      // The bounded wait keeps polling through the incomplete state and resolves to the published PID.
      writeFileSync(mark, '')
      const later = setTimeout(() => { writeFileSync(mark + '.tmp', '4242\n'); renameSync(mark + '.tmp', mark) }, 100)
      try { await expect.poll(() => readPid(mark) ?? 0, { timeout: 1000 }).toBe(4242) } finally { clearTimeout(later) }
    } finally { f.close() }
  })

  it('publishes the operator PID marker atomically: absent until complete', async () => {
    const f = fixture()
    const mark = join(f.root, 'gated.pid')
    const written = join(f.root, 'written')
    const go = join(f.root, 'go')
    const script = join(f.root, 'publish')
    // The fixture's exact write and rename, gated in between so the boundary is observed deterministically. The gate
    // itself is bounded: unreleased, the publisher gives up after about 3 s, before the test's own deadlines.
    writeFileSync(script, `#!/bin/sh
true &
${markerWrite}
: > "$2"
end=$(($(date +%s) + 3))
while [ ! -e "$3" ]; do [ "$(date +%s)" -ge "$end" ] && exit 9; sleep 0.01; done
${markerPublish}
`, { mode: 0o700 })
    // Its own process group, so cleanup reaches the whole test-owned tree; every wait below has a deadline.
    const child = spawn(script, [mark, written, go], { stdio: 'ignore', detached: true })
    const exited = new Promise<{ code: number | null, signal: NodeJS.Signals | null } | { error: Error }>(resolve => {
      child.once('error', error => resolve({ error }))
      child.once('close', (code, signal) => resolve({ code, signal }))
    })
    const within = <T,>(promise: Promise<T>, ms: number, what: string) => {
      let timer: NodeJS.Timeout | undefined
      return Promise.race([promise, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(what + ' did not finish within ' + ms + ' ms')), ms) })])
        .finally(() => clearTimeout(timer))
    }
    const groupAlive = (pgid: number) => {
      try { process.kill(-pgid, 0); return true }
      catch (error) { if ((error as NodeJS.ErrnoException).code === 'ESRCH') return false; throw error }
    }
    // On every path, within one 3 s deadline: kill whatever remains of the publisher's process group, await its exit,
    // and verify the group is gone. Without a PID (spawn failed) nothing is signalled and the spawn error is kept.
    // Worst case: 1 s marker wait + 4 s release wait + 3 s cleanup = 8 s, inside the 10 s test limit.
    const cleanup = async () => {
      const deadline = Date.now() + 3000
      const pgid = child.pid
      if (pgid && groupAlive(pgid)) {
        try { process.kill(-pgid, 'SIGKILL') }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error }
      }
      await within(exited, Math.max(1, deadline - Date.now()), 'publisher cleanup')
      if (pgid) await expect.poll(() => groupAlive(pgid), { timeout: Math.max(1, deadline - Date.now()) }).toBe(false)
    }
    try {
      await expect.poll(() => existsSync(written), { timeout: 1000 }).toBe(true)
      expect(existsSync(mark)).toBe(false)
      expect(readPid(mark)).toBeUndefined()
      expect(existsSync(mark + '.tmp')).toBe(true)
      writeFileSync(go, '')
      expect(await within(exited, 4000, 'the released publisher')).toEqual({ code: 0, signal: null })
      expect(readPid(mark)).toBeGreaterThan(1)
      expect(existsSync(mark + '.tmp')).toBe(false)
    } finally {
      try { await cleanup() } finally { f.close() }
    }
  }, 10000)
})
