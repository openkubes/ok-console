#!/usr/bin/env node
// Guarded operations on one row of ok_console.cluster_enrollments for a remote Producer leaf rotation.
// Outbound procedure: docs/operations/outbound-producer-rotation.md
//
// Every write is one transaction that locks the row, compares it with the expected values given by the operator,
// and changes exactly that row or nothing. Output is limited to identifiers, fingerprints, times and counts.
// Connection: PGPORT, PGUSER, PGPASSWORD and PGDATABASE from the environment, always to 127.0.0.1 (a port-forward).
import { createHash, randomUUID, X509Certificate } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, open, rm } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import pg from 'pg'
import { outboundClientCertificate } from '../../bff/enrollment/outbound.mjs'
import { createEnrollmentStore } from '../../bff/enrollment/store.mjs'

export class Refusal extends Error {}
const refuse = (message) => { throw new Refusal(message) }

const CLIENT_AUTH = '1.3.6.1.5.5.7.3.2'
const PLAN_LIFETIME_MS = 10 * 60_000
const SERVER_AUTH = '1.3.6.1.5.5.7.3.1'
const MAX_REMAINING_MS = 31 * 86_400_000
const MAX_FILE_BYTES = 4 * 1024 * 1024
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/
const FINGERPRINT = /^(?:[0-9A-F]{2}:){31}[0-9A-F]{2}$/
const PEM = /-----BEGIN CERTIFICATE-----\r?\n[A-Za-z0-9+/=\r\n]+-----END CERTIFICATE-----/g

// The columns after migration 017. A different set means this tool was not reviewed against the live schema.
const COLUMNS = ['activated_at', 'authentication_method', 'authorization_revision', 'cluster_uid', 'connection_method', 'created_at',
  'enrollment_session_id', 'environment_id', 'expires_at', 'intent_id', 'inventory_retired', 'outbound_cluster_name',
  'outbound_observed_at', 'outbound_snapshot', 'peer_fingerprint', 'revoked_at', 'route_id', 'server_certificate', 'subject_id',
  'tenant_id', 'terminal_grant_challenge', 'terminal_grant_digest', 'terminal_grant_expires_at', 'terminal_grant_peer', 'terminal_grant_uid']
const RESTORED = ['subject_id', 'authorization_revision', 'authentication_method', 'created_at', 'expires_at', 'connection_method',
  'cluster_uid', 'server_certificate', 'peer_fingerprint', 'outbound_cluster_name', 'inventory_retired', 'activated_at']
const CLEARED = ['revoked_at', 'enrollment_session_id', 'terminal_grant_digest', 'terminal_grant_challenge', 'terminal_grant_uid',
  'terminal_grant_peer', 'terminal_grant_expires_at', 'outbound_snapshot']

// Migrations 006 and 008. Without exactly these rules, another active row could share the restored UID or peer.
const LIVE_INDEXES = [
  'CREATE UNIQUE INDEX console_cluster_enrollment_live_uid ON ok_console.cluster_enrollments USING btree (environment_id, cluster_uid) WHERE ((revoked_at IS NULL) AND (cluster_uid IS NOT NULL))',
  'CREATE UNIQUE INDEX console_cluster_enrollment_live_peer ON ok_console.cluster_enrollments USING btree (peer_fingerprint) WHERE ((revoked_at IS NULL) AND (peer_fingerprint IS NOT NULL))']

const SCOPE = ['environment', 'tenant', 'route']
const PIN = [...SCOPE, 'uid', 'intent', 'hostname', 'old-cert', 'new-cert']
const REPIN = [...SCOPE, 'uid', 'intent', 'cluster-name', 'from-cert', 'to-cert', 'operator', 'change', 'direction']
export const OPERATIONS = {
  inspect: SCOPE,
  'repin-plan': REPIN,
  'outbound-repin': [...REPIN, 'operation-id'],
  capture: [...SCOPE, 'method', 'cluster-name', 'uid', 'intent', 'fingerprint', 'out'],
  'pin-overlap': [...PIN, 'from'],
  'pin-new-only': PIN,
  'pin-old-only': PIN,
  'restore-outbound': [...SCOPE, 'cluster-name', 'uid', 'intent', 'fingerprint', 'capture', 'capture-sha256',
    'phase', 'current-intent', 'current-uid', 'current-peer', 'operator'],
}
const FORMATS = {
  uid: UUID, intent: UUID, 'current-intent': UUID, fingerprint: FINGERPRINT, 'capture-sha256': /^[0-9a-f]{64}$/,
  method: /^(?:Pull|Outbound)$/, from: /^(?:old|new)$/, phase: /^(?:revoked|pending|bound|activated)$/,
  'current-uid': new RegExp(`^none$|${UUID.source}`), 'current-peer': new RegExp(`^none$|${FINGERPRINT.source}`),
  direction: /^(?:forward|rollback)$/, 'operation-id': /^\d{13}\.[0-9a-f]{64}$/,
  hostname: /^[A-Za-z0-9](?:[A-Za-z0-9.-]{0,251}[A-Za-z0-9])?$/,
}

export function parseOperation(argv) {
  const [operation, ...rest] = argv
  if (!Object.hasOwn(OPERATIONS, operation ?? '')) refuse(`Expected one operation: ${Object.keys(OPERATIONS).join(', ')}.`)
  const names = OPERATIONS[operation]
  let values
  try {
    values = parseArgs({ args: rest, options: Object.fromEntries(names.map(name => [name, { type: 'string' }])) }).values
  } catch { refuse(`${operation} accepts only: ${names.map(name => `--${name}`).join(' ')}.`) }
  for (const name of names) {
    if (!values[name] || (FORMATS[name] && !FORMATS[name].test(values[name]))) refuse(`--${name} is missing or malformed.`)
  }
  return { operation, args: values }
}

const sha256 = value => createHash('sha256').update(value).digest('hex')
const live = certificate => Date.parse(certificate.validFrom) <= Date.now() && Date.parse(certificate.validTo) > Date.now()

function certificates(text, label) {
  const blocks = text.match(PEM) ?? []
  if (!blocks.length || text.replace(PEM, '').trim()) refuse(`${label} is not plain certificate PEM.`)
  try { return blocks.map(block => new X509Certificate(block)) } catch { return refuse(`${label} contains a malformed certificate.`) }
}

const fingerprints = (text) => text === null ? [] : certificates(text, 'The stored certificate').map(item => item.fingerprint256)

async function readBounded(path, { ownerOnly = false } = {}) {
  let handle
  try { handle = await open(path, constants.O_RDONLY | constants.O_NONBLOCK) } catch { return refuse('An input file cannot be read.') }
  try {
    const metadata = await handle.stat()
    const buffer = Buffer.alloc(MAX_FILE_BYTES + 1)
    const { bytesRead } = metadata.isFile() ? await handle.read(buffer) : { bytesRead: 0 }
    if (!bytesRead || bytesRead > MAX_FILE_BYTES) refuse('An input file is empty, too large or not a regular file.')
    if (ownerOnly && metadata.mode & 0o077) refuse('The capture file must be accessible to its owner only.')
    return buffer.toString('utf8', 0, bytesRead)
  } finally { await handle.close() }
}

async function serverLeaf(path, label, hostname) {
  const found = certificates(await readBounded(path), label)
  if (found.length !== 1) refuse(`${label} must contain exactly one certificate.`)
  const [leaf] = found
  if (leaf.ca) refuse(`${label} is a CA certificate.`)
  if (leaf.issuer !== leaf.subject || !leaf.verify(leaf.publicKey)) refuse(`${label} is not self-signed.`)
  if (leaf.keyUsage?.length !== 1 || leaf.keyUsage[0] !== SERVER_AUTH) refuse(`${label} must have exactly the serverAuth extended key usage.`)
  if (leaf.subjectAltName !== `DNS:${hostname}`) refuse(`${label} must have exactly the expected DNS name.`)
  if (Date.parse(leaf.validTo) > Date.now() + MAX_REMAINING_MS) refuse(`${label} has more than 31 days of remaining validity.`)
  return leaf
}

const query = (client, text, values) => client.query(text, values)

async function readRow(client, args, lock, versioned = false) {
  const { rows } = await query(client, `SELECT to_jsonb(enrolled)::text AS row ${versioned ? ', xmin::text AS version' : ''} FROM ok_console.cluster_enrollments AS enrolled
    WHERE environment_id=$1 AND tenant_id=$2 AND route_id=$3 ${lock ? 'FOR UPDATE' : ''}`, [args.environment, args.tenant, args.route])
  if (!rows.length) refuse('No enrollment row exists for this scope and route.')
  const row = JSON.parse(rows[0].row)
  if (Object.keys(row).sort().join() !== COLUMNS.join()) refuse('The enrollment table does not have the reviewed columns.')
  return { row, text: rows[0].row, version: rows[0].version }
}

// A renewed Outbound row can keep the earlier UID and certificate while it waits, so only its peer shows a binding.
const isBound = row => row.connection_method === 'Outbound' ? row.peer_fingerprint !== null : row.server_certificate !== null
const phaseOf = row => row.revoked_at ? 'revoked' : row.activated_at ? 'activated' : isBound(row) ? 'bound' : 'pending'
const effectiveName = row => row.outbound_cluster_name ?? row.route_id

function requireActive(row, args, method) {
  if (row.connection_method !== method) refuse(`The row is not ${method === 'Outbound' ? 'an' : 'a'} ${method} enrollment.`)
  if (phaseOf(row) !== 'activated') refuse('The row is not active (activated and unrevoked).')
  if (row.cluster_uid !== args.uid) refuse('The row holds a different cluster UID.')
  if (row.intent_id !== args.intent) refuse('The row holds a different intent.')
  if (method === 'Outbound' && row.outbound_observed_at === null) refuse('The row has no accepted observation.')
}

async function inspect(client, args) {
  // Count other tool sessions before reading the row: their final COMMIT may outlive the local CLI.
  const { rows: [server] } = await query(client, `SELECT current_setting('server_version') AS version,
    floor(extract(epoch FROM clock_timestamp()))::int AS epoch,
    (SELECT count(*)::int FROM pg_stat_activity WHERE usename = current_user
      AND application_name = 'enrollment-row' AND pid <> pg_backend_pid()
      AND state IS DISTINCT FROM 'idle') AS other_sessions`)
  const { row } = await readRow(client, args)
  return { serverVersion: server.version, databaseEpoch: server.epoch, otherSessions: server.other_sessions,
    method: row.connection_method, clusterName: effectiveName(row), phase: phaseOf(row),
    intent: row.intent_id, uid: row.cluster_uid ?? 'none', peer: row.peer_fingerprint ?? 'none',
    pins: fingerprints(row.server_certificate), activatedAt: row.activated_at, expiresAt: row.expires_at, observedAt: row.outbound_observed_at }
}

async function capture(client, args) {
  const { row, text } = await readRow(client, args)
  requireActive(row, args, args.method)
  if (effectiveName(row) !== args['cluster-name']) refuse('The row has a different effective cluster name.')
  const pins = fingerprints(row.server_certificate)
  if (pins.join() !== args.fingerprint || (args.method === 'Outbound' && row.peer_fingerprint !== args.fingerprint)) {
    refuse('The row holds a different certificate.')
  }
  // Find out before the rotation, not during a rollback, that this login cannot finish one.
  const { rows: [grants] } = await query(client, `SELECT has_table_privilege('ok_console.cluster_enrollments', 'UPDATE') AS pin,
    has_table_privilege('ok_console.cluster_deregistration_audit', 'SELECT') AND
    has_table_privilege('ok_console.cluster_deregistration_audit', 'INSERT') AS audit`)
  if (!grants.pin) refuse('This database login cannot update the enrollment table.')
  if (args.method === 'Outbound' && !grants.audit) refuse('This database login cannot read and append the deregistration audit; a restore would fail.')
  const directory = await lstat(dirname(resolve(args.out))).catch(() => refuse('The capture directory does not exist.'))
  if (!directory.isDirectory() || directory.mode & 0o077) refuse('The capture directory must be mode 0700.')
  const content = `${text}\n`
  let file
  try { file = await open(args.out, 'wx', 0o600) } catch { return refuse('The capture file already exists or cannot be created.') }
  try {
    await file.writeFile(content)
    await file.sync()
  } catch {
    await rm(args.out, { force: true })
    refuse('The capture file could not be written.')
  } finally { await file.close() }
  return { captured: 1, intent: row.intent_id, pins, captureSha256: sha256(content) }
}

const pin = (target) => async (client, args) => {
  const oldLeaf = await serverLeaf(args['old-cert'], 'The old certificate', args.hostname)
  const newLeaf = await serverLeaf(args['new-cert'], 'The new certificate', args.hostname)
  if (oldLeaf.subject === newLeaf.subject) refuse('The old and new certificates must have distinct subjects.')
  const values = { old: [oldLeaf], new: [newLeaf], overlap: [oldLeaf, newLeaf] }
  const from = args.from ?? 'overlap'
  // The leaf this step starts to rely on must be valid; the one it moves away from may already have expired.
  const relied = target === 'overlap' ? (from === 'old' ? newLeaf : oldLeaf) : values[target][0]
  if (!live(relied)) refuse('The certificate to rely on next is expired or not yet valid.')
  const { row } = await readRow(client, args, true)
  requireActive(row, args, 'Pull')
  const before = fingerprints(row.server_certificate)
  if (before.join() !== values[from].map(item => item.fingerprint256).join()) refuse(`The current pin is not exactly the expected ${from} value.`)
  const changed = await query(client, `UPDATE ok_console.cluster_enrollments SET server_certificate=$1
    WHERE environment_id=$2 AND tenant_id=$3 AND route_id=$4 AND intent_id=$5`,
  [values[target].map(item => item.toString()).join(''), args.environment, args.tenant, args.route, args.intent])
  return { changed: changed.rowCount, intent: row.intent_id, before, after: values[target].map(item => item.fingerprint256) }
}

async function singleLeaf(path, label) {
  const found = certificates(await readBounded(path), label)
  if (found.length !== 1) refuse(`${label} must contain exactly one certificate.`)
  return found[0]
}

const leafRecord = leaf => ({ fingerprint: leaf.fingerprint256, expiresAt: leaf.validToDate.toISOString() })

const repin = (apply) => async (client, args) => {
  const from = await singleLeaf(args['from-cert'], 'The from file')
  const to = await singleLeaf(args['to-cert'], 'The to file')
  if (from.raw.equals(to.raw)) refuse('The from and to certificates are identical.')
  if (to.keyUsage?.length !== 1 || to.keyUsage[0] !== CLIENT_AUTH) refuse('The to certificate must have exactly the clientAuth extended key usage.')

  const { rows: [grants] } = await query(client, `SELECT has_table_privilege('ok_console.cluster_enrollments', 'UPDATE') AS pin`)
  if (!grants.pin) refuse('This database login cannot update the enrollment table.')
  const { row, version } = await readRow(client, args, apply, true)
  requireActive(row, args, 'Outbound')
  if (effectiveName(row) !== args['cluster-name']) refuse('The row has a different effective cluster name.')
  const stored = row.server_certificate === null ? [] : certificates(row.server_certificate, 'The stored certificate')
  if (stored.length !== 1 || !stored[0].raw.equals(from.raw)) refuse('The stored leaf is not exactly the from certificate.')
  if (row.peer_fingerprint !== from.fingerprint256) refuse('The row holds a different peer fingerprint.')

  const { rows: [check] } = await query(client, `SELECT clock.instant AS "databaseTime",
    $1::timestamptz > clock.instant AS future, EXISTS (
      SELECT 1 FROM ok_console.cluster_enrollments WHERE peer_fingerprint=$2 AND revoked_at IS NULL AND intent_id<>$3
    ) AS occupied FROM (SELECT clock_timestamp() AS instant) AS clock`, [row.outbound_observed_at, to.fingerprint256, row.intent_id])
  if (check.future) refuse('The last accepted observation is in the future.')
  if (check.occupied) refuse('Another active enrollment holds the to fingerprint.')
  // The unique active-peer index also enforces this if another row claims the fingerprint after the check.
  if (to.subject !== to.issuer || !outboundClientCertificate(to)) refuse('The to certificate is not a valid self-signed Outbound leaf with at most 31 days remaining.')

  const record = { operator: args.operator, change: args.change, direction: args.direction, environment: row.environment_id,
    tenant: row.tenant_id, route: row.route_id, clusterName: effectiveName(row), uid: row.cluster_uid, intent: row.intent_id,
    from: leafRecord(from), to: leafRecord(to) }
  const now = check.databaseTime.getTime()
  const planned = apply ? Number(args['operation-id'].split('.')[0]) : now
  // xmin changes on any update, including an intervening observation or a repin followed by its reversal.
  // The digest is a binding to the reviewed values. Authorization is recorded on the change ticket.
  const operationId = `${planned}.${sha256(JSON.stringify(['outbound-repin/v1', version, planned, record]))}`
  const result = { ...record, operationId, databaseTime: check.databaseTime.toISOString(), observedAt: row.outbound_observed_at }
  if (!apply) return result
  if (operationId !== args['operation-id'] || planned > now || now - planned > PLAN_LIFETIME_MS) {
    refuse('The operation ID does not match the current plan or has expired. Obtain a fresh plan before retrying.')
  }
  const changed = await query(client, `UPDATE ok_console.cluster_enrollments SET server_certificate=$1, peer_fingerprint=$2
    WHERE environment_id=$3 AND tenant_id=$4 AND route_id=$5 AND intent_id=$6`,
  [to.toString(), to.fingerprint256, args.environment, args.tenant, args.route, args.intent])
  return { ...result, changed: changed.rowCount }
}

async function restoreOutbound(client, args) {
  const text = await readBounded(args.capture, { ownerOnly: true })
  if (sha256(text) !== args['capture-sha256']) refuse('The capture file does not have the recorded SHA-256.')
  let old
  try { old = JSON.parse(text) } catch { return refuse('The capture file is not valid.') }
  if (old.environment_id !== args.environment || old.tenant_id !== args.tenant || old.route_id !== args.route) {
    refuse('The capture belongs to a different scope or route.')
  }
  if (effectiveName(old) !== args['cluster-name']) refuse('The capture has a different effective cluster name.')
  requireActive(old, args, 'Outbound')
  const [certificate, ...others] = certificates(old.server_certificate, 'The captured certificate')
  if (others.length || certificate.fingerprint256 !== args.fingerprint || old.peer_fingerprint !== args.fingerprint) {
    refuse('The capture holds a different certificate.')
  }
  if (!outboundClientCertificate(certificate)) refuse('The captured certificate is no longer a valid Outbound client certificate; recover forward.')

  const { row, text: current } = await readRow(client, args, true)
  if (row.connection_method !== 'Outbound' || effectiveName(row) !== args['cluster-name']) refuse('The row changed its method or effective name.')
  if (row.intent_id !== args['current-intent']) refuse('The row holds a different intent than expected.')
  if (phaseOf(row) !== args.phase) refuse(`The row is ${phaseOf(row)}, not ${args.phase}.`)
  if (row.intent_id === old.intent_id && args.phase !== 'revoked') refuse('The old enrollment was never deregistered; there is nothing to restore.')
  if ((row.cluster_uid ?? 'none') !== args['current-uid']) refuse('The row holds a different cluster UID than expected.')
  if (row.cluster_uid && row.cluster_uid !== args.uid) refuse('The row is bound to a foreign cluster.')
  if ((row.peer_fingerprint ?? 'none') !== args['current-peer']) refuse('The row holds a different peer than expected.')

  const { rows: [indexes] } = await query(client, `SELECT count(*)::int AS count FROM pg_index
    WHERE indrelid='ok_console.cluster_enrollments'::regclass AND indisvalid AND pg_get_indexdef(indexrelid) = ANY($1)`, [LIVE_INDEXES])
  if (indexes.count !== LIVE_INDEXES.length) refuse('The unique indexes for active UIDs and peers are missing or different.')
  const { rows: [original] } = await query(client, `SELECT to_jsonb(audit.last_observed_at) #>> '{}' AS observed,
      audit.last_observed_at < old.outbound_observed_at AS earlier, audit.last_observed_at > clock_timestamp() AS future
    FROM ok_console.cluster_deregistration_audit AS audit,
      jsonb_populate_record(NULL::ok_console.cluster_enrollments, $1::jsonb) AS old
    WHERE audit.intent_id=old.intent_id AND audit.environment_id=old.environment_id AND audit.tenant_id=old.tenant_id
      AND audit.route_id=old.route_id AND audit.connection_method='Outbound' AND audit.cluster_uid=old.cluster_uid
      AND audit.registered_by=old.subject_id AND audit.requested_at=old.created_at AND audit.activated_at=old.activated_at`, [text])
  if (!original) refuse('The deregistration audit does not match the captured enrollment.')
  // The old Producer may have submitted after the capture. Its last accepted observation is in the audit entry, and the
  // Console must neither accept an older one again nor wait for a time in the future.
  if (!original.observed) refuse('The deregistration audit has no last observation.')
  if (original.earlier) refuse('The audited last observation is earlier than the captured one.')
  if (original.future) refuse('The audited last observation is in the future.')

  if (args.phase === 'revoked') {
    const { rowCount } = await query(client, `SELECT 1 FROM ok_console.cluster_deregistration_audit AS audit,
        jsonb_populate_record(NULL::ok_console.cluster_enrollments, $1::jsonb) AS revoked
      WHERE audit.intent_id=revoked.intent_id AND audit.environment_id=revoked.environment_id AND audit.tenant_id=revoked.tenant_id
        AND audit.route_id=revoked.route_id AND audit.connection_method=revoked.connection_method
        AND audit.cluster_uid IS NOT DISTINCT FROM revoked.cluster_uid AND audit.requested_at=revoked.created_at
        AND audit.activated_at IS NOT DISTINCT FROM revoked.activated_at
        AND audit.last_observed_at IS NOT DISTINCT FROM revoked.outbound_observed_at AND audit.revoked_at=revoked.revoked_at`, [current])
    if (rowCount !== 1) refuse('The current intent was revoked without a matching audit entry.')
  } else {
    // The Console's own statement: revoke this exact intent and append its audit entry.
    const revoked = await createEnrollmentStore(client).revoke({ routeId: effectiveName(row), environmentId: args.environment,
      tenantId: args.tenant, subjectId: args.operator, intent: row.intent_id }, true)
    if (!revoked) refuse('The replacement could not be deregistered.')
  }
  const recovery = randomUUID()
  const changed = await query(client, `UPDATE ok_console.cluster_enrollments AS enrolled
    SET intent_id=$2, ${RESTORED.map(name => `${name}=old.${name}`).join(', ')}, ${CLEARED.map(name => `${name}=NULL`).join(', ')},
      outbound_observed_at=$4::timestamptz
    FROM jsonb_populate_record(NULL::ok_console.cluster_enrollments, $1::jsonb) AS old
    WHERE enrolled.environment_id=old.environment_id AND enrolled.tenant_id=old.tenant_id AND enrolled.route_id=old.route_id
      AND enrolled.intent_id=$3`, [text, recovery, row.intent_id, original.observed])
  return { changed: changed.rowCount, replacementAudited: args.phase === 'revoked' ? 0 : 1, replaced: row.intent_id, recoveryIntent: recovery, observedAt: original.observed,
    before: fingerprints(row.server_certificate), after: [certificate.fingerprint256] }
}

const HANDLERS = { inspect, capture, 'pin-overlap': pin('overlap'), 'pin-new-only': pin('new'), 'pin-old-only': pin('old'),
  'restore-outbound': restoreOutbound, 'repin-plan': repin(false), 'outbound-repin': repin(true) }

export async function runOperation(client, argv) {
  const { operation, args } = parseOperation(argv)
  const readOnly = ['inspect', 'capture', 'repin-plan'].includes(operation)
  let committing = false
  try {
    await client.query(`BEGIN ISOLATION LEVEL READ COMMITTED ${readOnly ? 'READ ONLY' : 'READ WRITE'}`)
    await client.query(`SET LOCAL lock_timeout='3s'; SET LOCAL statement_timeout='10s'; SET LOCAL idle_in_transaction_session_timeout='15s'`)
    const result = await HANDLERS[operation](client, args)
    if (!readOnly && result.changed !== 1) refuse(`Expected to change exactly one row, not ${result.changed}.`)
    committing = true
    await client.query('COMMIT')
    return { operation, route: args.route, ...result }
  } catch (error) {
    if (committing) throw new Refusal('The commit was not confirmed. Run inspect to see whether the change was applied before doing anything else.')
    await client.query('ROLLBACK').catch(() => {})
    if (error instanceof Refusal) throw new Refusal(`${error.message} The database was not changed.`)
    if (error?.code === '23505') throw new Refusal('Another active enrollment holds this UID or fingerprint. The database was not changed.')
    if (error?.code === '55P03') throw new Refusal('Another session holds the row. The database was not changed.')
    // Database error text can quote row values; report only its code.
    throw new Refusal(`The operation failed (${/^[0-9A-Z_]{5,40}$/.test(error?.code) ? error.code : 'unexpected error'}). The database was not changed.`)
  }
}

async function main() {
  const { PGHOST, PGPORT, PGUSER, PGPASSWORD, PGDATABASE } = process.env
  parseOperation(process.argv.slice(2))
  if (PGHOST && PGHOST !== '127.0.0.1') refuse('Connect through a local port-forward; PGHOST must be unset or 127.0.0.1.')
  if (!PGPORT || !PGUSER || !PGPASSWORD || !PGDATABASE) refuse('Set PGPORT, PGUSER, PGPASSWORD and PGDATABASE.')
  const client = new pg.Client({ host: '127.0.0.1', port: Number(PGPORT), user: PGUSER, password: PGPASSWORD, database: PGDATABASE,
    ssl: false, connectionTimeoutMillis: 5_000, query_timeout: 15_000, application_name: 'enrollment-row' })
  client.on('error', () => {})
  try { await client.connect() } catch { refuse('The database connection failed.') }
  try { process.stdout.write(`${JSON.stringify(await runOperation(client, process.argv.slice(2)))}\n`) } finally { await client.end().catch(() => {}) }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    process.stderr.write(`${error instanceof Refusal ? error.message : 'The operation failed unexpectedly.'}\n`)
    process.exitCode = 1
  })
}
