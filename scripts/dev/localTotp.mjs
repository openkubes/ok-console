#!/usr/bin/env node
// Dev/QA helper for mandatory Local TOTP. A Local account's authenticator secret lives in a 0600 file (base32, one line)
// that only the operator's account can read; codes are computed from it. Never commit or log the file or a code.
//
//   node scripts/dev/localTotp.mjs code <secret-file>    print the current 6-digit code
//   node scripts/dev/localTotp.mjs save <secret-file>    read a base32 secret from stdin and store it (0600, new file)
//
// Automation (labs, e2e) signs in with signInWithTotp(): it enrols the account on its first sign-in, stores the secret
// in the given file and waits for a fresh time step, because the Console accepts each step only once.
import { chmod, readFile, stat, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { setTimeout as sleep } from 'node:timers/promises'
import { TOTP_PERIOD_MS, base32Decode, totpCode, totpStep } from '../../bff/security/totp.mjs'

export const readTotpSecret = async (file) => {
  const info = await stat(file)
  if (!info.isFile() || (info.mode & 0o077) !== 0) throw new Error(`${file} must be a regular file with mode 0600.`)
  const secret = (await readFile(file, 'utf8')).trim()
  base32Decode(secret)
  return secret
}

export const writeTotpSecret = async (file, secret) => {
  base32Decode(secret)
  await writeFile(file, `${secret}\n`, { mode: 0o600, flag: 'wx' })
  await chmod(file, 0o600)
}

export const currentTotp = (secret, now = Date.now()) => totpCode(base32Decode(secret), totpStep(now))

// One code per time step and secret in this process: waits for the next step when the current one was already used
// (sign-in, enrolment confirmation), so consecutive sign-ins never replay a step.
const used = new Map()
export const freshTotp = async (secret) => {
  let step = totpStep(Date.now())
  if (used.get(secret) >= step) {
    await sleep((used.get(secret) + 1) * TOTP_PERIOD_MS - Date.now() + 200)
    step = totpStep(Date.now())
  }
  used.set(secret, step)
  return totpCode(base32Decode(secret), step)
}

// post(path, body) sends a same-origin JSON POST with the client's cookies and CSRF token and resolves to the JSON body
// (rejecting on a non-2xx status). Returns the final login response (the session projection).
export const signInWithTotp = async (post, { username, password, secretFile }) => {
  const existing = await readTotpSecret(secretFile).catch((error) => { if (error.code === 'ENOENT') return undefined; throw error })
  const login = async (secret) => post('/api/console/v0/local-identity/login', { username, password, ...(secret ? { code: await freshTotp(secret) } : {}) })
  const first = await login(existing)
  if (first?.mfaEnrolmentRequired !== true) return first
  if (existing) throw new Error(`${username} has no confirmed authenticator although ${secretFile} exists; remove the stale file after an MFA reset.`)
  const { secret } = await post('/api/console/v0/local-identity/mfa-enrol', {})
  await writeTotpSecret(secretFile, secret)
  await post('/api/console/v0/local-identity/mfa-confirm', { code: await freshTotp(secret) })
  return login(secret)
}

const run = async () => {
  const [command, file, ...rest] = process.argv.slice(2)
  if (!['code', 'save'].includes(command) || !file || rest.length) throw new Error('Usage: localTotp.mjs code|save <secret-file>')
  if (command === 'code') {
    process.stdout.write(`${currentTotp(await readTotpSecret(file))}\n`)
    return
  }
  const chunks = []
  for await (const chunk of process.stdin) chunks.push(chunk)
  await writeTotpSecret(file, Buffer.concat(chunks).toString('utf8').trim().replace(/\s/g, '').toUpperCase())
  process.stdout.write(`Stored the authenticator secret in ${file} (0600).\n`)
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  run().catch((error) => { process.stderr.write(`${error.message}\n`); process.exitCode = 1 })
}
