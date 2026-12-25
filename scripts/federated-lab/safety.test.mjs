import { spawn } from 'node:child_process'
import { readFileSync } from 'node:fs'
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
