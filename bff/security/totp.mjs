import { createHmac, timingSafeEqual } from 'node:crypto'

// RFC 6238 TOTP with the profile fixed by ADR-046 (standalone install): HMAC-SHA1, 6 digits, 30-second steps and
// ±1 step of clock skew. No other profile is accepted.
export const TOTP_PERIOD_MS = 30_000
export const TOTP_SECRET_BYTES = 20
const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'

export const base32Encode = (buffer) => {
  let bits = 0, value = 0, output = ''
  for (const byte of buffer) {
    value = (value << 8) | byte
    bits += 8
    while (bits >= 5) { output += ALPHABET[(value >>> (bits - 5)) & 31]; bits -= 5 }
  }
  if (bits > 0) output += ALPHABET[(value << (5 - bits)) & 31]
  return output
}

export const base32Decode = (text) => {
  const clean = typeof text === 'string' ? text.toUpperCase().replace(/[\s=-]/g, '') : ''
  if (!/^[A-Z2-7]+$/.test(clean)) throw new Error('Invalid base32 value.')
  let bits = 0, value = 0
  const bytes = []
  for (const char of clean) {
    value = (value << 5) | ALPHABET.indexOf(char)
    bits += 5
    if (bits >= 8) { bytes.push((value >>> (bits - 8)) & 255); bits -= 8 }
  }
  return Buffer.from(bytes)
}

export const totpStep = (nowMs) => Math.floor(nowMs / TOTP_PERIOD_MS)

// HOTP (RFC 4226) for one counter value: dynamic truncation to 6 decimal digits.
export const totpCode = (secret, step) => {
  const counter = Buffer.alloc(8)
  counter.writeBigUInt64BE(BigInt(step))
  const digest = createHmac('sha1', secret).update(counter).digest()
  const offset = digest[digest.length - 1] & 15
  return String((digest.readUInt32BE(offset) & 0x7fffffff) % 1_000_000).padStart(6, '0')
}

export const validTotpFormat = (code) => typeof code === 'string' && /^\d{6}$/.test(code)

// Returns the matched time step (current, previous or next) or null. Each candidate is compared in constant time.
// The caller refuses any step at or below the account's last accepted step (replay).
export const matchTotp = (secret, code, nowMs) => {
  if (!validTotpFormat(code)) return null
  const current = totpStep(nowMs)
  let matched = null
  for (const step of [current - 1, current, current + 1]) {
    if (timingSafeEqual(Buffer.from(totpCode(secret, step)), Buffer.from(code)) && matched === null) matched = step
  }
  return matched
}

export const otpauthUri = ({ issuer, account, secret }) => {
  const label = encodeURIComponent(`${issuer}:${account}`)
  return `otpauth://totp/${label}?secret=${secret}&issuer=${encodeURIComponent(issuer)}&algorithm=SHA1&digits=6&period=30`
}
