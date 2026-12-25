#!/usr/bin/env node
// Attended first administrator (ADR-046 amendment, standalone install). Run inside the Console pod:
//   kubectl exec -it <console-pod> -- node bff/cli/bootstrapAdmin.mjs --reason "Initial installation"
// Authority is the operator's own pods/exec permission. The command connects to PostgreSQL with the pod's own
// configuration, reads the username and password from a protected terminal prompt (never argv, environment or files),
// performs the one-time initialize under the durable identity lock, refuses when any administrator exists and writes
// the audit record (actor bootstrap, reason, host) in the same transaction. The new administrator enrols TOTP at first
// sign-in. Offline recovery is not offered here; it keeps using the exceptional Bootstrap path.
import { hostname } from 'node:os'
import { resolve } from 'node:path'
import { randomUUID } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import pg from 'pg'
import { LocalIdentity } from '../security/localIdentity.mjs'
import { postgresConnection } from '../security/runtime.mjs'
import { protectedPrompt as defaultPrompt } from './localIdentityTransport.mjs'

export const BOOTSTRAP_ACTOR = 'bootstrap'
const USAGE = 'Usage: bootstrap-admin --reason "<operational reason>"'

export class BootstrapAdminError extends Error {}

export const parseArguments = (args) => {
  if (args.length !== 2 || args[0] !== '--reason') throw new BootstrapAdminError(USAGE)
  const reason = args[1].trim()
  if (reason.length < 3 || reason.length > 256 || [...reason].some((c) => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127)) throw new BootstrapAdminError('The --reason must be 3 to 256 printable characters.')
  return { reason }
}

// io is injectable for tests; production uses the real terminal, environment and pg.
export const bootstrapAdmin = async (args, { env = process.env, stdin = process.stdin, stdout = process.stdout, prompt = defaultPrompt,
  poolFactory = (configuration) => new pg.Pool(configuration), host = hostname() } = {}) => {
  const { reason } = parseArguments(args)
  if (!stdin.isTTY || !stdout.isTTY) throw new BootstrapAdminError('An attended terminal is required (kubectl exec -it).')
  const environmentId = env.OK_CONSOLE_ENVIRONMENT_ID
  const tenantId = env.OK_CONSOLE_TENANT_ID
  if (!environmentId || !tenantId || !env.OK_CONSOLE_AUTHORIZATION_REVISION) throw new BootstrapAdminError('The Console environment is not configured.')
  const { connectionString, ssl } = await postgresConnection(env)
  const pool = poolFactory({ connectionString, ssl, max: 1, connectionTimeoutMillis: 5_000, query_timeout: 15_000, statement_timeout: 10_000 })
  const scope = { environmentId, tenantIds: [tenantId] }
  // initialize only: no sign-in, session or TOTP operation happens here.
  const identity = new LocalIdentity({ pool, sessions: null, throttle: null, scope, authorizationRevision: env.OK_CONSOLE_AUTHORIZATION_REVISION, totp: false })
  let password = '', confirmation = ''
  try {
    // Refuse before asking for a credential; the transaction below re-checks under the durable lock.
    const state = await pool.query(`SELECT s.initialized OR EXISTS (SELECT 1 FROM ok_identity.accounts WHERE administrator) AS done
      FROM ok_identity.state s WHERE s.singleton`)
    if (state.rows[0]?.done !== false) throw new BootstrapAdminError('An administrator already exists; bootstrap-admin runs only once.')
    const username = await prompt('Administrator username')
    password = await prompt('Administrator password (15+ characters)')
    confirmation = await prompt('Confirm administrator password')
    if (password !== confirmation) throw new BootstrapAdminError('Passwords did not match.')
    const context = { subject: { id: BOOTSTRAP_ACTOR, method: 'Bootstrap' }, scope, permissions: ['local.users.initialize'],
      authorizationRevision: env.OK_CONSOLE_AUTHORIZATION_REVISION }
    let result
    try {
      result = await identity.manage('initialize', context, { username, password }, `bootstrap-admin-${randomUUID()}`, { reason, host: host.slice(0, 256) || 'unknown' })
    } catch (error) {
      throw new BootstrapAdminError(error?.status === 409 ? 'An administrator already exists; bootstrap-admin runs only once.'
        : error?.status === 400 ? 'Use a username of 3-32 characters [a-z0-9._-] and a password of at least 15 characters.'
          : 'The administrator could not be created. Check the database configuration and audit evidence.')
    }
    stdout.write(`Administrator ${result.user.username} created. Sign in and enrol an authenticator (TOTP) at first sign-in.\n`)
    return result.user
  } finally {
    password = ''; confirmation = ''
    await identity.kdf.close().catch(() => {})
    await pool.end().catch(() => {})
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  bootstrapAdmin(process.argv.slice(2)).catch((error) => {
    // Only fixed messages: no credential, connection string or SQL detail reaches the terminal.
    process.stderr.write(`${error instanceof BootstrapAdminError ? error.message : 'bootstrap-admin failed. Check the Console configuration.'}\n`)
    process.exitCode = 1
  })
}
