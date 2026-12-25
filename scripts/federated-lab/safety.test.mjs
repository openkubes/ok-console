import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { createRedactor, stopProcessGroups } from './safety.mjs'

describe('federated lab credential redaction', () => {
  const redact = createRedactor(() => ['s3cret-password-value', 'JBSWY3DPEHPK3PXP'])
  it('removes generated secrets, JWTs, bearer values and credential fields from strings and objects', () => {
    const jwt = 'eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJhbGljZSJ9.c2lnbmF0dXJlLXZhbHVl'
    const text = redact(`login s3cret-password-value seed JBSWY3DPEHPK3PXP Authorization: Bearer abc.def token=xyz ${jwt}`)
    expect(text).not.toMatch(/s3cret|JBSWY3|abc\.def|xyz|eyJ/)
    const object = redact({ detail: { status: { token: 'opaque-token-1' } }, note: `Bearer ${jwt}` })
    expect(JSON.stringify(object)).not.toMatch(/opaque-token-1|eyJ/)
    expect(redact(undefined)).toBeUndefined()
    expect(redact('Forbidden: pods is forbidden')).toBe('Forbidden: pods is forbidden')
  })
})

describe('federated lab process cleanup', () => {
  const group = script => new Promise(resolve => { const child = spawn('sh', ['-c', script], { detached: true, stdio: 'ignore' }); child.once('spawn', () => resolve(child)) })
  const alive = pid => { try { process.kill(-pid, 0); return true } catch { return false } }
  it('stops a whole process group, including a grandchild that ignores SIGTERM, within the bound', async () => {
    const polite = await group('sleep 60 & wait')
    const stubborn = await group("trap '' TERM; (trap '' TERM; sleep 60) & while :; do sleep 1; done")
    await new Promise(resolve => setTimeout(resolve, 300))
    const started = Date.now()
    expect(await stopProcessGroups([polite.pid, stubborn.pid], { termMs: 1000, killMs: 2000 })).toEqual([])
    expect(Date.now() - started).toBeLessThan(4000)
    expect(alive(polite.pid) || alive(stubborn.pid)).toBe(false)
  }, 10_000)
})

describe('federated lab runner guards', () => {
  const runner = readFileSync('scripts/federated-lab/run.mjs', 'utf8')
  it('never builds into or deletes the checkout dist/', () => {
    expect(runner).not.toMatch(/ROOT\}dist|--emptyOutDir/)
    expect(runner).toMatch(/'--outDir', `\$\{app\}\/dist`/)
  })
  it('passes no generated credential or bearer token as a process argument', () => {
    expect(runner).not.toMatch(/'-e', `[A-Z_]*PASSWORD=|password=\$\{pw\.|'-H', `Authorization: Bearer/)
    expect(runner).toMatch(/--env-file/)
  })
  it('tracks kubectl children and cleans up on signals', () => {
    expect(runner).toMatch(/track\(spawn\('kubectl'/)
    expect(runner).toMatch(/for \(const signal of \['SIGINT', 'SIGTERM', 'SIGHUP'\]\)/)
  })
})

describe('federated lab restoration check', () => {
  const runner = readFileSync('scripts/federated-lab/run.mjs', 'utf8')
  it('fails on its own leftovers and reports, but does not fail on, other workstreams\' changes', () => {
    expect(runner).toMatch(/out\.baselineRestored = Boolean\(baseline\) && leftovers\.length === 0 && out\.processesRestored/)
    expect(runner).toMatch(/foreign changes during the run/)
  })
})

describe('federated lab failure reporting', () => {
  const runner = readFileSync('scripts/federated-lab/run.mjs', 'utf8')
  it('reports safe failure codes, never raw messages or log excerpts', () => {
    expect(runner).toMatch(/out\.error = failureCode\(error\)/)
    expect(runner).not.toMatch(/String\(error\?\.message \?\? error\)\.split/)
    expect(runner).not.toMatch(/\['bff\.log', 'producer\.log'\]/)
  })
  it('pins its openkubes inputs to one recorded commit', () => {
    expect(runner).toMatch(/OPENKUBES_COMMIT/)
    expect(runner).not.toMatch(/'show', `origin\/main:/)
  })
})

// A real failure-path run of the runner (fails right after the baseline, before anything is created). Needs the local
// lab tooling and the openkubes checkout, so it is skipped elsewhere (hosted CI).
const tool = name => { try { execFileSync('sh', ['-c', `command -v ${name}`], { stdio: 'ignore' }); return true } catch { return false } }
const openkubes = process.env.LAB_OPENKUBES_REPO ?? `${process.env.HOME}/Engineering/repos/OpenKubes/openkubes`
const labTools = tool('docker') && tool('kind') && existsSync(`${openkubes}/.git`)
// Non-mutating view of the checkout's dist/: entry names and modification times (or absence).
const distSnapshot = () => existsSync('dist') ? readdirSync('dist', { recursive: true }).sort().map(name => `${name}:${statSync(join('dist', String(name))).mtimeMs}`) : null
const canaryProcesses = canary => { try { return execFileSync('pgrep', ['-f', canary], { encoding: 'utf8' }).trim().split('\n').filter(Boolean) } catch { return [] } }
describe.skipIf(!labTools)('federated lab failure path (synthetic secret canary)', () => {
  it('keeps the canary out of the evidence, stops a descendant that outlives its group leader, restores, leaves dist/ untouched', () => {
    const canary = `canary-${randomBytes(12).toString('hex')}`
    const evidence = mkdtempSync(join(tmpdir(), 'okfed-probe-'))
    const distBefore = distSnapshot()
    try {
      const run = spawnSync(process.execPath, ['scripts/federated-lab/run.mjs', evidence], {
        env: { ...process.env, LAB_FAILURE_PROBE: 'true', LAB_CANARY: canary }, encoding: 'utf8', timeout: 120_000 })
      const result = readFileSync(join(evidence, 'result.json'), 'utf8')
      expect(run.status).toBe(1)
      expect(`${run.stdout}${run.stderr}${result}`).not.toContain(canary)
      expect(JSON.parse(result)).toMatchObject({ pass: false, probe: true, error: 'command-failed:sh:exit-3', processesRestored: true, baselineRestored: true })
      // The probe's leader exits first; its descendant (argv carries the canary) must not survive the run.
      expect(canaryProcesses(canary)).toEqual([])
      expect(distSnapshot()).toEqual(distBefore)
    } finally {
      for (const pid of canaryProcesses(canary)) { try { process.kill(Number(pid), 'SIGKILL') } catch { /* gone */ } }
      rmSync(evidence, { recursive: true, force: true })
    }
  }, 150_000)
})
