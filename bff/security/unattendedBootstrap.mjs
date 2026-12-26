// Unattended first administrator (founder decision 2026-12-25): the Helm `identity.local.bootstrap.existingSecret`
// alternative to the attended `bootstrap-admin` for GitOps installations. The installer's authority is the Secret it
// referenced. The Secret holds `username` and `password` and is mounted read-only into the Console container only.
// The step reuses the one-time `initialize` of LocalIdentity under its durable lock: the same refusal once any
// administrator exists, the same password rules, the first account becomes the Super Admin, the audit record
// (actor bootstrap, reason, host) is written in the same transaction, and TOTP enrolment is forced at first sign-in.
// Once the installation is initialized the Secret is ignored for good. It can then be deleted, because the mount is optional.
// The password is never logged, returned or kept after the call. Problems produce fixed messages only.
import { readFile as defaultReadFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'

export const UNATTENDED_REASON = 'Unattended first administrator from the Helm existingSecret'

export class UnattendedBootstrapError extends Error {}

// A Secret written by tooling often ends with one newline; nothing else is trimmed.
const value = bytes => String(bytes).replace(/\r?\n$/, '')

export async function unattendedBootstrap({ identity, pool, directory, scope, authorizationRevision, host = 'unknown',
  readFile = defaultReadFile, log = event => console.log(JSON.stringify(event)) }) {
  const state = await pool.query(`SELECT s.initialized OR EXISTS (SELECT 1 FROM ok_identity.accounts WHERE administrator) AS done
    FROM ok_identity.state s WHERE s.singleton`)
  if (state.rows[0]?.done !== false) {
    log({ event: 'LOCAL_BOOTSTRAP_SECRET_IGNORED', reason: 'initialized' })
    return 'initialized'
  }
  let username, password
  try {
    [username, password] = await Promise.all(['username', 'password'].map(async name => value(await readFile(`${directory}/${name}`, 'utf8'))))
  } catch {
    throw new UnattendedBootstrapError('The bootstrap Secret must contain the keys username and password.')
  }
  const context = { subject: { id: 'bootstrap', method: 'Bootstrap' }, scope, permissions: ['local.users.initialize'], authorizationRevision }
  try {
    const result = await identity.manage('initialize', context, { username, password }, `bootstrap-secret-${randomUUID()}`,
      { reason: UNATTENDED_REASON, host: String(host).slice(0, 256) || 'unknown' })
    log({ event: 'LOCAL_BOOTSTRAP_INITIALIZED', source: 'existingSecret' })
    return result?.user ? 'created' : 'initialized'
  } catch (error) {
    // Another replica initialized first: the same outcome as an earlier run.
    if (error?.status === 409) { log({ event: 'LOCAL_BOOTSTRAP_SECRET_IGNORED', reason: 'initialized' }); return 'initialized' }
    throw new UnattendedBootstrapError(error?.status === 400
      ? 'The bootstrap Secret needs a username of 3-32 characters [a-z0-9._-] and a password of at least 15 characters.'
      : 'The first administrator could not be created from the bootstrap Secret.')
  } finally {
    password = ''
  }
}
