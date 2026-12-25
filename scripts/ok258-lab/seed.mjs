import { readFile, readdir } from 'node:fs/promises'
import { randomBytes, randomUUID, scryptSync, X509Certificate } from 'node:crypto'
import pg from 'pg'
import { SessionEnvelopeCodec } from '../../bff/security/envelope.mjs'
import { sealLocalTotp } from '../../bff/security/localIdentity.mjs'
import { base32Encode } from '../../bff/security/totp.mjs'
import { writeTotpSecret } from '../dev/localTotp.mjs'

const root = process.env.LAB_ROOT
const file = async name => readFile(root + '/' + name, 'utf8')
const profile = JSON.parse(await file('gateway.json'))
const database = new pg.Client({ connectionString: (await file('admin-db')).trim(),
  ...(process.env.LAB_DB_TLS === 'true' ? { ssl: { ca: await file('ca.pem'), rejectUnauthorized: true } } : {}) })
await database.connect()
try {
  const migrations = new URL('../../bff/security/postgres/', import.meta.url)
  for (const name of (await readdir(migrations)).filter(name => name.endsWith('.sql')).sort()) {
    await database.query(await readFile(new URL(name, migrations), 'utf8'))
  }
  const databasePassword = (await file('app-db')).trim()
  if (!/^[a-f0-9]+$/.test(databasePassword)) throw new Error('Invalid generated lab database password.')
  await database.query(`CREATE ROLE console LOGIN PASSWORD '${databasePassword}';
    GRANT USAGE ON SCHEMA ok_console, ok_identity TO console;
    GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA ok_console, ok_identity TO console;
    REVOKE ALL ON ok_console.local_gateway_audit FROM console;
    GRANT INSERT ON ok_console.local_gateway_audit TO console;
    GRANT USAGE ON ALL SEQUENCES IN SCHEMA ok_console, ok_identity TO console`)
  for (const [id, username, passwordFile] of [
    [profile.operator.subject, 'lab-operator', 'operator-password'],
    [randomUUID(), 'lab-other-reader', 'other-password'],
  ]) {
    const salt = randomBytes(32)
    const password = (await file(passwordFile)).trim()
    const verifier = scryptSync(password, salt, 32, { N: 131072, r: 8, p: 1, maxmem: 256 * 1024 * 1024 })
    // Mandatory Local TOTP: a confirmed factor sealed with the lab session envelope key; the secret goes to a 0600 file.
    const totp = randomBytes(20)
    const sealed = sealLocalTotp(new SessionEnvelopeCodec({ primaryKeyId: 'lab', keys: JSON.parse(await file('keys.json')) }), id, totp)
    await writeTotpSecret(`${root}/${username}.totp`, base32Encode(totp))
    await database.query(`INSERT INTO ok_identity.accounts (id, username, salt, verifier, hash_profile, totp_key_id, totp_secret, totp_confirmed)
      VALUES ($1, $2, $3, $4, 'scrypt-v1', $5, $6, true)`, [id, username, salt.toString('base64'), verifier.toString('base64'), sealed.keyId, sealed.ciphertext])
  }
  if (process.env.LAB_DB_TLS === 'true') {
    const candidatePassword = (await file('candidate-db')).trim()
    if (!/^[a-f0-9]+$/.test(candidatePassword)) throw new Error('Invalid generated candidate database password.')
    await database.query(`CREATE ROLE candidate LOGIN PASSWORD '${candidatePassword}'`)
    // The grants file uses psql conditionals since #230. The lab candidate is not the canonical Local pool,
    // so resolve them for canonical_local=false before sending the script through the pg driver.
    const grants = (await readFile(new URL('../../deploy/kubernetes/ok258-dev-grants.sql', import.meta.url), 'utf8'))
      .replace(/^\\if :\{\?(canonical_local|environment_id|tenant_id)\}\n\\else\n\\set \w+ .*\n\\endif\n/gm, '')
      .replace(/^\\if :canonical_local\n[\s\S]*?^\\else\n([\s\S]*?)^\\endif\n/gm, '$1')
      .replaceAll(":'canonical_local'", "'false'")
      // The installation scope applies only to the canonical login's native credentials.
      .replaceAll(":'environment_id'", "''").replaceAll(":'tenant_id'", "''")
    if (/^\\/m.test(grants)) throw new Error('Unresolved psql meta-command in the grants script.')
    const literal = value => "'" + value.replaceAll("'", "''") + "'"
    await database.query(grants.replace('BEGIN;', 'BEGIN; SET LOCAL standard_conforming_strings = off;')
      .replaceAll(':"runtime_role"', '"candidate"').replaceAll(":'runtime_role'", "'candidate'")
      .replaceAll(":'runtime_epoch'", literal(process.env.LAB_RUN_NAME)).replaceAll(":'operator_id'", literal(profile.operator.subject))
      .replaceAll(":'canonical_epoch'", literal(`\u00a0${process.env.LAB_RUN_NAME}-canonical\ufeff`)))
  }
  await database.query('UPDATE ok_identity.state SET initialized=true')
  const peer = new X509Certificate(await file('peer.pem'))
  // Seed the independently authorized binding. The production mTLS receiver performs first observation activation.
  await database.query(`INSERT INTO ok_console.cluster_enrollments (route_id, intent_id, subject_id, authorization_revision,
    environment_id, tenant_id, expires_at, connection_method, cluster_uid, server_certificate, peer_fingerprint)
    VALUES ($1,$2,$3,'lab-seed',$4,$5, clock_timestamp() + interval '10 minutes','Outbound',$6,$7,$8)`,
  [profile.routeId, profile.enrollmentId, profile.operator.subject, profile.environmentId, profile.tenantId, profile.clusterUid,
    peer.toString(), peer.fingerprint256])
} finally { await database.end() }
