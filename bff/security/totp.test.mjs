// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { base32Decode, base32Encode, matchTotp, otpauthUri, totpCode, totpStep, validTotpFormat } from './totp.mjs'

// RFC 6238 Appendix B (SHA-1 seed), truncated to the 6 digits this profile uses.
const SEED = Buffer.from('12345678901234567890')
const VECTORS = [[59, '287082'], [1111111109, '081804'], [1111111111, '050471'], [1234567890, '005924'], [2000000000, '279037'], [20000000000, '353130']]

describe('RFC 6238 TOTP', () => {
  it.each(VECTORS)('matches the RFC vector at T=%i', (seconds, code) => {
    expect(totpCode(SEED, totpStep(seconds * 1000))).toBe(code)
  })
  it('round-trips RFC 4648 base32', () => {
    expect(base32Encode(SEED)).toBe('GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ')
    expect(base32Decode('gezd gnbv-gy3t qojq gezdgnbvgy3tqojq')).toEqual(SEED)
    expect(() => base32Decode('GEZD1')).toThrow()
  })
  it('accepts the current step and ±1, nothing further, and returns the matched step', () => {
    const now = 1111111111 * 1000
    const step = totpStep(now)
    for (const offset of [-1, 0, 1]) expect(matchTotp(SEED, totpCode(SEED, step + offset), now)).toBe(step + offset)
    for (const offset of [-3, -2, 2, 3]) expect(matchTotp(SEED, totpCode(SEED, step + offset), now)).toBeNull()
  })
  it('refuses malformed codes', () => {
    for (const code of [undefined, null, 287082, '', '28708', '2870820', '28708a', ' 287082']) {
      expect(validTotpFormat(code)).toBe(false)
      expect(matchTotp(SEED, code, 59_000)).toBeNull()
    }
  })
  it('builds a standard otpauth URI', () => {
    expect(otpauthUri({ issuer: 'OpenKubes Console', account: 'admin-one', secret: 'ABC' }))
      .toBe('otpauth://totp/OpenKubes%20Console%3Aadmin-one?secret=ABC&issuer=OpenKubes%20Console&algorithm=SHA1&digits=6&period=30')
  })
})
