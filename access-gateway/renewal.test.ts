// @vitest-environment node
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { readAccessCredential, resetCredentialRenewal } from './profile.mjs'

const subject = 'system:serviceaccount:ok258-lab:gateway'
const audience = 'https://kubernetes.default.svc.cluster.local'
const token = (iat: number, exp: number, claims: Record<string, unknown> = {}) => ['e30', Buffer.from(JSON.stringify(
  { sub: subject, aud: [audience], iat, nbf: iat, exp, ...claims })).toString('base64url'), 'sig'].join('.')

describe('OK-261 worker credential renewal', () => {
  let directory: string
  let profile: { credentialFile: string, credentialSubject: string, credentialAudience: string }
  const at = (seconds: number) => seconds * 1000
  beforeEach(async () => {
    resetCredentialRenewal()
    directory = await mkdtemp(join(tmpdir(), 'ok261-renewal-'))
    profile = { credentialFile: join(directory, 'token'), credentialSubject: subject, credentialAudience: audience }
  })
  afterEach(async () => { await rm(directory, { recursive: true, force: true }) })

  it('does not renew while more than a third of the lifetime remains', async () => {
    const current = token(1000, 4600)
    await writeFile(profile.credentialFile, current)
    const renew = vi.fn()
    await expect(readAccessCredential(profile, at(3000), renew)).resolves.toBe(current)
    expect(renew).not.toHaveBeenCalled()
  })

  it('renews once near expiry, prefers the renewed credential and writes it back', async () => {
    const current = token(1000, 4600)
    await writeFile(profile.credentialFile, current)
    const renewed = token(3500, 7100)
    let finish: (value: string) => void = () => {}
    const renew = vi.fn(() => new Promise<string>(resolve => { finish = resolve }))
    vi.spyOn(Date, 'now').mockReturnValue(at(3500))
    // Within the last third: the current credential is still returned while a single renewal runs.
    await expect(readAccessCredential(profile, at(3500), renew)).resolves.toBe(current)
    await expect(readAccessCredential(profile, at(3501), renew)).resolves.toBe(current)
    expect(renew).toHaveBeenCalledTimes(1)
    expect(renew).toHaveBeenCalledWith(profile, current)
    finish(renewed)
    await vi.waitFor(async () => expect((await readFile(profile.credentialFile, 'utf8')).trim()).toBe(renewed))
    await expect(readAccessCredential(profile, at(3600), renew)).resolves.toBe(renewed)
    // The in-memory renewal survives a missing file (for example a read-only or replaced mount).
    await rm(profile.credentialFile)
    await expect(readAccessCredential(profile, at(3700), renew)).resolves.toBe(renewed)
  })

  it('rejects a renewed credential for another subject or a longer lifetime and keeps failing closed at expiry', async () => {
    const current = token(1000, 4600)
    await writeFile(profile.credentialFile, current)
    vi.spyOn(Date, 'now').mockReturnValue(at(4000))
    for (const bad of [token(4000, 7600, { sub: 'system:serviceaccount:other:gateway' }), token(4000, 11200)]) {
      resetCredentialRenewal()
      const renew = vi.fn(async () => bad)
      await readAccessCredential(profile, at(4000), renew)
      await vi.waitFor(() => expect(renew).toHaveBeenCalled())
      await new Promise(resolve => setTimeout(resolve, 10))
      expect((await readFile(profile.credentialFile, 'utf8')).trim()).toBe(current)
    }
    const failing = vi.fn(async () => { throw new Error('refused') })
    await readAccessCredential(profile, at(4500), failing)
    await expect(readAccessCredential(profile, at(4600), failing)).rejects.toThrow()
  })
})
