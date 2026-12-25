#!/usr/bin/env node
// Browser first-time setup (founder D3). Run inside the Console pod; no terminal is needed:
//   kubectl -n <namespace> exec deploy/<release>-console -- /nodejs/bin/node bff/cli/setupCode.mjs
// Authority is the operator's own pods/exec permission, as for bootstrap-admin. Prints a single-use code that expires
// after 15 minutes. Only its digest is stored. Running it again replaces the pending code. Refuses once an
// administrator exists. Entering the code in the Console with a username and password performs the same one-time
// initialize as bootstrap-admin and the Helm existingSecret.
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import pg from 'pg'
import { LocalIdentity, SETUP_MINUTES } from '../security/localIdentity.mjs'
import { postgresConnection } from '../security/runtime.mjs'

export class SetupCodeError extends Error {}

export const setupCode = async ({ env = process.env, stdout = process.stdout, poolFactory = (configuration) => new pg.Pool(configuration),
  log = event => console.error(JSON.stringify(event)) } = {}) => {
  const environmentId = env.OK_CONSOLE_ENVIRONMENT_ID
  const tenantId = env.OK_CONSOLE_TENANT_ID
  if (!environmentId || !tenantId || !env.OK_CONSOLE_AUTHORIZATION_REVISION) throw new SetupCodeError('The Console environment is not configured.')
  const { connectionString, ssl } = await postgresConnection(env)
  const pool = poolFactory({ connectionString, ssl, max: 1, connectionTimeoutMillis: 5_000, query_timeout: 15_000, statement_timeout: 10_000 })
  const identity = new LocalIdentity({ pool, sessions: null, throttle: null, scope: { environmentId, tenantIds: [tenantId] },
    authorizationRevision: env.OK_CONSOLE_AUTHORIZATION_REVISION, totp: false })
  try {
    let issued
    try { issued = await identity.issueSetupCode() } catch (error) {
      throw new SetupCodeError(error?.status === 409 ? 'The Console is already set up. Sign in, or ask a Super Admin for access.'
        : 'The setup code could not be created. Check the database configuration.')
    }
    log({ event: 'LOCAL_SETUP_CODE_ISSUED', expiresAt: issued.expiresAt })
    stdout.write(`Setup code: ${issued.code}\nValid once, for ${SETUP_MINUTES} minutes (until ${issued.expiresAt}).\n`
      + 'Open the Console and enter it with the username and password of the first Super Admin.\n')
    return issued
  } finally {
    await identity.kdf.close().catch(() => {})
    await pool.end().catch(() => {})
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  setupCode().catch((error) => {
    process.stderr.write(`${error instanceof SetupCodeError ? error.message : 'The setup code could not be created. Check the Console configuration.'}\n`)
    process.exitCode = 1
  })
}
