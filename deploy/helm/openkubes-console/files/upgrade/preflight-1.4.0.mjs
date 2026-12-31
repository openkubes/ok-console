// OpenKubes Console 1.4.0 upgrade preflight, database part. preflight-1.4.0.sh runs it inside the running Console
// container (1.3.0 or later) with that container's own PostgreSQL connection and subjects.json. It only reads, and it
// prints identity names, cluster ids and the subjects subjects.json names, never credentials.
//
// Why it is needed: 1.4.0 ties Native Access to a person (provider, issuer, subject). Access granted before 1.4.0 is
// tied only to the Console identity, and 1.3.0 kept no record of which person signed in as a subjects.json entry. If an
// entry was pointed at someone else after its access was granted, that person holds it now, and the first 1.4.0
// assignment to the entry binds the access to them. Only the operator can tell, so every such record is listed.
//
// Exit codes: 0 nothing to review, 3 review needed, 1 the check could not run.

import { readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'

const DIRECTORY = /^oidc-user-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

export class PreflightError extends Error {}

const required = (env, name) => {
  if (!env[name]) throw new PreflightError(`${name} is not set: run this inside the Console container.`)
  return env[name]
}

// subjects.json: identity → the subjects that sign in as it. Without OIDC subject mappings there are no entries.
export function entriesOf(content) {
  const entries = new Map()
  if (content === undefined) return entries
  let document
  try { document = JSON.parse(content) } catch { throw new PreflightError('The OIDC subject mapping file is not valid JSON.') }
  for (const item of Array.isArray(document?.subjects) ? document.subjects : []) {
    if (typeof item?.identityId !== 'string' || typeof item?.providerSubject !== 'string') continue
    const entry = entries.get(item.identityId) ?? []
    entry.push({ subject: item.providerSubject, displayName: typeof item.displayName === 'string' ? item.displayName : '' })
    entries.set(item.identityId, entry)
  }
  return entries
}

// Live single sign-on access records without a person: written by 1.3.0 or earlier (or not yet bound by 1.4.0).
export async function legacyRecords(client) {
  const { rows: [{ subjects }] } = await client.query(`SELECT EXISTS (SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'ok_console' AND table_name = 'access_assignments' AND column_name = 'subject_id') AS subjects`)
  const { rows } = await client.query(`SELECT environment_id, tenant_id, cluster_id, identity_id, count(*)::int AS records,
      min(created_at) AS since, bool_and(state = 'Revoking') AS revoking
    FROM ok_console.access_assignments
    WHERE method = 'OIDC' AND state <> 'Revoked'${subjects ? ' AND subject_id IS NULL' : ''}
    GROUP BY environment_id, tenant_id, cluster_id, identity_id
    ORDER BY identity_id, cluster_id, environment_id, tenant_id`)
  return { schema: subjects ? '1.4.0' : '1.3.0', rows }
}

// review: a subjects.json entry (the operator confirms it still names the person who received the access);
// shared: an entry several subjects sign in as (they all hold its access); orphaned: no entry signs in as the identity
// (if one is added later, it receives the access); removing: removal already requested (1.4.0), it only completes;
// directory: bound to its directory entry's subject, no action. A subjects.json entry wins at sign-in, also one named
// like a directory identity, so entries are checked first.
export function assess(rows, entries) {
  return rows.map(row => {
    const named = entries.get(row.identity_id) ?? []
    const finding = row.revoking ? 'removing'
      : named.length > 1 ? 'shared'
        : named.length === 1 ? 'review'
          : DIRECTORY.test(row.identity_id) ? 'directory'
            : 'orphaned'
    return { finding, ...row, named }
  })
}

const ACTION = {
  review: 'Confirm that this entry still names the person who received this access. If it was pointed at someone else since then, remove the access before upgrading.',
  shared: 'Several people sign in as this entry and all hold this access. Give each person an entry of their own and remove this access before upgrading.',
  orphaned: 'No subjects.json entry signs in as this identity any more. Remove this access before upgrading: an entry added later under this name would receive it.',
  removing: 'Removal already requested: let it complete (the cluster must be reachable) before upgrading.',
  directory: 'No action: bound to the subject of its directory entry.',
}

export function report({ schema, findings }) {
  const lines = [`Database schema: ${schema === '1.3.0' ? '1.3.0 or earlier' : '1.4.0'}.`]
  const open = findings.filter(item => item.finding !== 'directory')
  if (!findings.length) lines.push('PASS  No single sign-on Native Access granted before 1.4.0.')
  for (const item of findings) {
    const who = item.named.map(entry => `${entry.subject}${entry.displayName ? ` (${entry.displayName})` : ''}`).join(', ')
    lines.push(`${item.finding === 'directory' ? 'OK    ' : 'REVIEW'} ${item.identity_id} on ${item.cluster_id}`
      + ` (environment ${item.environment_id}, tenant ${item.tenant_id}; ${item.records} record${item.records === 1 ? '' : 's'}`
      + ` since ${new Date(item.since).toISOString()})${who ? `: subjects.json names ${who}` : ''}`)
    lines.push(`       ${ACTION[item.finding]}`)
  }
  if (open.length) lines.push(`${open.length} access record group${open.length === 1 ? '' : 's'} to review. Remove access in Users → Cluster access, or confirm each entry, then run the preflight again.`)
  return { lines, code: open.length ? 3 : 0 }
}

// The installed Console's own connection rules (exported since 1.2.7): URL secret without ssl parameters, TLS with the
// CA, plaintext only to loopback when allowed.
const runtimeConnection = async (env) => {
  const app = env.OK_PREFLIGHT_APP ?? '/app'
  const { postgresConnection } = await import(pathToFileURL(`${app}/bff/security/runtime.mjs`).href)
  return postgresConnection(env)
}

export async function preflight({ env = process.env, read = path => readFile(path, 'utf8'), pg, connection = runtimeConnection } = {}) {
  required(env, 'OK_CONSOLE_POSTGRES_URL_FILE')
  const { connectionString, ssl } = await connection(env)
  const mappings = env.OK_CONSOLE_OIDC_SUBJECT_MAPPINGS_FILE ? await read(env.OK_CONSOLE_OIDC_SUBJECT_MAPPINGS_FILE) : undefined
  const entries = entriesOf(mappings)
  const driver = pg ?? createRequire(`${env.OK_PREFLIGHT_APP ?? '/app'}/package.json`)('pg')
  const client = new driver.Client({ connectionString, ssl, application_name: 'ok-console-upgrade-preflight',
    connectionTimeoutMillis: 10_000, statement_timeout: 15_000, query_timeout: 20_000 })
  await client.connect()
  try {
    await client.query('SET default_transaction_read_only = on')
    const { schema, rows } = await legacyRecords(client)
    return report({ schema, findings: assess(rows, entries) })
  } finally {
    await client.end().catch(() => {})
  }
}

if (!globalThis.__okConsolePreflightImport) {
  try {
    const { lines, code } = await preflight()
    for (const line of lines) console.log(line)
    process.exitCode = code
  } catch (error) {
    // Never echo driver errors: they can carry connection details.
    // The runtime's configuration errors carry fixed texts without values.
    const known = error instanceof PreflightError || error?.name === 'SessionRuntimeConfigurationError' || error?.constructor?.name === 'SessionRuntimeConfigurationError'
    console.log(`ERROR  ${known ? error.message : `The database check failed (${error?.code ?? 'unknown'}).`}`)
    process.exitCode = 1
  }
}
