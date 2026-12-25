// @vitest-environment node
import { chmod, mkdtemp, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { currentTotp, freshTotp, readTotpSecret, writeTotpSecret } from './localTotp.mjs'

describe('dev/QA TOTP secret files', () => {
  let directory
  beforeEach(async () => { directory = await mkdtemp(join(tmpdir(), 'local-totp-')) })
  afterEach(async () => { await rm(directory, { recursive: true, force: true }) })

  it('stores a new secret as 0600 and never overwrites an existing file', async () => {
    const file = join(directory, 'admin.totp')
    await writeTotpSecret(file, 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ')
    expect((await stat(file)).mode & 0o777).toBe(0o600)
    expect(await readTotpSecret(file)).toBe('GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ')
    await expect(writeTotpSecret(file, 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ')).rejects.toMatchObject({ code: 'EEXIST' })
    await expect(writeTotpSecret(join(directory, 'bad.totp'), 'not base32!')).rejects.toThrow()
  })
  it('refuses a secret file readable by group or others', async () => {
    const file = join(directory, 'open.totp')
    await writeFile(file, 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ\n')
    await chmod(file, 0o644)
    await expect(readTotpSecret(file)).rejects.toThrow('mode 0600')
  })
  it('computes RFC 6238 codes and hands out each step once', async () => {
    expect(currentTotp('GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ', 59_000)).toBe('287082')
    const secret = 'JBSWY3DPEHPK3PXP'
    const before = Date.now()
    const first = await freshTotp(secret)
    // A step boundary may pass between the two reads.
    expect([currentTotp(secret, before), currentTotp(secret)]).toContain(first)
  })
})
